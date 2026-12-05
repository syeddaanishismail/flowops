import {
  type createWebhookIntake,
  webhookBodyLimit,
} from "@flowops/core/triggers";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { runAdmissionSchema } from "./run-routes";
import { error, jsonResponse, storagePaused } from "./workspace-context";

export interface WebhookAccess {
  deliver: ReturnType<typeof createWebhookIntake>;
  dispatchOutbox(): void;
}

export const webhookRoutes = new OpenAPIHono<{
  Bindings: { webhookAccess?: WebhookAccess };
}>();
const unauthorized = { error: "Invalid webhook credentials" };

webhookRoutes.use("*", async (context, next) => {
  context.header("Cache-Control", "no-store");
  await next();
});
webhookRoutes.use(
  "*",
  bodyLimit({
    maxSize: webhookBodyLimit,
    onError: (context) =>
      context.json({ error: "Webhook body is too large" }, 413),
  }),
);

webhookRoutes.openapi(
  createRoute({
    method: "post",
    path: "/{endpointId}",
    summary: "Accept a signed webhook delivery",
    request: { params: z.object({ endpointId: z.string() }) },
    parameters: [
      {
        name: "X-FlowOps-Timestamp",
        in: "header",
        required: true,
        schema: { type: "string" },
      },
      {
        name: "X-FlowOps-Delivery",
        in: "header",
        required: true,
        schema: { type: "string" },
      },
      {
        name: "X-FlowOps-Signature",
        in: "header",
        required: true,
        schema: { type: "string" },
      },
    ],
    requestBody: {
      required: true,
      content: { "application/json": { schema: {} } },
    },
    responses: {
      202: jsonResponse(
        "Run accepted or prior receipt returned",
        runAdmissionSchema,
      ),
      401: jsonResponse("Invalid webhook credentials", error),
      409: jsonResponse("Workflow or webhook delivery conflict", error),
      413: jsonResponse("Webhook body is too large", error),
      415: jsonResponse("Expected a JSON request body", error),
      422: jsonResponse("Invalid webhook input", error),
      429: jsonResponse("Run quota reached", error),
      503: jsonResponse("Webhook intake is unavailable", error),
    },
  }),
  async (context) => {
    const access = context.env.webhookAccess;
    if (!access)
      return context.json({ error: "Webhook intake is unavailable" }, 503);
    const { endpointId } = context.req.valid("param");
    if (!z.uuid().safeParse(endpointId).success)
      return context.json(unauthorized, 401);
    const contentType = context.req
      .header("Content-Type")
      ?.split(";")[0]
      .trim()
      .toLowerCase();
    const contentEncoding = context.req.header("Content-Encoding");
    if (
      contentType !== "application/json" ||
      (contentEncoding && contentEncoding !== "identity")
    )
      return context.json(
        { error: "Expected an uncompressed JSON request body" },
        415,
      );
    try {
      const result = await access.deliver(
        endpointId,
        context.req.raw.headers,
        await context.req.arrayBuffer(),
      );
      switch (result.kind) {
        case "accepted":
          access.dispatchOutbox();
          return context.json(result.run, 202);
        case "replayed":
          return context.json(result.run, 202);
        case "not_found":
        case "unauthorized":
          return context.json(unauthorized, 401);
        case "unavailable":
          return context.json({ error: "Webhook intake is unavailable" }, 503);
        case "storage_paused":
          return context.json(storagePaused, 503);
        case "body_too_large":
          return context.json({ error: "Webhook body is too large" }, 413);
        case "invalid_idempotency_key":
        case "invalid_input":
          return context.json(
            { error: "Webhook input must be JSON and at most 32 KiB" },
            422,
          );
        case "workflow_archived":
        case "not_published":
        case "version_conflict":
          return context.json(
            { error: "Published workflow is unavailable or changed" },
            409,
          );
        case "idempotency_conflict":
          return context.json(
            { error: "Delivery ID already used with different input" },
            409,
          );
        case "quota_exceeded":
          context.header("Retry-After", "60");
          return context.json({ error: "Run quota reached" }, 429);
      }
    } catch {
      console.error("FlowOps webhook intake failed");
      return context.json({ error: "Webhook intake is unavailable" }, 503);
    }
  },
);
