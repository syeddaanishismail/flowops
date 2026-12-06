import { createHmac, randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createLocalWorkers } from "../support/local-workers.cjs";

const { server, start, signedInWorkspace } = createLocalWorkers();
let origin: string;

test.beforeAll(async () => {
  origin = await start();
});

test("saves one invoice from duplicate signed deliveries and resumes the original run after approval", async ({
  page,
}) => {
  const actor = await signedInWorkspace();
  await page.context().addCookies([
    {
      name: "better-auth.session_token",
      value: actor.cookie,
      url: origin,
      httpOnly: true,
    },
  ]);
  await page.goto(origin);
  await page.getByRole("button", { name: "Save invoice sample" }).click();
  await page.getByRole("button", { name: "Publish workflow" }).click();
  await expect(
    page.getByText("Published version 1", { exact: true }),
  ).toBeVisible();
  const workflow = new URL(page.url()).searchParams.get("workflow");
  const workspace = `/api/workspaces/${actor.workspaceId}`;
  const headers = {
    Cookie: `better-auth.session_token=${actor.cookie}`,
    "Content-Type": "application/json",
    Origin: origin,
  };
  const response = await server.fetch(
    `${workspace}/workflows/${workflow}/triggers/webhook`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({ expectedRevision: 0 }),
    },
  );
  expect(response.status).toBe(200);
  const { id, secret: signingSecret } = (await response.json()) as {
    id: string;
    secret: string;
  };
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const delivery = "invoice-e2e";
  const body = JSON.stringify({
    invoiceText:
      "Invoice INV-DEMO-001\nVendor: Northwind Office\nDate: 2026-12-04\nTotal: USD 1,250.00",
  });
  const signature = createHmac("sha256", signingSecret)
    .update(`${timestamp}.${delivery}.${body}`)
    .digest("hex");
  const send = () =>
    server.fetch(`/hooks/${id}`, {
      method: "POST",
      body,
      headers: {
        "Content-Type": "application/json",
        "X-FlowOps-Timestamp": timestamp,
        "X-FlowOps-Delivery": delivery,
        "X-FlowOps-Signature": `v1=${signature}`,
      },
    });
  const [first, duplicate] = await Promise.all([send(), send()]);
  expect(first.status).toBe(202);
  expect(duplicate.status).toBe(202);
  const accepted = (await first.json()) as {
    id: string;
    workflowVersionId: string;
  };
  expect(await duplicate.json()).toEqual(accepted);
  await page.getByRole("button", { name: "Refresh runs" }).click();
  const history = page.getByRole("region", { name: "Run history" });
  await expect(
    history.getByRole("link", { name: "Invoice sample" }),
  ).toHaveCount(1);
  await history.getByRole("link", { name: "Invoice sample" }).click();
  const run = page.getByRole("region", { name: "Run details" });
  await expect(run.getByRole("status")).toHaveText("Run waiting for approval", {
    timeout: 20_000,
  });
  const runId = accepted.id;
  const workflowPath = `${workspace}/workflows/${workflow}`;
  const draftResponse = await server.fetch(`${workflowPath}/draft`, {
    headers,
  });
  expect(draftResponse.status).toBe(200);
  const { revision } = (await draftResponse.json()) as { revision: number };
  const replacement = await server.fetch(`${workflowPath}/draft`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      expectedRevision: revision,
      graph: {
        schemaVersion: 1,
        nodes: [
          {
            id: "replacement",
            type: "passthrough",
            configVersion: 1,
            config: {},
          },
        ],
        edges: [],
      },
    }),
  });
  expect(replacement.status).toBe(200);
  const saved = (await replacement.json()) as { revision: number };
  const publication = await server.fetch(`${workflowPath}/publish`, {
    method: "POST",
    headers,
    body: JSON.stringify({ expectedRevision: saved.revision }),
  });
  expect(publication.status).toBe(201);
  expect(await publication.json()).toMatchObject({ number: 2 });

  await page.reload();
  const invoices = run.getByRole("region", { name: "Invoices" });
  await expect(
    invoices.getByText("INV-DEMO-001", { exact: true }),
  ).toBeVisible();
  await expect(
    invoices.getByText("Northwind Office", { exact: true }),
  ).toBeVisible();
  const viewer = await signedInWorkspace();
  const viewerHeaders = {
    ...headers,
    Cookie: `better-auth.session_token=${viewer.cookie}`,
  };
  const runPath = `${workspace}/runs/${runId}`;
  const visible = await server.fetch(runPath, { headers });
  expect(visible.status).toBe(200);
  const snapshot = (await visible.json()) as { approvals: [{ id: string }] };
  const decisionPath = `${runPath}/approvals/${snapshot.approvals[0].id}/decision`;
  const approval = {
    method: "POST",
    headers: viewerHeaders,
    body: JSON.stringify({ decision: "approved", operationId: randomUUID() }),
  };
  const retry = {
    method: "POST",
    headers: viewerHeaders,
    body: JSON.stringify({ operationId: randomUUID() }),
  };
  expect((await server.fetch(runPath, { headers: viewerHeaders })).status).toBe(
    404,
  );
  expect((await server.fetch(decisionPath, approval)).status).toBe(404);
  expect((await server.fetch(`${runPath}/retry`, retry)).status).toBe(404);
  const { DB } = await server.getWorker().getEnv();
  const now = Date.now();
  await DB.prepare(
    "INSERT INTO memberships (workspace_id, user_id, role, created_at_ms, updated_at_ms) VALUES (?, ?, 'viewer', ?, ?)",
  )
    .bind(actor.workspaceId, viewer.userId, now, now)
    .run();
  expect((await server.fetch(runPath, { headers: viewerHeaders })).status).toBe(
    200,
  );
  expect((await server.fetch(decisionPath, approval)).status).toBe(404);
  expect((await server.fetch(`${runPath}/retry`, retry)).status).toBe(404);
  const submitted = page.waitForRequest(
    (request) =>
      request.method() === "POST" && request.url().endsWith("/decision"),
  );
  await run.getByRole("button", { name: "Approve invoice" }).click();
  const decision = (await submitted).postData();
  await expect(run.getByRole("status")).toHaveText("Run succeeded", {
    timeout: 20_000,
  });
  expect(new URL(page.url()).searchParams.get("run")).toBe(runId);
  await expect(invoices.getByText("INV-DEMO-001", { exact: true })).toHaveCount(
    1,
  );
  await expect(
    run.getByLabel("Run timeline").getByText(/Approval approved/),
  ).toBeVisible();
  await expect(
    run.getByLabel("Step results").getByRole("listitem").last(),
  ).toContainText("passthrough · succeeded");
  const replay = await server.fetch(decisionPath, {
    method: "POST",
    headers,
    body: decision,
  });
  expect(replay.status).toBe(200);
  const finished = await server.fetch(runPath, { headers });
  expect(await finished.json()).toMatchObject({
    status: "succeeded",
    workflowVersionId: accepted.workflowVersionId,
    approvals: [{ id: snapshot.approvals[0].id, status: "approved" }],
  });
  const timeline = await server.fetch(`${runPath}/events`, { headers });
  const { events } = (await timeline.json()) as { events: { kind: string }[] };
  expect(
    events.filter(({ kind }) => kind === "approval_approved"),
  ).toHaveLength(1);
});

test.afterAll(() => server.close());

test("publishes and runs the two-step sample in the signed-in browser", async ({
  page,
}) => {
  const actor = await signedInWorkspace();
  await page.context().addCookies([
    {
      name: "better-auth.session_token",
      value: actor.cookie,
      url: origin,
      httpOnly: true,
    },
  ]);
  await page.goto(origin);
  await expect(page.getByText("Signed in as")).toContainText("Fixture Owner");
  await page.getByRole("button", { name: "Save sample draft" }).click();
  await page.getByRole("button", { name: "Publish workflow" }).click();
  await expect(
    page.getByText("Published version 1", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Run workflow" }).click();
  const run = page.getByRole("region", { name: "Run details" });
  await expect(run.getByRole("status")).toHaveText("Run succeeded", {
    timeout: 20_000,
  });
  await expect(run.getByLabel("Step results").getByRole("listitem")).toHaveText(
    [/constant.*"total": 42/s, /passthrough.*"total": 42/s],
  );
  const events = run.getByLabel("Run timeline").getByRole("listitem");
  const timeline = [
    "1. Run accepted · start",
    "2. Step claimed · start",
    "3. Step succeeded · start",
    "4. Step claimed · finish",
    "5. Step succeeded · finish",
  ];
  await expect(events).toHaveText(timeline);
  await page.reload();
  await expect(run.getByRole("status")).toHaveText("Run succeeded");
  await expect(events).toHaveText(timeline);
});

test("enforces workspace roles, revision checks, and idempotency over HTTP", async () => {
  const owner = await signedInWorkspace();
  const member = await signedInWorkspace();
  const workspacePath = `/api/workspaces/${owner.workspaceId}`;
  const workflowsPath = `${workspacePath}/workflows`;
  const ownerHeaders = { Cookie: `better-auth.session_token=${owner.cookie}` };
  const memberHeaders = {
    Cookie: `better-auth.session_token=${member.cookie}`,
  };
  const writeHeaders = {
    ...ownerHeaders,
    Origin: origin,
    "Content-Type": "application/json",
  };

  const specification = await server.fetch("/api/openapi.json");
  expect(specification.status).toBe(200);
  expect(await specification.json()).toMatchObject({
    paths: {
      "/hooks/{endpointId}": { post: expect.any(Object) },
      "/api/workspaces/{workspaceId}/workflows/{workflowId}/triggers": {
        get: expect.any(Object),
      },
      "/api/workspaces/{workspaceId}/workflows": { post: expect.any(Object) },
      "/api/workspaces/{workspaceId}/workflows/{workflowId}/draft": {
        get: expect.any(Object),
        put: expect.any(Object),
      },
      "/api/workspaces/{workspaceId}/workflows/{workflowId}/publish": {
        post: expect.any(Object),
      },
      "/api/workspaces/{workspaceId}/workflows/{workflowId}/runs": {
        post: expect.any(Object),
      },
      "/api/workspaces/{workspaceId}/runs/{runId}": { get: expect.any(Object) },
      "/api/workspaces/{workspaceId}/runs/{runId}/events": {
        get: expect.any(Object),
      },
    },
  });

  const created = await server.fetch(workflowsPath, {
    method: "POST",
    headers: writeHeaders,
    body: JSON.stringify({ name: "HTTP contract fixture" }),
  });
  expect(created.status).toBe(201);
  const draft = (await created.json()) as { id: string; revision: number };
  const draftPath = `${workflowsPath}/${draft.id}/draft`;
  const publishPath = `${workflowsPath}/${draft.id}/publish`;
  const startPath = `${workflowsPath}/${draft.id}/runs`;
  expect((await server.fetch(draftPath)).status).toBe(401);
  expect(
    (await server.fetch(draftPath, { headers: memberHeaders })).status,
  ).toBe(404);
  const draftResponse = await server.fetch(draftPath, {
    headers: ownerHeaders,
  });
  expect(draftResponse.headers.get("Cache-Control")).toBe("no-store");
  expect(await draftResponse.json()).toMatchObject(draft);

  const invalidGraph = await server.fetch(draftPath, {
    method: "PUT",
    headers: writeHeaders,
    body: JSON.stringify({
      expectedRevision: draft.revision,
      graph: { schemaVersion: 1, nodes: [], edges: [{ source: "start" }] },
    }),
  });
  expect(invalidGraph.status).toBe(422);

  const save = {
    method: "PUT",
    headers: writeHeaders,
    body: JSON.stringify({
      expectedRevision: draft.revision,
      graph: {
        schemaVersion: 1,
        nodes: [
          {
            id: "start",
            type: "constant",
            configVersion: 1,
            config: { value: "saved" },
          },
        ],
        edges: [],
      },
    }),
  };
  const blocked = await server.fetch(draftPath, {
    ...save,
    headers: { ...writeHeaders, Origin: "https://other.test" },
  });
  expect(blocked.status).toBe(403);
  const saved = await server.fetch(draftPath, save);
  expect(saved.status).toBe(200);
  const stale = await server.fetch(draftPath, save);
  expect(stale.status).toBe(409);
  const revision = draft.revision + 1;
  expect(await stale.json()).toMatchObject({ currentRevision: revision });

  const publish = {
    method: "POST",
    headers: writeHeaders,
    body: JSON.stringify({ expectedRevision: revision }),
  };
  const published = await server.fetch(publishPath, publish);
  expect(published.status).toBe(201);
  const version = (await published.json()) as { id: string };
  const replayedPublication = await server.fetch(publishPath, publish);
  expect(replayedPublication.status).toBe(200);
  expect(await replayedPublication.json()).toEqual(version);

  const start = {
    method: "POST",
    headers: { ...writeHeaders, "Idempotency-Key": "http-contract" },
    body: JSON.stringify({ input: {} }),
  };
  const accepted = await server.fetch(startPath, start);
  expect(accepted.status).toBe(202);
  const run = (await accepted.json()) as {
    id: string;
    workflowVersionId: string;
    acceptedAt: number;
  };
  expect(run.workflowVersionId).toBe(version.id);
  const replayedRun = await server.fetch(startPath, start);
  expect(replayedRun.status).toBe(202);
  expect(await replayedRun.json()).toEqual(run);
  const conflict = await server.fetch(startPath, {
    ...start,
    body: JSON.stringify({ input: { changed: true } }),
  });
  expect(conflict.status).toBe(409);

  const runPath = `${workspacePath}/runs/${run.id}`;
  const historyPath = `${workspacePath}/runs`;
  expect(
    (await server.fetch(historyPath, { headers: memberHeaders })).status,
  ).toBe(404);
  expect((await server.fetch(runPath, { headers: memberHeaders })).status).toBe(
    404,
  );
  expect(
    (await server.fetch(`${runPath}/events`, { headers: memberHeaders }))
      .status,
  ).toBe(404);
  const { DB } = await server.getWorker().getEnv();
  await DB.prepare(
    "INSERT INTO memberships (workspace_id, user_id, role, created_at_ms, updated_at_ms) VALUES (?, ?, 'viewer', ?, ?)",
  )
    .bind(owner.workspaceId, member.userId, Date.now(), Date.now())
    .run();
  expect((await server.fetch(runPath, { headers: memberHeaders })).status).toBe(
    200,
  );
  const history = await server.fetch(`${historyPath}?limit=1`, {
    headers: memberHeaders,
  });
  expect(history.status).toBe(200);
  expect(await history.json()).toMatchObject({
    runs: [
      { id: run.id, workflowName: "HTTP contract fixture", versionNumber: 1 },
    ],
    nextCursor: null,
  });
  const secondRun = await server.fetch(startPath, {
    ...start,
    headers: { ...start.headers, "Idempotency-Key": "history-tiebreaker" },
  });
  expect(secondRun.status).toBe(202);
  const { id: secondId } = (await secondRun.json()) as { id: string };
  await DB.prepare("UPDATE runs SET accepted_at_ms = ? WHERE id = ?")
    .bind(run.acceptedAt, secondId)
    .run();
  const newest = await server.fetch(`${historyPath}?limit=1`, {
    headers: memberHeaders,
  });
  const [newerId, olderId] = [run.id, secondId].sort().reverse();
  expect(await newest.json()).toMatchObject({
    runs: [{ id: newerId }],
    nextCursor: { acceptedAt: run.acceptedAt, id: newerId },
  });
  const older = await server.fetch(
    `${historyPath}?limit=1&before=${run.acceptedAt}:${newerId}`,
    { headers: memberHeaders },
  );
  expect(await older.json()).toMatchObject({
    runs: [{ id: olderId }],
    nextCursor: null,
  });
  const visible = await server.fetch(workflowsPath, { headers: memberHeaders });
  expect(await visible.json()).toMatchObject({
    workflows: [{ id: draft.id, publishedVersionId: version.id }],
  });
  const publishedPath = `${workflowsPath}/${draft.id}/published`;
  expect(
    (await server.fetch(publishedPath, { headers: memberHeaders })).status,
  ).toBe(200);
  const triggerPath = `${workflowsPath}/${draft.id}/triggers`;
  expect(
    (await server.fetch(triggerPath, { headers: memberHeaders })).status,
  ).toBe(404);
  expect(
    (
      await server.fetch(`${triggerPath}/webhook`, {
        method: "PUT",
        headers: { ...writeHeaders, ...memberHeaders },
        body: JSON.stringify({ expectedRevision: 0 }),
      })
    ).status,
  ).toBe(404);
  const retryPath = `${runPath}/retry`;
  expect(
    (
      await server.fetch(retryPath, {
        method: "POST",
        headers: { ...writeHeaders, ...memberHeaders },
        body: JSON.stringify({ operationId: randomUUID() }),
      })
    ).status,
  ).toBe(404);
  const firstPage = await server.fetch(`${runPath}/events?after=0&limit=1`, {
    headers: memberHeaders,
  });
  expect(firstPage.status).toBe(200);
  expect(await firstPage.json()).toMatchObject({
    events: [{ seq: 1, kind: "run_accepted" }],
    nextCursor: 1,
  });
  expect(
    (
      await server.fetch(`${runPath}/events?limit=101`, {
        headers: memberHeaders,
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await server.fetch(startPath, {
        ...start,
        headers: { ...start.headers, ...memberHeaders },
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await server.fetch(publishPath, {
        ...publish,
        headers: { ...publish.headers, ...memberHeaders },
      })
    ).status,
  ).toBe(404);
});

test("builds a graph, reopens its draft, and finds the result in run history", async ({
  page,
}) => {
  const actor = await signedInWorkspace();
  await page.context().addCookies([
    {
      name: "better-auth.session_token",
      value: actor.cookie,
      url: origin,
      httpOnly: true,
    },
  ]);
  await page.goto(origin);
  await page
    .getByRole("textbox", { name: "Workflow name" })
    .fill("Canvas workflow");
  await page.getByRole("button", { name: "Create workflow" }).click();
  await page.getByRole("button", { name: "Add constant" }).click();
  await page
    .getByRole("textbox", { name: "Constant value (JSON)" })
    .fill('{"amount":17}');
  await page.getByRole("button", { name: "Add passthrough" }).click();
  await page.getByLabel("Connect from").selectOption({ label: "Constant 1" });
  await page.getByLabel("Connect to").selectOption({ label: "Passthrough 2" });
  await page.getByRole("button", { name: "Connect steps" }).click();
  const canvas = page.getByRole("region", { name: "Workflow canvas" });
  await canvas.getByRole("button", { name: "Fit View" }).click();
  const node = canvas.getByText("Constant 1", { exact: true });
  await node.scrollIntoViewIfNeeded();
  const box = await node.boundingBox();
  if (!box) throw new Error("Expected a node on the workflow canvas.");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    box.x + box.width / 2 + 24,
    box.y + box.height / 2 + 24,
    { steps: 5 },
  );
  await page.mouse.up();
  const savedRequest = page.waitForRequest(
    (request) => request.method() === "PUT" && request.url().endsWith("/draft"),
  );
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  const saved = (await savedRequest).postDataJSON();
  expect(saved.graph.nodes[0].position).not.toEqual({ x: 0, y: 0 });
  await expect(
    page.getByText("Draft revision 2 saved", { exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Canvas workflow" }),
  ).toBeVisible();
  await expect(
    page.getByText("Constant 1 → Passthrough 2", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Publish workflow" }).click();
  await page.getByRole("button", { name: "Run workflow" }).click();
  const run = page.getByRole("region", { name: "Run details" });
  await expect(run.getByRole("status")).toHaveText("Run succeeded", {
    timeout: 20_000,
  });
  await expect(run.getByLabel("Step results").getByRole("listitem")).toHaveText(
    [/constant.*"amount": 17/s, /passthrough.*"amount": 17/s],
  );
  const history = page.getByRole("region", { name: "Run history" });
  await expect(
    history.getByText("Canvas workflow", { exact: true }),
  ).toBeVisible();
  await history.getByRole("link", { name: "Canvas workflow" }).click();
  await expect(run.getByRole("status")).toHaveText("Run succeeded");
});

test("retries an exhausted step from run details and keeps the original run", async ({
  page,
}) => {
  const actor = await signedInWorkspace();
  await page.context().addCookies([
    {
      name: "better-auth.session_token",
      value: actor.cookie,
      url: origin,
      httpOnly: true,
    },
  ]);
  await page.goto(origin);
  await page.getByRole("button", { name: "Save sample draft" }).click();
  await page.getByRole("button", { name: "Publish workflow" }).click();
  await page.getByRole("button", { name: "Run workflow" }).click();
  const details = page.getByRole("region", { name: "Run details" });
  await expect(details.getByRole("status")).toHaveText("Run succeeded", {
    timeout: 20_000,
  });
  const runId = new URL(page.url()).searchParams.get("run");
  expect(runId).toBeTruthy();
  const version = await details.getByText(/^Version /).textContent();
  const { DB } = await server.getWorker().getEnv();
  // Seed an exhausted final attempt while preserving the predecessor and the pinned version.
  await DB.batch([
    DB.prepare("UPDATE runs SET status = 'failed' WHERE id = ?").bind(runId),
    DB.prepare(
      "UPDATE step_runs SET status = 'failed', failure_code = 'execution_exhausted', output_json = NULL WHERE run_id = ? AND node_id = 'finish'",
    ).bind(runId),
    DB.prepare(`
      UPDATE run_events SET kind = 'step_failed',
        detail_json = json_set(detail_json, '$.failureCode', 'execution_exhausted')
      WHERE run_id = ? AND kind = 'step_succeeded'
        AND step_run_id = (SELECT id FROM step_runs WHERE run_id = ? AND node_id = 'finish')
    `).bind(runId, runId),
    DB.prepare(`
      UPDATE step_attempts SET status = 'retryable_failure', error_code = 'node_transient_failure'
      WHERE run_id = ? AND step_run_id = (SELECT id FROM step_runs WHERE run_id = ? AND node_id = 'finish')
    `).bind(runId, runId),
  ]);
  await page.reload();
  await expect(details.getByRole("status")).toHaveText("Run failed");
  const retryButton = details.getByRole("button", {
    name: "Retry failed step",
  });
  const request = page.waitForRequest(
    (request) =>
      request.url().endsWith("/retry") && request.method() === "POST",
  );
  await retryButton.click();
  const retry = await request;
  await expect(details.getByRole("status")).toHaveText("Run succeeded", {
    timeout: 20_000,
  });
  await expect(retryButton).toHaveCount(0);
  await expect(details.getByText(/^Version /)).toHaveText(version ?? "");
  expect(new URL(page.url()).searchParams.get("run")).toBe(runId);
  const events = details.getByLabel("Run timeline");
  await expect(
    events.getByText(/Step manually retried · finish/),
  ).toBeVisible();
  await expect(events.getByText(/Step claimed · start/)).toHaveCount(1);
  await expect(
    details.getByLabel("Step results").getByRole("listitem"),
  ).toHaveText([/constant.*"total": 42/s, /passthrough.*"total": 42/s]);
  const headers = {
    Cookie: `better-auth.session_token=${actor.cookie}`,
    Origin: origin,
    "Content-Type": "application/json",
  };
  const replayed = await server.fetch(new URL(retry.url()).pathname, {
    method: "POST",
    headers,
    body: retry.postData(),
  });
  expect(replayed.status).toBe(202);
  const second = await server.fetch(new URL(retry.url()).pathname, {
    method: "POST",
    headers,
    body: JSON.stringify({ operationId: randomUUID() }),
  });
  expect(second.status).toBe(409);
});

async function publishedSample(page: import("@playwright/test").Page) {
  const actor = await signedInWorkspace();
  await page
    .context()
    .addCookies([
      { name: "better-auth.session_token", value: actor.cookie, url: origin },
    ]);
  await page.goto(origin);
  await page.getByRole("button", { name: "Save sample draft" }).click();
  await page.getByRole("button", { name: "Publish workflow" }).click();
  await expect(
    page.getByText("Published version 1", { exact: true }),
  ).toBeVisible();
  const workflowId = new URL(page.url()).searchParams.get("workflow");
  if (!workflowId)
    throw new Error("Expected a published workflow in the browser URL");
  const workspace = `/api/workspaces/${actor.workspaceId}`;
  const path = `${workspace}/workflows/${workflowId}/triggers`;
  const headers = {
    Cookie: `better-auth.session_token=${actor.cookie}`,
    Origin: origin,
    "Content-Type": "application/json",
  };
  return { actor, workspace, path, headers };
}

test("accepts one run for duplicate signed webhook deliveries", async ({
  page,
}) => {
  const { path, headers } = await publishedSample(page);
  const response = await server.fetch(`${path}/webhook`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ expectedRevision: 0 }),
  });
  expect(response.status).toBe(200);
  const { id, secret: signingSecret } = (await response.json()) as {
    id: string;
    secret: string;
  };
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const delivery = "local-delivery";
  const body = '{"total":17}';
  function sign(
    payload: string,
    key = signingSecret,
    time = timestamp,
    deliveryId = delivery,
  ) {
    const signature = createHmac("sha256", key)
      .update(`${time}.${deliveryId}.${payload}`)
      .digest("hex");
    return {
      method: "POST",
      body: payload,
      headers: {
        "Content-Type": "application/json",
        "X-FlowOps-Timestamp": time,
        "X-FlowOps-Delivery": deliveryId,
        "X-FlowOps-Signature": `v1=${signature}`,
      },
    };
  }
  const signed = sign(body);
  const late = await server.fetch(
    `/hooks/${id}`,
    sign(body, signingSecret, String(Number(timestamp) - 301)),
  );
  expect(late.status).toBe(401);
  const invalid = await server.fetch(`/hooks/${id}`, {
    ...signed,
    body: '{"total":18}',
  });
  expect(invalid.status).toBe(401);
  const [first, replay] = await Promise.all([
    server.fetch(`/hooks/${id}`, signed),
    server.fetch(`/hooks/${id}`, signed),
  ]);
  expect(first.status).toBe(202);
  expect(replay.status).toBe(202);
  const run = await first.json();
  expect(await replay.json()).toEqual(run);
  const { DB } = await server.getWorker().getEnv();
  await DB.prepare(
    "UPDATE storage_control SET intake_paused = 1 WHERE id = 1",
  ).run();
  try {
    const paused = await server.fetch(
      `/hooks/${id}`,
      sign(body, signingSecret, timestamp, "new-while-paused"),
    );
    expect(paused.status).toBe(503);
    const existing = await server.fetch(`/hooks/${id}`, signed);
    expect(existing.status).toBe(202);
    expect(await existing.json()).toEqual(run);
  } finally {
    await DB.prepare(
      "UPDATE storage_control SET intake_paused = 0 WHERE id = 1",
    ).run();
  }
  expect(
    (await server.fetch(`/hooks/${id}`, sign('{"total":18}'))).status,
  ).toBe(409);

  await page.getByText("Triggers", { exact: true }).click();
  const webhook = page.getByRole("region", { name: "Webhook" });
  await expect(
    webhook.getByRole("textbox", { name: "Webhook URL" }),
  ).toHaveValue(`${origin}/hooks/${id}`);
  const secretField = webhook.getByRole("textbox", { name: "Signing secret" });
  await expect(secretField).toHaveCount(0);
  await webhook.getByRole("button", { name: "Rotate signing secret" }).click();
  await expect(secretField).toBeVisible();
  const rotated = await secretField.inputValue();
  expect(rotated).not.toBe(signingSecret);
  expect((await server.fetch(`/hooks/${id}`, signed)).status).toBe(401);
  const rotatedReplay = await server.fetch(
    `/hooks/${id}`,
    sign('{"total": 17}', rotated),
  );
  expect(rotatedReplay.status).toBe(202);
  expect(await rotatedReplay.json()).toEqual(run);
  await webhook.getByRole("button", { name: "Revoke webhook" }).click();
  await expect(
    webhook.getByRole("button", { name: "Enable webhook" }),
  ).toBeVisible();
  expect((await server.fetch(`/hooks/${id}`, sign(body, rotated))).status).toBe(
    401,
  );

  await page.getByRole("button", { name: "Refresh runs" }).click();
  const history = page.getByRole("region", { name: "Run history" });
  const entry = history.getByRole("link", { name: "Two-step sample" });
  await expect(entry).toHaveCount(1);
  await entry.click();
  await expect(
    page.getByRole("region", { name: "Run details" }).getByRole("status"),
  ).toHaveText("Run succeeded", { timeout: 20_000 });
});

test("coalesces missed scheduled ticks and commits schedule advancement with the run", async ({
  page,
}) => {
  const { workspace, path, headers } = await publishedSample(page);
  await page.getByText("Triggers", { exact: true }).click();
  const form = page.getByRole("form", { name: "UTC schedule" });
  await form
    .getByRole("textbox", { name: "Cron expression" })
    .fill("* * * * *");
  await form
    .getByRole("textbox", { name: "Scheduled input (JSON)" })
    .fill('{"total":123}');
  await form.getByRole("checkbox", { name: "Enable schedule" }).check();
  await form.getByRole("button", { name: "Save schedule" }).click();
  await expect(form.getByText(/^Next run /)).toBeVisible();

  async function settings() {
    const response = await server.fetch(path, { headers });
    expect(response.status).toBe(200);
    return (await response.json()) as {
      schedule: {
        id: string;
        revision: number;
        nextDueAt: number | null;
        enabled: boolean;
      };
    };
  }
  const initial = (await settings()).schedule;
  if (initial.nextDueAt === null)
    throw new Error("Expected an enabled schedule");
  const delayed = initial.nextDueAt + 3 * 60_000;
  const worker = server.getWorker("flowops-execution");
  const tick = () =>
    worker.scheduled({ cron: "* * * * *", scheduledTime: new Date(delayed) });
  const { DB } = await server.getWorker().getEnv();
  await DB.prepare(
    "UPDATE storage_control SET intake_paused = 1 WHERE id = 1",
  ).run();
  try {
    expect((await tick()).outcome).toBe("ok");
    expect((await settings()).schedule.nextDueAt).toBe(initial.nextDueAt);
    const history = await server.fetch(`${workspace}/runs`, { headers });
    expect(await history.json()).toMatchObject({ runs: [] });
  } finally {
    await DB.prepare(
      "UPDATE storage_control SET intake_paused = 0 WHERE id = 1",
    ).run();
  }
  await DB.prepare(`
    CREATE TRIGGER reject_schedule_advance BEFORE UPDATE OF next_due_at_ms ON schedules
    WHEN NEW.revision = OLD.revision BEGIN SELECT RAISE(ABORT, 'test schedule advance failure'); END
  `).run();
  try {
    await tick();
    const history = await server.fetch(`${workspace}/runs`, { headers });
    expect(await history.json()).toMatchObject({ runs: [] });
    expect((await settings()).schedule.nextDueAt).toBe(initial.nextDueAt);
  } finally {
    await DB.prepare("DROP TRIGGER reject_schedule_advance").run();
  }
  const outcomes = await Promise.all([tick(), tick()]);
  expect(outcomes.map((outcome) => outcome.outcome)).toEqual(["ok", "ok"]);
  expect((await settings()).schedule).toMatchObject({
    revision: initial.revision,
    nextDueAt: delayed + 60_000,
  });
  await page.getByRole("button", { name: "Refresh runs" }).click();
  const history = page.getByRole("region", { name: "Run history" });
  const entry = history.getByRole("link", { name: "Two-step sample" });
  await expect(entry).toHaveCount(1);
  await expect(history.getByText(/v1 · schedule/)).toBeVisible();
  await entry.click();
  await expect(
    page.getByRole("region", { name: "Run details" }).getByRole("status"),
  ).toHaveText("Run succeeded", { timeout: 20_000 });

  await form.getByRole("checkbox", { name: "Enable schedule" }).uncheck();
  await form.getByRole("button", { name: "Save schedule" }).click();
  await expect(form.getByText(/^Next run /)).toHaveCount(0);
  expect((await settings()).schedule).toMatchObject({
    enabled: false,
    nextDueAt: null,
  });
  const runId = new URL(page.url()).searchParams.get("run");
  expect(runId).toBeTruthy();
  const cleanup = await worker.scheduled({
    cron: "17 * * * *",
    scheduledTime: new Date(delayed + 31 * 86_400_000),
  });
  expect(cleanup.outcome).toBe("ok");
  expect(
    (await server.fetch(`${workspace}/runs/${runId}`, { headers })).status,
  ).toBe(404);
});
