import type {
  RunDetails,
  RunEvent,
  RunEventPage,
  RunHistoryCursor,
  RunHistoryPage,
} from "@flowops/core/run-queries";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { readJson, sendJson } from "./api";
import { InvoiceReview } from "./invoice-review";

function statusText(status: string) {
  return status.replaceAll("_", " ");
}

export function RunHistory({
  workspacePath,
  workspaceId,
  runId,
  onSelect,
}: {
  workspacePath: string;
  workspaceId: string;
  runId: string | null;
  onSelect: (id: string) => void;
}) {
  const path = `${workspacePath}/runs`;
  const history = useInfiniteQuery({
    queryKey: [path],
    initialPageParam: null as RunHistoryCursor | null,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams();
      if (pageParam)
        params.set("before", `${pageParam.acceptedAt}:${pageParam.id}`);
      return readJson<RunHistoryPage>(`${path}?${params}`, { signal });
    },
    getNextPageParam: (page) => page.nextCursor,
  });
  const runs = history.data?.pages.flatMap((page) => page.runs) ?? [];
  return (
    <section className="console-panel space-y-3" aria-label="Run history">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Run history</h2>
        <button
          type="button"
          className="secondary-action"
          disabled={history.isFetching}
          onClick={() => void history.refetch()}
        >
          Refresh runs
        </button>
      </div>
      {history.isPending && (
        <p role="status" className="text-sm">
          Loading runs…
        </p>
      )}
      {history.error && (
        <p role="alert" className="text-sm text-red-800">
          {history.error.message}
        </p>
      )}
      {history.isSuccess && !runs.length && (
        <p className="text-sm text-slate-600">No runs yet.</p>
      )}
      <ul className="divide-y divide-slate-200">
        {runs.map((run) => {
          const href = new URL(window.location.href);
          href.searchParams.set("workspace", workspaceId);
          href.searchParams.set("run", run.id);
          return (
            <li
              key={run.id}
              className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm"
            >
              <div className="min-w-0">
                <a
                  href={href.href}
                  aria-current={runId === run.id ? "true" : undefined}
                  className="break-words font-medium text-teal-900 underline-offset-4 hover:underline aria-current:underline"
                  onClick={(event) => {
                    if (
                      event.metaKey ||
                      event.ctrlKey ||
                      event.shiftKey ||
                      event.altKey
                    )
                      return;
                    event.preventDefault();
                    onSelect(run.id);
                  }}
                >
                  {run.workflowName}
                </a>
                <p className="text-slate-600">
                  v{run.versionNumber} · {run.triggerKind} ·{" "}
                  <time dateTime={new Date(run.acceptedAt).toISOString()}>
                    {new Date(run.acceptedAt).toLocaleString()}
                  </time>
                </p>
              </div>
              <span className="rounded-full bg-slate-100 px-2.5 py-0.5 font-medium capitalize">
                {statusText(run.status)}
              </span>
            </li>
          );
        })}
      </ul>
      {history.hasNextPage && (
        <button
          type="button"
          className="secondary-action"
          disabled={history.isFetching}
          onClick={() => void history.fetchNextPage()}
        >
          Load older runs
        </button>
      )}
    </section>
  );
}

interface Timeline {
  run: RunDetails;
  events: RunEvent[];
  nextCursor: number;
}

export function RunTimeline({
  workspacePath,
  runId,
  canEdit,
}: {
  workspacePath: string;
  runId: string;
  canEdit: boolean;
}) {
  const historyPath = `${workspacePath}/runs`;
  const path = `${historyPath}/${encodeURIComponent(runId)}`;
  const key = [path, "timeline"];
  const client = useQueryClient();
  const timeline = useQuery({
    queryKey: key,
    queryFn: async ({ signal }): Promise<Timeline> => {
      const previous = client.getQueryData<Timeline>(key);
      const run = await readJson<RunDetails>(path, { signal });
      const events = [...(previous?.events ?? [])];
      let nextCursor = previous?.nextCursor ?? 0;
      let page: RunEventPage;
      // Fetch events after the status so terminal reads include the closing event.
      do {
        page = await readJson<RunEventPage>(
          `${path}/events?after=${nextCursor}`,
          { signal },
        );
        events.push(...page.events);
        nextCursor = page.nextCursor;
      } while (page.hasMore);
      return { run, events, nextCursor };
    },
    refetchInterval: ({ state }) => {
      const current = state.data?.run;
      if (!current || current.finishedAt !== null || state.error) return false;
      return Date.now() - current.acceptedAt < 10_000 ? 1_000 : 15_000;
    },
  });
  const operationId = useRef<string | null>(null);
  const retry = useMutation({
    mutationFn: () => {
      operationId.current ??= crypto.randomUUID();
      return sendJson<{ runId: string }>(`${path}/retry`, "POST", {
        operationId: operationId.current,
      });
    },
    onSuccess: async () => {
      operationId.current = null;
      client.setQueryData<Timeline>(
        key,
        (snapshot) =>
          snapshot && {
            ...snapshot,
            run: { ...snapshot.run, retryEligible: false },
          },
      );
      await timeline.refetch();
      void client.invalidateQueries({ queryKey: [historyPath], exact: true });
    },
  });
  const run = timeline.data?.run;
  const finishedAt = run?.finishedAt;
  const details = useRef<HTMLElement>(null);
  useEffect(() => {
    details.current?.focus();
  }, []);
  useEffect(() => {
    if (typeof finishedAt === "number") {
      void client.invalidateQueries({ queryKey: [historyPath], exact: true });
    }
  }, [client, historyPath, finishedAt]);
  const steps = new Map(run?.steps.map((step) => [step.id, step.nodeId]));
  return (
    <section
      className="console-panel space-y-4"
      aria-label="Run details"
      ref={details}
      tabIndex={-1}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold">Run details</h2>
          <p role="status" className="text-sm font-medium">
            {run
              ? `Run ${statusText(run.status)}`
              : timeline.error
                ? "Run details unavailable"
                : "Loading run…"}
          </p>
          {run && (
            <p className="break-all text-sm text-slate-600">
              Version {run.workflowVersionId}
            </p>
          )}
        </div>
        {canEdit && run?.retryEligible && (
          <button
            type="button"
            className="primary-action"
            disabled={retry.isPending}
            onClick={() => retry.mutate()}
          >
            {retry.isPending ? "Retrying…" : "Retry failed step"}
          </button>
        )}
      </div>
      {retry.error && (
        <p role="alert" className="text-sm text-red-800">
          {retry.error.message}
        </p>
      )}
      {timeline.error && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-sm text-red-800">
            {timeline.error.message}
          </p>
          <button
            type="button"
            className="secondary-action"
            onClick={() => void timeline.refetch()}
          >
            Reload run details
          </button>
        </div>
      )}
      {run && (run.invoices.length > 0 || run.approvals.length > 0) && (
        <InvoiceReview
          invoices={run.invoices}
          approvals={run.approvals}
          canEdit={canEdit}
          path={path}
          refresh={async () => {
            await timeline.refetch();
            void client.invalidateQueries({
              queryKey: [historyPath],
              exact: true,
            });
          }}
        />
      )}
      {run && (
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <h3 className="mb-2 text-sm font-semibold">Step results</h3>
            <ul aria-label="Step results" className="space-y-2">
              {run.steps.map((step) => (
                <li
                  key={step.id}
                  className="rounded-md bg-slate-100 px-3 py-2 text-sm"
                >
                  <p>
                    <code>{step.nodeType}</code> · {statusText(step.status)}
                  </p>
                  {step.status === "succeeded" && (
                    <pre className="mt-1 overflow-auto">
                      {JSON.stringify(step.output, null, 2)}
                    </pre>
                  )}
                  {step.failureCode && <p>{statusText(step.failureCode)}</p>}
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
              {timeline.data?.events.map((event) => {
                const kind = statusText(event.kind);
                const node = event.stepRunId && steps.get(event.stepRunId);
                return (
                  <li key={event.seq}>
                    {event.seq}. {kind.charAt(0).toUpperCase() + kind.slice(1)}
                    {node && ` · ${node}`}
                  </li>
                );
              })}
            </ol>
          </div>
        </div>
      )}
    </section>
  );
}
