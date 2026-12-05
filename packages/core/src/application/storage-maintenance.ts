const dayMs = 24 * 60 * 60 * 1_000;
const storagePauseBytes = 350_000_000;

export interface RetentionCutoffs {
  finishedRun: number;
  publishedVersion: number;
  auditEvent: number;
}

export interface StorageMaintenanceRepository {
  readSizeBytes(): Promise<number>;
  pauseIntake(): Promise<boolean>;
  prune(cutoffs: RetentionCutoffs): Promise<{
    runs: number;
    versions: number;
    auditEvents: number;
  }>;
}

export function createStorageMaintenance(
  repository: StorageMaintenanceRepository,
) {
  return {
    async checkCapacity() {
      const bytes = await repository.readSizeBytes();
      return {
        bytes,
        newlyPaused:
          bytes >= storagePauseBytes && (await repository.pauseIntake()),
      };
    },
    prune(now: number) {
      return repository.prune({
        finishedRun: now - 30 * dayMs,
        publishedVersion: now - 30 * dayMs,
        auditEvent: now - 90 * dayMs,
      });
    },
  };
}
