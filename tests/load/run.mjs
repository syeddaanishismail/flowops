import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createLocalWorkers } from "../support/local-workers.cjs";

const graph = {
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

const { server, start, signedInWorkspace } = createLocalWorkers();

async function provisionWorkflow(origin) {
  const actor = await signedInWorkspace();
  const workspacePath = `/api/workspaces/${actor.workspaceId}`;
  const cookie = `better-auth.session_token=${actor.cookie}`;
  const headers = {
    Cookie: cookie,
    Origin: origin,
    "Content-Type": "application/json",
  };
  async function write(method, path, data, expectedStatus) {
    const response = await server.fetch(path, {
      method,
      headers,
      body: JSON.stringify(data),
    });
    if (response.status !== expectedStatus) {
      throw new Error(
        `Benchmark setup failed for ${method} ${path} (HTTP ${response.status})`,
      );
    }
    return response.json();
  }

  const draft = await write(
    "POST",
    `${workspacePath}/workflows`,
    { name: "Load test" },
    201,
  );
  const workflowPath = `${workspacePath}/workflows/${draft.id}`;
  const saved = await write(
    "PUT",
    `${workflowPath}/draft`,
    { expectedRevision: draft.revision, graph },
    200,
  );
  const published = await write(
    "POST",
    `${workflowPath}/publish`,
    { expectedRevision: saved.revision },
    201,
  );
  const endpoint = await write(
    "PUT",
    `${workflowPath}/triggers/webhook`,
    { expectedRevision: 0 },
    200,
  );
  return {
    cookie,
    endpointId: endpoint.id,
    signingSecret: endpoint.secret,
    versionId: published.id,
    workspacePath,
  };
}

function runK6(fixture) {
  const script = fileURLToPath(new URL("webhook.js", import.meta.url));
  return new Promise((resolve, reject) => {
    const child = spawn("k6", ["run", "--no-usage-report", script], {
      env: { ...process.env, FLOWOPS_LOAD_FIXTURE: JSON.stringify(fixture) },
      stdio: ["ignore", "inherit", "inherit"],
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (signal) reject(new Error(`k6 stopped on ${signal}`));
      else resolve(code);
    });
  });
}

try {
  const origin = await start();
  // A workspace per VU stays within the normal daily admission caps.
  const workspaces = [
    await provisionWorkflow(origin),
    await provisionWorkflow(origin),
  ];
  process.exitCode = await runK6({ origin, workspaces });
} catch (error) {
  console.error(
    error.code === "ENOENT"
      ? "Install k6 on your PATH before running the benchmark."
      : error.message,
  );
  process.exitCode = 1;
} finally {
  await server.close();
}
