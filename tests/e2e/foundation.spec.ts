import { expect, test } from "@playwright/test";

test("serves the SPA and API from the same origin", async ({ page, request }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "FlowOps" })).toBeVisible();

  await page.getByRole("link", { name: "API health" }).click();
  await expect(page).toHaveURL(/\/api\/health$/);
  await expect(page.locator("body")).toContainText('"status":"ok"');

  const missingApiRoute = await request.get("/api/missing");
  expect(missingApiRoute.status()).toBe(404);
  expect(await missingApiRoute.json()).toEqual({ error: "Not found" });
});
