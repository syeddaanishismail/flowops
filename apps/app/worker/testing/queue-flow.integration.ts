import { env } from "cloudflare:workers";
import { createDispatcher } from "@flowops/core/dispatch";
import { createStepExecutor } from "@flowops/core/execution";
import { sampleInvoice } from "@flowops/core/invoices";
import { createExecutionRecovery } from "@flowops/core/recovery";
import { createWorkflowService } from "@flowops/core/workflows";
import { createD1OutboxRepository } from "@flowops/persistence-d1/outbox";
import { createD1RecoveryRepository } from "@flowops/persistence-d1/recovery";
import { createD1RunQueries } from "@flowops/persistence-d1/run-queries";
import { createD1StepRepository } from "@flowops/persistence-d1/steps";
import { createD1WorkflowRepository } from "@flowops/persistence-d1/workflows";
import { expect, it } from "vitest";
import { applyApplicationMigrations } from "./migrations";
import { queuedWorkflow } from "./queued-workflow";
import { workspaceFixture } from "./workspace";

it("runs two steps through the local queue and reads the pinned result and timeline", async () => {
  await applyApplicationMigrations(env.DB);
  const { actor, run, workflowId } = await queuedWorkflow(env.DB);
  const reads = createD1RunQueries(env.DB);
  const workflows = createWorkflowService(createD1WorkflowRepository(env.DB));
  await workflows.saveDraft(actor, {
    workflowId,
    expectedRevision: 2,
    graph: {
      schemaVersion: 1,
      nodes: [
        {
          id: "new",
          type: "constant",
          configVersion: 1,
          config: { value: -1 },
        },
      ],
      edges: [],
    },
  });
  const published = await workflows.publish(actor, {
    workflowId,
    expectedRevision: 3,
  });
  expect(published.kind).toBe("published");
  expect(await reads.getRun(actor, run.id)).toMatchObject({ status: "queued" });

  const dispatcher = createDispatcher(createD1OutboxRepository(env.DB), (job) =>
    env.STEP_QUEUE.send(job),
  );
  await createExecutionRecovery(createD1RecoveryRepository(env.DB)).sweep();
  expect(await dispatcher.dispatchDue()).toEqual({ unconfirmed: 0 });

  await expect
    .poll(() => reads.getRun(actor, run.id), { timeout: 5_000 })
    .toMatchObject({
      status: "succeeded",
      workflowVersionId: run.workflowVersionId,
      firstStartedAt: expect.any(Number),
      finishedAt: expect.any(Number),
      steps: [
        { nodeId: "start", status: "succeeded", output: { total: 42 } },
        { nodeId: "finish", status: "succeeded", output: { total: 42 } },
      ],
    });

  const first = await reads.listEvents(actor, { runId: run.id, limit: 2 });
  expect(first).toMatchObject({
    events: [
      { seq: 1, kind: "run_accepted" },
      { seq: 2, kind: "step_claimed" },
    ],
    nextCursor: 2,
    hasMore: true,
  });
  const rest = await reads.listEvents(actor, {
    runId: run.id,
    after: first?.nextCursor,
  });
  expect(rest).toMatchObject({
    events: [
      { seq: 3, kind: "step_succeeded" },
      { seq: 4, kind: "step_claimed" },
      { seq: 5, kind: "step_succeeded" },
    ],
    nextCursor: 5,
    hasMore: false,
  });
  await expect(
    reads.listEvents(actor, { runId: run.id, after: 5 }),
  ).resolves.toEqual({
    events: [],
    nextCursor: 5,
    hasMore: false,
  });

  const outsider = await workspaceFixture(env.DB);
  const wrongActor = {
    workspaceId: actor.workspaceId,
    userId: outsider.userId,
  };
  await expect(reads.getRun(wrongActor, run.id)).resolves.toBeNull();
  await expect(
    reads.listEvents(wrongActor, { runId: run.id }),
  ).resolves.toBeNull();

  await env.DB.prepare(`
    INSERT INTO memberships (workspace_id, user_id, role, created_at_ms, updated_at_ms)
    VALUES (?, ?, 'viewer', ?, ?)
  `)
    .bind(actor.workspaceId, outsider.userId, run.acceptedAt, run.acceptedAt)
    .run();
  await expect(reads.getRun(wrongActor, run.id)).resolves.toMatchObject({
    status: "succeeded",
  });
  await expect(
    reads.listEvents(wrongActor, { runId: run.id }),
  ).resolves.toMatchObject({
    nextCursor: 5,
  });
}, 10_000);

it("recovers through the real dead-letter handler and ignores invoice redelivery after a committed step", async () => {
  await applyApplicationMigrations(env.DB);
  const bindings = env as typeof env & { DEAD_LETTER_QUEUE: Queue };
  const { actor, run } = await queuedWorkflow(
    env.DB,
    {
      schemaVersion: 1,
      nodes: [
        { id: "store", type: "store_invoice", configVersion: 1, config: {} },
        { id: "finish", type: "passthrough", configVersion: 1, config: {} },
      ],
      edges: [{ source: "store", target: "finish" }],
    },
    sampleInvoice,
  );
  const outbox = createD1OutboxRepository(env.DB);
  const reads = createD1RunQueries(env.DB);
  const steps = createD1StepRepository(env.DB);
  const dispatcher = createDispatcher(outbox, (job) =>
    env.STEP_QUEUE.send(job),
  );

  const [sent] = await outbox.leaseDue();
  await outbox.markPublished(sent);
  await bindings.DEAD_LETTER_QUEUE.send(sent.job);
  await expect
    .poll(() => reads.listEvents(actor, { runId: run.id, after: 1 }), {
      timeout: 5_000,
    })
    .toMatchObject({
      events: [
        {
          kind: "step_recovered",
          detail: { generation: 2, reason: "delivery_lost" },
        },
      ],
    });

  // Advance the persisted due time and lose the acknowledgement after the step commits.
  await env.DB.prepare("UPDATE step_runs SET ready_at_ms = 0 WHERE id = ?")
    .bind(sent.job.stepId)
    .run();
  const redelivery = { ...sent.job, generation: 2 };
  const executor = createStepExecutor(steps);
  expect(await executor.executeStep(redelivery)).toBe("committed");
  expect(await reads.getRun(actor, run.id)).toMatchObject({
    invoices: [sampleInvoice],
    steps: [
      { nodeId: "store", status: "succeeded" },
      { nodeId: "finish", status: "queued" },
    ],
  });
  await bindings.DEAD_LETTER_QUEUE.send(sent.job);
  await env.STEP_QUEUE.send(redelivery);
  expect(await executor.executeStep(redelivery)).toBe("obsolete");
  await dispatcher.dispatchDue();

  await expect
    .poll(() => reads.getRun(actor, run.id), { timeout: 5_000 })
    .toMatchObject({
      status: "succeeded",
      invoices: [sampleInvoice],
      steps: [
        { nodeId: "store", status: "succeeded", output: sampleInvoice },
        { nodeId: "finish", status: "succeeded", output: sampleInvoice },
      ],
    });
  expect(await reads.listEvents(actor, { runId: run.id })).toMatchObject({
    events: [
      { seq: 1, kind: "run_accepted" },
      { seq: 2, kind: "step_recovered" },
      { seq: 3, kind: "step_claimed" },
      { seq: 4, kind: "step_succeeded" },
      { seq: 5, kind: "step_claimed" },
      { seq: 6, kind: "step_succeeded" },
    ],
    nextCursor: 6,
  });
}, 10_000);
