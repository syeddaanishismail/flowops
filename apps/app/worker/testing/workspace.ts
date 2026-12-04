export async function workspaceFixture(database: D1Database) {
  const workspaceId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const now = Date.now();

  await database.batch([
    database
      .prepare(
        'INSERT INTO "user" (id, name, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      )
      .bind(userId, "Fixture Owner", `${userId}@example.test`, now, now),
    database
      .prepare(
        "INSERT INTO workspaces (id, name, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)",
      )
      .bind(workspaceId, "Fixture Workspace", now, now),
    database
      .prepare(
        "INSERT INTO memberships (workspace_id, user_id, role, created_at_ms, updated_at_ms) VALUES (?, ?, 'owner', ?, ?)",
      )
      .bind(workspaceId, userId, now, now),
  ]);

  return { workspaceId, userId };
}
