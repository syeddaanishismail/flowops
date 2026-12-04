import { env } from "cloudflare:workers";
import { createDispatcher, type StepJob } from "@flowops/core/dispatch";
import { createD1OutboxRepository } from "@flowops/persistence-d1/outbox";
import { createD1RecoveryRepository } from "@flowops/persistence-d1/recovery";
import { createD1RunQueries } from "@flowops/persistence-d1/run-queries";
import { beforeAll, expect, it } from "vitest";
import { applyApplicationMigrations } from "./testing/migrations";
import { queuedWorkflow } from "./testing/queued-workflow";

beforeAll(async () => {
  await applyApplicationMigrations(env.DB);
});

it("publishes one job under concurrent sweeps and confirms its durable delivery deadline", async () => {
  const { run } = await queuedWorkflow(env.DB);
  const outbox = createD1OutboxRepository(env.DB);
  const sent: StepJob[] = [];
  const dispatcher = createDispatcher(
    outbox,
    async (job) => void sent.push(job),
  );

  await Promise.all([dispatcher.dispatchDue(), dispatcher.dispatchDue()]);
  expect(sent).toEqual([{ stepId: expect.any(String), generation: 1 }]);
  expect(await outbox.leaseDue()).toEqual([]);
  const confirmation = await env.DB.prepare(`
    SELECT published_at_ms AS published,
      delivery_deadline_at_ms AS deadline, dispatch_token, send_attempt_count
    FROM outbox JOIN step_runs ON step_runs.id = outbox.step_run_id WHERE outbox.run_id = ?
  `)
    .bind(run.id)
    .first();
  expect(confirmation).toMatchObject({
    dispatch_token: null,
    send_attempt_count: 1,
  });
  expect(Number(confirmation?.deadline) - Number(confirmation?.published)).toBe(
    300_000,
  );
});

it("reissues an expired publish lease and ignores confirmation from its previous holder", async () => {
  const { run } = await queuedWorkflow(env.DB);
  const outbox = createD1OutboxRepository(env.DB);
  const [first] = await outbox.leaseDue();
  expect(first?.job.generation).toBe(1);
  expect(await outbox.leaseDue()).toEqual([]);

  await env.DB.prepare("UPDATE outbox SET available_at_ms = 0 WHERE run_id = ?")
    .bind(run.id)
    .run();
  const [reissued] = await outbox.leaseDue();
  expect(reissued.job).toEqual(first.job);
  expect(reissued.token).not.toBe(first.token);

  await outbox.markPublished(first);
  await expect(
    env.DB.prepare(
      "SELECT published_at_ms, dispatch_token, send_attempt_count FROM outbox WHERE run_id = ?",
    )
      .bind(run.id)
      .first(),
  ).resolves.toEqual({
    published_at_ms: null,
    dispatch_token: reissued.token,
    send_attempt_count: 2,
  });
  await outbox.markPublished(reissued);
  expect(await outbox.leaseDue()).toEqual([]);
});

it("persists an uncertain publish and recovers exhausted sends only after their eligible time", async () => {
  const { actor, run } = await queuedWorkflow(env.DB);
  await env.DB.prepare(
    "UPDATE outbox SET send_attempt_count = 4 WHERE run_id = ?",
  )
    .bind(run.id)
    .run();
  const outbox = createD1OutboxRepository(env.DB);
  const recovery = createD1RecoveryRepository(env.DB);
  const dispatcher = createDispatcher(outbox, async () => {
    throw new Error("lost broker response");
  });
  const before = Date.now();
  expect(await dispatcher.dispatchDue()).toEqual({ unconfirmed: 1 });
  const dispatch = await env.DB.prepare(
    "SELECT available_at_ms, last_error_code, send_attempt_count FROM outbox WHERE run_id = ?",
  )
    .bind(run.id)
    .first<{ available_at_ms: number }>();
  expect(dispatch).toMatchObject({
    last_error_code: "publish_unconfirmed",
    send_attempt_count: 5,
  });
  expect(dispatch?.available_at_ms).toBeGreaterThanOrEqual(before + 30_000);
  expect(dispatch?.available_at_ms).toBeLessThanOrEqual(Date.now() + 60_000);
  expect((await recovery.findDueWork()).jobs).toEqual([]);

  await env.DB.prepare("UPDATE outbox SET available_at_ms = 0 WHERE run_id = ?")
    .bind(run.id)
    .run();
  const [job] = (await recovery.findDueWork()).jobs;
  expect(await recovery.recoverStep(job, "sweep")).toBe(true);
  const reads = createD1RunQueries(env.DB);
  expect(
    await reads.listEvents(actor, { runId: run.id, after: 1 }),
  ).toMatchObject({
    events: [
      {
        kind: "step_recovered",
        detail: { reason: "publish_exhausted", generation: 2 },
      },
    ],
  });
});
