import type { StepJob } from "./dispatch";
import type { WorkspaceActor } from "./workspace-actor";

export type RecoverySignal = "sweep" | "dead_letter";

export const manualRetryFailureCodes = [
  "execution_exhausted",
  "delivery_exhausted",
  "publish_exhausted",
] as const;

export interface RecoveryRepository {
  findDueWork(): Promise<{ expiredRuns: string[]; jobs: StepJob[] }>;
  expireRun(runId: string): Promise<boolean>;
  recoverStep(job: StepJob, signal: RecoverySignal): Promise<boolean>;
  retryFailedStep(
    actor: WorkspaceActor,
    command: ManualRetry,
  ): Promise<ManualRetryResult>;
}

export interface ManualRetry {
  runId: string;
  operationId: string;
}

export type ManualRetryResult =
  | "retried"
  | "replayed"
  | "operation_conflict"
  | "retry_used"
  | "not_eligible"
  | "not_found"
  | "quota_exceeded";

export function createExecutionRecovery(repository: RecoveryRepository) {
  return {
    async sweep() {
      const { expiredRuns, jobs } = await repository.findDueWork();
      const outcomes = await Promise.allSettled(
        expiredRuns.map((runId) => repository.expireRun(runId)),
      );
      const recovered = await Promise.allSettled(
        jobs.map((job) => repository.recoverStep(job, "sweep")),
      );
      return {
        unconfirmed: [...outcomes, ...recovered].filter(
          (result) => result.status === "rejected",
        ).length,
      };
    },
    handleDeadLetter(job: StepJob) {
      return repository.recoverStep(job, "dead_letter");
    },
  };
}
