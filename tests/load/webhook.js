import { sleep } from "k6";
import { hmac } from "k6/crypto";
import execution from "k6/execution";
import http from "k6/http";
import { Counter, Rate, Trend } from "k6/metrics";

const { origin, workspaces } = JSON.parse(__ENV.FLOWOPS_LOAD_FIXTURE);
if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(origin)) {
  throw new Error(
    "The FlowOps load test only runs against an isolated local Worker.",
  );
}

const iterationsPerWorkspace = 5;
const expectedRuns = workspaces.length * iterationsPerWorkspace;
const acceptedRuns = new Counter("accepted_runs");
const completedRuns = new Counter("completed_runs");
const runErrors = new Rate("run_error_rate");
const timeToStart = new Trend("acceptance_to_start_ms", true);

export const options = {
  scenarios: {
    signed_webhook: {
      executor: "per-vu-iterations",
      vus: workspaces.length,
      iterations: iterationsPerWorkspace,
      maxDuration: "3m",
      gracefulStop: "0s",
    },
  },
  thresholds: {
    accepted_runs: [`count==${expectedRuns}`],
    completed_runs: [`count==${expectedRuns}`],
    run_error_rate: ["rate==0"],
    acceptance_to_start_ms: ["min>=0"],
  },
};

function executeWorkflow(workspace) {
  const timestamp = Math.floor(Date.now() / 1_000).toString();
  const delivery = `k6-${execution.scenario.iterationInTest}`;
  const body = '{"total":42}';
  const signature = hmac(
    "sha256",
    workspace.signingSecret,
    `${timestamp}.${delivery}.${body}`,
    "hex",
  );
  const receipt = http.post(`${origin}/hooks/${workspace.endpointId}`, body, {
    redirects: 0,
    timeout: "5s",
    headers: {
      "Content-Type": "application/json",
      "X-FlowOps-Timestamp": timestamp,
      "X-FlowOps-Delivery": delivery,
      "X-FlowOps-Signature": `v1=${signature}`,
    },
  });
  if (receipt.status !== 202)
    throw new Error(`Webhook admission returned HTTP ${receipt.status}`);
  acceptedRuns.add(1);
  const admission = receipt.json();
  const runUrl = `${origin}${workspace.workspacePath}/runs/${admission.id}`;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const response = http.get(runUrl, {
      redirects: 0,
      timeout: "3s",
      headers: { Cookie: workspace.cookie },
    });
    if (response.status !== 200)
      throw new Error(`Run read returned HTTP ${response.status}`);
    const run = response.json();
    if (run.status === "failed" || run.status === "rejected")
      throw new Error(`Run ended as ${run.status}`);
    if (run.status === "succeeded") {
      if (
        run.workflowVersionId !== workspace.versionId ||
        !Number.isInteger(admission.acceptedAt) ||
        !Number.isInteger(run.firstStartedAt) ||
        run.firstStartedAt < admission.acceptedAt ||
        run.steps.length !== 2 ||
        run.steps.some(
          (step) => step.status !== "succeeded" || step.output?.total !== 42,
        )
      ) {
        throw new Error(
          "Completed run has unexpected steps, timing, or version",
        );
      }
      timeToStart.add(run.firstStartedAt - admission.acceptedAt);
      completedRuns.add(1);
      return;
    }
    sleep(0.25);
  }
  throw new Error("Run did not complete within 15 seconds");
}

export default function () {
  try {
    executeWorkflow(workspaces[execution.vu.idInTest - 1]);
    runErrors.add(false);
  } catch (error) {
    runErrors.add(true);
    console.error(error.message);
  }
}
