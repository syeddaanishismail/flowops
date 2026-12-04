import { env } from "cloudflare:workers";
import { createD1OutboxRepository } from "@flowops/persistence-d1/outbox";
import { createD1RunQueries } from "@flowops/persistence-d1/run-queries";
import { createD1StepRepository } from "@flowops/persistence-d1/steps";
import { beforeAll, expect, it } from "vitest";
import { applyApplicationMigrations } from "./testing/migrations";
import { queuedWorkflow } from "./testing/queued-workflow";

beforeAll(async () => {
  await applyApplicationMigrations(env.DB);
});

it("allows one competing claim and fences a stale token from closing it or scheduling a successor", async () => {
  const { run } = await queuedWorkflow(env.DB);
  const [lease] = await createD1OutboxRepository(env.DB).leaseDue();
  const steps = createD1StepRepository(env.DB);
  const tokens = [crypto.randomUUID(), crypto.randomUUID()];
  const [first, second] = await Promise.all(
    tokens.map((token) => steps.claimStep(lease.job, token)),
  );
  expect([first.kind, second.kind].sort()).toEqual(["busy", "claimed"]);
  const winner = first.kind === "claimed" ? tokens[0] : tokens[1];
  const loser = first.kind === "claimed" ? tokens[1] : tokens[0];
  const effect = {
    kind: "succeeded" as const,
    output: { total: 42 },
    next: {
      stepId: crypto.randomUUID(),
      nodeId: "finish",
      nodeType: "passthrough",
    },
  };
  expect(await steps.settleStep(lease.job, loser, effect)).toBe("stale");
  expect(await steps.claimStep(lease.job, winner)).toMatchObject({
    kind: "claimed",
    step: { nodeId: "start", input: { total: 0 } },
  });
  expect(await steps.settleStep(lease.job, winner, effect)).toBe("settled");
  expect(await steps.settleStep(lease.job, winner, effect)).toBe("stale");
  expect(await steps.claimStep(lease.job, winner)).toEqual({
    kind: "obsolete",
  });
  await expect(
    env.DB.prepare(`
    SELECT (SELECT count(*) FROM step_attempts WHERE run_id = ? AND status = 'succeeded') AS attempts,
      (SELECT count(*) FROM run_events WHERE run_id = ?) AS events,
      (SELECT count(*) FROM outbox WHERE run_id = ? AND superseded_at_ms is null AND published_at_ms is null) AS pending
  `)
      .bind(run.id, run.id, run.id)
      .first(),
  ).resolves.toEqual({ attempts: 1, events: 3, pending: 1 });
});

it("rolls back settlement and its successor when writing the successor dispatch fails", async () => {
  const { actor, run } = await queuedWorkflow(env.DB);
  const steps = createD1StepRepository(env.DB);
  const reads = createD1RunQueries(env.DB);
  const snapshot = await reads.getRun(actor, run.id);
  if (!snapshot) throw new Error("Expected the queued run");
  const job = { stepId: snapshot.steps[0].id, generation: 1 };
  const token = crypto.randomUUID();
  expect(await steps.claimStep(job, token)).toMatchObject({ kind: "claimed" });
  const effect = {
    kind: "succeeded" as const,
    output: { total: 42 },
    next: {
      stepId: crypto.randomUUID(),
      nodeId: "finish",
      nodeType: "passthrough",
    },
  };
  await env.DB.prepare(`
    CREATE TRIGGER reject_successor_dispatch BEFORE INSERT ON outbox
    BEGIN SELECT RAISE(ABORT, 'dispatch insert failed'); END
  `).run();

  try {
    await expect(steps.settleStep(job, token, effect)).rejects.toThrow();
    expect(await reads.getRun(actor, run.id)).toMatchObject({
      status: "running",
      steps: [{ id: job.stepId, status: "running", output: null }],
    });
    expect(await reads.listEvents(actor, { runId: run.id })).toMatchObject({
      events: [
        { seq: 1, kind: "run_accepted" },
        { seq: 2, kind: "step_claimed" },
      ],
    });
    expect(await steps.claimStep(job, token)).toMatchObject({
      kind: "claimed",
    });
  } finally {
    await env.DB.prepare("DROP TRIGGER reject_successor_dispatch").run();
  }
  expect(await steps.settleStep(job, token, effect)).toBe("settled");
  expect(await reads.getRun(actor, run.id)).toMatchObject({
    steps: [
      { status: "succeeded" },
      { id: effect.next.stepId, status: "queued" },
    ],
  });
});

it("fences an expired claim even before the recovery sweep takes ownership", async () => {
  const { actor, run } = await queuedWorkflow(env.DB);
  const steps = createD1StepRepository(env.DB);
  const reads = createD1RunQueries(env.DB);
  const snapshot = await reads.getRun(actor, run.id);
  if (!snapshot) throw new Error("Expected the queued run");
  const job = { stepId: snapshot.steps[0].id, generation: 1 };
  const token = crypto.randomUUID();
  expect(await steps.claimStep(job, token)).toMatchObject({ kind: "claimed" });
  await env.DB.prepare(
    "UPDATE step_runs SET lease_expires_at_ms = 1 WHERE id = ?",
  )
    .bind(job.stepId)
    .run();

  expect(
    await steps.settleStep(job, token, {
      kind: "succeeded",
      output: 42,
      next: null,
    }),
  ).toBe("stale");
  expect(await steps.claimStep({ ...job, generation: 2 }, token)).toEqual({
    kind: "obsolete",
  });
  expect(await reads.getRun(actor, run.id)).toMatchObject({
    status: "running",
    steps: [{ id: job.stepId, output: null }],
  });
  expect(await reads.listEvents(actor, { runId: run.id })).toMatchObject({
    nextCursor: 2,
  });
});
