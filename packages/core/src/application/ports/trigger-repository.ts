import type { JsonValue } from "../../domain/workflow-graph";
import type { WorkspaceActor } from "../workspace-actor";

export interface WebhookSetting {
  id: string;
  revision: number;
  revokedAt: number | null;
}

export interface ScheduleSetting {
  id: string;
  revision: number;
  expression: string;
  enabled: boolean;
  nextDueAt: number | null;
  input: JsonValue;
}

export interface TriggerSettings {
  webhook: WebhookSetting | null;
  schedule: ScheduleSetting | null;
}

export interface WebhookCredential {
  workspaceId: string;
  workflowId: string;
  revision: number;
  secretEnvelope: string;
  secretKeyVersion: number;
}

export interface DueSchedule {
  id: string;
  workspaceId: string;
  workflowId: string;
  revision: number;
  expression: string;
  dueAt: number;
  input: JsonValue;
}

export type TriggerChange =
  | { kind: "issue_webhook"; expectedRevision: number; secretEnvelope: string }
  | { kind: "revoke_webhook"; expectedRevision: number }
  | {
      kind: "save_schedule";
      expectedRevision: number;
      expression: string;
      nextDueAt: number | null;
      inputJson: string;
    };

export interface TriggerRepository {
  getSettings(
    actor: WorkspaceActor,
    workflowId: string,
  ): Promise<TriggerSettings | null>;
  changeSettings(
    actor: WorkspaceActor,
    workflowId: string,
    change: TriggerChange,
  ): Promise<
    | { kind: "saved"; settings: TriggerSettings }
    | { kind: "not_found" | "stale" }
  >;
  getWebhookCredential(endpointId: string): Promise<WebhookCredential | null>;
  listDueSchedules(now: number): Promise<DueSchedule[]>;
}
