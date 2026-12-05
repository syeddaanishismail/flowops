import { CronExpressionParser } from "cron-parser";
import type { TriggerRepository } from "./ports/trigger-repository";
import { type createRunService, encodeRunInput } from "./runs";
import {
  type createWebhookSecurity,
  parseWebhookProof,
  webhookBodyLimit,
} from "./webhook-security";
import type { WorkspaceActor } from "./workspace-actor";

export type {
  ScheduleSetting,
  TriggerRepository,
  TriggerSettings,
  WebhookSetting,
} from "./ports/trigger-repository";
export { createWebhookSecurity, webhookBodyLimit } from "./webhook-security";

function nextOccurrence(expression: string, after: number): number | null {
  if (
    expression.length > 128 ||
    !/^[0-9*,/-]+( [0-9*,/-]+){4}$/.test(expression)
  )
    return null;
  try {
    return CronExpressionParser.parse(`0 ${expression}`, {
      currentDate: new Date(after),
      tz: "UTC",
    })
      .next()
      .getTime();
  } catch {
    return null;
  }
}

function webhookScope(
  workspaceId: string,
  workflowId: string,
  revision: number,
) {
  return JSON.stringify([workspaceId, workflowId, revision]);
}

type WebhookSecurity = NonNullable<ReturnType<typeof createWebhookSecurity>>;
type RunService = ReturnType<typeof createRunService>;

export function createTriggerSettings(
  repository: TriggerRepository,
  security: WebhookSecurity | null,
) {
  return {
    get: (actor: WorkspaceActor, workflowId: string) =>
      repository.getSettings(actor, workflowId),
    async issueWebhook(
      actor: WorkspaceActor,
      workflowId: string,
      expectedRevision: number,
    ) {
      if (!security) return { kind: "unavailable" } as const;
      const { secret, envelope } = await security.issue(
        webhookScope(actor.workspaceId, workflowId, expectedRevision + 1),
      );
      const changed = await repository.changeSettings(actor, workflowId, {
        kind: "issue_webhook",
        expectedRevision,
        secretEnvelope: envelope,
      });
      if (changed.kind !== "saved") return changed;
      const webhook = changed.settings.webhook;
      if (!webhook) throw new Error("Committed webhook settings were missing.");
      return { kind: "issued", webhook, secret } as const;
    },
    revokeWebhook: (
      actor: WorkspaceActor,
      workflowId: string,
      expectedRevision: number,
    ) =>
      repository.changeSettings(actor, workflowId, {
        kind: "revoke_webhook",
        expectedRevision,
      }),
    async saveSchedule(
      actor: WorkspaceActor,
      workflowId: string,
      command: {
        expectedRevision: number;
        expression: string;
        enabled: boolean;
        input: unknown;
      },
    ) {
      const expression = command.expression.trim().replace(/\s+/g, " ");
      const due = nextOccurrence(expression, Date.now());
      if (due === null) return { kind: "invalid_expression" } as const;
      const input = encodeRunInput(command.input);
      if (!input) return { kind: "invalid_input" } as const;
      return repository.changeSettings(actor, workflowId, {
        kind: "save_schedule",
        expectedRevision: command.expectedRevision,
        expression,
        nextDueAt: command.enabled ? due : null,
        inputJson: input.json,
      });
    },
  };
}

export function createWebhookIntake(
  repository: TriggerRepository,
  runs: RunService,
  security: WebhookSecurity,
) {
  return async (endpointId: string, headers: Headers, body: ArrayBuffer) => {
    if (body.byteLength > webhookBodyLimit)
      return { kind: "body_too_large" } as const;
    const proof = parseWebhookProof(headers, Date.now());
    if (!proof) return { kind: "unauthorized" } as const;
    const credential = await repository.getWebhookCredential(endpointId);
    if (!credential) return { kind: "unauthorized" } as const;
    if (credential.secretKeyVersion !== 1)
      return { kind: "unavailable" } as const;
    const { workspaceId, workflowId, revision, secretEnvelope } = credential;
    const verified = await security.verify(
      webhookScope(workspaceId, workflowId, revision),
      secretEnvelope,
      proof,
      body,
    );
    if (!verified) return { kind: "unauthorized" } as const;
    let input: unknown;
    try {
      input = JSON.parse(
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
          body,
        ),
      );
    } catch {
      return { kind: "invalid_input" } as const;
    }
    return runs.startTriggeredRun(
      { kind: "webhook", workspaceId, endpointId, revision },
      { workflowId, idempotencyKey: proof.delivery, input },
    );
  };
}

export function createScheduleSweep(
  repository: TriggerRepository,
  runs: RunService,
) {
  return async (scheduledAt: number) => {
    const now = Math.max(scheduledAt, Date.now());
    const due = await repository.listDueSchedules(now);
    const outcomes = await Promise.allSettled(
      due.map(async (schedule) => {
        const nextDueAt = nextOccurrence(schedule.expression, now);
        if (nextDueAt === null) throw new Error("Invalid stored schedule.");
        return runs.startTriggeredRun(
          {
            kind: "schedule",
            workspaceId: schedule.workspaceId,
            scheduleId: schedule.id,
            revision: schedule.revision,
            dueAt: schedule.dueAt,
            nextDueAt,
          },
          {
            workflowId: schedule.workflowId,
            idempotencyKey: String(schedule.dueAt),
            input: schedule.input,
          },
        );
      }),
    );
    return {
      unconfirmed: outcomes.filter((outcome) => outcome.status === "rejected")
        .length,
    };
  };
}
