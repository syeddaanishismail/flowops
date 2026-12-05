import type { WorkspaceActor } from "@flowops/core/workflows";
import { sql } from "drizzle-orm";

function membership(actor: WorkspaceActor, role = sql``) {
  return sql`exists (
    select 1 from memberships
    where workspace_id = ${actor.workspaceId} and user_id = ${actor.userId}
    ${role}
  )`;
}

export function canEditWorkspace(actor: WorkspaceActor) {
  return membership(actor, sql`and role in ('owner', 'editor')`);
}

export function canReadWorkspace(actor: WorkspaceActor) {
  return membership(actor);
}

export function canOwnWorkspace(actor: WorkspaceActor) {
  return membership(actor, sql`and role = 'owner'`);
}
