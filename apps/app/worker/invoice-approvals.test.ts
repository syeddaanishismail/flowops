import { env } from "cloudflare:workers";
import { createApprovalService } from "@flowops/core/approvals";
import { createStepExecutor } from "@flowops/core/execution";
import { sampleInvoice, sampleInvoiceText } from "@flowops/core/invoices";
import { createRunService } from "@flowops/core/runs";
import {
  createWorkflowService,
  type WorkflowGraph,
} from "@flowops/core/workflows";
import { createD1ApprovalRepository } from "@flowops/persistence-d1/approvals";
import { createD1RecoveryRepository } from "@flowops/persistence-d1/recovery";
import { createD1RunQueries } from "@flowops/persistence-d1/run-queries";
import { createD1RunRepository } from "@flowops/persistence-d1/runs";
import { createD1StepRepository } from "@flowops/persistence-d1/steps";
import { createD1WorkflowRepository } from "@flowops/persistence-d1/workflows";
import { beforeAll, expect, it } from "vitest";
import { applyApplicationMigrations } from "./testing/migrations";
import { workspaceFixture } from "./testing/workspace";

const workflows = createWorkflowService(createD1WorkflowRepository(env.DB));
const approvals = createApprovalService(createD1ApprovalRepository(env.DB));
const runs = createRunService(createD1RunRepository(env.DB));
const queries = createD1RunQueries(env.DB);
const recovery = createD1RecoveryRepository(env.DB);
const graph: WorkflowGraph = {
  schemaVersion: 1,
  nodes: [
    { id: "extract", type: "extract_invoice", configVersion: 1, config: {} },
    { id: "validate", type: "validate_invoice", configVersion: 1, config: {} },
    { id: "store", type: "store_invoice", configVersion: 1, config: {} },
    {
      id: "review",
      type: "review_invoice",
      configVersion: 1,
      config: { currencyCode: "USD", thresholdMinor: 100_000 },
    },
    { id: "finish", type: "passthrough", configVersion: 1, config: {} },
  ],
  edges: [
    { source: "extract", target: "validate" },
    { source: "validate", target: "store" },
    { source: "store", target: "review" },
    { source: "review", target: "finish" },
  ],
};

beforeAll(() => applyApplicationMigrations(env.DB));

async function processInvoice(extracted: unknown) {
  const actor = await workspaceFixture(env.DB);
  const created = await workflows.createDraft(actor, {
    name: "Invoice contract fixture",
  });
  if (created.kind !== "created") throw new Error("Expected a draft");
  const workflowId = created.draft.id;
  const draft = await workflows.saveDraft(actor, {
    workflowId,
    expectedRevision: 1,
    graph,
  });
  if (draft.kind !== "saved") throw new Error("Expected a saved draft");
  const publication = await workflows.publish(actor, {
    workflowId,
    expectedRevision: draft.draft.revision,
  });
  if (publication.kind !== "published") throw new Error("Expected publication");
  const admitted = await runs.startRun(actor, {
    workflowId,
    idempotencyKey: "invoice-fixture",
    input: { invoiceText: sampleInvoiceText },
  });
  if (admitted.kind !== "accepted") throw new Error("Expected admission");
  const runId = admitted.run.id;
  const executor = createStepExecutor(
    createD1StepRepository(env.DB),
    async () => extracted,
  );
  async function snapshot() {
    const run = await queries.getRun(actor, runId);
    if (!run) throw new Error("Expected a run");
    return run;
  }
  for (const _node of graph.nodes) {
    const current = (await snapshot()).steps.find(
      (step) => step.status === "queued",
    );
    if (!current) break;
    expect(
      await executor.executeStep({ stepId: current.id, generation: 1 }),
    ).toBe("committed");
  }
  return { actor, runId, snapshot };
}

it("rejects an incomplete invoice at validation and saves a valid invoice below the review threshold", async () => {
  const incomplete = await processInvoice({ ...sampleInvoice, vendor: null });
  expect(await incomplete.snapshot()).toMatchObject({
    status: "failed",
    invoices: [],
    approvals: [],
    steps: [
      { nodeId: "extract", status: "succeeded" },
      { nodeId: "validate", failureCode: "invalid_invoice" },
    ],
  });

  const below = await processInvoice({ ...sampleInvoice, amountMinor: 42_000 });
  expect(await below.snapshot()).toMatchObject({
    status: "succeeded",
    invoices: [{ amountMinor: 42_000 }],
    approvals: [],
  });
});

it("rolls back an approval if its successor dispatch fails and records one rejection", async () => {
  const { actor, runId, snapshot } = await processInvoice(sampleInvoice);
  const [review] = (await snapshot()).approvals;
  expect(review?.status).toBe("open");
  const command = {
    runId,
    approvalId: review.id,
    operationId: crypto.randomUUID(),
    decision: "approved" as const,
  };
  await env.DB.prepare(`
    CREATE TRIGGER reject_approval_dispatch BEFORE INSERT ON outbox
    BEGIN SELECT RAISE(ABORT, 'test approval dispatch failure'); END
  `).run();
  try {
    await expect(approvals.decide(actor, command)).rejects.toThrow();
    expect(await snapshot()).toMatchObject({
      status: "waiting_for_approval",
      approvals: [{ id: review.id, status: "open" }],
      invoices: [sampleInvoice],
    });
  } finally {
    await env.DB.prepare("DROP TRIGGER reject_approval_dispatch").run();
  }
  const rejection = { ...command, decision: "rejected" as const };
  const outcomes = await Promise.all([
    approvals.decide(actor, rejection),
    approvals.decide(actor, rejection),
  ]);
  expect(outcomes.sort()).toEqual(["decided", "replayed"]);
  expect(await approvals.decide(actor, command)).toBe("operation_conflict");
  const closed = await snapshot();
  expect(closed).toMatchObject({
    status: "rejected",
    invoices: [sampleInvoice],
    approvals: [{ status: "rejected" }],
  });
  expect(closed.steps.map((step) => step.nodeId)).toEqual([
    "extract",
    "validate",
    "store",
    "review",
  ]);
  const timeline = await queries.listEvents(actor, { runId });
  expect(
    timeline?.events.filter((event) => event.kind === "approval_rejected"),
  ).toHaveLength(1);
});

it("sweeps an overdue approval once and fences a late decision", async () => {
  const { actor, runId, snapshot } = await processInvoice(sampleInvoice);
  const [review] = (await snapshot()).approvals;
  const now = Date.now();
  await env.DB.prepare(
    "UPDATE approval_requests SET created_at_ms = ?, expires_at_ms = ? WHERE id = ?",
  )
    .bind(now - 2_000, now - 1_000, review.id)
    .run();
  const command = {
    runId,
    approvalId: review.id,
    decision: "approved" as const,
    operationId: crypto.randomUUID(),
  };
  expect(await approvals.decide(actor, command)).toBe("closed");
  expect((await recovery.findDueWork()).expiredRuns).toContain(runId);
  expect(await recovery.expireRun(runId)).toBe(true);
  expect(await recovery.expireRun(runId)).toBe(false);
  expect(await approvals.decide(actor, command)).toBe("closed");
  expect(await snapshot()).toMatchObject({
    status: "failed",
    invoices: [sampleInvoice],
    approvals: [{ status: "expired" }],
  });
  const timeline = await queries.listEvents(actor, { runId });
  expect(timeline?.events.at(-1)).toMatchObject({ kind: "approval_expired" });
});
