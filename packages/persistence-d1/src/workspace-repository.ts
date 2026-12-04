import type { WorkspaceRepository } from "@flowops/core/workspaces";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { nowMs } from "./clock";
import { auditEvents, memberships, users, workspaces } from "./schema";

export function createD1WorkspaceRepository(
  binding: Parameters<typeof drizzle>[0],
): WorkspaceRepository {
  const db = drizzle(binding);

  function selectMemberships(userId: string, workspaceId?: string) {
    return db
      .select({
        id: workspaces.id,
        name: workspaces.name,
        role: memberships.role,
      })
      .from(memberships)
      .innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId))
      .where(
        and(
          eq(memberships.userId, userId),
          workspaceId ? eq(workspaces.id, workspaceId) : undefined,
        ),
      )
      .orderBy(memberships.createdAt, workspaces.id);
  }

  return {
    async list(userId) {
      return await selectMemberships(userId);
    },
    async get(userId, workspaceId) {
      const [workspace] = await selectMemberships(userId, workspaceId).limit(1);
      return workspace ?? null;
    },
    async createFirst(userId, { id, name }) {
      const token = crypto.randomUUID();
      const createdHere = and(
        eq(workspaces.id, id),
        eq(workspaces.writeToken, token),
      );
      const [, , , , [workspace]] = await db.batch([
        db.insert(workspaces).select(
          db
            .select({
              id: sql`${id}`.as("id"),
              name: sql`${name}`.as("name"),
              createdAt: nowMs.as("createdAt"),
              updatedAt: nowMs.as("updatedAt"),
              writeToken: sql`${token}`.as("writeToken"),
            })
            .from(users)
            .where(
              and(
                eq(users.id, userId),
                sql`not exists (select 1 from ${memberships} where ${eq(memberships.userId, userId)})`,
              ),
            ),
        ),
        db.insert(memberships).select(
          db
            .select({
              workspaceId: workspaces.id,
              userId: sql`${userId}`.as("userId"),
              role: sql`'owner'`.as("role"),
              createdAt: workspaces.createdAt,
              updatedAt: workspaces.updatedAt,
            })
            .from(workspaces)
            .where(createdHere),
        ),
        db.insert(auditEvents).select(
          db
            .select({
              id: sql`${crypto.randomUUID()}`.as("id"),
              workspaceId: workspaces.id,
              actorKind: sql`'user'`.as("actorKind"),
              actorId: sql`${userId}`.as("actorId"),
              action: sql`'workspace.created'`.as("action"),
              resourceKind: sql`'workspace'`.as("resourceKind"),
              resourceId: workspaces.id,
              operationId: workspaces.id,
              detail: sql`'{}'`.as("detail"),
              occurredAt: workspaces.createdAt,
            })
            .from(workspaces)
            .where(createdHere),
        ),
        db.update(workspaces).set({ writeToken: null }).where(createdHere),
        selectMemberships(userId).limit(1),
      ]);
      if (!workspace) return { kind: "identity_missing" };
      return { kind: workspace.id === id ? "created" : "existing", workspace };
    },
  };
}
