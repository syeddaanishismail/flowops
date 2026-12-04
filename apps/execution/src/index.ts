import { createD1StorageHealth } from "@flowops/persistence-d1";
import { checkScheduledReadiness } from "./scheduled";

export default {
  async scheduled(controller, env) {
    await checkScheduledReadiness(controller.cron, createD1StorageHealth(env.DB));
  },

  queue(batch) {
    // Keep unexpected messages available for dead-lettering during foundation work.
    batch.retryAll();
  },
} satisfies ExportedHandler<ExecutionEnv>;
