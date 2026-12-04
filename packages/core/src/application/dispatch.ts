import { executionPolicy, retryBackoffMs } from "../domain/execution-policy";

export { executionPolicy } from "../domain/execution-policy";

export interface StepJob {
  stepId: string;
  generation: number;
}

export interface LeasedDispatch {
  job: StepJob;
  token: string;
  sendAttempt: number;
}

export type PublicationError = "publish_unconfirmed" | "publish_timeout";

export interface OutboxRepository {
  leaseDue(): Promise<LeasedDispatch[]>;
  markPublished(lease: LeasedDispatch): Promise<void>;
  recordUnconfirmed(
    lease: LeasedDispatch,
    error: PublicationError,
    delayMs: number,
  ): Promise<void>;
}

async function sendWithinTimeout(
  send: (job: StepJob) => Promise<unknown>,
  job: StepJob,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve()
        .then(() => send(job))
        .then(
          () => "published" as const,
          () => "publish_unconfirmed" as const,
        ),
      new Promise<"publish_timeout">((resolve) => {
        timer = setTimeout(
          () => resolve("publish_timeout"),
          executionPolicy.publishTimeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function createDispatcher(
  outbox: OutboxRepository,
  send: (job: StepJob) => Promise<unknown>,
) {
  return {
    async dispatchDue() {
      const leases = await outbox.leaseDue();
      const outcomes = await Promise.allSettled(
        leases.map(async (lease) => {
          const result = await sendWithinTimeout(send, lease.job);
          if (result === "published") {
            await outbox.markPublished(lease);
            return true;
          }
          await outbox.recordUnconfirmed(
            lease,
            result,
            retryBackoffMs(lease.sendAttempt),
          );
          return false;
        }),
      );
      // An uncertain send retains its lease and becomes eligible when the lease expires.
      return {
        unconfirmed: outcomes.filter(
          (outcome) => outcome.status === "rejected" || !outcome.value,
        ).length,
      };
    },
  };
}
