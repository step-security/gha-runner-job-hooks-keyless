import {
  logError,
  logErrorAnnotation,
  logInfo,
  sleep,
} from "../../lib/common";
import { appendSummaryMarkdown } from "../../lib/summary";

const fs = require("fs") as typeof import("fs");

// Written by the ARC Harden-Runner agent (keyless.go, keylessStatusFile) into
// this container when it has no API key, e.g. the Secrets Manager fetch fails.
// The agent runs in a DaemonSet the security team usually cannot read logs
// from, so this file is how the reason reaches the "Set up runner" step.
export const KeylessStatusPath = "/tmp/stepsecurity-keyless-error.json";

// The agent only writes after it sees the policy echo, which is asynchronous.
// Without a block-mode poll loop to wait in, give it this long.
const DefaultGraceMs = 1000;
const PollIntervalMs = 100;

export type KeylessStatus = {
  status: string;
  message: string;
  since: string;
};

export function readKeylessStatus(
  path: string = KeylessStatusPath,
): KeylessStatus | null {
  let raw: string;
  try {
    raw = fs.readFileSync(path, "utf8");
  } catch {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as Partial<KeylessStatus>;
    if (parsed.status !== "error") {
      return null;
    }
    return {
      status: "error",
      message:
        typeof parsed.message === "string" && parsed.message
          ? parsed.message
          : "unknown error",
      since: typeof parsed.since === "string" ? parsed.since : "",
    };
  } catch {
    // The file exists, so the agent reported something, but we cannot read
    // what. Better to say so than to pretend all is well.
    return {
      status: "error",
      message: "the agent reported an error that could not be parsed",
      since: "",
    };
  }
}

export function keylessGraceMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const parsed = Number(env.STEP_KEYLESS_STATUS_WAIT_MS);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DefaultGraceMs;
}

export function keylessFailOnError(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.STEP_KEYLESS_FAIL_ON_ERROR === "true";
}

// Polls for the agent's status file for up to graceMs.
export async function waitForKeylessStatus(
  graceMs: number = keylessGraceMs(),
  path: string = KeylessStatusPath,
  sleepFn: (ms: number) => Promise<void> = sleep,
): Promise<KeylessStatus | null> {
  const deadline = Date.now() + graceMs;
  for (;;) {
    const status = readKeylessStatus(path);
    if (status || Date.now() >= deadline) {
      return status;
    }
    await sleepFn(PollIntervalMs);
  }
}

export function describeKeylessStatus(status: KeylessStatus): string {
  const since = status.since ? ` (since ${status.since})` : "";
  // AWS error texts usually end in a period already.
  const message = status.message.replace(/[.\s]+$/, "");
  return (
    `The StepSecurity agent on this node has no API key${since}: ${message}. ` +
    "This job is NOT protected by Harden-Runner. Check the keyless setup " +
    "(IAM role / IRSA or Pod Identity trust policy, Secrets Manager secret " +
    "name and permissions, network access to AWS), or ask the cluster " +
    "administrator to check the arc-harden-runner DaemonSet logs."
  );
}

// Surfaces the failure on the Set up runner step: an error annotation on the
// run, the step log, and the job summary. Fails the step only when
// STEP_KEYLESS_FAIL_ON_ERROR=true; otherwise the job runs, as the VM hook does
// when it cannot resolve a key, and the annotation is how it is noticed.
export function reportKeylessStatus(
  status: KeylessStatus,
  options: {
    failOnError?: boolean;
    exit?: (code: number) => never;
  } = {},
): void {
  const description = describeKeylessStatus(status);
  logErrorAnnotation("StepSecurity keyless API key", description);
  logError(description);
  appendSummaryMarkdown(
    `## StepSecurity Harden-Runner: API key unavailable\n\n${description}\n`,
  );

  if (options.failOnError ?? keylessFailOnError()) {
    logInfo("STEP_KEYLESS_FAIL_ON_ERROR=true, failing the job");
    (options.exit ?? process.exit)(1);
  }
}
