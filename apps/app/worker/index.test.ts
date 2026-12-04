import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import worker from "./index";
import { app } from "./routes";

it("reports readiness through the local D1 binding", async () => {
  const response = await worker.fetch(
    new Request("https://flowops.test/api/health"),
    env,
    createExecutionContext(),
  );

  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  await expect(response.json()).resolves.toEqual({ status: "ok" });
});

it("documents the readiness responses in OpenAPI", async () => {
  const response = await worker.fetch(
    new Request("https://flowops.test/api/openapi.json"),
    env,
    createExecutionContext(),
  );

  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toMatchObject({
    paths: {
      "/api/health": {
        get: { responses: { "200": expect.any(Object), "503": expect.any(Object) } },
      },
    },
  });
});

it("reports unavailable when the injected storage check fails", async () => {
  const response = await app.request("/api/health", undefined, {
    storageHealth: {
      async check() {
        throw new Error("Storage unavailable");
      },
    },
  });

  expect(response.status).toBe(503);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  await expect(response.json()).resolves.toEqual({ status: "unavailable" });
});
