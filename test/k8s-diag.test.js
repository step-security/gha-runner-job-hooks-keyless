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

test("sanitizeDiagLine: untrusted text cannot start a workflow command", () => {
  assert.equal(
    diag.sanitizeDiagLine("boom\n::error::injected\r\n::set-output name=x::y"),
    "boom : :error: :injected : :set-output name=x: :y",
  );
  assert.ok(!diag.sanitizeDiagLine("a::b").includes("::"));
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

test("describeDiag: names the cause and says the job may be unprotected", () => {
  const text = diag.describeDiag({
    status: "error",
    logs: ["[keyless] API key unavailable: AccessDenied", "invalid API key"],
  });
  assert.match(text, /AccessDenied \| invalid API key/);
  assert.match(text, /may NOT be protected/);
});

test("describeDiag: an error without lines still says so", () => {
  assert.match(diag.describeDiag({ status: "error", logs: [] }), /no details were given/);
});

test("reportDiag: annotates and logs, job continues by default", () => {
  let exitCode;
  const out = captureConsole(() =>
    diag.reportDiag(
      { status: "error", logs: ["AccessDenied"] },
      { failOnError: false, exit: (code) => { exitCode = code; } },
    ),
  );
  assert.equal(exitCode, undefined);
  assert.ok(
    out.log.some((l) => l.startsWith("::error title=StepSecurity agent::") && l.includes("AccessDenied")),
    "missing error annotation",
  );
  assert.ok(out.error.some((l) => l.includes("[StepSecurity] Error:") && l.includes("AccessDenied")));
});

test("reportDiag: the annotation is one line even for hostile input", () => {
  const out = captureConsole(() =>
    diag.reportDiag(
      { status: "error", logs: ["x\n::error title=pwned::gotcha"] },
      { failOnError: false },
    ),
  );
  const annotations = out.log.filter((l) => l.startsWith("::"));
  assert.equal(annotations.length, 1);
  assert.ok(!annotations[0].slice(2).includes("::error"));
  assert.ok(!out.log.some((l) => l.startsWith("::error title=pwned")));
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
  const text = diag.describeDiag({ status: "error", logs: ["can't find the specified secret."] });
  assert.match(text, /specified secret\. This job/);
});
