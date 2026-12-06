import {
  emptyGraph,
  parseDraftGraph,
  publicationError,
} from "../domain/workflow-graph";
import type {
  DraftRevision,
  WorkflowRepository,
} from "./ports/workflow-repository";
import type { WorkspaceActor } from "./workspace-actor";

export type { WorkflowGraph } from "../domain/workflow-graph";
export { draftGraph, workflowNodeTypes } from "../domain/workflow-graph";
export type {
  DraftRevision,
  WorkflowDraft,
  WorkflowRepository,
  WorkflowSummary,
  WorkflowVersion,
} from "./ports/workflow-repository";
export type { WorkspaceActor } from "./workspace-actor";

export const workflowLimit = 20;
export const workflowVersionLimit = 100;

export function createWorkflowService(repository: WorkflowRepository) {
  return {
    list: (actor: WorkspaceActor) => repository.list(actor),
    getPublished: (actor: WorkspaceActor, workflowId: string) =>
      repository.getPublished(actor, workflowId),
    getDraft: (actor: WorkspaceActor, workflowId: string) =>
      repository.getDraft(actor, workflowId),

    async createDraft(actor: WorkspaceActor, command: { name: string }) {
      const name = command.name.trim();
      if (!name || name.length > 128) return { kind: "invalid_name" } as const;

      return repository.createDraft(actor, {
        id: crypto.randomUUID(),
        name,
        graph: emptyGraph,
        now: Date.now(),
      });
    },

    async saveDraft(
      actor: WorkspaceActor,
      command: DraftRevision & { graph: unknown },
    ) {
      const graph = parseDraftGraph(command.graph);
      if (!graph)
        return {
          kind: "invalid_graph",
          reason: "Invalid draft graph or graph size.",
        } as const;

      return repository.saveDraft(actor, {
        ...command,
        graph,
        now: Date.now(),
      });
    },

    async publish(actor: WorkspaceActor, command: DraftRevision) {
      const source = await repository.getPublicationSource(actor, command);
      if (!source) return { kind: "not_found" } as const;
      if (source.version)
        return { kind: "replayed", version: source.version } as const;
      if (source.draft.revision !== command.expectedRevision) {
        return {
          kind: "stale_draft",
          currentRevision: source.draft.revision,
        } as const;
      }

      const reason = publicationError(source.draft.graph);
      if (reason) return { kind: "invalid_graph", reason } as const;

      return repository.publish(actor, {
        ...command,
        versionId: crypto.randomUUID(),
        now: Date.now(),
      });
    },
  };
}
