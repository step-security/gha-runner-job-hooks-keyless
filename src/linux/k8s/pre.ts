import {
  logInfo,
  requireEchoCommand,
  runCommand,
  sleep,
} from "../../lib/common";
import { toBase64Utf8 } from "../../lib/encoding";
import { getGithubRunContext } from "../../lib/github-context";
import {
  AgentDiag,
  fetchWorkflowPolicyCheck,
  fetchWorkflowPolicyStatusDetail,
  handleBlockedRunPolicyEvaluation,
} from "../../lib/policy";
import { diagSignal, diagWaitMs, newDiagNonce, reportDiag } from "./diag";
import { buildPrejobPolicyPayload, resolveK8sScopedOwner } from "./scope";

const RuntimeConfig = {
  ...getGithubRunContext(),
  correlationId: process.env.RUNNER_NAME || "",
};

export async function runK8sPreJobHook(): Promise<void> {
  logInfo("PRE-JOB HOOK: Checking for policy from Policy Store...");

  const scopedOwner = resolveK8sScopedOwner(RuntimeConfig.owner);
  if (scopedOwner === null) {
    logInfo("PRE-JOB HOOK: Skipped, Policy Store owner could not be resolved");
    return;
  }

  const { hasPolicy, shouldSleep, runPolicyEvaluation } =
    await fetchWorkflowPolicyCheck({
      owner: scopedOwner,
      repo: RuntimeConfig.repo,
      workflow: RuntimeConfig.workflow,
      runId: RuntimeConfig.runId,
      correlationId: RuntimeConfig.correlationId,
    });
  handleBlockedRunPolicyEvaluation(runPolicyEvaluation);

  const echoCommand = requireEchoCommand();

  logInfo(`echo command: ${echoCommand}`);

  if (hasPolicy) {
    logInfo("Policy found, applying policy...");

    // The nonce goes first: the agent files what went wrong under it, and the
    // status poll hands it back. An agent or backend that does not know the
    // echo ignores it, and the hook then behaves as before.
    const diagNonce = newDiagNonce();
    emitPolicySignal(echoCommand, diagSignal(diagNonce));

    const policySignal = getPolicySignal(scopedOwner);
    emitPolicySignal(echoCommand, policySignal);

    // Either wait returns the agent's report when it says something went wrong.
    const diag = shouldSleep
      ? await waitForPolicy(
          scopedOwner,
          RuntimeConfig.repo,
          RuntimeConfig.correlationId,
          policySignal,
          echoCommand,
          diagNonce,
        )
      : await waitForDiag(
          scopedOwner,
          RuntimeConfig.repo,
          RuntimeConfig.correlationId,
          diagNonce,
        );
    if (diag) {
      reportDiag(diag);
      return;
    }
  } else {
    logInfo("No policy configured from Policy Store");
  }

  logInfo("PRE-JOB HOOK: Completed successfully");
}

// Audit mode has no policy poll. Ask the status endpoint for the agent's
// answer for a short while: an error report is shown, and "applied" or "ok"
// ends the wait early, so a healthy job pays little.
async function waitForDiag(
  owner: string,
  repo: string,
  correlationId: string,
  diagNonce: string,
): Promise<AgentDiag | null> {
  const deadline = Date.now() + diagWaitMs();
  for (;;) {
    const detail = await fetchWorkflowPolicyStatusDetail({
      owner,
      repo,
      correlationId,
      diagNonce,
    });
    if (detail.diag) {
      return detail.diag.status === "error" ? detail.diag : null;
    }
    // Applied without a diag: a backend that does not report one.
    if (detail.status === "APPLIED" || Date.now() >= deadline) {
      return null;
    }
    await sleep(250);
  }
}

async function waitForPolicy(
  owner: string,
  repo: string,
  correlationId: string,
  policySignal: string,
  echoCommand: string,
  diagNonce: string,
): Promise<AgentDiag | null> {
  const maxPollTimeSeconds = 10;
  const pollIntervalMs = 1000;

  logInfo("Egress policy is 'block', waiting for policy to be applied...");

  const startTime = Date.now();

  while (true) {
    const elapsedSeconds = Math.floor((Date.now() - startTime) / 1000);

    if (elapsedSeconds >= maxPollTimeSeconds) {
      logInfo(
        `Timeout waiting for policy status after ${elapsedSeconds}s, continuing...`,
      );
      return null;
    }

    const { status, diag } = await fetchWorkflowPolicyStatusDetail({
      owner,
      repo,
      correlationId,
      diagNonce,
    });

    // The agent cannot apply a policy it cannot fetch (no or rejected API
    // key); it says so here instead of the policy ever reaching APPLIED.
    if (diag?.status === "error") {
      return diag;
    }

    switch (status) {
      case "APPLIED":
        logInfo("Policy applied successfully, continuing execution");
        return null;
      case "NOT_APPLIED":
        logInfo(
          `Policy not yet applied, polling... (${elapsedSeconds}s/${maxPollTimeSeconds}s)`,
        );
        emitPolicySignal(echoCommand, policySignal);
        await sleep(pollIntervalMs);
        break;
      case "SLEEP":
      default: {
        logInfo("Received SLEEP status, falling back to sleep 10");
        await sleep(10_000);
        // The agent may have reported while we slept.
        const last = await fetchWorkflowPolicyStatusDetail({
          owner,
          repo,
          correlationId,
          diagNonce,
        });
        return last.diag?.status === "error" ? last.diag : null;
      }
    }
  }
}

function getPolicySignal(scopedOwner: string): string {
  const stringToEncode = buildPrejobPolicyPayload({
    scopedOwner,
    repo: RuntimeConfig.repo,
    workflow: RuntimeConfig.workflow,
    runId: RuntimeConfig.runId,
    job: RuntimeConfig.job,
  });
  const encodedString = toBase64Utf8(stringToEncode);
  return `step_policy_prejob_${encodedString}`;
}

function emitPolicySignal(echoCommand: string, policySignal: string): void {
  runCommand(echoCommand, [policySignal], {
    silent: true,
  });
}
