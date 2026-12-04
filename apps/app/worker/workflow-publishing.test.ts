import { env } from "cloudflare:workers";
import { createWorkflowService } from "@flowops/core/workflows";
import type { WorkspaceActor } from "@flowops/core/workflows";
import { createD1WorkflowRepository } from "@flowops/persistence-d1/workflows";
import { beforeAll, expect, it } from "vitest";
import { applyApplicationMigrations } from "./testing/migrations";

const workflows = createWorkflowService(createD1WorkflowRepository(env.DB));
const graph = {
  schemaVersion: 1,
  nodes: [
    {
      id: "first",
      type: "constant",
      configVersion: 1,
      config: { value: "original" },
    },
  ],
  edges: [],
};

beforeAll(async () => {
  await applyApplicationMigrations(env.DB);
});

async function workspaceFixture() {
  const workspaceId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const now = Date.now();

  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO "user" (id, name, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).bind(userId, "Fixture Owner", `${userId}@example.test`, now, now),
    env.DB.prepare(
      "INSERT INTO workspaces (id, name, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)",
    ).bind(workspaceId, "Fixture Workspace", now, now),
    env.DB.prepare(
      "INSERT INTO memberships (workspace_id, user_id, role, created_at_ms, updated_at_ms) VALUES (?, ?, 'owner', ?, ?)",
    ).bind(workspaceId, userId, now, now),
  ]);

  return { workspaceId, userId };
}

async function draftFixture(actor: WorkspaceActor) {
  const created = await workflows.createDraft(actor, {
    name: "Example workflow",
  });
  expect(created.kind).toBe("created");
  if (created.kind !== "created") throw new Error("Expected a new draft");
  return created.draft.id;
}

async function savedDraftFixture(actor: WorkspaceActor) {
  const workflowId = await draftFixture(actor);
  await expect(
    workflows.saveDraft(actor, { workflowId, expectedRevision: 1, graph }),
  ).resolves.toMatchObject({ kind: "saved", draft: { revision: 2 } });
  return workflowId;
}

it("publishes an immutable snapshot of a saved draft", async () => {
  const actor = await workspaceFixture();
  const workflowId = await savedDraftFixture(actor);

  const published = await workflows.publish(actor, {
    workflowId,
    expectedRevision: 2,
  });
  expect(published).toMatchObject({
    kind: "published",
    version: { number: 1, graph },
  });
  if (published.kind !== "published")
    throw new Error("Expected a published version");

  const nextGraph = {
    ...graph,
    nodes: [
      ...graph.nodes,
      { id: "next", type: "passthrough", configVersion: 1, config: {} },
    ],
    edges: [{ source: "first", target: "next" }],
  };
  await workflows.saveDraft(actor, {
    workflowId,
    expectedRevision: 2,
    graph: nextGraph,
  });
  const next = await workflows.publish(actor, {
    workflowId,
    expectedRevision: 3,
  });
  expect(next).toMatchObject({
    kind: "published",
    version: { number: 2, graph: nextGraph },
  });
  if (next.kind !== "published")
    throw new Error("Expected a second published version");

  await expect(
    workflows.publish(actor, { workflowId, expectedRevision: 2 }),
  ).resolves.toEqual({ kind: "replayed", version: published.version });
  await expect(workflows.getDraft(actor, workflowId)).resolves.toMatchObject({
    revision: 3,
    publishedVersionId: next.version.id,
  });
});

it("rejects stale saves and publications without changing the draft", async () => {
  const actor = await workspaceFixture();
  const workflowId = await savedDraftFixture(actor);

  await expect(
    workflows.saveDraft(actor, { workflowId, expectedRevision: 1, graph }),
  ).resolves.toEqual({ kind: "stale_draft", currentRevision: 2 });
  await expect(
    workflows.publish(actor, { workflowId, expectedRevision: 1 }),
  ).resolves.toEqual({ kind: "stale_draft", currentRevision: 2 });
  await expect(workflows.getDraft(actor, workflowId)).resolves.toMatchObject({
    revision: 2,
    graph,
    publishedVersionId: null,
  });
});

it("rejects cross-workspace and viewer mutations", async () => {
  const actor = await workspaceFixture();
  const outsider = await workspaceFixture();
  const workflowId = await savedDraftFixture(actor);
  const forgedScope = {
    workspaceId: actor.workspaceId,
    userId: outsider.userId,
  };

  await expect(
    workflows.saveDraft(outsider, { workflowId, expectedRevision: 2, graph }),
  ).resolves.toEqual({ kind: "not_found" });
  await expect(
    workflows.publish(forgedScope, { workflowId, expectedRevision: 2 }),
  ).resolves.toEqual({ kind: "not_found" });

  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO memberships (workspace_id, user_id, role, created_at_ms, updated_at_ms) VALUES (?, ?, 'viewer', ?, ?)",
  )
    .bind(actor.workspaceId, outsider.userId, now, now)
    .run();
  await expect(
    workflows.saveDraft(forgedScope, {
      workflowId,
      expectedRevision: 2,
      graph,
    }),
  ).resolves.toEqual({ kind: "not_found" });
  await expect(
    workflows.publish(forgedScope, { workflowId, expectedRevision: 2 }),
  ).resolves.toEqual({ kind: "not_found" });
  await expect(workflows.getDraft(actor, workflowId)).resolves.toMatchObject({
    revision: 2,
    publishedVersionId: null,
  });
});

it("enforces tenant and workflow scope on the published version foreign key", async () => {
  const actor = await workspaceFixture();
  const otherActor = await workspaceFixture();
  const workflowId = await draftFixture(actor);
  const otherWorkflowId = await savedDraftFixture(otherActor);
  const publication = await workflows.publish(otherActor, {
    workflowId: otherWorkflowId,
    expectedRevision: 2,
  });
  if (publication.kind !== "published")
    throw new Error("Expected a published version");

  await expect(
    env.DB.prepare("UPDATE workflows SET published_version_id = ? WHERE id = ?")
      .bind(publication.version.id, workflowId)
      .run(),
  ).rejects.toThrow(/foreign key/i);
  await expect(workflows.getDraft(actor, workflowId)).resolves.toMatchObject({
    publishedVersionId: null,
  });
});

it("resolves concurrent publications of one revision to one version and audit event", async () => {
  const actor = await workspaceFixture();
  const workflowId = await savedDraftFixture(actor);
  const results = await Promise.all([
    workflows.publish(actor, { workflowId, expectedRevision: 2 }),
    workflows.publish(actor, { workflowId, expectedRevision: 2 }),
  ]);

  const published = results.find((result) => result.kind === "published");
  expect(published).toBeDefined();
  expect(results).toContainEqual({
    kind: "replayed",
    version: published?.version,
  });
  await expect(
    env.DB.prepare(
      "SELECT count(*) AS total FROM audit_events WHERE resource_id = ? AND action = 'workflow.published'",
    )
      .bind(workflowId)
      .first(),
  ).resolves.toEqual({ total: 1 });
});

it("rolls back the version and its pointer when the publication audit insert fails", async () => {
  const actor = await workspaceFixture();
  const workflowId = await savedDraftFixture(actor);
  await env.DB.prepare(`CREATE TRIGGER fail_publication_audit BEFORE INSERT ON audit_events
    WHEN NEW.action = 'workflow.published' BEGIN SELECT RAISE(ABORT, 'publication audit failed'); END`).run();

  try {
    await expect(
      workflows.publish(actor, { workflowId, expectedRevision: 2 }),
    ).rejects.toThrow();
    await expect(workflows.getDraft(actor, workflowId)).resolves.toMatchObject({
      publishedVersionId: null,
    });
    await expect(
      env.DB.prepare(
        "SELECT count(*) AS total FROM audit_events WHERE resource_id = ? AND action = 'workflow.published'",
      )
        .bind(workflowId)
        .first(),
    ).resolves.toEqual({ total: 0 });
  } finally {
    await env.DB.prepare("DROP TRIGGER fail_publication_audit").run();
  }

  await expect(
    workflows.publish(actor, { workflowId, expectedRevision: 2 }),
  ).resolves.toMatchObject({ kind: "published", version: { number: 1 } });
});

it("allows an incomplete graph to be saved but refuses to publish it", async () => {
  const actor = await workspaceFixture();
  const workflowId = await draftFixture(actor);
  const invalid = { ...graph, edges: [{ source: "first", target: "first" }] };

  await expect(
    workflows.saveDraft(actor, {
      workflowId,
      expectedRevision: 1,
      graph: invalid,
    }),
  ).resolves.toMatchObject({ kind: "saved", draft: { revision: 2 } });
  await expect(
    workflows.publish(actor, { workflowId, expectedRevision: 2 }),
  ).resolves.toMatchObject({ kind: "invalid_graph" });
  await expect(workflows.getDraft(actor, workflowId)).resolves.toMatchObject({
    publishedVersionId: null,
  });
});
