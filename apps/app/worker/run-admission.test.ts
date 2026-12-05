import { env } from "cloudflare:workers";
import { createRunService } from "@flowops/core/runs";
import {
  createWorkflowService,
  type WorkspaceActor,
} from "@flowops/core/workflows";
import { createD1RunRepository } from "@flowops/persistence-d1/runs";
import { createD1WorkflowRepository } from "@flowops/persistence-d1/workflows";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { applyApplicationMigrations } from "./testing/migrations";
import { workspaceFixture } from "./testing/workspace";

const workflows = createWorkflowService(createD1WorkflowRepository(env.DB));
const repository = createD1RunRepository(env.DB);
const runs = createRunService(repository);
const graph = {
  schemaVersion: 1,
  nodes: [
    { id: "second", type: "passthrough", configVersion: 1, config: {} },
    {
      id: "first",
      type: "constant",
      configVersion: 1,
      config: { value: "v1" },
    },
  ],
  edges: [{ source: "first", target: "second" }],
};

beforeAll(async () => {
  await applyApplicationMigrations(env.DB);
});

beforeEach(async () => {
  // Make the demo-wide quota independent of tests that previously admitted runs.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM outbox"),
    env.DB.prepare("DELETE FROM run_events"),
    env.DB.prepare("DELETE FROM step_runs"),
    env.DB.prepare("DELETE FROM trigger_receipts"),
    env.DB.prepare("DELETE FROM runs"),
  ]);
});

async function publishedFixture(actor: WorkspaceActor) {
  const created = await workflows.createDraft(actor, { name: "Run fixture" });
  if (created.kind !== "created") throw new Error("Expected a draft");
  const workflowId = created.draft.id;
  const saved = await workflows.saveDraft(actor, {
    workflowId,
    expectedRevision: 1,
    graph,
  });
  if (saved.kind !== "saved") throw new Error("Expected a saved draft");
  const published = await workflows.publish(actor, {
    workflowId,
    expectedRevision: 2,
  });
  if (published.kind !== "published")
    throw new Error("Expected a published version");
  return { workflowId, versionId: published.version.id };
}

async function admissionCounts() {
  return env.DB.prepare(`
    SELECT (SELECT count(*) FROM runs) AS runs,
      (SELECT count(*) FROM trigger_receipts) AS receipts,
      (SELECT count(*) FROM step_runs) AS steps,
      (SELECT count(*) FROM run_events) AS events,
      (SELECT count(*) FROM outbox) AS dispatches
  `).first();
}

async function finishQueuedRuns() {
  await env.DB.prepare(`
    UPDATE runs SET status = 'failed', finished_at_ms = accepted_at_ms
    WHERE status = 'queued'
  `).run();
}

it("pins a published version and commits its first step, receipt, event, and dispatch", async () => {
  const actor = await workspaceFixture(env.DB);
  const { workflowId, versionId } = await publishedFixture(actor);
  const result = await runs.startRun(actor, {
    workflowId,
    idempotencyKey: "manual-1",
    input: { sample: "invoice text" },
  });
  if (result.kind !== "accepted")
    throw new Error(`Expected admission, got ${result.kind}`);
  const { run } = result;
  expect(run.workflowVersionId).toBe(versionId);
  expect(run.expiresAt - run.acceptedAt).toBe(86_400_000);
  expect(Math.abs(run.acceptedAt - Date.now())).toBeLessThan(5_000);
  // The future dispatcher and timeline reader consume these durable records.
  const persisted = await env.DB.prepare(`
    SELECT runs.status, runs.input_json AS input, runs.next_event_seq AS next_seq,
      trigger_receipts.trigger_namespace AS namespace,
      step_runs.node_id AS step, step_runs.node_type AS node_type,
      run_events.kind AS event, run_events.seq, outbox.generation, outbox.available_at_ms AS available_at
    FROM runs
    JOIN trigger_receipts ON trigger_receipts.workspace_id = runs.workspace_id AND trigger_receipts.run_id = runs.id
    JOIN step_runs ON step_runs.workspace_id = runs.workspace_id AND step_runs.run_id = runs.id
    JOIN run_events ON run_events.workspace_id = runs.workspace_id AND run_events.run_id = runs.id
      AND run_events.step_run_id = step_runs.id
    JOIN outbox ON outbox.workspace_id = runs.workspace_id AND outbox.run_id = runs.id
      AND outbox.step_run_id = step_runs.id
    WHERE runs.id = ? AND runs.workspace_id = ?
  `)
    .bind(run.id, actor.workspaceId)
    .all();
  expect(persisted.results).toEqual([
    {
      status: "queued",
      input: '{"sample":"invoice text"}',
      next_seq: 2,
      namespace: `manual:${actor.userId}`,
      step: "first",
      node_type: "constant",
      event: "run_accepted",
      seq: 1,
      generation: 1,
      available_at: run.acceptedAt,
    },
  ]);
});

it("replays concurrent submissions with the same canonical input as one run", async () => {
  const actor = await workspaceFixture(env.DB);
  const { workflowId } = await publishedFixture(actor);
  const command = { workflowId, idempotencyKey: "same-delivery" };
  const results = await Promise.all([
    runs.startRun(actor, {
      ...command,
      input: { tags: ["a", "b"], payload: { y: 2, x: 1 } },
    }),
    runs.startRun(actor, {
      ...command,
      input: { payload: { x: 1, y: 2 }, tags: ["a", "b"] },
    }),
  ]);
  const accepted = results.find((result) => result.kind === "accepted");
  if (!accepted) throw new Error("Expected one admission");
  expect(results).toContainEqual({ kind: "replayed", run: accepted.run });
  await expect(
    runs.startRun(actor, {
      ...command,
      input: { payload: { x: 1, y: 2 }, tags: ["b", "a"] },
    }),
  ).resolves.toEqual({ kind: "idempotency_conflict" });
  expect(await admissionCounts()).toEqual({
    runs: 1,
    receipts: 1,
    steps: 1,
    events: 1,
    dispatches: 1,
  });
});

it("accepts one of two concurrent submissions with conflicting input", async () => {
  const actor = await workspaceFixture(env.DB);
  const { workflowId } = await publishedFixture(actor);
  const command = { workflowId, idempotencyKey: "contention" };
  const results = await Promise.all([
    runs.startRun(actor, {
      ...command,
      input: JSON.parse('{"__proto__":null}'),
    }),
    runs.startRun(actor, { ...command, input: {} }),
  ]);
  expect(results.map((result) => result.kind).sort()).toEqual([
    "accepted",
    "idempotency_conflict",
  ]);
  expect(await admissionCounts()).toEqual({
    runs: 1,
    receipts: 1,
    steps: 1,
    events: 1,
    dispatches: 1,
  });
});

it("scopes a manual idempotency key to the actor and workflow", async () => {
  const owner = await workspaceFixture(env.DB);
  const editorIdentity = await workspaceFixture(env.DB);
  const editor = {
    workspaceId: owner.workspaceId,
    userId: editorIdentity.userId,
  };
  const now = Date.now();
  await env.DB.prepare(`
    INSERT INTO memberships (workspace_id, user_id, role, created_at_ms, updated_at_ms)
    VALUES (?, ?, 'editor', ?, ?)
  `)
    .bind(editor.workspaceId, editor.userId, now, now)
    .run();
  const { workflowId } = await publishedFixture(owner);
  const other = await publishedFixture(owner);
  const command = { workflowId, idempotencyKey: "shared", input: null };

  const first = await runs.startRun(owner, command);
  const second = await runs.startRun(editor, command);
  if (first.kind !== "accepted" || second.kind !== "accepted")
    throw new Error("Expected two actor-scoped runs");
  expect(first.run.id).not.toBe(second.run.id);
  await finishQueuedRuns();

  const third = await runs.startRun(owner, {
    ...command,
    workflowId: other.workflowId,
  });
  if (third.kind !== "accepted")
    throw new Error("Expected a workflow-scoped run");
  expect(third.run.id).not.toBe(first.run.id);
});

it("rejects a stale version selection and replays an earlier admission after publication", async () => {
  const actor = await workspaceFixture(env.DB);
  const { workflowId, versionId } = await publishedFixture(actor);
  const original = { workflowId, input: null, idempotencyKey: "original" };
  const first = await runs.startRun(actor, original);
  expect(first).toMatchObject({
    kind: "accepted",
    run: { workflowVersionId: versionId },
  });
  if (!("run" in first)) throw new Error("Expected the original run");

  await workflows.saveDraft(actor, {
    workflowId,
    expectedRevision: 2,
    graph: {
      ...graph,
      edges: [{ source: "second", target: "first" }],
    },
  });
  const afterPublish = createRunService({
    ...repository,
    async acceptRun(trigger, command) {
      const publication = await workflows.publish(actor, {
        workflowId,
        expectedRevision: 3,
      });
      expect(publication.kind).toBe("published");
      return repository.acceptRun(trigger, command);
    },
  });
  const next = { ...original, idempotencyKey: "new-run" };
  await expect(afterPublish.startRun(actor, next)).resolves.toEqual({
    kind: "version_conflict",
  });
  expect(await admissionCounts()).toEqual({
    runs: 1,
    receipts: 1,
    steps: 1,
    events: 1,
    dispatches: 1,
  });
  await expect(runs.startRun(actor, original)).resolves.toEqual({
    kind: "replayed",
    run: first.run,
  });

  const second = await runs.startRun(actor, next);
  if (second.kind !== "accepted") throw new Error("Expected the newer run");
  expect(second.run.workflowVersionId).not.toBe(versionId);
  await expect(
    env.DB.prepare("SELECT node_id FROM step_runs WHERE run_id = ?")
      .bind(second.run.id)
      .first(),
  ).resolves.toEqual({ node_id: "second" });
});

it("requires current editor privileges and a published, unarchived workflow for new admissions", async () => {
  const actor = await workspaceFixture(env.DB);
  const outsider = await workspaceFixture(env.DB);
  const { workflowId } = await publishedFixture(actor);
  const command = { workflowId, idempotencyKey: "original", input: null };
  const forgedScope = {
    workspaceId: actor.workspaceId,
    userId: outsider.userId,
  };
  await expect(runs.startRun(outsider, command)).resolves.toEqual({
    kind: "not_found",
  });
  await expect(runs.startRun(forgedScope, command)).resolves.toEqual({
    kind: "not_found",
  });

  const draft = await workflows.createDraft(actor, { name: "Unpublished" });
  if (draft.kind !== "created") throw new Error("Expected a draft");
  await expect(
    runs.startRun(actor, { ...command, workflowId: draft.draft.id }),
  ).resolves.toEqual({ kind: "not_published" });
  expect(await admissionCounts()).toEqual({
    runs: 0,
    receipts: 0,
    steps: 0,
    events: 0,
    dispatches: 0,
  });

  await env.DB.prepare(
    "UPDATE memberships SET role = 'editor' WHERE workspace_id = ? AND user_id = ?",
  )
    .bind(actor.workspaceId, actor.userId)
    .run();
  const accepted = await runs.startRun(actor, command);
  if (accepted.kind !== "accepted")
    throw new Error("Expected an editor to admit a run");
  await env.DB.prepare("UPDATE workflows SET archived_at_ms = ? WHERE id = ?")
    .bind(Date.now(), workflowId)
    .run();
  await expect(
    runs.startRun(actor, { ...command, idempotencyKey: "new" }),
  ).resolves.toEqual({ kind: "workflow_archived" });
  await expect(runs.startRun(actor, command)).resolves.toEqual({
    kind: "replayed",
    run: accepted.run,
  });

  await env.DB.prepare(
    "UPDATE memberships SET role = 'viewer' WHERE workspace_id = ? AND user_id = ?",
  )
    .bind(actor.workspaceId, actor.userId)
    .run();
  await expect(runs.startRun(actor, command)).resolves.toEqual({
    kind: "not_found",
  });
  expect(await admissionCounts()).toEqual({
    runs: 1,
    receipts: 1,
    steps: 1,
    events: 1,
    dispatches: 1,
  });
});

it("serializes active-run caps at workspace and demo scope and still replays at capacity", async () => {
  const actors = await Promise.all(
    Array.from({ length: 4 }, () => workspaceFixture(env.DB)),
  );
  const [first, second, third, fourth] = await Promise.all(
    actors.map(async (actor) => {
      const { workflowId } = await publishedFixture(actor);
      return (idempotencyKey: string) =>
        runs.startRun(actor, { workflowId, idempotencyKey, input: null });
    }),
  );
  const keys = ["first", "second", "third"];
  const workspaceResults = await Promise.all(keys.map(first));
  expect(workspaceResults.map((result) => result.kind).sort()).toEqual([
    "accepted",
    "accepted",
    "quota_exceeded",
  ]);

  const demoResults = await Promise.all([
    second("one"),
    second("two"),
    third("three"),
    fourth("four"),
  ]);
  expect(demoResults.map((result) => result.kind).sort()).toEqual([
    "accepted",
    "accepted",
    "accepted",
    "quota_exceeded",
  ]);
  const admittedIndex = workspaceResults.findIndex(
    (result) => result.kind === "accepted",
  );
  const admitted = workspaceResults[admittedIndex];
  if (admitted.kind !== "accepted")
    throw new Error("Expected a run at capacity");
  await expect(first(keys[admittedIndex])).resolves.toEqual({
    kind: "replayed",
    run: admitted.run,
  });
  expect(await admissionCounts()).toEqual({
    runs: 5,
    receipts: 5,
    steps: 5,
    events: 5,
    dispatches: 5,
  });
});

it("counts terminal runs toward both UTC daily quotas and excludes the prior UTC day", async () => {
  const [first, second, third] = await Promise.all(
    Array.from({ length: 3 }, async () => {
      const actor = await workspaceFixture(env.DB);
      const { workflowId } = await publishedFixture(actor);
      return (idempotencyKey: string) =>
        runs.startRun(actor, { workflowId, idempotencyKey, input: null });
    }),
  );

  await expect(first("prior-day")).resolves.toMatchObject({ kind: "accepted" });
  await env.DB.prepare(`
    UPDATE runs SET status = 'failed', accepted_at_ms = unixepoch('now', 'start of day', '-1 day') * 1000,
      expires_at_ms = unixepoch('now', 'start of day') * 1000,
      finished_at_ms = unixepoch('now', 'start of day', '-1 day') * 1000
  `).run();
  for (const startRun of [first, second]) {
    for (let index = 0; index < 4; index++) {
      await expect(startRun(`today-${index}`)).resolves.toMatchObject({
        kind: "accepted",
      });
      await finishQueuedRuns();
    }
  }
  const workspaceRace = await Promise.all([first("fifth-a"), first("fifth-b")]);
  expect(workspaceRace.map((result) => result.kind).sort()).toEqual([
    "accepted",
    "quota_exceeded",
  ]);
  await finishQueuedRuns();

  const demoRace = await Promise.all([second("tenth-a"), third("tenth-b")]);
  expect(demoRace.map((result) => result.kind).sort()).toEqual([
    "accepted",
    "quota_exceeded",
  ]);
  await finishQueuedRuns();
  await expect(third("denied")).resolves.toEqual({ kind: "quota_exceeded" });
  expect(await admissionCounts()).toEqual({
    runs: 11,
    receipts: 11,
    steps: 11,
    events: 11,
    dispatches: 11,
  });
});

it("rolls back every admission record when the outbox insert fails", async () => {
  const actor = await workspaceFixture(env.DB);
  const { workflowId } = await publishedFixture(actor);
  const command = {
    workflowId,
    idempotencyKey: "retry-after-rollback",
    input: null,
  };
  await env.DB.prepare(`
    CREATE TRIGGER fail_first_dispatch BEFORE INSERT ON outbox
    BEGIN SELECT RAISE(ABORT, 'dispatch insert failed'); END
  `).run();

  try {
    await expect(runs.startRun(actor, command)).rejects.toThrow();
    expect(await admissionCounts()).toEqual({
      runs: 0,
      receipts: 0,
      steps: 0,
      events: 0,
      dispatches: 0,
    });
  } finally {
    await env.DB.prepare("DROP TRIGGER fail_first_dispatch").run();
  }
  await expect(runs.startRun(actor, command)).resolves.toMatchObject({
    kind: "accepted",
  });
});

it("enforces receipt uniqueness, version scope, and one active step in the database", async () => {
  const actor = await workspaceFixture(env.DB);
  const { workflowId } = await publishedFixture(actor);
  const other = await publishedFixture(await workspaceFixture(env.DB));
  const command = { workflowId, input: null };
  const first = await runs.startRun(actor, {
    ...command,
    idempotencyKey: "first",
  });
  const second = await runs.startRun(actor, {
    ...command,
    idempotencyKey: "second",
  });
  if (first.kind !== "accepted" || second.kind !== "accepted")
    throw new Error("Expected two run fixtures");

  await expect(
    env.DB.prepare(
      "UPDATE trigger_receipts SET trigger_key = 'first' WHERE run_id = ?",
    )
      .bind(second.run.id)
      .run(),
  ).rejects.toThrow(/unique constraint/i);
  await expect(
    env.DB.prepare("UPDATE runs SET workflow_version_id = ? WHERE id = ?")
      .bind(other.versionId, first.run.id)
      .run(),
  ).rejects.toThrow(/foreign key/i);
  await expect(
    env.DB.prepare(`
    INSERT INTO step_runs (id, workspace_id, run_id, node_id, node_type, ready_at_ms, created_at_ms, updated_at_ms)
    SELECT ?, workspace_id, run_id, 'second', 'passthrough', ready_at_ms, created_at_ms, updated_at_ms
    FROM step_runs WHERE run_id = ?
  `)
      .bind(crypto.randomUUID(), first.run.id)
      .run(),
  ).rejects.toThrow(/unique constraint/i);
});

it("rejects invalid JSON, oversized UTF-8 payloads, and blank idempotency keys", async () => {
  const actor = await workspaceFixture(env.DB);
  const { workflowId } = await publishedFixture(actor);
  const command = { workflowId, idempotencyKey: "validation" };
  await expect(
    runs.startRun(actor, { ...command, input: { value: undefined } }),
  ).resolves.toEqual({ kind: "invalid_input" });
  await expect(
    runs.startRun(actor, { ...command, input: "€".repeat(11_000) }),
  ).resolves.toEqual({ kind: "invalid_input" });
  await expect(
    runs.startRun(actor, { ...command, idempotencyKey: " ", input: null }),
  ).resolves.toEqual({ kind: "invalid_idempotency_key" });
  expect(await admissionCounts()).toEqual({
    runs: 0,
    receipts: 0,
    steps: 0,
    events: 0,
    dispatches: 0,
  });
});
