import {
  logInfo,
  requireEchoCommand,
  runCommand,
  sleep,
} from "../../lib/common";
import { toBase64Utf8 } from "../../lib/encoding";
import { getGithubRunContext } from "../../lib/github-context";
import {
  fetchWorkflowPolicyCheck,
  fetchWorkflowPolicyStatus,
  handleBlockedRunPolicyEvaluation,
} from "../../lib/policy";
import {
  KeylessStatus,
  readKeylessStatus,
  reportKeylessStatus,
  waitForKeylessStatus,
} from "./keyless-status";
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

    const policySignal = getPolicySignal(scopedOwner);
    emitPolicySignal(echoCommand, policySignal);

    // Either wait loop returns the agent's keyless failure, when it left one.
    const keylessStatus = shouldSleep
      ? await waitForPolicy(
          scopedOwner,
          RuntimeConfig.repo,
          RuntimeConfig.correlationId,
          policySignal,
          echoCommand,
        )
      : await waitForKeylessStatus();
    if (keylessStatus) {
      reportKeylessStatus(keylessStatus);
      return;
    }
  } else {
    logInfo("No policy configured from Policy Store");
  }

  logInfo("PRE-JOB HOOK: Completed successfully");
}

async function waitForPolicy(
  owner: string,
  repo: string,
  correlationId: string,
  policySignal: string,
  echoCommand: string,
): Promise<KeylessStatus | null> {
  const maxPollTimeSeconds = 10;
  const pollIntervalMs = 1000;

  logInfo("Egress policy is 'block', waiting for policy to be applied...");

  const startTime = Date.now();

  while (true) {
    // The agent cannot apply a policy without its API key; it says so here
    // instead of the policy ever reaching APPLIED.
    const keylessStatus = readKeylessStatus();
    if (keylessStatus) {
      return keylessStatus;
    }

    const elapsedSeconds = Math.floor((Date.now() - startTime) / 1000);

    if (elapsedSeconds >= maxPollTimeSeconds) {
      logInfo(
        `Timeout waiting for policy status after ${elapsedSeconds}s, continuing...`,
      );
      // The agent may have reported since the last poll.
      return readKeylessStatus();
    }

    const status = await checkPolicyStatus(owner, repo, correlationId);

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
      default:
        logInfo("Received SLEEP status, falling back to sleep 10");
        await sleep(10_000);
        return readKeylessStatus();
    }
  }
}

async function checkPolicyStatus(
  owner: string,
  repo: string,
  correlationId: string,
): Promise<"APPLIED" | "NOT_APPLIED" | "SLEEP"> {
  return fetchWorkflowPolicyStatus({ owner, repo, correlationId });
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
