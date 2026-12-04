import { createRunService } from "@flowops/core/runs";
import { createWorkflowService } from "@flowops/core/workflows";
import { createD1RunRepository } from "@flowops/persistence-d1/runs";
import { createD1WorkflowRepository } from "@flowops/persistence-d1/workflows";
import { workspaceFixture } from "./workspace";

export async function queuedWorkflow(database: D1Database) {
  const actor = await workspaceFixture(database);
  const workflows = createWorkflowService(createD1WorkflowRepository(database));
  const runs = createRunService(createD1RunRepository(database));
  const created = await workflows.createDraft(actor, { name: "Queue fixture" });
  if (created.kind !== "created") throw new Error("Expected a draft");
  const workflowId = created.draft.id;
  const draft = await workflows.saveDraft(actor, {
    workflowId,
    expectedRevision: 1,
    graph: {
      schemaVersion: 1,
      nodes: [
        {
          id: "start",
          type: "constant",
          configVersion: 1,
          config: { value: { total: 42 } },
        },
        { id: "finish", type: "passthrough", configVersion: 1, config: {} },
      ],
      edges: [{ source: "start", target: "finish" }],
    },
  });
  if (draft.kind !== "saved") throw new Error("Expected a saved draft");
  const published = await workflows.publish(actor, {
    workflowId,
    expectedRevision: 2,
  });
  if (published.kind !== "published")
    throw new Error("Expected a published version");
  const admitted = await runs.startRun(actor, {
    workflowId,
    idempotencyKey: "queue-fixture",
    input: { total: 0 },
  });
  if (admitted.kind !== "accepted") throw new Error("Expected a queued run");
  return { actor, run: admitted.run, workflowId };
}
