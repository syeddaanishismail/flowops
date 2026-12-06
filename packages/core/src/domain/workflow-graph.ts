import { z } from "zod";
import { invoiceCurrency } from "./invoice";

export const workflowNodeTypes = [
  "constant",
  "passthrough",
  "extract_invoice",
  "validate_invoice",
  "store_invoice",
  "review_invoice",
] as const;

const nodeId = z.string().min(1).max(128);
const graphNode = z.strictObject({
  id: nodeId,
  type: z.string().min(1).max(64),
  configVersion: z.number().int().positive(),
  config: z.record(z.string(), z.json()).meta({
    type: "object",
    additionalProperties: {},
    description:
      "Node configuration with arbitrary JSON values. Publishing validates it against the node type and configuration version.",
  }),
  position: z.strictObject({ x: z.number(), y: z.number() }).optional(),
});
export const draftGraph = z.strictObject({
  schemaVersion: z.literal(1).meta({ type: "integer", enum: [1] }),
  nodes: z.array(graphNode).max(20),
  edges: z.array(z.strictObject({ source: nodeId, target: nodeId })).max(20),
});

export type WorkflowGraph = z.infer<typeof draftGraph>;
export type JsonValue = z.infer<ReturnType<typeof z.json>>;
export const emptyGraph: WorkflowGraph = {
  schemaVersion: 1,
  nodes: [],
  edges: [],
};

const publishableNode = z.discriminatedUnion("type", [
  graphNode.extend({
    type: z.literal("constant"),
    configVersion: z.literal(1),
    config: z.strictObject({ value: z.json() }),
  }),
  graphNode.extend({
    type: z.literal("passthrough"),
    configVersion: z.literal(1),
    config: z.strictObject({}),
  }),
  graphNode.extend({
    type: z.literal("extract_invoice"),
    configVersion: z.literal(1),
    config: z.strictObject({}),
  }),
  graphNode.extend({
    type: z.literal("validate_invoice"),
    configVersion: z.literal(1),
    config: z.strictObject({}),
  }),
  graphNode.extend({
    type: z.literal("store_invoice"),
    configVersion: z.literal(1),
    config: z.strictObject({}),
  }),
  graphNode.extend({
    type: z.literal("review_invoice"),
    configVersion: z.literal(1),
    config: z.strictObject({
      currencyCode: invoiceCurrency,
      thresholdMinor: z.int().nonnegative(),
    }),
  }),
]);

export function parseExecutableNode(value: unknown) {
  return publishableNode.safeParse(value);
}

export function parseDraftGraph(value: unknown): WorkflowGraph | null {
  const parsed = draftGraph.safeParse(value);
  if (!parsed.success) return null;

  const byteLength = new TextEncoder().encode(
    JSON.stringify(parsed.data),
  ).byteLength;
  return byteLength <= 32 * 1024 ? parsed.data : null;
}

export function findEntryNodes(graph: WorkflowGraph) {
  const targets = new Set(graph.edges.map((edge) => edge.target));
  return graph.nodes.filter((node) => !targets.has(node.id));
}

export function successorFor(graph: WorkflowGraph, nodeId: string) {
  const edge = graph.edges.find((candidate) => candidate.source === nodeId);
  if (!edge) return null;
  const successor = graph.nodes.find(
    (candidate) => candidate.id === edge.target,
  );
  if (!successor) throw new Error("The published successor node is missing.");
  return {
    stepId: crypto.randomUUID(),
    nodeId: successor.id,
    nodeType: successor.type,
  };
}

export function publicationError(graph: WorkflowGraph): string | null {
  const ids = new Set(graph.nodes.map((node) => node.id));
  if (ids.size !== graph.nodes.length)
    return "Node identifiers must be unique.";
  if (!graph.nodes.every((node) => parseExecutableNode(node).success)) {
    return "Every node must have a supported type, configuration version, and configuration.";
  }
  if (graph.nodes.filter(({ type }) => type === "extract_invoice").length > 1)
    return "A workflow can have one invoice extraction step.";

  const next = new Map<string, string>();
  for (const edge of graph.edges) {
    if (!ids.has(edge.source) || !ids.has(edge.target))
      return "Every edge must connect existing nodes.";
    if (next.has(edge.source))
      return "Each supported node can have one successor.";
    next.set(edge.source, edge.target);
  }

  const entries = findEntryNodes(graph);
  if (entries.length !== 1)
    return "The workflow must have exactly one entry node.";

  const visited = new Set<string>();
  for (
    let current: string | undefined = entries[0].id;
    current;
    current = next.get(current)
  ) {
    if (visited.has(current)) return "The workflow cannot contain a cycle.";
    visited.add(current);
  }

  return visited.size === ids.size
    ? null
    : "Every node must be reachable from the entry node.";
}
