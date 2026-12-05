import { runAdmissionPolicy } from "@flowops/core/runs";
import { eq, type SQL, sql } from "drizzle-orm";
import { activeStatus, runs } from "./schema/runs";

export function hasActiveRunCapacity(workspaceId: string | SQL<string>) {
  const workspace = eq(runs.workspaceId, workspaceId);
  const active = activeStatus(runs.status);
  return sql`
    (select count(*) from ${runs} where ${active} and ${workspace}) < ${runAdmissionPolicy.maxActivePerWorkspace}
    and (select count(*) from ${runs} where ${active}) < ${runAdmissionPolicy.maxActiveAcrossDemo}
  `;
}

const utcDayStart = sql`unixepoch('now', 'start of day') * 1000`;
const utcDayEnd = sql`unixepoch('now', 'start of day', '+1 day') * 1000`;

export function hasRunCapacity(workspaceId: string | SQL<string>) {
  const workspace = eq(runs.workspaceId, workspaceId);
  const admittedToday = sql`${runs.acceptedAt} >= ${utcDayStart} and ${runs.acceptedAt} < ${utcDayEnd}`;
  return sql`
    (select count(*) from ${runs} where ${admittedToday} and ${workspace}) < ${runAdmissionPolicy.maxDailyPerWorkspace}
    and (select count(*) from ${runs} where ${admittedToday}) < ${runAdmissionPolicy.maxDailyAcrossDemo}
    and ${hasActiveRunCapacity(workspaceId)}
  `;
}
