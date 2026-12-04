import { type Workspace, workspaceNameLimit } from "@flowops/core/workspaces";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createAuthClient } from "better-auth/react";
import { type FormEvent, useEffect, useState } from "react";
import { WorkflowWorkspace } from "./workflow-workspace";

const auth = createAuthClient();
const button =
  "rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-60";

export function WorkspaceAccess() {
  const {
    data: session,
    isPending,
    error: sessionError,
    refetch,
  } = auth.useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function signIn() {
    setBusy(true);
    setError("");
    try {
      const response = await auth.signIn.social({
        provider: "github",
        callbackURL: "/",
        errorCallbackURL: "/?auth=failed",
      });
      if (response.error) setError("GitHub sign-in failed. Try again.");
    } catch {
      setError("GitHub sign-in failed. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    setBusy(true);
    setError("");
    try {
      const response = await auth.signOut();
      if (response.error) setError("Could not sign out. Try again.");
    } catch {
      setError("Could not sign out. Try again.");
    } finally {
      setBusy(false);
    }
  }

  if (isPending) return <p role="status">Checking sign-in…</p>;
  if (sessionError) {
    return (
      <div className="space-y-3">
        <p role="status" className="text-slate-600">
          GitHub sign-in is unavailable.
        </p>
        <button type="button" className={button} onClick={() => void refetch()}>
          Retry
        </button>
      </div>
    );
  }
  if (!session) {
    const callbackFailed =
      new URLSearchParams(window.location.search).get("auth") === "failed";
    return (
      <div className="space-y-3">
        <button
          type="button"
          disabled={busy}
          className={button}
          onClick={signIn}
        >
          Sign in with GitHub
        </button>
        {(error || callbackFailed) && (
          <p role="alert">{error || "GitHub sign-in failed. Try again."}</p>
        )}
      </div>
    );
  }

  return (
    <section aria-label="Workspace access" className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-slate-600">
          Signed in as <strong>{session.user.name}</strong>
        </p>
        <button
          type="button"
          className="text-sm underline"
          disabled={busy}
          onClick={signOut}
        >
          Sign out
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      <SignedInWorkspaces key={session.user.id} />
    </section>
  );
}

function SignedInWorkspaces() {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: false, refetchOnWindowFocus: false },
        },
      }),
  );
  return (
    <QueryClientProvider client={client}>
      <Workspaces />
    </QueryClientProvider>
  );
}

function Workspaces() {
  const [workspaces, setWorkspaces] = useState<Workspace[] | null>(null);
  const [selectedId, setSelectedId] = useState(() =>
    new URLSearchParams(window.location.search).get("workspace"),
  );
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [hasLoadError, setHasLoadError] = useState(false);
  const [createError, setCreateError] = useState("");
  useEffect(() => {
    if (hasLoadError || workspaces !== null) return;
    const controller = new AbortController();
    fetch("/api/workspaces", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Workspace request failed");
        const result: { workspaces: Workspace[] } = await response.json();
        if (!controller.signal.aborted) setWorkspaces(result.workspaces);
      })
      .catch(() => {
        if (!controller.signal.aborted) setHasLoadError(true);
      });
    return () => controller.abort();
  }, [hasLoadError, workspaces]);

  async function createWorkspace(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setCreating(true);
    setCreateError("");
    try {
      const response = await fetch("/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      if (!response.ok) throw new Error("Workspace creation failed");
      const created: Workspace = await response.json();
      setWorkspaces([created]);
    } catch {
      setCreateError("Could not create the workspace. Try again.");
    } finally {
      setCreating(false);
    }
  }

  if (hasLoadError) {
    return (
      <div className="space-y-3">
        <p role="alert">Could not load your workspaces.</p>
        <button
          type="button"
          className={button}
          onClick={() => setHasLoadError(false)}
        >
          Retry
        </button>
      </div>
    );
  }
  if (!workspaces) return <p role="status">Loading workspaces…</p>;
  if (!workspaces.length) {
    return (
      <form className="space-y-3" onSubmit={createWorkspace}>
        <h2 className="text-lg font-semibold">Create your workspace</h2>
        <label className="block text-sm font-medium" htmlFor="workspace-name">
          Workspace name
        </label>
        <input
          id="workspace-name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          maxLength={workspaceNameLimit}
          required
          autoComplete="off"
          className="block w-full rounded-md border border-slate-400 px-3 py-2"
        />
        <button
          type="submit"
          className={button}
          disabled={creating || !name.trim()}
        >
          Create workspace
        </button>
        {createError && <p role="alert">{createError}</p>}
      </form>
    );
  }
  const selected =
    workspaces.find(({ id }) => id === selectedId) ?? workspaces[0];
  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-lg font-semibold">Workspaces</h2>
        <ul className="mt-2 divide-y divide-slate-200 rounded-md border border-slate-200">
          {workspaces.map((workspace) => (
            <li key={workspace.id}>
              <button
                type="button"
                aria-pressed={workspace.id === selected.id}
                className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left hover:bg-slate-50 aria-pressed:bg-slate-100"
                onClick={() => {
                  if (workspace.id === selected.id) return;
                  const url = new URL(window.location.href);
                  url.searchParams.set("workspace", workspace.id);
                  url.searchParams.delete("workflow");
                  url.searchParams.delete("run");
                  window.history.replaceState(null, "", url);
                  setSelectedId(workspace.id);
                }}
              >
                <span className="font-medium">{workspace.name}</span>
                <span className="text-sm capitalize text-slate-600">
                  {workspace.role}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>
      <WorkflowWorkspace key={selected.id} workspace={selected} />
    </div>
  );
}
