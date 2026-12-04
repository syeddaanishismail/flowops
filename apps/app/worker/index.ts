import { createWorkspaceService } from "@flowops/core/workspaces";
import { createD1StorageHealth } from "@flowops/persistence-d1";
import { createD1AuthStorage } from "@flowops/persistence-d1/auth";
import { createD1WorkspaceRepository } from "@flowops/persistence-d1/workspaces";
import {
  type AuthEnvironment,
  createIdentityAccess,
  readAuthSettings,
} from "./auth";
import { app } from "./routes";

export default {
  fetch(request: Request, env, context) {
    const settings = readAuthSettings(env);
    const workspaceAccess = settings
      ? {
          identity: createIdentityAccess(settings, createD1AuthStorage(env.DB)),
          service: createWorkspaceService(createD1WorkspaceRepository(env.DB)),
        }
      : undefined;
    return app.fetch(
      request,
      { storageHealth: createD1StorageHealth(env.DB), workspaceAccess },
      context,
    );
  },
} satisfies ExportedHandler<AppEnv & AuthEnvironment>;
