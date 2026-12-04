export const executionPolicy = {
  minRunTimeRemainingMs: 30_000,
  claimLeaseMs: 60_000,
  dispatchLeaseMs: 30_000,
  publishTimeoutMs: 10_000,
  unclaimedDeliveryMs: 5 * 60_000,
  maxPublishAttempts: 5,
} as const;
