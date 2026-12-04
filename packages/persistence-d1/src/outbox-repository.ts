import { executionPolicy, type OutboxRepository } from "@flowops/core/dispatch";
import { and, eq, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { nowMs } from "./clock";
import { outbox, runs, stepRuns } from "./schema/runs";

const maxDispatches = 5;
const pending = and(isNull(outbox.publishedAt), isNull(outbox.supersededAt));
const linkedStep = and(
  eq(outbox.workspaceId, stepRuns.workspaceId),
  eq(outbox.runId, stepRuns.runId),
  eq(outbox.stepRunId, stepRuns.id),
  eq(outbox.generation, stepRuns.generation),
);

export function createD1OutboxRepository(
  binding: Parameters<typeof drizzle>[0],
): OutboxRepository {
  const db = drizzle(binding);
  return {
    async leaseDue() {
      const token = crypto.randomUUID();
      const candidates = db
        .select({
          workspaceId: outbox.workspaceId,
          runId: outbox.runId,
          stepId: outbox.stepRunId,
          generation: outbox.generation,
        })
        .from(outbox)
        .innerJoin(stepRuns, linkedStep)
        .innerJoin(
          runs,
          and(
            eq(runs.workspaceId, outbox.workspaceId),
            eq(runs.id, outbox.runId),
          ),
        )
        .where(
          and(
            pending,
            sql`${outbox.availableAt} <= ${nowMs}`,
            sql`${outbox.sendAttemptCount} < ${executionPolicy.maxPublishAttempts}`,
            eq(stepRuns.status, "queued"),
            sql`${runs.status} in ('queued', 'running')`,
            sql`${runs.expiresAt} >= ${nowMs} + ${executionPolicy.minRunTimeRemainingMs}`,
          ),
        )
        .orderBy(outbox.availableAt, outbox.stepRunId, outbox.generation)
        .limit(maxDispatches);

      const leased = await db
        .update(outbox)
        .set({
          dispatchToken: token,
          availableAt: sql`${nowMs} + ${executionPolicy.dispatchLeaseMs}`,
          sendAttemptCount: sql`${outbox.sendAttemptCount} + 1`,
        })
        .where(sql`
        (${outbox.workspaceId}, ${outbox.runId}, ${outbox.stepRunId}, ${outbox.generation}) in (${candidates})
      `)
        .returning({ stepId: outbox.stepRunId, generation: outbox.generation });
      return leased.map((job) => ({ job, token }));
    },

    async markPublished({ job, token }) {
      const lease = and(
        eq(outbox.stepRunId, job.stepId),
        eq(outbox.generation, job.generation),
        eq(outbox.dispatchToken, token),
        pending,
      );
      // A newer lease replaces the token. A claim can also win before this confirmation.
      await db.batch([
        db
          .update(stepRuns)
          .set({
            deliveryDeadline: sql`${nowMs} + ${executionPolicy.unclaimedDeliveryMs}`,
          })
          .where(
            and(
              eq(stepRuns.id, job.stepId),
              eq(stepRuns.status, "queued"),
              sql`exists (select 1 from ${outbox} where ${linkedStep} and ${lease})`,
            ),
          ),
        db
          .update(outbox)
          .set({
            dispatchToken: null,
            publishedAt: sql`coalesce((
            select ${stepRuns.deliveryDeadline} - ${executionPolicy.unclaimedDeliveryMs}
            from ${stepRuns} where ${linkedStep} and ${stepRuns.status} = 'queued'
          ), ${nowMs})`,
          })
          .where(lease),
      ]);
    },
  };
}
