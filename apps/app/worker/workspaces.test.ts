import { env } from "cloudflare:workers";
import { createWorkspaceService } from "@flowops/core/workspaces";
import { createD1WorkspaceRepository } from "@flowops/persistence-d1/workspaces";
import { beforeAll, expect, it } from "vitest";
import { applyApplicationMigrations } from "./testing/migrations";

beforeAll(() => applyApplicationMigrations(env.DB));

it("creates one workspace and owner membership under competing onboarding requests", async () => {
  const userId = crypto.randomUUID();
  const now = Date.now();
  await env.DB.prepare(
    'INSERT INTO "user" (id, name, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
  )
    .bind(userId, "Workspace owner", `${userId}@example.test`, now, now)
    .run();
  const workspaces = createWorkspaceService(
    createD1WorkspaceRepository(env.DB),
  );

  const results = await Promise.all([
    workspaces.createFirst(userId, "  First workspace  "),
    workspaces.createFirst(userId, "  First workspace  "),
  ]);
  expect(results.map((result) => result.kind).sort()).toEqual([
    "created",
    "existing",
  ]);
  const created = results.find((result) => result.kind === "created");
  if (!created) throw new Error("Expected one new workspace");
  expect(results).toContainEqual({
    kind: "existing",
    workspace: created.workspace,
  });
  expect(await workspaces.list(userId)).toEqual([
    {
      id: created.workspace.id,
      name: "First workspace",
      role: "owner",
    },
  ]);
  expect(
    await workspaces.get(crypto.randomUUID(), created.workspace.id),
  ).toBeNull();
});

it("rolls back workspace creation when the owner membership insert fails", async () => {
  const userId = crypto.randomUUID();
  await env.DB.prepare(
    'INSERT INTO "user" (id, name, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
  )
    .bind(
      userId,
      "Workspace owner",
      `${userId}@example.test`,
      Date.now(),
      Date.now(),
    )
    .run();
  const workspaces = createWorkspaceService(
    createD1WorkspaceRepository(env.DB),
  );
  await env.DB.prepare(`
    CREATE TRIGGER reject_workspace_owner BEFORE INSERT ON memberships
    BEGIN SELECT RAISE(ABORT, 'owner membership failed'); END
  `).run();
  try {
    await expect(
      workspaces.createFirst(userId, "Failed workspace"),
    ).rejects.toThrow();
    await expect(workspaces.list(userId)).resolves.toEqual([]);
    await expect(
      env.DB.prepare("SELECT count(*) AS total FROM workspaces WHERE name = ?")
        .bind("Failed workspace")
        .first(),
    ).resolves.toEqual({ total: 0 });
  } finally {
    await env.DB.prepare("DROP TRIGGER reject_workspace_owner").run();
  }
  await expect(
    workspaces.createFirst(userId, "Failed workspace"),
  ).resolves.toMatchObject({ kind: "created" });
});
