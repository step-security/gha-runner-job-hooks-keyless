import { randomBytes } from "crypto";

import { logError, logErrorAnnotation, logInfo } from "../../lib/common";
import { AgentDiag } from "../../lib/policy";
import { appendSummaryMarkdown } from "../../lib/summary";

// The ARC agent runs in a DaemonSet the security team usually cannot read logs
// from. To let the "Set up runner" step say why a job is not protected, the
// hook sends the agent a random nonce (step_policy_diag_<nonce>) before the
// prejob echo. The agent reports what went wrong to the backend under that
// nonce, and the status poll returns it as `diag`. See pre.ts.

const MaxLines = 10;
const MaxLineLength = 600;

// 128 bits, lowercase hex: the agent only accepts [0-9a-f]{16,64}, and an "_"
// would break the echo's field split.
export function newDiagNonce(): string {
  return randomBytes(16).toString("hex");
}

export function diagSignal(nonce: string): string {
  return `step_policy_diag_${nonce}`;
}

// How long an audit-mode job waits for the agent's answer. Block mode already
// polls for up to 10s and does not use this.
export function diagWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.STEP_DIAG_WAIT_MS);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 1000;
}

export function diagFailOnError(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.STEP_DIAG_FAIL_ON_ERROR === "true";
}

// The lines come from the agent, through the backend: treat them as untrusted.
// They end up in an annotation (a "::" or a newline there is a workflow
// command) and in Markdown.
export function sanitizeDiagLine(line: string): string {
  const flat = line
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, " ")
    .replace(/::/g, ": :")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > MaxLineLength
    ? `${flat.slice(0, MaxLineLength)}...`
    : flat;
}

export function diagLines(diag: AgentDiag): string[] {
  return diag.logs
    .map(sanitizeDiagLine)
    .filter((line) => line.length > 0)
    .slice(0, MaxLines);
}

export function describeDiag(diag: AgentDiag): string {
  const lines = diagLines(diag);
  // AWS error texts usually end in a period already.
  const detail = (
    lines.length > 0 ? lines.join(" | ") : "no details were given"
  ).replace(/[.\s]+$/, "");
  return (
    `The StepSecurity agent on this node reported a problem: ${detail}. ` +
    "This job may NOT be protected by Harden-Runner. If it mentions the API " +
    "key, check the keyless setup (IAM role / IRSA or Pod Identity trust " +
    "policy, Secrets Manager secret name and permissions, network access to " +
    "AWS). Otherwise ask the cluster administrator to check the " +
    "arc-harden-runner DaemonSet logs."
  );
}

// Surfaces the report on the Set up runner step: an error annotation on the
// run, the step log, and the job summary. Fails the step only when
// STEP_DIAG_FAIL_ON_ERROR=true; otherwise the job runs, as the VM hook does
// when it cannot resolve a key, and the annotation is how it is noticed.
export function reportDiag(
  diag: AgentDiag,
  options: {
    failOnError?: boolean;
    exit?: (code: number) => never;
  } = {},
): void {
  const description = describeDiag(diag);
  logErrorAnnotation("StepSecurity agent", description);
  logError(description);

  const items = diagLines(diag)
    .map((line) => `- \`${line.replace(/`/g, "'")}\``)
    .join("\n");
  appendSummaryMarkdown(
    `## StepSecurity Harden-Runner: agent reported a problem\n\n${items}\n\n` +
      "This job may not be protected. See the Set up runner step.\n",
  );

  if (options.failOnError ?? diagFailOnError()) {
    logInfo("STEP_DIAG_FAIL_ON_ERROR=true, failing the job");
    (options.exit ?? process.exit)(1);
  }
}
