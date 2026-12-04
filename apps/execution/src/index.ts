export default {
  async scheduled(controller, env) {
    await env.DB.prepare("SELECT 1").first();
    console.info("FlowOps execution readiness check passed", {
      cron: controller.cron,
    });
  },

  queue(batch) {
    // Keep unexpected messages available for dead-lettering during foundation work.
    batch.retryAll();
  },
} satisfies ExportedHandler<ExecutionEnv>;
