export const executionPolicy = {
  nodeTimeoutMs: 20_000,
  approvalLifetimeMs: 12 * 60 * 60 * 1_000,
  minRunTimeRemainingMs: 30_000,
  claimLeaseMs: 60_000,
  dispatchLeaseMs: 30_000,
  publishTimeoutMs: 10_000,
  unclaimedDeliveryMs: 5 * 60_000,
  maxPublishAttempts: 5,
  maxExecutionAttempts: 3,
  maxUnclaimedRedispatches: 3,
} as const;

export function retryBackoffMs(
  failureCount: number,
  jitter = Math.random(),
): number {
  const maximum = Math.min(60_000, 5_000 * 2 ** (failureCount - 1));
  return Math.floor(maximum * (0.5 + jitter / 2));
}
