import type { WorkflowGraph } from "../../domain/workflow-graph";
import type { WorkspaceActor } from "../workspace-actor";

export interface WorkflowSummary {
  id: string;
  name: string;
  publishedVersionId: string | null;
}

export interface WorkflowDraft extends WorkflowSummary {
  graph: WorkflowGraph;
  revision: number;
}

export interface WorkflowVersion {
  id: string;
  workflowId: string;
  number: number;
  sourceRevision: number;
  graph: WorkflowGraph;
  publishedAt: number;
}

export interface DraftRevision {
  workflowId: string;
  expectedRevision: number;
}

type NotFound = { kind: "not_found" };
type StaleDraft = { kind: "stale_draft"; currentRevision: number };
type StoragePaused = { kind: "storage_paused" };

export type CreateDraftResult =
  | { kind: "created"; draft: WorkflowDraft }
  | { kind: "workflow_limit" }
  | StoragePaused
  | NotFound;
export type SaveDraftResult =
  | { kind: "saved"; draft: WorkflowDraft }
  | StaleDraft
  | StoragePaused
  | NotFound;
export type PublishResult =
  | { kind: "published"; version: WorkflowVersion }
  | { kind: "replayed"; version: WorkflowVersion }
  | { kind: "version_limit" }
  | StaleDraft
  | StoragePaused
  | NotFound;

export interface WorkflowRepository {
  list(actor: WorkspaceActor): Promise<WorkflowSummary[] | null>;
  getPublished(
    actor: WorkspaceActor,
    workflowId: string,
  ): Promise<WorkflowVersion | null>;
  getDraft(
    actor: WorkspaceActor,
    workflowId: string,
  ): Promise<WorkflowDraft | null>;
  createDraft(
    actor: WorkspaceActor,
    command: {
      id: string;
      name: string;
      graph: WorkflowGraph;
      now: number;
    },
  ): Promise<CreateDraftResult>;
  saveDraft(
    actor: WorkspaceActor,
    command: DraftRevision & { graph: WorkflowGraph; now: number },
  ): Promise<SaveDraftResult>;
  getPublicationSource(
    actor: WorkspaceActor,
    command: DraftRevision,
  ): Promise<{
    draft: WorkflowDraft;
    version: WorkflowVersion | null;
  } | null>;
  publish(
    actor: WorkspaceActor,
    command: DraftRevision & { versionId: string; now: number },
  ): Promise<PublishResult>;
}
