import { createDispatcher } from "@flowops/core/dispatch";
import { createRunService } from "@flowops/core/runs";
import { createWorkflowService } from "@flowops/core/workflows";
import { createWorkspaceService } from "@flowops/core/workspaces";
import { createD1StorageHealth } from "@flowops/persistence-d1";
import { createD1AuthStorage } from "@flowops/persistence-d1/auth";
import { createD1OutboxRepository } from "@flowops/persistence-d1/outbox";
import { createD1RecoveryRepository } from "@flowops/persistence-d1/recovery";
import { createD1RunQueries } from "@flowops/persistence-d1/run-queries";
import { createD1RunRepository } from "@flowops/persistence-d1/runs";
import { createD1WorkflowRepository } from "@flowops/persistence-d1/workflows";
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
          workflows: createWorkflowService(createD1WorkflowRepository(env.DB)),
          runs: createRunService(createD1RunRepository(env.DB)),
          runQueries: createD1RunQueries(env.DB),
          retryFailedStep: createD1RecoveryRepository(env.DB).retryFailedStep,
          dispatchOutbox() {
            const dispatcher = createDispatcher(
              createD1OutboxRepository(env.DB),
              (job) => env.STEP_QUEUE.send(job),
            );
            context.waitUntil(
              dispatcher
                .dispatchDue()
                .then(({ unconfirmed }) => {
                  if (unconfirmed) {
                    console.warn("App outbox dispatch was unconfirmed");
                  }
                })
                .catch(() => {
                  // The scheduled Worker will scan the committed outbox again.
                  console.error("App outbox dispatch failed");
                }),
            );
          },
        }
      : undefined;
    return app.fetch(
      request,
      { storageHealth: createD1StorageHealth(env.DB), workspaceAccess },
      context,
    );
  },
} satisfies ExportedHandler<AppEnv & AuthEnvironment>;
