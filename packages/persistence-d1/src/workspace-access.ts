import type { WorkspaceActor } from "@flowops/core/workflows";
import { sql } from "drizzle-orm";

export function canEditWorkspace(actor: WorkspaceActor) {
  return sql`exists (
    select 1 from memberships
    where workspace_id = ${actor.workspaceId} and user_id = ${actor.userId}
      and role in ('owner', 'editor')
  )`;
}
