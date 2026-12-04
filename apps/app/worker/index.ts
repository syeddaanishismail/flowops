import { createD1StorageHealth } from "@flowops/persistence-d1";
import { app } from "./routes";

export default {
  fetch(request, env, context) {
    return app.fetch(request, { storageHealth: createD1StorageHealth(env.DB) }, context);
  },
} satisfies ExportedHandler<AppEnv>;
