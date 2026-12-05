import { createDispatcher } from "@flowops/core/dispatch";
import { createStepExecutor, parseStepJob } from "@flowops/core/execution";
import { createExecutionRecovery } from "@flowops/core/recovery";
import { createRunService } from "@flowops/core/runs";
import { createStorageMaintenance } from "@flowops/core/storage-maintenance";
import { createScheduleSweep } from "@flowops/core/triggers";
import { createD1StorageHealth } from "@flowops/persistence-d1";
import { createD1OutboxRepository } from "@flowops/persistence-d1/outbox";
import { createD1RecoveryRepository } from "@flowops/persistence-d1/recovery";
import { createD1RunRepository } from "@flowops/persistence-d1/runs";
import { createD1StepRepository } from "@flowops/persistence-d1/steps";
import { createD1StorageMaintenance } from "@flowops/persistence-d1/storage-maintenance";
import { createD1TriggerRepository } from "@flowops/persistence-d1/triggers";
import { type InvoiceEnvironment, invoiceExtractor } from "./invoice-extractor";
import { checkScheduledReadiness } from "./scheduled";

const retentionCron = "17 * * * *";

async function dispatchPending(env: ExecutionEnv) {
  const dispatcher = createDispatcher(createD1OutboxRepository(env.DB), (job) =>
    env.STEP_QUEUE.send(job),
  );
  const { unconfirmed } = await dispatcher.dispatchDue();
  if (unconfirmed)
    console.warn("FlowOps queue publications unconfirmed", { unconfirmed });
}

export default {
  async scheduled(controller, env) {
    const storage = createStorageMaintenance(
      createD1StorageMaintenance(env.DB),
    );
    if (controller.cron === retentionCron) {
      const pruned = await storage.prune(controller.scheduledTime);
      console.info("FlowOps storage retention sweep finished", pruned);
      return;
    }
    await checkScheduledReadiness(
      controller.cron,
      createD1StorageHealth(env.DB),
    );
    try {
      const { unconfirmed } = await createExecutionRecovery(
        createD1RecoveryRepository(env.DB),
      ).sweep();
      if (unconfirmed)
        console.warn("FlowOps recovery transitions unconfirmed", {
          unconfirmed,
        });
      try {
        const capacity = await storage.checkCapacity();
        if (capacity.newlyPaused)
          console.warn("FlowOps intake paused at the D1 size threshold", {
            bytes: capacity.bytes,
          });
      } catch {
        console.error("FlowOps storage size check failed");
      }
      const schedule = createScheduleSweep(
        createD1TriggerRepository(env.DB),
        createRunService(createD1RunRepository(env.DB)),
      );
      try {
        const result = await schedule(controller.scheduledTime);
        if (result.unconfirmed)
          console.warn("FlowOps scheduled admissions unconfirmed", result);
      } catch {
        console.error("FlowOps schedule sweep failed");
        throw new Error("Schedule sweep could not be confirmed");
      }
    } finally {
      await dispatchPending(env);
    }
  },

  async queue(batch, env) {
    const executor = createStepExecutor(
      createD1StepRepository(env.DB),
      invoiceExtractor(env),
    );
    const recovery = createExecutionRecovery(
      createD1RecoveryRepository(env.DB),
    );
    const isDeadLetter = batch.queue === "flowops-steps-dead-letter";
    let committed = false;
    for (const message of batch.messages) {
      const job = parseStepJob(message.body);
      if (!job) {
        console.warn("FlowOps invalid step message", { messageId: message.id });
        message.ack();
        continue;
      }
      try {
        if (isDeadLetter) {
          await recovery.handleDeadLetter(job);
          message.ack();
          continue;
        }
        const outcome = await executor.executeStep(job);
        if (outcome === "retry") {
          message.retry({ delaySeconds: 30 });
        } else {
          message.ack();
          committed ||= outcome === "committed";
        }
      } catch {
        console.warn("FlowOps step execution unconfirmed", job);
        message.retry({ delaySeconds: 30 });
      }
    }

    if (committed) {
      try {
        await dispatchPending(env);
      } catch {
        console.warn("FlowOps outbox sweep deferred to cron");
      }
    }
  },
} satisfies ExportedHandler<ExecutionEnv & InvoiceEnvironment>;
