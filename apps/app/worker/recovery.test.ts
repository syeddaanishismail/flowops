import { env } from "cloudflare:workers";
import { createStepExecutor } from "@flowops/core/execution";
import { createRunService } from "@flowops/core/runs";
import { createD1OutboxRepository } from "@flowops/persistence-d1/outbox";
import { createD1RecoveryRepository } from "@flowops/persistence-d1/recovery";
import { createD1RunQueries } from "@flowops/persistence-d1/run-queries";
import { createD1RunRepository } from "@flowops/persistence-d1/runs";
import { createD1StepRepository } from "@flowops/persistence-d1/steps";
import { beforeEach, expect, it } from "vitest";
import { reset } from "cloudflare:test";
import { applyApplicationMigrations } from "./testing/migrations";
import { queuedWorkflow } from "./testing/queued-workflow";
import { workspaceFixture } from "./testing/workspace";

const recovery = createD1RecoveryRepository(env.DB);
const reads = createD1RunQueries(env.DB);
const steps = createD1StepRepository(env.DB);

beforeEach(async () => {
  await reset();
  await applyApplicationMigrations(env.DB);
});

async function fixture() {
  const { actor, run, workflowId } = await queuedWorkflow(env.DB);
  const snapshot = await reads.getRun(actor, run.id);
  if (!snapshot) throw new Error("Expected an admitted run");
  return {
    actor,
    run,
    workflowId,
    job: { stepId: snapshot.steps[0].id, generation: 1 },
  };
}

it("expires a run once, closes its open attempt, and fences a late settlement", async () => {
  const { actor, run, job } = await fixture();
  const token = crypto.randomUUID();
  expect(await steps.claimStep(job, token)).toMatchObject({ kind: "claimed" });
  expect(await recovery.expireRun(run.id)).toBe(false);
  await env.DB.prepare(
    "UPDATE runs SET accepted_at_ms = 0, expires_at_ms = 1 WHERE id = ?",
  )
    .bind(run.id)
    .run();
  const effect = { kind: "succeeded" as const, output: 42, next: null };

  expect(await steps.settleStep(job, token, effect)).toBe("stale");
  const outcomes = await Promise.all([
    recovery.expireRun(run.id),
    recovery.expireRun(run.id),
  ]);
  expect(outcomes.sort()).toEqual([false, true]);
  expect(await steps.settleStep(job, token, effect)).toBe("stale");
  expect(await reads.getRun(actor, run.id)).toMatchObject({
    status: "failed",
    steps: [{ status: "failed", failureCode: "run_expired", output: null }],
  });
  expect(
    await reads.listEvents(actor, { runId: run.id, after: 2 }),
  ).toMatchObject({
    events: [{ seq: 3, kind: "run_expired" }],
  });
  expect(
    await recovery.retryFailedStep(actor, {
      runId: run.id,
      operationId: crypto.randomUUID(),
    }),
  ).toBe("not_eligible");
  await expect(
    env.DB.prepare("SELECT status FROM step_attempts WHERE step_run_id = ?")
      .bind(job.stepId)
      .first(),
  ).resolves.toEqual({ status: "expired" });
});

it("bounds lost-delivery recovery and applies workspace capacity and membership on manual retry", async () => {
  const { actor, run, job, workflowId } = await fixture();
  const outbox = createD1OutboxRepository(env.DB);
  for (let generation = 1; generation <= 4; generation++) {
    const current = { ...job, generation };
    await env.DB.prepare(
      "UPDATE outbox SET available_at_ms = 0 WHERE run_id = ? AND generation = ?",
    )
      .bind(run.id, generation)
      .run();
    const [lease] = await outbox.leaseDue();
    expect(lease.job).toEqual(current);
    await outbox.markPublished(lease);
    expect(await recovery.recoverStep(current, "sweep")).toBe(false);
    await env.DB.prepare(
      "UPDATE step_runs SET delivery_deadline_at_ms = 1 WHERE id = ?",
    )
      .bind(job.stepId)
      .run();
    expect((await recovery.findDueWork()).jobs).toEqual([current]);
    expect(await recovery.recoverStep(current, "sweep")).toBe(true);
  }
  expect(await reads.getRun(actor, run.id)).toMatchObject({
    status: "failed",
    firstStartedAt: null,
    steps: [{ failureCode: "delivery_exhausted" }],
  });
  await expect(
    env.DB.prepare(
      "SELECT count(*) AS attempts FROM step_attempts WHERE run_id = ?",
    )
      .bind(run.id)
      .first(),
  ).resolves.toEqual({ attempts: 0 });

  const runs = createRunService(createD1RunRepository(env.DB));
  const result = await runs.startRun(actor, {
    workflowId,
    idempotencyKey: "one-more",
    input: null,
  });
  const other = await runs.startRun(actor, {
    workflowId,
    idempotencyKey: "two-more",
    input: null,
  });
  if (result.kind !== "accepted" || other.kind !== "accepted")
    throw new Error("Expected two active runs");
  const retry = { runId: run.id, operationId: crypto.randomUUID() };
  expect(await recovery.retryFailedStep(actor, retry)).toBe("quota_exceeded");
  const outsider = await workspaceFixture(env.DB);
  expect(
    await recovery.retryFailedStep(
      { workspaceId: actor.workspaceId, userId: outsider.userId },
      retry,
    ),
  ).toBe("not_found");
  await env.DB.prepare(
    "UPDATE runs SET accepted_at_ms = 0, expires_at_ms = 1 WHERE id = ?",
  )
    .bind(other.run.id)
    .run();
  expect(await recovery.expireRun(other.run.id)).toBe(true);
  expect(await recovery.retryFailedStep(actor, retry)).toBe("retried");
  expect(await reads.getRun(actor, run.id)).toMatchObject({
    status: "queued",
    firstStartedAt: null,
  });
});

it("recovers one abandoned claim and fences the previous generation and its dead letter", async () => {
  const { actor, run, job } = await fixture();
  const token = crypto.randomUUID();
  expect(await steps.claimStep(job, token)).toMatchObject({ kind: "claimed" });
  expect(await recovery.recoverStep(job, "dead_letter")).toBe(false);
  expect((await recovery.findDueWork()).jobs).toEqual([]);
  await env.DB.prepare(
    "UPDATE step_runs SET lease_expires_at_ms = 1 WHERE id = ?",
  )
    .bind(job.stepId)
    .run();
  expect((await recovery.findDueWork()).jobs).toEqual([job]);
  const results = await Promise.all([
    recovery.recoverStep(job, "sweep"),
    recovery.recoverStep(job, "sweep"),
  ]);
  expect(results.sort()).toEqual([false, true]);
  expect(await recovery.recoverStep(job, "dead_letter")).toBe(false);
  expect(
    await steps.settleStep(job, token, {
      kind: "succeeded",
      output: 42,
      next: null,
    }),
  ).toBe("stale");
  expect(
    await reads.listEvents(actor, { runId: run.id, after: 2 }),
  ).toMatchObject({
    events: [
      {
        seq: 3,
        kind: "step_recovered",
        detail: { generation: 2, reason: "claim_expired" },
      },
    ],
  });
  const dispatch = await env.DB.prepare(
    "SELECT available_at_ms - created_at_ms AS delay FROM outbox WHERE step_run_id = ? AND generation = 2",
  )
    .bind(job.stepId)
    .first<{ delay: number }>();
  expect(dispatch?.delay).toBeGreaterThanOrEqual(2_500);
  expect(dispatch?.delay).toBeLessThanOrEqual(5_000);
});

it("allows one audited manual retry after three transient failures and preserves a finished predecessor", async () => {
  const { actor, run, job } = await fixture();
  const executor = createStepExecutor(steps);
  expect(await executor.executeStep(job)).toBe("committed");
  const snapshot = await reads.getRun(actor, run.id);
  if (!snapshot) throw new Error("Expected a running workflow");
  const finished = snapshot.steps[0];
  const stepId = snapshot.steps[1].id;

  for (let generation = 1; generation <= 3; generation++) {
    const retryJob = { stepId, generation };
    const token = crypto.randomUUID();
    await env.DB.prepare("UPDATE step_runs SET ready_at_ms = 0 WHERE id = ?")
      .bind(stepId)
      .run();
    expect(await steps.claimStep(retryJob, token)).toMatchObject({
      kind: "claimed",
      step: { input: { total: 42 } },
    });
    expect(
      await steps.settleStep(retryJob, token, {
        kind: "retryable_failure",
        code: "node_transient_failure",
      }),
    ).toBe("settled");
  }
  expect(await reads.getRun(actor, run.id)).toMatchObject({
    status: "failed",
    steps: [
      finished,
      { id: stepId, status: "failed", failureCode: "execution_exhausted" },
    ],
  });

  const command = { runId: run.id, operationId: crypto.randomUUID() };
  expect(
    await recovery.retryFailedStep(actor, { ...command, operationId: run.id }),
  ).toBe("operation_conflict");
  await env.DB.prepare(`
    CREATE TRIGGER reject_retry_audit BEFORE INSERT ON audit_events
    WHEN NEW.action = 'run.retried' BEGIN SELECT RAISE(ABORT, 'audit insert failed'); END
  `).run();
  try {
    await expect(recovery.retryFailedStep(actor, command)).rejects.toThrow();
    expect(await reads.getRun(actor, run.id)).toMatchObject({
      status: "failed",
      steps: [finished, { failureCode: "execution_exhausted" }],
    });
  } finally {
    await env.DB.prepare("DROP TRIGGER reject_retry_audit").run();
  }
  const [first, second] = await Promise.all([
    recovery.retryFailedStep(actor, command),
    recovery.retryFailedStep(actor, command),
  ]);
  expect([first, second].sort()).toEqual(["replayed", "retried"]);
  expect(
    await recovery.retryFailedStep(actor, {
      ...command,
      operationId: crypto.randomUUID(),
    }),
  ).toBe("retry_used");
  expect(await executor.executeStep({ stepId, generation: 4 })).toBe(
    "committed",
  );
  expect(await executor.executeStep(job)).toBe("obsolete");
  expect(await reads.getRun(actor, run.id)).toMatchObject({
    status: "succeeded",
    expiresAt: run.expiresAt,
    steps: [
      finished,
      { id: stepId, status: "succeeded", output: { total: 42 } },
    ],
  });
  await expect(
    env.DB.prepare(
      "SELECT count(*) as total FROM audit_events WHERE resource_id = ? AND action = 'run.retried'",
    )
      .bind(run.id)
      .first(),
  ).resolves.toEqual({ total: 1 });
});
