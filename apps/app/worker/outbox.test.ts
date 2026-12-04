import { env } from "cloudflare:workers";
import { createDispatcher, type StepJob } from "@flowops/core/dispatch";
import { createD1OutboxRepository } from "@flowops/persistence-d1/outbox";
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
