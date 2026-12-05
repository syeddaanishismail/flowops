import { env } from "cloudflare:workers";
import { createApprovalService } from "@flowops/core/approvals";
import { createStepExecutor } from "@flowops/core/execution";
import { sampleInvoice } from "@flowops/core/invoices";
import { createRunService } from "@flowops/core/runs";
import { createStorageMaintenance } from "@flowops/core/storage-maintenance";
import { createWorkflowService } from "@flowops/core/workflows";
import { createD1ApprovalRepository } from "@flowops/persistence-d1/approvals";
import { createD1RunQueries } from "@flowops/persistence-d1/run-queries";
import { createD1RunRepository } from "@flowops/persistence-d1/runs";
import { createD1StepRepository } from "@flowops/persistence-d1/steps";
import { createD1StorageMaintenance } from "@flowops/persistence-d1/storage-maintenance";
import { createD1WorkflowRepository } from "@flowops/persistence-d1/workflows";
import { expect, it } from "vitest";
import { applyApplicationMigrations } from "./testing/migrations";
import { queuedWorkflow } from "./testing/queued-workflow";

it("pauses at 350 MB and leaves reopening to the operator", async () => {
  await applyApplicationMigrations(env.DB);
  const storage = createD1StorageMaintenance(env.DB);
  expect(await storage.readSizeBytes()).toBeGreaterThan(0);
  let bytes = 349_999_999;
  const maintenance = createStorageMaintenance({
    ...storage,
    readSizeBytes: async () => bytes,
  });
  const workflows = createWorkflowService(createD1WorkflowRepository(env.DB));
  const { actor } = await queuedWorkflow(env.DB);

  expect(await maintenance.checkCapacity()).toEqual({
    bytes,
    newlyPaused: false,
  });
  bytes = 350_000_000;
  expect(await maintenance.checkCapacity()).toEqual({
    bytes,
    newlyPaused: true,
  });
  expect(await maintenance.checkCapacity()).toEqual({
    bytes,
    newlyPaused: false,
  });
  bytes = 340_000_000;
  await maintenance.checkCapacity();
  await expect(
    workflows.createDraft(actor, { name: "Operator review pending" }),
  ).resolves.toEqual({ kind: "storage_paused" });
  await env.DB.prepare(
    "UPDATE storage_control SET intake_paused = 0 WHERE id = 1",
  ).run();
});

it("prunes an expired invoice run atomically and preserves current and run-pinned versions", async () => {
  await applyApplicationMigrations(env.DB);
  const { actor, run, workflowId } = await queuedWorkflow(
    env.DB,
    {
      schemaVersion: 1,
      nodes: [
        { id: "store", type: "store_invoice", configVersion: 1, config: {} },
        {
          id: "review",
          type: "review_invoice",
          configVersion: 1,
          config: { currencyCode: "USD", thresholdMinor: 100_000 },
        },
      ],
      edges: [{ source: "store", target: "review" }],
    },
    sampleInvoice,
  );
  const reads = createD1RunQueries(env.DB);
  const runs = createRunService(createD1RunRepository(env.DB));
  const workflows = createWorkflowService(createD1WorkflowRepository(env.DB));
  const steps = createStepExecutor(createD1StepRepository(env.DB));
  for (const nodeId of ["store", "review"]) {
    const step = (await reads.getRun(actor, run.id))?.steps.find(
      (value) => value.nodeId === nodeId,
    );
    if (!step) throw new Error("Expected the invoice step");
    expect(await steps.executeStep({ stepId: step.id, generation: 1 })).toBe(
      "committed",
    );
  }
  const review = (await reads.getRun(actor, run.id))?.approvals[0];
  if (!review) throw new Error("Expected an open approval");
  const approvals = createApprovalService(createD1ApprovalRepository(env.DB));
  expect(
    await approvals.decide(actor, {
      runId: run.id,
      approvalId: review.id,
      operationId: crypto.randomUUID(),
      decision: "approved",
    }),
  ).toBe("decided");

  async function publishNext() {
    const draft = await workflows.getDraft(actor, workflowId);
    if (!draft) throw new Error("Expected a draft");
    const saved = await workflows.saveDraft(actor, {
      workflowId,
      expectedRevision: draft.revision,
      graph: draft.graph,
    });
    if (saved.kind !== "saved") throw new Error("Expected a saved draft");
    const result = await workflows.publish(actor, {
      workflowId,
      expectedRevision: saved.draft.revision,
    });
    if (result.kind !== "published") throw new Error("Expected a new version");
    return result.version;
  }

  const pinned = await publishNext();
  const retained = await runs.startRun(actor, {
    workflowId,
    idempotencyKey: "retained",
    input: sampleInvoice,
  });
  if (retained.kind !== "accepted") throw new Error("Expected an active run");
  const current = await publishNext();
  const maintenance = createStorageMaintenance(
    createD1StorageMaintenance(env.DB),
  );
  await expect(
    maintenance.prune(Date.now() + 29 * 86_400_000),
  ).resolves.toEqual({ runs: 0, versions: 0, auditEvents: 0 });
  const now = Date.now() + 31 * 86_400_000;
  await env.DB.prepare(`UPDATE audit_events SET occurred_at_ms = 0
    WHERE workspace_id = ? AND action = 'workflow.created'`)
    .bind(actor.workspaceId)
    .run();
  await env.DB.prepare(`CREATE TRIGGER reject_run_prune BEFORE DELETE ON runs
    WHEN OLD.status = 'succeeded' BEGIN SELECT RAISE(ABORT, 'test retention failure'); END`).run();
  try {
    await expect(maintenance.prune(now)).rejects.toThrow(
      /test retention failure/,
    );
    expect(await reads.getRun(actor, run.id)).toMatchObject({
      status: "succeeded",
      invoices: [sampleInvoice],
      approvals: [{ status: "approved" }],
    });
    await expect(
      runs.startRun(actor, {
        workflowId,
        idempotencyKey: "queue-fixture",
        input: sampleInvoice,
      }),
    ).resolves.toMatchObject({ kind: "replayed", run: { id: run.id } });
  } finally {
    await env.DB.prepare("DROP TRIGGER reject_run_prune").run();
  }

  await expect(maintenance.prune(now)).resolves.toEqual({
    runs: 1,
    versions: 1,
    auditEvents: 1,
  });
  await expect(reads.getRun(actor, run.id)).resolves.toBeNull();
  await expect(reads.listEvents(actor, { runId: run.id })).resolves.toBeNull();
  await expect(reads.getRun(actor, retained.run.id)).resolves.toMatchObject({
    workflowVersionId: pinned.id,
    status: "queued",
  });
  await expect(
    workflows.getPublished(actor, workflowId),
  ).resolves.toMatchObject({ id: current.id, number: 3 });
  await expect(
    workflows.publish(actor, {
      workflowId,
      expectedRevision: pinned.sourceRevision,
    }),
  ).resolves.toMatchObject({ kind: "replayed", version: pinned });
  await expect(
    workflows.publish(actor, { workflowId, expectedRevision: 2 }),
  ).resolves.toMatchObject({ kind: "stale_draft" });
  await expect(maintenance.prune(now)).resolves.toEqual({
    runs: 0,
    versions: 0,
    auditEvents: 0,
  });
});
