import { invoiceCurrencies } from "@flowops/core/invoices";
import { type WorkflowGraph, workflowNodeTypes } from "@flowops/core/workflows";
import {
  Background,
  Controls,
  MarkerType,
  Position,
  ReactFlow,
} from "@xyflow/react";
import { useState } from "react";
import { z } from "zod";
import "@xyflow/react/dist/style.css";

type GraphNode = WorkflowGraph["nodes"][number];
type GraphEdge = WorkflowGraph["edges"][number];

function nodeLabel(node: GraphNode, index: number) {
  return `${node.type.charAt(0).toUpperCase()}${node.type.slice(1).replaceAll("_", " ")} ${index + 1}`;
}

function positionFor(index: number) {
  return { x: (index % 3) * 190, y: Math.floor(index / 3) * 100 };
}

const jsonValue = z.json();

export default function GraphEditor({
  graph,
  onChange,
  onValidityChange,
  disabled = false,
}: {
  graph: WorkflowGraph;
  onChange?: (graph: WorkflowGraph) => void;
  onValidityChange?: (valid: boolean) => void;
  disabled?: boolean;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [source, setSource] = useState("");
  const [target, setTarget] = useState("");
  const [values, setValues] = useState<
    Record<string, { text: string; valid: boolean }>
  >({});
  const selected = graph.nodes.find(({ id }) => id === selectedId);
  const editable = Boolean(onChange) && !disabled;
  const labels = new Map(
    graph.nodes.map((node, index) => [node.id, nodeLabel(node, index)]),
  );
  const nodes = graph.nodes.map((node, index) => ({
    id: node.id,
    position: node.position ?? positionFor(index),
    sourcePosition: Position.Right,
    targetPosition: Position.Left,
    selected: node.id === selectedId,
    data: { label: labels.get(node.id) },
  }));
  const uniqueEdges = new Map(
    graph.edges.map((edge) => [
      JSON.stringify([edge.source, edge.target]),
      edge,
    ]),
  );
  const edges = Array.from(uniqueEdges, ([id, edge]) => ({
    ...edge,
    id,
    markerEnd: { type: MarkerType.ArrowClosed },
  }));

  function canConnect(edge: { source: string; target: string }) {
    return (
      edge.source !== edge.target &&
      labels.has(edge.source) &&
      labels.has(edge.target) &&
      !graph.edges.some(
        (existing) =>
          existing.source === edge.source || existing.target === edge.target,
      )
    );
  }

  function connect(edge: GraphEdge) {
    if (editable && canConnect(edge))
      onChange?.({ ...graph, edges: [...graph.edges, edge] });
  }

  function addNode(type: (typeof workflowNodeTypes)[number]) {
    const id = crypto.randomUUID();
    const node: GraphNode = {
      id,
      type,
      configVersion: 1,
      config:
        type === "constant"
          ? { value: null }
          : type === "review_invoice"
            ? { currencyCode: "USD", thresholdMinor: 100_000 }
            : {},
      position: positionFor(graph.nodes.length),
    };
    onChange?.({ ...graph, nodes: [...graph.nodes, node] });
    setSelectedId(id);
  }

  function removeNode(id: string) {
    onChange?.({
      ...graph,
      nodes: graph.nodes.filter((node) => node.id !== id),
      edges: graph.edges.filter(
        (edge) => edge.source !== id && edge.target !== id,
      ),
    });
    if (source === id) setSource("");
    if (target === id) setTarget("");
    const remaining = { ...values };
    delete remaining[id];
    updateValues(remaining);
    setSelectedId(null);
  }

  function updateValues(entries: typeof values) {
    setValues(entries);
    onValidityChange?.(Object.values(entries).every((entry) => entry.valid));
  }

  function setConstant(id: string, text: string) {
    try {
      const value = jsonValue.parse(JSON.parse(text));
      onChange?.({
        ...graph,
        nodes: graph.nodes.map((node) =>
          node.id === id ? { ...node, config: { value } } : node,
        ),
      });
      updateValues({ ...values, [id]: { text, valid: true } });
    } catch {
      updateValues({ ...values, [id]: { text, valid: false } });
    }
  }

  function setReviewConfig(node: GraphNode, changes: GraphNode["config"]) {
    onChange?.({
      ...graph,
      nodes: graph.nodes.map((entry) =>
        entry.id === node.id
          ? { ...entry, config: { ...node.config, ...changes } }
          : entry,
      ),
    });
  }

  return (
    <div className="space-y-4">
      {onChange && (
        <div className="flex flex-wrap gap-2">
          {workflowNodeTypes.map((type) => (
            <button
              key={type}
              type="button"
              className="secondary-action"
              disabled={!editable || graph.nodes.length >= 20}
              onClick={() => addNode(type)}
            >
              Add {type.replaceAll("_", " ")}
            </button>
          ))}
        </div>
      )}
      <section
        className="relative h-80 overflow-hidden rounded-lg border border-slate-200 bg-slate-50"
        aria-label="Workflow canvas"
      >
        <ReactFlow
          nodes={nodes}
          edges={edges}
          fitView
          deleteKeyCode={null}
          edgesReconnectable={false}
          edgesFocusable={false}
          nodesDraggable={editable}
          nodesConnectable={editable}
          onNodeClick={(_, node) => setSelectedId(node.id)}
          onNodesChange={(changes) => {
            const selection = changes
              .getByType("select")
              .find((change) => change.selected);
            if (selection) setSelectedId(selection.id);
            if (!editable) return;
            const positions = new Map(
              changes
                .getByType("position")
                .map(({ id, position }) => [id, position]),
            );
            if (positions.size)
              onChange?.({
                ...graph,
                nodes: graph.nodes.map((node) =>
                  positions.get(node.id)
                    ? { ...node, position: positions.get(node.id) }
                    : node,
                ),
              });
          }}
          isValidConnection={canConnect}
          onConnect={(connection) =>
            connect({ source: connection.source, target: connection.target })
          }
        >
          <Background gap={20} color="#cbd5e1" />
          <Controls showInteractive={false} />
        </ReactFlow>
        {!nodes.length && (
          <p className="pointer-events-none absolute inset-0 grid place-items-center text-sm text-slate-600">
            Add a step to start your workflow.
          </p>
        )}
      </section>
      {!onChange && selected && (
        <div className="rounded-lg border border-slate-200 p-3">
          <p className="text-sm font-medium">
            {labels.get(selected.id)} configuration
          </p>
          <pre className="mt-1 overflow-auto text-sm">
            {JSON.stringify(selected.config, null, 2)}
          </pre>
        </div>
      )}
      {onChange && graph.nodes.length > 0 && (
        <div className="space-y-3 rounded-lg border border-slate-200 p-3">
          <label className="block text-sm font-medium">
            Edit step
            <select
              className="form-field mt-1"
              value={selected?.id ?? ""}
              onChange={(event) => setSelectedId(event.target.value)}
            >
              <option value="">Select a step</option>
              {nodes.map(({ id }) => (
                <option key={id} value={id}>
                  {labels.get(id)}
                </option>
              ))}
            </select>
          </label>
          {selected?.type === "constant" && (
            <label className="block text-sm font-medium">
              Constant value (JSON)
              <textarea
                className="form-field mt-1 w-full font-mono"
                rows={3}
                value={
                  values[selected.id]?.text ??
                  JSON.stringify(selected.config.value ?? null, null, 2)
                }
                disabled={!editable}
                aria-invalid={values[selected.id]?.valid === false}
                onChange={(event) =>
                  setConstant(selected.id, event.target.value)
                }
              />
              {values[selected.id]?.valid === false && (
                <span role="alert" className="block text-red-800">
                  Enter valid JSON.
                </span>
              )}
            </label>
          )}
          {selected?.type === "review_invoice" && (
            <div className="space-y-2">
              <label className="block text-sm font-medium">
                Review currency
                <select
                  className="form-field mt-1"
                  value={String(selected.config.currencyCode ?? "")}
                  disabled={!editable}
                  onChange={(event) =>
                    setReviewConfig(selected, {
                      currencyCode: event.target.value,
                    })
                  }
                >
                  <option value="" disabled>
                    Select currency
                  </option>
                  {invoiceCurrencies.map((code) => (
                    <option key={code} value={code}>
                      {code}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-sm font-medium">
                Review threshold (minor units)
                <input
                  className="form-field mt-1"
                  inputMode="numeric"
                  disabled={!editable}
                  value={
                    values[selected.id]?.text ??
                    String(selected.config.thresholdMinor ?? "")
                  }
                  aria-invalid={values[selected.id]?.valid === false}
                  onChange={(event) => {
                    const text = event.target.value;
                    const amount = Number(text);
                    const valid =
                      /^\d+$/.test(text) && Number.isSafeInteger(amount);
                    if (valid)
                      setReviewConfig(selected, { thresholdMinor: amount });
                    updateValues({ ...values, [selected.id]: { text, valid } });
                  }}
                />
                {values[selected.id]?.valid === false && (
                  <span role="alert" className="block text-red-800">
                    Enter a nonnegative whole number.
                  </span>
                )}
              </label>
            </div>
          )}
          {selected && (
            <button
              type="button"
              className="secondary-action"
              disabled={!editable}
              onClick={() => removeNode(selected.id)}
            >
              Remove step
            </button>
          )}
        </div>
      )}
      {onChange && graph.nodes.length > 1 && (
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-sm font-medium">
            Connect from
            <select
              className="form-field mt-1"
              value={source}
              onChange={(event) => setSource(event.target.value)}
            >
              <option value="">Choose a step</option>
              {nodes.map(({ id }) => (
                <option key={id} value={id}>
                  {labels.get(id)}
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm font-medium">
            Connect to
            <select
              className="form-field mt-1"
              value={target}
              onChange={(event) => setTarget(event.target.value)}
            >
              <option value="">Choose a step</option>
              {nodes.map(({ id }) => (
                <option key={id} value={id}>
                  {labels.get(id)}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="secondary-action"
            disabled={!editable || !canConnect({ source, target })}
            onClick={() => connect({ source, target })}
          >
            Connect steps
          </button>
        </div>
      )}
      {graph.edges.length > 0 && (
        <ul
          aria-label="Workflow connections"
          className="divide-y divide-slate-100 text-sm"
        >
          {edges.map((edge) => (
            <li
              key={edge.id}
              className="flex items-center justify-between gap-2 py-1"
            >
              <span>
                {labels.get(edge.source)} → {labels.get(edge.target)}
              </span>
              {onChange && (
                <button
                  type="button"
                  className="text-slate-700 underline"
                  disabled={!editable}
                  aria-label={`Disconnect ${labels.get(edge.source)} from ${labels.get(edge.target)}`}
                  onClick={() =>
                    onChange({
                      ...graph,
                      edges: graph.edges.filter(
                        (existing) =>
                          existing.source !== edge.source ||
                          existing.target !== edge.target,
                      ),
                    })
                  }
                >
                  Disconnect
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
