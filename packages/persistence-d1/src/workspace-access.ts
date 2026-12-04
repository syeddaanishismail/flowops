import type { WorkspaceActor } from "@flowops/core/workflows";
import { sql } from "drizzle-orm";

function membership(actor: WorkspaceActor, requiresEditor: boolean) {
  const role = requiresEditor ? sql`and role in ('owner', 'editor')` : sql``;
  return sql`exists (
    select 1 from memberships
    where workspace_id = ${actor.workspaceId} and user_id = ${actor.userId}
    ${role}
  )`;
}

export function canEditWorkspace(actor: WorkspaceActor) {
  return membership(actor, true);
}

export function canReadWorkspace(actor: WorkspaceActor) {
  return membership(actor, false);
}
