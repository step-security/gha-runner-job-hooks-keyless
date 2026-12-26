const assert = require("node:assert/strict");
const test = require("node:test");

const diag = require("../src/linux/k8s/diag.ts");

function captureConsole(fn) {
  const out = { log: [], error: [] };
  const original = { log: console.log, error: console.error };
  console.log = (line) => out.log.push(String(line));
  console.error = (line) => out.error.push(String(line));
  try {
    fn();
  } finally {
    console.log = original.log;
    console.error = original.error;
  }
  return out;
}

test("newDiagNonce: 128-bit lowercase hex, never repeated", () => {
  const a = diag.newDiagNonce();
  const b = diag.newDiagNonce();
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.notEqual(a, b);
});

test("diagSignal matches the echo the agent parses", () => {
  assert.equal(diag.diagSignal("abc123"), "step_policy_diag_abc123");
  // The agent splits the echo on "_": the nonce must not contain one.
  assert.ok(!diag.newDiagNonce().includes("_"));
});

test("diagWaitMs and diagFailOnError read the environment", () => {
  assert.equal(diag.diagWaitMs({}), 1000);
  assert.equal(diag.diagWaitMs({ STEP_DIAG_WAIT_MS: "250" }), 250);
  assert.equal(diag.diagWaitMs({ STEP_DIAG_WAIT_MS: "0" }), 0);
  assert.equal(diag.diagWaitMs({ STEP_DIAG_WAIT_MS: "nope" }), 1000);
  assert.equal(diag.diagWaitMs({ STEP_DIAG_WAIT_MS: "-5" }), 1000);
  assert.equal(diag.diagFailOnError({}), false);
  assert.equal(diag.diagFailOnError({ STEP_DIAG_FAIL_ON_ERROR: "true" }), true);
  assert.equal(diag.diagFailOnError({ STEP_DIAG_FAIL_ON_ERROR: "1" }), false);
});

test("sanitizeDiagLine: untrusted text is flattened to one line, ARNs stay intact", () => {
  assert.equal(
    diag.sanitizeDiagLine("boom\n::error::injected\r\n::set-output name=x::y"),
    "boom ::error::injected ::set-output name=x::y",
  );
  const arn = "arn:aws:sts::<account-id>:assumed-role/r/s";
  assert.equal(diag.sanitizeDiagLine(arn), arn);
  assert.equal(diag.sanitizeDiagLine("a\u0000b\u2028c\t d"), "a b c d");
});

test("sanitizeDiagLine: long lines are truncated", () => {
  const out = diag.sanitizeDiagLine("x".repeat(1000));
  assert.equal(out.length, 603);
  assert.ok(out.endsWith("..."));
});

test("diagLines: drops empties and caps the count", () => {
  const logs = ["", "  ", ...Array.from({ length: 30 }, (_, i) => `line ${i}`)];
  const lines = diag.diagLines({ status: "error", logs });
  assert.equal(lines.length, 10);
  assert.equal(lines[0], "line 0");
});

test("describeDiag: names the cause, the subject and the error class", () => {
  const d = diag.describeDiag({
    status: "error",
    logs: ["backend: API key rejected (HTTP 403)", "[keyless] AccessDeniedException: not authorized"],
  });
  assert.equal(d.subject, "ApiKey");
  assert.equal(d.errorClass, "AccessDeniedException");
  assert.match(d.detail, /API key rejected \(HTTP 403\) \| \[keyless\] AccessDeniedException/);
});

test("describeDiag: a report that is not about the key is about the agent", () => {
  const d = diag.describeDiag({ status: "error", logs: ["[prejob] error getting policy: timeout"] });
  assert.equal(d.subject, "Agent");
  assert.equal(d.errorClass, "");
});

test("describeDiag: the key source line is kept apart from the error detail", () => {
  const d = diag.describeDiag({
    status: "error",
    logs: [
      "backend: missing API key",
      "ApiKey source=secrets-manager secret_name=s/x region=us-west-2",
      "[keyless] AccessDeniedException: no",
    ],
  });
  assert.deepEqual(d.context, ["ApiKey source=secrets-manager secret_name=s/x region=us-west-2"]);
  assert.ok(!d.detail.includes("secret_name"));
  assert.match(d.detail, /^backend: missing API key \| \[keyless\]/);
});

test("describeDiag: Artifactory and HookConfig lines are context too", () => {
  const d = diag.describeDiag({
    status: "error",
    logs: [
      'Artifactory action=search url="https://a/api" repo="r"',
      "HookConfig status=found count=1",
      "ApiKey source=secrets-manager secret_name=s/x",
      'HookConfig action=try attempt=1/1 url="https://a/c.json"',
      "[keyless] AccessDenied: no",
    ],
  });
  assert.equal(d.context.length, 4);
  assert.equal(d.detail, "[keyless] AccessDenied: no");
});

test("reportDiag: prints the key source line before the warning", () => {
  const out = captureConsole(() =>
    diag.reportDiag(
      { status: "error", logs: ["ApiKey source=secrets-manager secret_name=s/x region=r", "boom"] },
      { failOnError: false },
    ),
  );
  const src = out.error.indexOf("[StepSecurity] ApiKey source=secrets-manager secret_name=s/x region=r");
  const warn = out.error.findIndex((l) => l.startsWith("[StepSecurity] Warning:"));
  assert.ok(src >= 0 && warn > src, "source line must come before the warning");
  assert.ok(out.error.some((l) => l.startsWith("[StepSecurity] Warning: ApiKey status=failed error=boom")));
});

test("describeDiag: an error without lines still says so", () => {
  assert.match(diag.describeDiag({ status: "error", logs: [] }).detail, /no details were given/);
});

test("reportDiag: logs the VM-style warning and error lines, job continues by default", () => {
  let exitCode;
  const out = captureConsole(() =>
    diag.reportDiag(
      { status: "error", logs: ["[keyless] AccessDeniedException: not authorized"] },
      { failOnError: false, exit: (code) => { exitCode = code; } },
    ),
  );
  assert.equal(exitCode, undefined);
  assert.ok(
    out.error.some((l) => l.startsWith("[StepSecurity] Warning: ApiKey status=failed error=") && l.includes("AccessDeniedException")),
    "missing warning line",
  );
  assert.ok(out.error.some((l) => l.startsWith("[StepSecurity] Error: [AccessDeniedException] ")));
  assert.ok(!out.log.some((l) => l.startsWith("::")), "no workflow command expected");
});

test("reportDiag: hostile input stays on one line and starts no workflow command", () => {
  const out = captureConsole(() =>
    diag.reportDiag(
      { status: "error", logs: ["x\n::error title=pwned::gotcha"] },
      { failOnError: false },
    ),
  );
  const all = [...out.log, ...out.error];
  assert.ok(!all.some((l) => l.startsWith("::")));
  assert.ok(all.every((l) => l.startsWith("[StepSecurity] ")), "every printed line carries the prefix");
  assert.equal(out.error.filter((l) => l.startsWith("[StepSecurity] Warning:")).length, 1);
});

test("reportDiag: fails the job when asked to", () => {
  let exitCode;
  captureConsole(() =>
    diag.reportDiag(
      { status: "error", logs: ["AccessDenied"] },
      { failOnError: true, exit: (code) => { exitCode = code; } },
    ),
  );
  assert.equal(exitCode, 1);
});

test("describeDiag: does not double the final period", () => {
  const d = diag.describeDiag({ status: "error", logs: ["can't find the specified secret."] });
  assert.equal(d.detail, "can't find the specified secret");
});
