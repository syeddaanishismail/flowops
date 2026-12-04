import { createHmac, randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createTestHarness } from "wrangler";
import { workspaceFixture } from "../../apps/app/worker/testing/workspace";

const secret = "flowops-local-browser-test-secret-with-no-deployed-use";
const appConfig = "./apps/app/dist/flowops_app/wrangler.json";
const executionConfig = "./apps/app/dist/flowops_execution/wrangler.json";
const server = createTestHarness({
  workers: [{ configPath: appConfig }, { configPath: executionConfig }],
});
let origin: string;

test.beforeAll(async () => {
  const { url } = await server.listen();
  origin = url.origin;
  await server.update({
    workers: [
      {
        configPath: appConfig,
        vars: { BETTER_AUTH_URL: origin, GITHUB_CLIENT_ID: "local-fixture" },
        secrets: {
          BETTER_AUTH_SECRET: secret,
          GITHUB_CLIENT_SECRET: "local-fixture",
        },
      },
      { configPath: executionConfig },
    ],
  });
  await server.getWorker().applyD1Migrations("DB");
});

test.afterAll(() => server.close());

async function signedInWorkspace() {
  const { DB } = await server.getWorker().getEnv();
  const actor = await workspaceFixture(DB);
  const token = randomUUID();
  const now = Date.now();
  await DB.prepare(
    "INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(randomUUID(), token, actor.userId, now + 60 * 60 * 1_000, now, now)
    .run();
  // Match Better Auth's signed session cookie using the isolated runtime's test secret.
  const signature = createHmac("sha256", secret).update(token).digest("base64");
  return { ...actor, cookie: encodeURIComponent(`${token}.${signature}`) };
}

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
