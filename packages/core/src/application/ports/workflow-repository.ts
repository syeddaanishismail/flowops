import type { WorkflowGraph } from "../../domain/workflow-graph";

export interface WorkspaceActor {
  workspaceId: string;
  userId: string;
}

export interface WorkflowDraft {
  id: string;
  name: string;
  graph: WorkflowGraph;
  revision: number;
  publishedVersionId: string | null;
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

export type CreateDraftResult =
  | { kind: "created"; draft: WorkflowDraft }
  | { kind: "workflow_limit" }
  | NotFound;
export type SaveDraftResult =
  | { kind: "saved"; draft: WorkflowDraft }
  | StaleDraft
  | NotFound;
export type PublishResult =
  | { kind: "published"; version: WorkflowVersion }
  | { kind: "replayed"; version: WorkflowVersion }
  | { kind: "version_limit" }
  | StaleDraft
  | NotFound;

export interface WorkflowRepository {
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
