import { runAdmissionPolicy } from "@flowops/core/runs";
import { eq, sql } from "drizzle-orm";
import { activeStatus, runs } from "./schema/runs";

export function hasActiveRunCapacity(workspaceId: string) {
  const workspace = eq(runs.workspaceId, workspaceId);
  const active = activeStatus(runs.status);
  return sql`
    (select count(*) from ${runs} where ${active} and ${workspace}) < ${runAdmissionPolicy.maxActivePerWorkspace}
    and (select count(*) from ${runs} where ${active}) < ${runAdmissionPolicy.maxActiveAcrossDemo}
  `;
}
