import {
  applyD1Migrations,
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, inject, it, vi } from "vitest";
import worker from "./index";
import { workspaceFixture } from "./testing/workspace";

const origin = "https://flowops.test";
const authEnv = {
  ...env,
  BETTER_AUTH_URL: origin,
  BETTER_AUTH_SECRET: "fixture-secret-for-flowops-auth-contract-tests",
  GITHUB_CLIENT_ID: "fixture-client",
  GITHUB_CLIENT_SECRET: "fixture-client-key",
};

let baselineOwner: Awaited<ReturnType<typeof workspaceFixture>>;

beforeAll(async () => {
  const migrations = inject("applicationMigrations");
  await applyD1Migrations(env.DB, migrations.slice(0, 3));
  baselineOwner = await workspaceFixture(env.DB);
  await applyD1Migrations(env.DB, migrations);
});

afterEach(() => vi.unstubAllGlobals());

async function fetchApp(path: string, init?: RequestInit, bindings = authEnv) {
  const context = createExecutionContext();
  const response = await worker.fetch(
    new Request(new URL(path, origin), init),
    bindings,
    context,
  );
  await waitOnExecutionContext(context);
  return response;
}

function jsonPost(body: unknown, cookie = "", requestOrigin = origin) {
  return {
    method: "POST",
    body: JSON.stringify(body),
    headers: {
      Origin: requestOrigin,
      "Content-Type": "application/json",
      Cookie: cookie,
    },
  };
}

function requestCookie(response: Response) {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";", 1)[0])
    .join("; ");
}

async function startGithub() {
  const begun = await fetchApp(
    "/api/auth/sign-in/social",
    jsonPost({
      provider: "github",
      callbackURL: "/",
      disableRedirect: true,
    }),
  );
  expect(begun.status).toBe(200);
  const { url } = await begun.json<{ url: string }>();
  const authorization = new URL(url);
  expect(authorization.origin).toBe("https://github.com");
  expect(authorization.searchParams.get("redirect_uri")).toBe(
    `${origin}/api/auth/callback/github`,
  );
  const state = authorization.searchParams.get("state");
  if (!state) throw new Error("Expected an OAuth state value");
  return {
    callback: `/api/auth/callback/github?${new URLSearchParams({ code: "fixture-code", state })}`,
    cookie: requestCookie(begun),
  };
}

function mockGithub(id: number, email: string) {
  const githubFetch = vi.fn(async (resource: RequestInfo | URL) => {
    const url = new URL(
      typeof resource === "string" || resource instanceof URL
        ? resource
        : resource.url,
    );
    switch (url.href) {
      case "https://github.com/login/oauth/access_token":
        return Response.json({
          access_token: "fixture-token",
          token_type: "bearer",
          scope: "read:user,user:email",
        });
      case "https://api.github.com/user":
        return Response.json({
          id,
          name: "Fixture GitHub user",
          login: `fixture-${id}`,
          email,
        });
      case "https://api.github.com/user/emails":
        return Response.json([
          { email, primary: true, verified: true, visibility: "private" },
        ]);
      default:
        throw new Error(`Unexpected outbound request to ${url.origin}`);
    }
  });
  vi.stubGlobal("fetch", githubFetch);
  return githubFetch;
}

async function signIn(id: number, email: string) {
  const start = await startGithub();
  const githubFetch = mockGithub(id, email);
  const response = await fetchApp(start.callback, {
    headers: { Cookie: start.cookie },
  });
  expect(githubFetch).toHaveBeenCalledTimes(3);
  expect(response.status).toBe(302);
  expect(new URL(response.headers.get("Location") ?? "", origin).href).toBe(
    `${origin}/`,
  );
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(
    response.headers
      .getSetCookie()
      .some(
        (cookie) =>
          cookie.includes("session_token=") &&
          cookie.includes("HttpOnly") &&
          cookie.includes("Secure"),
      ),
  ).toBe(true);
  return requestCookie(response);
}

it("signs in with GitHub, creates a workspace, and preserves the account across sign-ins", async () => {
  const unauthed = await fetchApp("/api/workspaces");
  expect(unauthed.status).toBe(401);
  expect(unauthed.headers.get("Cache-Control")).toBe("no-store");

  const cookie = await signIn(101, "owner@example.test");
  const session = await fetchApp("/api/auth/get-session", {
    headers: { Cookie: cookie },
  });
  const initialUser = (await session.json<{ user: { id: string } }>()).user.id;
  expect(
    await (
      await fetchApp("/api/workspaces", { headers: { Cookie: cookie } })
    ).json(),
  ).toEqual({ workspaces: [] });

  expect(
    (
      await fetchApp(
        "/api/workspaces",
        jsonPost({ name: "Test workspace" }, cookie, "https://other.test"),
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await fetchApp(
        "/api/workspaces",
        jsonPost({ name: "Test workspace", role: "owner" }, cookie),
      )
    ).status,
  ).toBe(400);
  const created = await fetchApp(
    "/api/workspaces",
    jsonPost({ name: "Test workspace" }, cookie),
  );
  expect(created.status).toBe(201);
  const workspace = await created.json<{
    id: string;
    name: string;
    role: string;
  }>();
  expect(workspace).toMatchObject({ name: "Test workspace", role: "owner" });
  const replayed = await fetchApp(
    "/api/workspaces",
    jsonPost({ name: "Another name" }, cookie),
  );
  expect(replayed.status).toBe(200);
  expect(await replayed.json()).toEqual(workspace);

  const signOut = await fetchApp("/api/auth/sign-out", jsonPost({}, cookie));
  expect(signOut.status).toBe(200);
  expect(
    (await fetchApp("/api/workspaces", { headers: { Cookie: cookie } })).status,
  ).toBe(401);

  const newCookie = await signIn(101, "owner@example.test");
  const nextSession = await fetchApp("/api/auth/get-session", {
    headers: { Cookie: newCookie },
  });
  expect(await nextSession.json()).toMatchObject({ user: { id: initialUser } });
  expect(
    await (
      await fetchApp(`/api/workspaces/${workspace.id}`, {
        headers: { Cookie: newCookie },
      })
    ).json(),
  ).toEqual(workspace);

  const account = await env.DB.prepare(
    "SELECT user_id, access_token FROM account WHERE provider_id = 'github' AND account_id = ?",
  )
    .bind("101")
    .first();
  expect(account).toMatchObject({
    user_id: initialUser,
    access_token: expect.any(String),
  });
  expect(account?.access_token).not.toBe("fixture-token");
});

it("denies an outsider and returns the current editor and viewer roles to workspace members", async () => {
  const cookie = await signIn(202, "member@example.test");
  const identity = await fetchApp("/api/auth/get-session", {
    headers: { Cookie: cookie },
  });
  const { user } = await identity.json<{ user: { id: string } }>();
  const readWorkspace = () =>
    fetchApp(`/api/workspaces/${baselineOwner.workspaceId}`, {
      headers: { Cookie: cookie },
    });
  expect((await readWorkspace()).status).toBe(404);

  await env.DB.prepare(
    "INSERT INTO memberships (workspace_id, user_id, role, created_at_ms, updated_at_ms) VALUES (?, ?, 'viewer', ?, ?)",
  )
    .bind(baselineOwner.workspaceId, user.id, Date.now(), Date.now())
    .run();
  expect(await (await readWorkspace()).json()).toMatchObject({
    role: "viewer",
  });
  const existing = await fetchApp(
    "/api/workspaces",
    jsonPost({ name: "Override" }, cookie),
  );
  expect(existing.status).toBe(200);
  expect(await existing.json()).toMatchObject({
    id: baselineOwner.workspaceId,
    role: "viewer",
  });

  await env.DB.prepare(
    "UPDATE memberships SET role = 'editor' WHERE workspace_id = ? AND user_id = ?",
  )
    .bind(baselineOwner.workspaceId, user.id)
    .run();
  expect(await (await readWorkspace()).json()).toMatchObject({
    role: "editor",
  });
});

it("preserves a Phase 2 owner and refuses implicit email linking", async () => {
  const start = await startGithub();
  mockGithub(303, `${baselineOwner.userId}@example.test`);
  const response = await fetchApp(start.callback, {
    headers: { Cookie: start.cookie },
  });
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("Location") ?? "", origin);
  expect(location.searchParams.get("error")).toBe("account_not_linked");
  expect(
    response.headers
      .getSetCookie()
      .some((cookie) => cookie.includes("session_token=")),
  ).toBe(false);
  await expect(
    env.DB.prepare(
      "SELECT role FROM memberships WHERE workspace_id = ? AND user_id = ?",
    )
      .bind(baselineOwner.workspaceId, baselineOwner.userId)
      .first(),
  ).resolves.toEqual({ role: "owner" });
});

it("can retry sign-in after a failed provider-account insert", async () => {
  const email = "retry-sign-in@example.test";
  await env.DB.prepare(`
    CREATE TRIGGER reject_github_account BEFORE INSERT ON account
    BEGIN SELECT RAISE(ABORT, 'account insert failed'); END
  `).run();
  try {
    const start = await startGithub();
    mockGithub(505, email);
    const response = await fetchApp(start.callback, {
      headers: { Cookie: start.cookie },
    });
    expect(response.status).toBe(302);
    expect(
      response.headers
        .getSetCookie()
        .some((cookie) => cookie.includes("session_token=")),
    ).toBe(false);
    await expect(
      env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
        .bind(email)
        .first(),
    ).resolves.toBeNull();
  } finally {
    await env.DB.prepare("DROP TRIGGER reject_github_account").run();
  }
  expect(await signIn(505, email)).toContain("session_token=");
});

it("rejects an OAuth callback without its signed state cookie", async () => {
  const start = await startGithub();
  const githubFetch = mockGithub(404, "never-signed-in@example.test");
  const response = await fetchApp(start.callback);
  expect(response.status).toBe(302);
  expect(githubFetch).not.toHaveBeenCalled();
  expect(
    response.headers
      .getSetCookie()
      .some((cookie) => cookie.includes("session_token=")),
  ).toBe(false);
});

it("reports unavailable when GitHub credentials are absent", async () => {
  const response = await fetchApp("/api/auth/get-session", undefined, {
    ...authEnv,
    GITHUB_CLIENT_SECRET: "",
  });
  expect(response.status).toBe(503);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
});

it("publishes the workspace routes in OpenAPI", async () => {
  const response = await fetchApp("/api/openapi.json");
  expect(await response.json()).toMatchObject({
    paths: {
      "/api/workspaces": { get: expect.any(Object), post: expect.any(Object) },
      "/api/workspaces/{workspaceId}": { get: expect.any(Object) },
    },
  });
});

it("documents the graph fields for draft requests and published workflow responses", async () => {
  const response = await fetchApp("/api/openapi.json");
  const graph = { $ref: "#/components/schemas/WorkflowGraph" };
  const graphProperty = { properties: { graph } };
  const graphBody = {
    content: { "application/json": { schema: graphProperty } },
  };
  const workflow = "/api/workspaces/{workspaceId}/workflows/{workflowId}";

  expect(await response.json()).toMatchObject({
    components: {
      schemas: {
        WorkflowGraph: {
          type: "object",
          required: ["schemaVersion", "nodes", "edges"],
          properties: {
            schemaVersion: { type: "integer", enum: [1] },
            nodes: {
              type: "array",
              maxItems: 20,
              items: {
                required: ["id", "type", "configVersion", "config"],
                properties: {
                  id: { type: "string" },
                  type: { type: "string" },
                  configVersion: { type: "integer" },
                  config: { type: "object", additionalProperties: {} },
                  position: {
                    properties: {
                      x: { type: "number" },
                      y: { type: "number" },
                    },
                  },
                },
              },
            },
            edges: {
              type: "array",
              maxItems: 20,
              items: {
                required: ["source", "target"],
                properties: {
                  source: { type: "string" },
                  target: { type: "string" },
                },
              },
            },
          },
        },
      },
    },
    paths: {
      [`${workflow}/draft`]: {
        put: {
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  required: ["expectedRevision", "graph"],
                  properties: { graph: { type: "object", allOf: [graph] } },
                },
              },
            },
          },
          responses: { "200": graphBody, "422": expect.any(Object) },
        },
      },
      [`${workflow}/published`]: { get: { responses: { "200": graphBody } } },
      [`${workflow}/publish`]: { post: { responses: { "201": graphBody } } },
    },
  });
});
