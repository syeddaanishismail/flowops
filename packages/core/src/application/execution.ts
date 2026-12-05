import { z } from "zod";
import { executionPolicy } from "../domain/execution-policy";
import {
  type Invoice,
  type InvoiceExtractor,
  invoiceExtractionSchema,
  invoiceInputSchema,
  invoiceSchema,
  invoiceTextLimit,
} from "../domain/invoice";
import {
  type JsonValue,
  parseExecutableNode,
  successorFor,
  type WorkflowGraph,
} from "../domain/workflow-graph";
import type { StepJob } from "./dispatch";

export type { JsonValue } from "../domain/workflow-graph";
export type ExecutionStatus =
  | "queued"
  | "running"
  | "waiting_for_approval"
  | "succeeded"
  | "failed"
  | "rejected";

const jobSchema = z.strictObject({
  stepId: z.uuid(),
  generation: z.number().int().positive(),
});

export function parseStepJob(body: unknown): StepJob | null {
  const parsed = jobSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

export interface ClaimedStep {
  nodeId: string;
  graph: WorkflowGraph;
  input: JsonValue;
}

export type StepEffect =
  | {
      kind: "succeeded";
      output: JsonValue;
      next: ReturnType<typeof successorFor>;
      invoice?: Invoice;
    }
  | {
      kind: "waiting_for_approval";
      output: Invoice;
      reason: "threshold_reached" | "currency_review";
    }
  | {
      kind: "failed";
      code:
        | "invalid_node"
        | "output_too_large"
        | "invalid_invoice_input"
        | "invalid_invoice"
        | "invalid_ai_output"
        | "invoice_extractor_unavailable";
    }
  | { kind: "retryable_failure"; code: "node_transient_failure" };

export interface StepRepository {
  claimStep(
    job: StepJob,
    token: string,
  ): Promise<
    | { kind: "claimed"; step: ClaimedStep }
    | { kind: "busy" }
    | { kind: "obsolete" }
  >;
  settleStep(
    job: StepJob,
    token: string,
    effect: StepEffect,
  ): Promise<"settled" | "stale">;
}

const encoder = new TextEncoder();

async function runExtraction(
  extractor: InvoiceExtractor,
  text: string,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      extractor(text),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("Invoice extraction timed out")),
          executionPolicy.nodeTimeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function executeNode(
  step: ClaimedStep,
  extractor?: InvoiceExtractor,
): Promise<StepEffect> {
  const { graph, nodeId, input } = step;
  const node = parseExecutableNode(
    graph.nodes.find((candidate) => candidate.id === nodeId),
  );
  if (!node.success) return { kind: "failed", code: "invalid_node" };

  let next: ReturnType<typeof successorFor>;
  try {
    next = successorFor(graph, nodeId);
  } catch {
    return { kind: "failed", code: "invalid_node" };
  }

  if (node.data.type === "extract_invoice") {
    const parsed = invoiceInputSchema.safeParse(input);
    if (
      !parsed.success ||
      encoder.encode(parsed.data.invoiceText).byteLength > invoiceTextLimit
    )
      return { kind: "failed", code: "invalid_invoice_input" };
    if (!extractor)
      return { kind: "failed", code: "invoice_extractor_unavailable" };
    let extracted: unknown;
    try {
      extracted = await runExtraction(extractor, parsed.data.invoiceText);
    } catch {
      return { kind: "retryable_failure", code: "node_transient_failure" };
    }
    const result = invoiceExtractionSchema.safeParse(extracted);
    return result.success
      ? { kind: "succeeded", output: result.data, next }
      : { kind: "failed", code: "invalid_ai_output" };
  }

  if (
    node.data.type === "validate_invoice" ||
    node.data.type === "store_invoice" ||
    node.data.type === "review_invoice"
  ) {
    const parsed = invoiceSchema.safeParse(input);
    if (!parsed.success) return { kind: "failed", code: "invalid_invoice" };
    const invoice = parsed.data;
    if (node.data.type === "store_invoice")
      return { kind: "succeeded", output: invoice, invoice, next };
    if (node.data.type === "review_invoice") {
      const { currencyCode, thresholdMinor } = node.data.config;
      const differentCurrency = invoice.currencyCode !== currencyCode;
      if (differentCurrency || invoice.amountMinor >= thresholdMinor) {
        return {
          kind: "waiting_for_approval",
          output: invoice,
          reason: differentCurrency ? "currency_review" : "threshold_reached",
        };
      }
    }
    return { kind: "succeeded", output: invoice, next };
  }

  const output = node.data.type === "constant" ? node.data.config.value : input;
  if (encoder.encode(JSON.stringify(output)).byteLength > 32 * 1024) {
    return { kind: "failed", code: "output_too_large" };
  }
  return {
    kind: "succeeded",
    output,
    next,
  };
}

export function createStepExecutor(
  steps: StepRepository,
  extractor?: InvoiceExtractor,
) {
  return {
    async executeStep(job: StepJob) {
      const token = crypto.randomUUID();
      const claim = await steps.claimStep(job, token);
      if (claim.kind === "obsolete") return "obsolete";
      if (claim.kind === "busy") return "retry";

      const effect = await executeNode(claim.step, extractor);
      return (await steps.settleStep(job, token, effect)) === "settled"
        ? "committed"
        : "retry";
    },
  };
}
