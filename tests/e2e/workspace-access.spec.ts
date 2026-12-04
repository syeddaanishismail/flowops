import { expect, test } from "@playwright/test";

test("offers GitHub sign-in to a signed-out visitor", async ({ page }) => {
  await page.route("**/api/auth/get-session", (route) =>
    route.fulfill({ json: null }),
  );
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "Sign in with GitHub" }),
  ).toBeVisible();
});

test("creates and displays the first workspace for a signed-in user", async ({
  page,
}) => {
  await page.route("**/api/auth/get-session", (route) =>
    route.fulfill({
      json: {
        user: { id: "unit-user", name: "Workspace owner" },
        session: { id: "unit-session" },
      },
    }),
  );
  const request = page.waitForRequest(
    (request) =>
      request.url().endsWith("/api/workspaces") && request.method() === "POST",
  );
  await page.route("**/api/workspaces", (route) => {
    if (route.request().method() === "POST") {
      return route.fulfill({
        status: 201,
        json: {
          id: "77a2538b-0777-427a-ac1c-25dc998950db",
          name: "Demo workspace",
          role: "owner",
        },
      });
    }
    return route.fulfill({ json: { workspaces: [] } });
  });
  await page.goto("/");
  await page
    .getByRole("textbox", { name: "Workspace name" })
    .fill("Demo workspace");
  await page.getByRole("button", { name: "Create workspace" }).click();
  expect((await request).postDataJSON()).toEqual({ name: "Demo workspace" });
  await expect(
    page.getByRole("listitem").filter({ hasText: "Demo workspace" }),
  ).toContainText("owner");
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
});
