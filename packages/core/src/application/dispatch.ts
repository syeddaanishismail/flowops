import { executionPolicy } from "../domain/execution-policy";

export { executionPolicy } from "../domain/execution-policy";

export interface StepJob {
  stepId: string;
  generation: number;
}

export interface LeasedDispatch {
  job: StepJob;
  token: string;
}

export interface OutboxRepository {
  leaseDue(): Promise<LeasedDispatch[]>;
  markPublished(lease: LeasedDispatch): Promise<void>;
}

async function sendWithinTimeout(
  send: (job: StepJob) => Promise<unknown>,
  job: StepJob,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      send(job),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Queue publish timed out")),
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
          await sendWithinTimeout(send, lease.job);
          await outbox.markPublished(lease);
        }),
      );
      // An uncertain send retains its lease and becomes eligible when the lease expires.
      return {
        unconfirmed: outcomes.filter((outcome) => outcome.status === "rejected")
          .length,
      };
    },
  };
}
