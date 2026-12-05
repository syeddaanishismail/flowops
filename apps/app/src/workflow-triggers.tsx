import type {
  ScheduleSetting,
  TriggerSettings,
  WebhookSetting,
} from "@flowops/core/triggers";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { readJson, sendJson } from "./api";

export function WorkflowTriggers({ path }: { path: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="rounded-lg border border-slate-200 p-3"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-medium">Triggers</summary>
      {open && <TriggerSettingsPanel path={`${path}/triggers`} />}
    </details>
  );
}

function TriggerSettingsPanel({ path }: { path: string }) {
  const client = useQueryClient();
  const key = [path];
  const settings = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => readJson<TriggerSettings>(path, { signal }),
  });
  const [secret, setSecret] = useState<string | null>(null);
  const webhook = settings.data?.webhook;
  const schedule = settings.data?.schedule;
  const webhookWrite = useMutation({
    mutationFn: async (action: "issue" | "revoke") => {
      if (action === "issue") {
        const { secret, ...updated } = await sendJson<
          WebhookSetting & { secret: string }
        >(`${path}/webhook`, "PUT", {
          expectedRevision: webhook?.revision ?? 0,
        });
        client.setQueryData<TriggerSettings>(
          key,
          (previous) => previous && { ...previous, webhook: updated },
        );
        setSecret(secret);
      } else {
        const updated = await sendJson<TriggerSettings>(
          `${path}/webhook/revoke`,
          "POST",
          { expectedRevision: webhook?.revision },
        );
        client.setQueryData<TriggerSettings>(key, (previous) =>
          previous ? { ...previous, webhook: updated.webhook } : updated,
        );
        setSecret(null);
      }
    },
  });
  const activeWebhook = !!webhook && webhook.revokedAt === null;

  return (
    <div className="mt-4 space-y-4">
      <button
        type="button"
        className="secondary-action"
        disabled={settings.isFetching || webhookWrite.isPending}
        onClick={() => void settings.refetch()}
      >
        Refresh trigger settings
      </button>
      {settings.isPending && <p role="status">Loading trigger settings…</p>}
      {settings.error && (
        <p role="alert" className="text-sm text-red-800">
          {settings.error.message}
        </p>
      )}
      {settings.data && (
        <div className="grid gap-5 lg:grid-cols-2">
          <section aria-label="Webhook" className="min-w-0 space-y-3">
            <h3 className="font-medium">Webhook</h3>
            {activeWebhook && (
              <label className="block text-sm">
                Webhook URL
                <input
                  className="form-field mt-1 w-full"
                  readOnly
                  value={`${window.location.origin}/hooks/${webhook.id}`}
                />
              </label>
            )}
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="secondary-action"
                disabled={webhookWrite.isPending}
                onClick={() => webhookWrite.mutate("issue")}
              >
                {activeWebhook ? "Rotate signing secret" : "Enable webhook"}
              </button>
              {activeWebhook && (
                <button
                  type="button"
                  className="secondary-action"
                  disabled={webhookWrite.isPending}
                  onClick={() => webhookWrite.mutate("revoke")}
                >
                  Revoke webhook
                </button>
              )}
            </div>
            {secret && (
              <div className="space-y-2">
                <label className="block text-sm">
                  Signing secret
                  <input
                    className="form-field mt-1 w-full font-mono"
                    readOnly
                    spellCheck={false}
                    autoComplete="off"
                    value={secret}
                  />
                </label>
                <p className="text-sm text-slate-600">
                  Copy this secret now. Closing this panel hides it.
                </p>
                <button
                  type="button"
                  className="text-sm underline"
                  onClick={() => setSecret(null)}
                >
                  Hide secret
                </button>
              </div>
            )}
            {webhookWrite.error && (
              <p role="alert" className="text-sm text-red-800">
                {webhookWrite.error.message}
              </p>
            )}
          </section>
          <ScheduleForm
            key={schedule?.revision ?? 0}
            path={path}
            schedule={schedule ?? null}
          />
        </div>
      )}
    </div>
  );
}

function ScheduleForm({
  path,
  schedule,
}: {
  path: string;
  schedule: ScheduleSetting | null;
}) {
  const client = useQueryClient();
  const [expression, setExpression] = useState(
    schedule?.expression ?? "0 9 * * *",
  );
  const [input, setInput] = useState(() =>
    JSON.stringify(schedule ? schedule.input : {}, null, 2),
  );
  const [enabled, setEnabled] = useState(schedule?.enabled ?? false);
  const write = useMutation({
    mutationFn: () => {
      let decoded: unknown;
      try {
        decoded = JSON.parse(input);
      } catch {
        throw new Error("Enter valid JSON for the scheduled input.");
      }
      return sendJson<TriggerSettings>(`${path}/schedule`, "PUT", {
        expectedRevision: schedule?.revision ?? 0,
        expression,
        input: decoded,
        enabled,
      });
    },
    onSuccess: (response) =>
      client.setQueryData<TriggerSettings>([path], (previous) =>
        previous ? { ...previous, schedule: response.schedule } : response,
      ),
  });

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    write.mutate();
  }

  return (
    <form
      className="min-w-0 space-y-3"
      aria-label="UTC schedule"
      onSubmit={save}
    >
      <h3 className="font-medium">UTC schedule</h3>
      <label className="block text-sm">
        Cron expression
        <input
          className="form-field mt-1 w-full font-mono"
          required
          maxLength={128}
          value={expression}
          onChange={(event) => setExpression(event.target.value)}
        />
      </label>
      <label className="block text-sm">
        Scheduled input (JSON)
        <textarea
          className="form-field mt-1 w-full font-mono"
          rows={3}
          value={input}
          onChange={(event) => setInput(event.target.value)}
        />
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => setEnabled(event.target.checked)}
        />
        Enable schedule
      </label>
      <button
        type="submit"
        className="secondary-action"
        disabled={write.isPending}
      >
        Save schedule
      </button>
      {schedule?.nextDueAt != null && (
        <p className="text-sm text-slate-600">
          Next run{" "}
          <time dateTime={new Date(schedule.nextDueAt).toISOString()}>
            {new Date(schedule.nextDueAt).toUTCString()}
          </time>
        </p>
      )}
      {write.error && (
        <p role="alert" className="text-sm text-red-800">
          {write.error.message}
        </p>
      )}
    </form>
  );
}
