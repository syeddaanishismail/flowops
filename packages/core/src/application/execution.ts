import { z } from "zod";
import {
  type JsonValue,
  parseExecutableNode,
  type WorkflowGraph,
} from "../domain/workflow-graph";
import type { StepJob } from "./dispatch";

export type { JsonValue } from "../domain/workflow-graph";
export type ExecutionStatus =
  | "queued"
  | "running"
  | "waiting_for_approval"
  | "succeeded"
  | "failed"
  | "rejected";

const jobSchema = z.strictObject({
  stepId: z.uuid(),
  generation: z.number().int().positive(),
});

export function parseStepJob(body: unknown): StepJob | null {
  const parsed = jobSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

export interface ClaimedStep {
  nodeId: string;
  graph: WorkflowGraph;
  input: JsonValue;
}

export type StepEffect =
  | {
      kind: "succeeded";
      output: JsonValue;
      next: { stepId: string; nodeId: string; nodeType: string } | null;
    }
  | { kind: "failed"; code: "invalid_node" | "output_too_large" }
  | { kind: "retryable_failure"; code: "node_transient_failure" };

export interface StepRepository {
  claimStep(
    job: StepJob,
    token: string,
  ): Promise<
    | { kind: "claimed"; step: ClaimedStep }
    | { kind: "busy" }
    | { kind: "obsolete" }
  >;
  settleStep(
    job: StepJob,
    token: string,
    effect: StepEffect,
  ): Promise<"settled" | "stale">;
}

const encoder = new TextEncoder();

function executeNode(step: ClaimedStep): StepEffect {
  const { graph, nodeId, input } = step;
  const node = parseExecutableNode(
    graph.nodes.find((candidate) => candidate.id === nodeId),
  );
  if (!node.success) return { kind: "failed", code: "invalid_node" };

  const edge = graph.edges.find((candidate) => candidate.source === nodeId);
  const successor = graph.nodes.find(
    (candidate) => candidate.id === edge?.target,
  );
  if (edge && !successor) return { kind: "failed", code: "invalid_node" };

  const output = node.data.type === "constant" ? node.data.config.value : input;
  if (encoder.encode(JSON.stringify(output)).byteLength > 32 * 1024) {
    return { kind: "failed", code: "output_too_large" };
  }
  return {
    kind: "succeeded",
    output,
    next: successor
      ? {
          stepId: crypto.randomUUID(),
          nodeId: successor.id,
          nodeType: successor.type,
        }
      : null,
  };
}

export function createStepExecutor(steps: StepRepository) {
  return {
    async executeStep(job: StepJob) {
      const token = crypto.randomUUID();
      const claim = await steps.claimStep(job, token);
      if (claim.kind === "obsolete") return "obsolete";
      if (claim.kind === "busy") return "retry";

      const effect = executeNode(claim.step);
      return (await steps.settleStep(job, token, effect)) === "settled"
        ? "committed"
        : "retry";
    },
  };
}
