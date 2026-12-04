import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { WorkspaceAccess } from "./workspace-access";

const root = document.getElementById("root");

if (!root) {
  throw new Error("The FlowOps root element is missing.");
}

createRoot(root).render(
  <StrictMode>
    <main className="mx-auto max-w-6xl px-4 py-10 sm:px-6 lg:py-14">
      <h1 className="text-4xl font-semibold tracking-tight">FlowOps</h1>
      <p className="mt-3 text-slate-600">Workflow automation platform</p>
      <div className="mt-8 border-y border-slate-200 py-6">
        <WorkspaceAccess />
      </div>
      <nav className="mt-8 flex gap-5" aria-label="Developer resources">
        <a className="text-sky-800 underline" href="/api/health">
          API health
        </a>
        <a className="text-sky-800 underline" href="/api/openapi.json">
          OpenAPI specification
        </a>
      </nav>
    </main>
  </StrictMode>,
);
