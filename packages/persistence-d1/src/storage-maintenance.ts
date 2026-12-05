import type { StorageMaintenanceRepository } from "@flowops/core/storage-maintenance";
import type { drizzle } from "drizzle-orm/d1";

const runBatchSize = 10;
const versionBatchSize = 30;
const auditBatchSize = 100;

export function createD1StorageMaintenance(
  database: Parameters<typeof drizzle>[0],
): StorageMaintenanceRepository {
  return {
    async readSizeBytes() {
      const { meta } = await database.prepare("SELECT 1").run();
      if (!Number.isSafeInteger(meta.size_after) || meta.size_after <= 0) {
        throw new Error("D1 did not report its database size.");
      }
      return meta.size_after;
    },

    async pauseIntake() {
      const { meta } = await database
        .prepare(
          "UPDATE storage_control SET intake_paused = 1 WHERE id = 1 AND intake_paused = 0",
        )
        .run();
      return meta.changes === 1;
    },

    async prune(cutoffs) {
      // Every delete targets the same indexed run batch until the parent rows are removed.
      const candidateRuns = `
        SELECT workspace_id, workflow_id, id FROM runs
        WHERE finished_at_ms <= ?
        ORDER BY finished_at_ms, id LIMIT ?
      `;
      const childDeletes = [
        "approval_requests",
        "invoices",
        "step_attempts",
        "outbox",
        "run_events",
        "step_runs",
      ].map((table) =>
        database
          .prepare(`
          DELETE FROM ${table} WHERE (workspace_id, run_id) IN (
            SELECT workspace_id, id FROM (${candidateRuns})
          )
        `)
          .bind(cutoffs.finishedRun, runBatchSize),
      );
      const receipts = database
        .prepare(`
        DELETE FROM trigger_receipts WHERE (workspace_id, workflow_id, run_id) IN (${candidateRuns})
      `)
        .bind(cutoffs.finishedRun, runBatchSize);
      const runs = database
        .prepare(`
        DELETE FROM runs WHERE id IN (SELECT id FROM (${candidateRuns}))
      `)
        .bind(cutoffs.finishedRun, runBatchSize);
      const versions = database
        .prepare(`
        DELETE FROM workflow_versions WHERE id IN (
          SELECT v.id FROM workflow_versions v
          WHERE v.published_at_ms <= ?
            AND NOT EXISTS (
              SELECT 1 FROM workflows w WHERE w.workspace_id = v.workspace_id
                AND w.id = v.workflow_id AND w.published_version_id = v.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM runs r WHERE r.workspace_id = v.workspace_id
                AND r.workflow_id = v.workflow_id AND r.workflow_version_id = v.id
            )
          ORDER BY v.published_at_ms, v.id LIMIT ?
        )
      `)
        .bind(cutoffs.publishedVersion, versionBatchSize);
      const audit = database
        .prepare(`
        DELETE FROM audit_events WHERE id IN (
          SELECT id FROM audit_events WHERE occurred_at_ms <= ?
          ORDER BY occurred_at_ms, id LIMIT ?
        )
      `)
        .bind(cutoffs.auditEvent, auditBatchSize);

      const results = await database.batch([
        ...childDeletes,
        receipts,
        runs,
        versions,
        audit,
      ]);
      const [deletedRuns, deletedVersions, deletedAudit] = results.slice(-3);
      return {
        runs: deletedRuns.meta.changes,
        versions: deletedVersions.meta.changes,
        auditEvents: deletedAudit.meta.changes,
      };
    },
  };
}
