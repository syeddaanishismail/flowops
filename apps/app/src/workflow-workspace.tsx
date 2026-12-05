import { sampleInvoiceText } from "@flowops/core/invoices";
import type { RunAdmission } from "@flowops/core/runs";
import type {
  WorkflowDraft,
  WorkflowGraph,
  WorkflowSummary,
  WorkflowVersion,
} from "@flowops/core/workflows";
import type { Workspace } from "@flowops/core/workspaces";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type FormEvent,
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
} from "react";
import { ApiError, readJson, sendJson } from "./api";
import { RunHistory, RunTimeline } from "./run-history";
import { WorkflowTriggers } from "./workflow-triggers";

const GraphEditor = lazy(() => import("./graph-editor"));

const sample: WorkflowGraph = {
  schemaVersion: 1,
  nodes: [
    {
      id: "start",
      type: "constant",
      configVersion: 1,
      config: { value: { total: 42 } },
    },
    { id: "finish", type: "passthrough", configVersion: 1, config: {} },
  ],
  edges: [{ source: "start", target: "finish" }],
};

const invoiceSample: WorkflowGraph = {
  schemaVersion: 1,
  nodes: [
    { id: "extract", type: "extract_invoice", configVersion: 1, config: {} },
    { id: "validate", type: "validate_invoice", configVersion: 1, config: {} },
    { id: "store", type: "store_invoice", configVersion: 1, config: {} },
    {
      id: "review",
      type: "review_invoice",
      configVersion: 1,
      config: { currencyCode: "USD", thresholdMinor: 100_000 },
    },
    { id: "finish", type: "passthrough", configVersion: 1, config: {} },
  ],
  edges: [
    { source: "extract", target: "validate" },
    { source: "validate", target: "store" },
    { source: "store", target: "review" },
    { source: "review", target: "finish" },
  ],
};
const templates = {
  simple: { name: "Two-step sample", graph: sample },
  invoice: { name: "Invoice sample", graph: invoiceSample },
};
type Template = keyof typeof templates;

export function WorkflowWorkspace({ workspace }: { workspace: Workspace }) {
  const [selection, setSelection] = useState(() => {
    const url = new URLSearchParams(window.location.search);
    if (url.get("workspace") !== workspace.id)
      return { workflowId: null, runId: null };
    return { workflowId: url.get("workflow"), runId: url.get("run") };
  });
  const workspacePath = `/api/workspaces/${workspace.id}`;
  const workflowsPath = `${workspacePath}/workflows`;
  const canEdit = workspace.role !== "viewer";
  const client = useQueryClient();
  const listKey = [workflowsPath, workspace.role];
  const list = useQuery({
    queryKey: listKey,
    queryFn: ({ signal }) =>
      readJson<{ workflows: WorkflowSummary[] }>(workflowsPath, { signal }),
  });
  const [name, setName] = useState("");
  // Keep the new sample's ID after creating it so a failed save retries the same draft.
  const sampleDrafts = useRef(new Map<Template, WorkflowDraft>());
  const create = useMutation({
    mutationFn: async (template: Template | null) => {
      const sample = template ? templates[template] : null;
      const draft =
        (template && sampleDrafts.current.get(template)) ||
        (await sendJson<WorkflowDraft>(workflowsPath, "POST", {
          name: sample?.name ?? name,
        }));
      if (!template || !sample) return draft;
      sampleDrafts.current.set(template, draft);
      return sendJson<WorkflowDraft>(
        `${workflowsPath}/${draft.id}/draft`,
        "PUT",
        {
          expectedRevision: draft.revision,
          graph: sample.graph,
        },
      );
    },
    onSuccess: (draft, template) => {
      if (template) sampleDrafts.current.delete(template);
      else setName("");
      openWorkflow(draft.id);
      void client.invalidateQueries({ queryKey: listKey });
    },
    onError: () => {
      void client.invalidateQueries({ queryKey: listKey });
    },
  });

  useEffect(() => {
    const { workflowId, runId } = selection;
    const url = new URL(window.location.href);
    url.searchParams.set("workspace", workspace.id);
    if (workflowId) url.searchParams.set("workflow", workflowId);
    else url.searchParams.delete("workflow");
    if (runId) url.searchParams.set("run", runId);
    else url.searchParams.delete("run");
    window.history.replaceState(null, "", url);
  }, [selection, workspace.id]);

  function select(workflowId: string | null, runId: string | null) {
    setSelection({ workflowId, runId });
  }

  function openWorkflow(workflowId: string) {
    select(workflowId, null);
  }

  function createNamed(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (name.trim()) create.mutate(null);
  }

  const workflows = list.data?.workflows ?? [];
  const selected = workflows.find(({ id }) => id === selection.workflowId);
  const workflowPath = selection.workflowId
    ? `${workflowsPath}/${encodeURIComponent(selection.workflowId)}`
    : null;
  return (
    <div className="space-y-6">
      <div className="grid items-start gap-4 md:grid-cols-[15rem_minmax(0,1fr)]">
        <section className="console-panel space-y-4" aria-label="Workflows">
          <h2 className="text-lg font-semibold">Workflows</h2>
          {list.isPending && (
            <p role="status" className="text-sm">
              Loading workflows…
            </p>
          )}
          {list.error && (
            <p role="alert" className="text-sm text-red-800">
              {list.error.message}{" "}
              <button
                type="button"
                className="underline"
                onClick={() => void list.refetch()}
              >
                Reload workflows
              </button>
            </p>
          )}
          <ul className="space-y-1">
            {workflows.map((workflow) => (
              <li key={workflow.id}>
                <button
                  type="button"
                  onClick={() => openWorkflow(workflow.id)}
                  aria-pressed={selection.workflowId === workflow.id}
                  className="w-full break-words rounded-md px-3 py-2 text-left text-sm font-medium hover:bg-slate-50 aria-pressed:bg-teal-50 aria-pressed:text-teal-900"
                >
                  {workflow.name}
                </button>
              </li>
            ))}
          </ul>
          {canEdit && (
            <>
              <form className="space-y-2" onSubmit={createNamed}>
                <label className="block text-sm font-medium">
                  Workflow name
                  <input
                    className="form-field mt-1 w-full"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    maxLength={128}
                    required
                  />
                </label>
                <button
                  type="submit"
                  className="primary-action"
                  disabled={create.isPending || !name.trim()}
                >
                  Create workflow
                </button>
              </form>
              <button
                type="button"
                className="secondary-action"
                disabled={create.isPending}
                onClick={() => create.mutate("simple")}
              >
                Save sample draft
              </button>
              <button
                type="button"
                className="secondary-action"
                disabled={create.isPending}
                onClick={() => create.mutate("invoice")}
              >
                Save invoice sample
              </button>
              {create.error && (
                <p role="alert" className="break-words text-sm text-red-800">
                  {create.error.message}
                </p>
              )}
            </>
          )}
          {!canEdit && list.isSuccess && !workflows.length && (
            <p className="text-sm text-slate-600">No published workflows.</p>
          )}
        </section>
        {workflowPath ? (
          <Suspense fallback={<p role="status">Loading workflow editor…</p>}>
            <SelectedWorkflow
              key={workflowPath}
              path={workflowPath}
              canEdit={canEdit}
              canManageTriggers={workspace.role === "owner"}
              name={selected?.name}
              onRun={(id) => {
                select(selection.workflowId, id);
                void client.invalidateQueries({
                  queryKey: [`${workspacePath}/runs`],
                  exact: true,
                });
              }}
              onPublish={() =>
                void client.invalidateQueries({ queryKey: listKey })
              }
            />
          </Suspense>
        ) : (
          <section className="console-panel">
            <h2 className="text-lg font-semibold">Workflow editor</h2>
            <p className="mt-1 text-sm text-slate-600">
              {workflows.length
                ? "Select a workflow to open it."
                : canEdit
                  ? "Create a workflow or open the two-step sample."
                  : "Published workflows appear here."}
            </p>
          </section>
        )}
      </div>
      {selection.runId && (
        <RunTimeline
          key={selection.runId}
          workspacePath={workspacePath}
          runId={selection.runId}
          canEdit={canEdit}
        />
      )}
      <RunHistory
        workspacePath={workspacePath}
        workspaceId={workspace.id}
        runId={selection.runId}
        onSelect={(id) => select(selection.workflowId, id)}
      />
    </div>
  );
}

function SelectedWorkflow({
  path,
  name,
  canEdit,
  canManageTriggers,
  onRun,
  onPublish,
}: {
  path: string;
  name?: string;
  canEdit: boolean;
  canManageTriggers: boolean;
  onRun: (id: string) => void;
  onPublish: () => void;
}) {
  const draft = useQuery({
    queryKey: [path, "draft"],
    queryFn: ({ signal }) =>
      readJson<WorkflowDraft>(`${path}/draft`, { signal }),
    enabled: canEdit,
    gcTime: 0,
  });
  const published = useQuery({
    queryKey: [path, "published"],
    queryFn: ({ signal }) =>
      readJson<WorkflowVersion>(`${path}/published`, { signal }),
    enabled: !canEdit,
  });
  const query = canEdit ? draft : published;
  if (query.isPending) return <p role="status">Loading workflow…</p>;
  if (query.error)
    return (
      <section className="console-panel">
        <p role="alert">{query.error.message}</p>
        <button
          type="button"
          className="secondary-action mt-2"
          onClick={() => void query.refetch()}
        >
          Reload workflow
        </button>
      </section>
    );
  if (canEdit && draft.data)
    return (
      <EditableWorkflow
        initial={draft.data}
        path={path}
        canManageTriggers={canManageTriggers}
        onRun={onRun}
        onPublish={onPublish}
      />
    );
  if (published.data)
    return (
      <section
        className="console-panel space-y-4"
        aria-label="Published workflow"
      >
        <div>
          <h2 className="text-xl font-semibold">
            {name ?? "Published workflow"}
          </h2>
          <p className="text-sm text-slate-600">
            Published version {published.data.number}
          </p>
        </div>
        <GraphEditor graph={published.data.graph} />
      </section>
    );
  return null;
}

function EditableWorkflow({
  initial,
  path,
  canManageTriggers,
  onRun,
  onPublish,
}: {
  initial: WorkflowDraft;
  path: string;
  canManageTriggers: boolean;
  onRun: (id: string) => void;
  onPublish: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [graph, setGraph] = useState(initial.graph);
  const [validConfig, setValidConfig] = useState(true);
  const [editSession, setEditSession] = useState(0);
  const runKey = useRef<{ key: string; input: string } | null>(null);
  const [runInput, setRunInput] = useState<string | null>(null);
  const client = useQueryClient();
  const versionKey = [path, "published", draft.publishedVersionId];
  const publication = useQuery({
    queryKey: versionKey,
    queryFn: ({ signal }) =>
      readJson<WorkflowVersion>(`${path}/published`, { signal }),
    enabled: !!draft.publishedVersionId,
  });
  const hasExtraction = (publication.data?.graph ?? draft.graph).nodes.some(
    (node) => node.type === "extract_invoice",
  );
  const inputText =
    runInput ??
    (hasExtraction
      ? JSON.stringify({ invoiceText: sampleInvoiceText }, null, 2)
      : "{}");
  const write = useMutation({
    mutationFn: async (action: "save" | "publish" | "run" | "reload") => {
      switch (action) {
        case "save": {
          const updated = await sendJson<WorkflowDraft>(
            `${path}/draft`,
            "PUT",
            { graph, expectedRevision: draft.revision },
          );
          setDraft(updated);
          setGraph(updated.graph);
          break;
        }
        case "publish": {
          const version = await sendJson<WorkflowVersion>(
            `${path}/publish`,
            "POST",
            { expectedRevision: draft.revision },
          );
          client.setQueryData([path, "published", version.id], version);
          setDraft({ ...draft, publishedVersionId: version.id });
          onPublish();
          break;
        }
        case "run": {
          let input: unknown;
          try {
            input = JSON.parse(inputText);
          } catch {
            throw new Error("Enter valid JSON for the run input.");
          }
          const fingerprint = JSON.stringify(input);
          if (runKey.current?.input !== fingerprint)
            runKey.current = { key: crypto.randomUUID(), input: fingerprint };
          const run = await sendJson<RunAdmission>(
            `${path}/runs`,
            "POST",
            { input },
            { "Idempotency-Key": runKey.current.key },
          );
          runKey.current = null;
          onRun(run.id);
          break;
        }
        case "reload": {
          const refreshed = await readJson<WorkflowDraft>(`${path}/draft`);
          setDraft(refreshed);
          setGraph(refreshed.graph);
          setValidConfig(true);
          setEditSession((session) => session + 1);
          break;
        }
      }
    },
  });
  const dirty = JSON.stringify(graph) !== JSON.stringify(draft.graph);
  const stale =
    write.error instanceof ApiError &&
    write.error.currentRevision !== undefined;
  const currentVersion = publication.data;
  return (
    <section
      className="console-panel min-w-0 space-y-4"
      aria-label="Workflow editor"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="break-words text-xl font-semibold">{draft.name}</h2>
          <p className="text-sm text-slate-600">
            {dirty || !validConfig
              ? "Unsaved changes"
              : `Draft revision ${draft.revision} saved`}
          </p>
          {currentVersion && (
            <p className="mt-1 text-sm font-medium text-teal-900">
              Published version {currentVersion.number}
            </p>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="secondary-action"
            disabled={write.isPending || !dirty || !validConfig}
            onClick={() => write.mutate("save")}
          >
            Save draft
          </button>
          <button
            type="button"
            className="primary-action"
            disabled={
              write.isPending ||
              dirty ||
              !validConfig ||
              !graph.nodes.length ||
              currentVersion?.sourceRevision === draft.revision
            }
            onClick={() => write.mutate("publish")}
          >
            Publish workflow
          </button>
          {draft.publishedVersionId && (
            <button
              type="button"
              className="secondary-action"
              disabled={write.isPending}
              onClick={() => write.mutate("run")}
            >
              Run workflow
            </button>
          )}
        </div>
      </div>
      {write.error && (
        <p role="alert" className="text-sm text-red-800">
          {write.error.message}
        </p>
      )}
      {stale && (
        <button
          type="button"
          className="secondary-action"
          onClick={() => write.mutate("reload")}
        >
          Discard edits and reload draft
        </button>
      )}
      {draft.publishedVersionId && (
        <details open={hasExtraction}>
          <summary className="cursor-pointer text-sm font-medium">
            Run input
          </summary>
          <label className="mt-2 block text-sm">
            Run input (JSON)
            <textarea
              className="form-field mt-1 w-full font-mono"
              rows={3}
              value={inputText}
              disabled={write.isPending}
              onChange={(event) => setRunInput(event.target.value)}
            />
          </label>
        </details>
      )}
      <GraphEditor
        key={editSession}
        graph={graph}
        onChange={setGraph}
        onValidityChange={setValidConfig}
        disabled={write.isPending}
      />
      {canManageTriggers && draft.publishedVersionId && (
        <WorkflowTriggers path={path} />
      )}
    </section>
  );
}
