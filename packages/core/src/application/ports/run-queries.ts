import type { InvoiceView } from "../../domain/invoice";
import type { JsonValue } from "../../domain/workflow-graph";
import type { ApprovalView } from "../approvals";
import type { ExecutionStatus } from "../execution";
import type { WorkspaceActor } from "../workspace-actor";
import type { RunAdmission } from "./run-repository";

export interface RunStepView {
  id: string;
  nodeId: string;
  nodeType: string;
  status: ExecutionStatus;
  output: JsonValue | null;
  failureCode: string | null;
  finishedAt: number | null;
}

export interface RunDetails extends RunAdmission {
  workflowId: string;
  status: ExecutionStatus;
  firstStartedAt: number | null;
  finishedAt: number | null;
  retryEligible: boolean;
  steps: RunStepView[];
  invoices: InvoiceView[];
  approvals: ApprovalView[];
}

export interface RunSummary {
  id: string;
  workflowId: string;
  workflowName: string;
  versionNumber: number;
  triggerKind: "manual" | "api" | "webhook" | "schedule";
  status: ExecutionStatus;
  acceptedAt: number;
}

export type RunHistoryCursor = Pick<RunSummary, "acceptedAt" | "id">;

export interface RunHistoryPage {
  runs: RunSummary[];
  nextCursor: RunHistoryCursor | null;
}

export interface RunEvent {
  seq: number;
  kind: string;
  stepRunId: string | null;
  detail: JsonValue;
  occurredAt: number;
}

export interface RunEventPage {
  events: RunEvent[];
  nextCursor: number;
  hasMore: boolean;
}

export interface RunQueries {
  listRuns(
    actor: WorkspaceActor,
    query: { before?: RunHistoryCursor; limit: number },
  ): Promise<RunHistoryPage | null>;
  getRun(actor: WorkspaceActor, runId: string): Promise<RunDetails | null>;
  /** Supply the last sequence received to read newly appended events. */
  listEvents(
    actor: WorkspaceActor,
    query: { runId: string; after?: number; limit?: number },
  ): Promise<RunEventPage | null>;
}
