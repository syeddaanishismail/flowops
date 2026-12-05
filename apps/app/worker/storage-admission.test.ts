import { env } from "cloudflare:workers";
import { createStepExecutor } from "@flowops/core/execution";
import { createRunService } from "@flowops/core/runs";
import { createWorkflowService } from "@flowops/core/workflows";
import { createD1RunQueries } from "@flowops/persistence-d1/run-queries";
import { createD1RunRepository } from "@flowops/persistence-d1/runs";
import { createD1StepRepository } from "@flowops/persistence-d1/steps";
import { createD1WorkflowRepository } from "@flowops/persistence-d1/workflows";
import { expect, it } from "vitest";
import { applyApplicationMigrations } from "./testing/migrations";
import { queuedWorkflow } from "./testing/queued-workflow";

it("keeps run admission closed during a storage pause while replay and accepted work continue", async () => {
  await applyApplicationMigrations(env.DB);
  const { actor, run, workflowId } = await queuedWorkflow(env.DB);
  const runs = createRunService(createD1RunRepository(env.DB));
  const reads = createD1RunQueries(env.DB);
  const command = {
    workflowId,
    idempotencyKey: "queue-fixture",
    input: { total: 0 },
  };
  await env.DB.prepare(
    "UPDATE storage_control SET intake_paused = 1 WHERE id = 1",
  ).run();

  await expect(
    runs.startRun(actor, { ...command, idempotencyKey: "new" }),
  ).resolves.toEqual({ kind: "storage_paused" });
  await expect(runs.startRun(actor, command)).resolves.toEqual({
    kind: "replayed",
    run,
  });

  const executor = createStepExecutor(createD1StepRepository(env.DB));
  for (const nodeId of ["start", "finish"]) {
    const step = (await reads.getRun(actor, run.id))?.steps.find(
      (value) => value.nodeId === nodeId,
    );
    if (!step) throw new Error("Expected a step for the accepted run");
    expect(await executor.executeStep({ stepId: step.id, generation: 1 })).toBe(
      "committed",
    );
  }
  expect(await reads.getRun(actor, run.id)).toMatchObject({
    status: "succeeded",
  });
  await env.DB.prepare(
    "UPDATE storage_control SET intake_paused = 0 WHERE id = 1",
  ).run();
  await expect(
    runs.startRun(actor, { ...command, idempotencyKey: "new" }),
  ).resolves.toMatchObject({ kind: "accepted" });
});

it("blocks workflow definition changes while allowing reads and replay of an earlier publication", async () => {
  await applyApplicationMigrations(env.DB);
  const { actor, run, workflowId } = await queuedWorkflow(env.DB);
  const workflows = createWorkflowService(createD1WorkflowRepository(env.DB));
  const draft = await workflows.getDraft(actor, workflowId);
  if (!draft) throw new Error("Expected a workflow draft");
  const edit = {
    workflowId,
    expectedRevision: draft.revision,
    graph: draft.graph,
  };
  await expect(workflows.saveDraft(actor, edit)).resolves.toMatchObject({
    kind: "saved",
  });

  await env.DB.prepare(
    "UPDATE storage_control SET intake_paused = 1 WHERE id = 1",
  ).run();
  await expect(
    workflows.createDraft(actor, { name: "Paused draft" }),
  ).resolves.toEqual({ kind: "storage_paused" });
  const next = { ...edit, expectedRevision: draft.revision + 1 };
  await expect(workflows.saveDraft(actor, next)).resolves.toEqual({
    kind: "storage_paused",
  });
  await expect(workflows.publish(actor, next)).resolves.toEqual({
    kind: "storage_paused",
  });
  await expect(workflows.publish(actor, edit)).resolves.toMatchObject({
    kind: "replayed",
    version: { id: run.workflowVersionId },
  });
  await expect(workflows.getDraft(actor, workflowId)).resolves.toMatchObject({
    revision: next.expectedRevision,
    publishedVersionId: run.workflowVersionId,
  });
});
