import { findEntryNodes } from "../domain/workflow-graph";
import type { RunRepository, RunTrigger } from "./ports/run-repository";
import type { WorkspaceActor } from "./workspace-actor";

export type {
  RunAdmission,
  RunRepository,
  RunTrigger,
} from "./ports/run-repository";

export const runAdmissionPolicy = {
  lifetimeMs: 24 * 60 * 60 * 1_000,
  maxDailyPerWorkspace: 5,
  maxDailyAcrossDemo: 10,
  maxActivePerWorkspace: 2,
  maxActiveAcrossDemo: 5,
} as const;

const textEncoder = new TextEncoder();

function canonicalJson(value: unknown): string {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${Array.from(value, canonicalJson).join(",")}]`;
  }
  if (typeof value === "object") {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      return `{${Object.entries(value)
        .sort(([left], [right]) => (left < right ? -1 : Number(left > right)))
        .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
        .join(",")}}`;
    }
  }
  throw new TypeError("Run input must be JSON.");
}

export function encodeRunInput(input: unknown) {
  try {
    const json = canonicalJson(input);
    const bytes = textEncoder.encode(json);
    return bytes.byteLength <= 32 * 1024 ? { json, bytes } : null;
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) return null;
    throw error;
  }
}

export function createRunService(repository: RunRepository) {
  async function admit(
    trigger: RunTrigger,
    command: { workflowId: string; idempotencyKey: string; input: unknown },
  ) {
    const { workflowId, idempotencyKey, input } = command;
    if (
      !idempotencyKey.trim() ||
      textEncoder.encode(idempotencyKey).byteLength > 128
    ) {
      return { kind: "invalid_idempotency_key" } as const;
    }
    const encoded = encodeRunInput(input);
    if (!encoded) return { kind: "invalid_input" } as const;

    const fingerprint = await crypto.subtle.digest("SHA-256", encoded.bytes);
    const requestFingerprint = Array.from(new Uint8Array(fingerprint), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const source = await repository.getAdmissionSource(trigger, workflowId);
    const entry = source ? findEntryNodes(source.graph)[0] : undefined;
    if (source && !entry)
      throw new Error("Published workflow has no entry node.");

    return repository.acceptRun(trigger, {
      workflowId,
      runId: crypto.randomUUID(),
      stepId: crypto.randomUUID(),
      triggerKey: idempotencyKey,
      requestFingerprint,
      inputJson: encoded.json,
      source:
        source && entry
          ? {
              versionId: source.versionId,
              entry: { id: entry.id, type: entry.type },
            }
          : null,
    });
  }

  return {
    startRun(actor: WorkspaceActor, command: Parameters<typeof admit>[1]) {
      return admit({ ...actor, kind: "manual" }, command);
    },
    startTriggeredRun(
      trigger: Exclude<RunTrigger, { kind: "manual" }>,
      command: Parameters<typeof admit>[1],
    ) {
      return admit(trigger, command);
    },
  };
}
