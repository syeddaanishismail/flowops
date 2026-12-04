import type {
  RunDetails,
  RunEvent,
  RunEventPage,
} from "@flowops/core/run-queries";
import type { RunAdmission } from "@flowops/core/runs";
import type {
  WorkflowDraft,
  WorkflowGraph,
  WorkflowVersion,
} from "@flowops/core/workflows";
import type { Workspace } from "@flowops/core/workspaces";
import { useEffect, useRef, useState } from "react";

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

const actionClass =
  "rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-60";

async function readJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  if (!response.ok) {
    const result: { error?: string } | null = await response
      .json()
      .catch(() => null);
    throw new Error(result?.error || "Request failed. Try again.");
  }
  return response.json();
}

function sendJson<T>(
  path: string,
  method: "POST" | "PUT",
  body: unknown,
  headers?: HeadersInit,
) {
  const requestHeaders = new Headers(headers);
  requestHeaders.set("Content-Type", "application/json");
  return readJson<T>(path, {
    method,
    headers: requestHeaders,
    body: JSON.stringify(body),
  });
}

export function ManualWorkflow({ workspace }: { workspace: Workspace }) {
  const [draft, setDraft] = useState<WorkflowDraft | null>(null);
  const [version, setVersion] = useState<WorkflowVersion | null>(null);
  const [runId, setRunId] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get("workspace") === workspace.id ? params.get("run") : null;
  });
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const runKey = useRef<string | null>(null);
  const workspacePath = `/api/workspaces/${workspace.id}`;
  const workflowsPath = `${workspacePath}/workflows`;
  const canEdit = workspace.role === "owner" || workspace.role === "editor";

  useEffect(() => {
    if (!runId) return;
    const url = new URL(window.location.href);
    url.searchParams.set("workspace", workspace.id);
    url.searchParams.set("run", runId);
    window.history.replaceState(null, "", url);
  }, [workspace.id, runId]);

  async function saveSample() {
    const current =
      draft ??
      (await sendJson<WorkflowDraft>(workflowsPath, "POST", {
        name: "Two-step sample",
      }));
    setDraft(current);
    const saved = await sendJson<WorkflowDraft>(
      `${workflowsPath}/${current.id}/draft`,
      "PUT",
      {
        expectedRevision: current.revision,
        graph: sample,
      },
    );
    setDraft(saved);
  }

  async function publishSample(current: WorkflowDraft) {
    setVersion(
      await sendJson<WorkflowVersion>(
        `${workflowsPath}/${current.id}/publish`,
        "POST",
        {
          expectedRevision: current.revision,
        },
      ),
    );
  }

  async function startRun(published: WorkflowVersion) {
    runKey.current ??= crypto.randomUUID();
    const run = await sendJson<RunAdmission>(
      `${workflowsPath}/${published.workflowId}/runs`,
      "POST",
      { input: { total: 0 } },
      { "Idempotency-Key": runKey.current },
    );
    setRunId(run.id);
    runKey.current = null;
  }

  async function perform(action: () => Promise<void>) {
    setWorking(true);
    setError("");
    try {
      await action();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Request failed. Try again.",
      );
    } finally {
      setWorking(false);
    }
  }

  const saved = draft && draft.revision > 1 ? draft : null;
  return (
    <div className="space-y-5">
      {canEdit && (
        <section
          aria-label="Sample workflow"
          className="space-y-3 rounded-md border border-slate-200 p-4"
        >
          <h2 className="text-lg font-semibold">Two-step sample</h2>
          <p className="text-sm text-slate-600">
            <code>constant</code> returns <code>{'{"total":42}'}</code> and{" "}
            <code>passthrough</code> returns that same value.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            {version ? (
              <>
                <p className="text-sm font-medium">
                  Published version {version.number}
                </p>
                <button
                  type="button"
                  className={actionClass}
                  disabled={working}
                  onClick={() => void perform(() => startRun(version))}
                >
                  Run workflow
                </button>
              </>
            ) : saved ? (
              <>
                <p className="text-sm font-medium">
                  Draft revision {saved.revision} saved
                </p>
                <button
                  type="button"
                  className={actionClass}
                  disabled={working}
                  onClick={() => void perform(() => publishSample(saved))}
                >
                  Publish workflow
                </button>
              </>
            ) : (
              <button
                type="button"
                className={actionClass}
                disabled={working}
                onClick={() => void perform(saveSample)}
              >
                Save sample draft
              </button>
            )}
          </div>
          {error && (
            <p role="alert" className="text-sm text-red-800">
              {error}
            </p>
          )}
        </section>
      )}
      {runId && (
        <RunTimeline
          key={runId}
          path={`${workspacePath}/runs/${encodeURIComponent(runId)}`}
        />
      )}
    </div>
  );
}

function RunTimeline({ path }: { path: string }) {
  const [run, setRun] = useState<RunDetails | null>(null);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [error, setError] = useState("");
  const cursor = useRef(0);

  useEffect(() => {
    if (error) return;
    const controller = new AbortController();
    const init = { signal: controller.signal };
    let refresh: ReturnType<typeof setTimeout> | undefined;

    async function poll() {
      try {
        const current = await readJson<RunDetails>(path, init);
        let page: RunEventPage;
        // Read events after the status so a terminal snapshot includes its closing event.
        do {
          page = await readJson<RunEventPage>(
            `${path}/events?after=${cursor.current}`,
            init,
          );
          if (controller.signal.aborted) return;
          const received = page.events;
          if (received.length)
            setEvents((previous) => [...previous, ...received]);
          cursor.current = page.nextCursor;
        } while (page.hasMore);
        setRun(current);
        if (current.finishedAt === null) {
          const interval =
            Date.now() - current.acceptedAt < 10_000 ? 1_000 : 15_000;
          refresh = setTimeout(poll, interval);
        }
      } catch (failure) {
        if (!controller.signal.aborted) {
          setError(
            failure instanceof Error
              ? failure.message
              : "Could not read the run.",
          );
        }
      }
    }

    void poll();
    return () => {
      controller.abort();
      clearTimeout(refresh);
    };
  }, [path, error]);

  const steps = new Map(run?.steps.map((step) => [step.id, step.nodeId]));
  return (
    <section
      aria-label="Run details"
      className="space-y-4 rounded-md border border-slate-200 p-4"
    >
      <div>
        <h2 className="text-lg font-semibold">Run details</h2>
        <p role="status" className="text-sm font-medium">
          {run
            ? `Run ${run.status.replaceAll("_", " ")}`
            : error
              ? "Run details unavailable"
              : "Loading run…"}
        </p>
        {run && (
          <p className="break-all text-sm text-slate-600">
            Version {run.workflowVersionId}
          </p>
        )}
      </div>
      {error && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-sm text-red-800">
            {error}
          </p>
          <button
            type="button"
            className="text-sm underline"
            onClick={() => setError("")}
          >
            Retry run details
          </button>
        </div>
      )}
      {run && (
        <>
          <div>
            <h3 className="mb-2 text-sm font-semibold">Step results</h3>
            <ul aria-label="Step results" className="space-y-2">
              {run.steps.map((step) => (
                <li
                  key={step.id}
                  className="rounded-md bg-slate-100 px-3 py-2 text-sm"
                >
                  <p>
                    <code>{step.nodeType}</code> ·{" "}
                    {step.status.replaceAll("_", " ")}
                  </p>
                  {step.status === "succeeded" && (
                    <pre className="mt-1 overflow-auto">
                      {JSON.stringify(step.output, null, 2)}
                    </pre>
                  )}
                  {step.failureCode && <p>{step.failureCode}</p>}
                </li>
              ))}
            </ul>
          </div>
          <div>
            <h3 className="mb-2 text-sm font-semibold">Run timeline</h3>
            <ol
              aria-label="Run timeline"
              className="space-y-1 text-sm text-slate-700"
            >
              {events.map((event) => {
                const kind = event.kind.replaceAll("_", " ");
                const node = event.stepRunId
                  ? steps.get(event.stepRunId)
                  : null;
                return (
                  <li key={event.seq}>
                    {event.seq}. {kind.charAt(0).toUpperCase() + kind.slice(1)}
                    {node && ` · ${node}`}
                  </li>
                );
              })}
            </ol>
          </div>
        </>
      )}
    </section>
  );
}
