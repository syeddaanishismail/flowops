import type { StorageHealth } from "@flowops/core/storage-health";

export async function checkScheduledReadiness(cron: string, storageHealth: StorageHealth) {
  await storageHealth.check();
  console.info("FlowOps execution readiness check passed", { cron });
}
