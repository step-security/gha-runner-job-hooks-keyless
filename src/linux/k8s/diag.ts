import { randomBytes } from "crypto";

import { logError, logInfo, logWarning } from "../../lib/common";
import { AgentDiag } from "../../lib/policy";

// The ARC agent runs in a DaemonSet the security team usually cannot read logs
// from. To let the "Set up runner" step say why a job is not protected, the
// hook sends the agent a random nonce (step_policy_diag_<nonce>) before the
// prejob echo. The agent reports what went wrong to the backend under that
// nonce, and the status poll returns it as `diag`. See pre.ts.

const MaxLines = 10;
const ContextLine = /^(Artifactory|HookConfig|ApiKey) (action|status|source)=/;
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
// They end up in the step log, where a workflow command must start a line:
// newlines are flattened here and every printed line starts with
// "[StepSecurity] ", so a "::" inside the text is harmless and stays (ARNs
// contain it).
export function sanitizeDiagLine(line: string): string {
  const flat = line
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, " ")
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

// Same shape as the VM hook's key failure lines, for example:
//   [StepSecurity] ApiKey source=secrets-manager secret_name=... region=...
//   [StepSecurity] Warning: ApiKey status=failed error=<detail>
//   [StepSecurity] Error: [AccessDeniedException] <detail>
export function describeDiag(diag: AgentDiag): {
  context: string[];
  subject: string;
  errorClass: string;
  detail: string;
} {
  // The agent sends how it resolved its key in the VM hook's own log format
  // ("Artifactory action=search ...", "HookConfig action=try ...", "ApiKey
  // source=..."): shown line by line, ahead of the warning, not as error text.
  const all = diagLines(diag);
  const isContext = (line: string) => ContextLine.test(line);
  const context = all.filter(isContext);
  const lines = all.filter((line) => !isContext(line));
  // AWS error texts usually end in a period already.
  const detail = (
    lines.length > 0 ? lines.join(" | ") : "no details were given"
  ).replace(/[.\s]+$/, "");
  const subject =
    context.length > 0 || /api key|keyless|secret/i.test(detail)
      ? "ApiKey"
      : "Agent";
  const errorClass = detail.match(/\b([A-Z][A-Za-z]+Exception)\b/)?.[1] ?? "";
  return { context, subject, errorClass, detail };
}

// Surfaces the report in the Set up runner step log, as the VM hook does for a
// key it cannot resolve. Fails the step only when STEP_DIAG_FAIL_ON_ERROR=true;
// otherwise the job runs.
export function reportDiag(
  diag: AgentDiag,
  options: {
    failOnError?: boolean;
    exit?: (code: number) => never;
  } = {},
): void {
  const { context, subject, errorClass, detail } = describeDiag(diag);
  // Same stream as the warning below: the runner interleaves stdout and
  // stderr by arrival, and these lines must come first.
  for (const line of context) console.error(`[StepSecurity] ${line}`);
  logWarning(`${subject} status=failed error=${detail}`);
  logError(errorClass ? `[${errorClass}] ${detail}` : detail);

  if (options.failOnError ?? diagFailOnError()) {
    logInfo("STEP_DIAG_FAIL_ON_ERROR=true, failing the job");
    (options.exit ?? process.exit)(1);
  }
}
