import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import app from "./index";

it("reports readiness through the local D1 binding", async () => {
  const response = await app.request("/api/health", undefined, env);

  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  await expect(response.json()).resolves.toEqual({ status: "ok" });
});

it("documents the readiness responses in OpenAPI", async () => {
  const response = await app.request("/api/openapi.json", undefined, env);

  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toMatchObject({
    paths: {
      "/api/health": {
        get: { responses: { "200": expect.any(Object), "503": expect.any(Object) } },
      },
    },
  });
});
