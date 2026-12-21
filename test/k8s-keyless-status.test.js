const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const status = require("../src/linux/k8s/keyless-status.ts");

function tmpFile(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keyless-status-"));
  const file = path.join(dir, "keyless-error.json");
  if (content !== undefined) fs.writeFileSync(file, content);
  return file;
}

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

test("the status path matches what the agent writes", () => {
  assert.equal(status.KeylessStatusPath, "/tmp/stepsecurity-keyless-error.json");
});

test("readKeylessStatus: missing file means no error", () => {
  assert.equal(status.readKeylessStatus(tmpFile()), null);
});

test("readKeylessStatus: parses the agent's payload", () => {
  const file = tmpFile(
    JSON.stringify({
      status: "error",
      message: "AccessDenied: sts:AssumeRoleWithWebIdentity",
      since: "2026-12-21T09:00:00Z",
    }),
  );
  assert.deepEqual(status.readKeylessStatus(file), {
    status: "error",
    message: "AccessDenied: sts:AssumeRoleWithWebIdentity",
    since: "2026-12-21T09:00:00Z",
  });
});

test("readKeylessStatus: a non-error status is ignored", () => {
  assert.equal(
    status.readKeylessStatus(tmpFile(JSON.stringify({ status: "ok" }))),
    null,
  );
});

test("readKeylessStatus: an unreadable file is still reported", () => {
  const result = status.readKeylessStatus(tmpFile("{not json"));
  assert.equal(result.status, "error");
  assert.match(result.message, /could not be parsed/);
});

test("readKeylessStatus: missing message falls back", () => {
  const result = status.readKeylessStatus(
    tmpFile(JSON.stringify({ status: "error" })),
  );
  assert.equal(result.message, "unknown error");
});

test("waitForKeylessStatus: returns null after the grace period", async () => {
  const sleeps = [];
  let now = 0;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    const result = await status.waitForKeylessStatus(250, tmpFile(), async (ms) => {
      sleeps.push(ms);
      now += ms;
    });
    assert.equal(result, null);
    assert.ok(sleeps.length >= 2 && sleeps.length <= 3, `polled ${sleeps.length}x`);
  } finally {
    Date.now = realNow;
  }
});

test("waitForKeylessStatus: returns as soon as the file appears", async () => {
  const file = tmpFile();
  let polls = 0;
  const result = await status.waitForKeylessStatus(5000, file, async () => {
    polls += 1;
    if (polls === 2) {
      fs.writeFileSync(file, JSON.stringify({ status: "error", message: "boom" }));
    }
  });
  assert.equal(result.message, "boom");
  assert.equal(polls, 2);
});

test("waitForKeylessStatus: zero grace still checks once", async () => {
  const file = tmpFile(JSON.stringify({ status: "error", message: "already there" }));
  const result = await status.waitForKeylessStatus(0, file, async () => {
    assert.fail("must not sleep");
  });
  assert.equal(result.message, "already there");
});

test("keylessGraceMs and keylessFailOnError read the environment", () => {
  assert.equal(status.keylessGraceMs({}), 1000);
  assert.equal(status.keylessGraceMs({ STEP_KEYLESS_STATUS_WAIT_MS: "250" }), 250);
  assert.equal(status.keylessGraceMs({ STEP_KEYLESS_STATUS_WAIT_MS: "0" }), 0);
  assert.equal(status.keylessGraceMs({ STEP_KEYLESS_STATUS_WAIT_MS: "nope" }), 1000);
  assert.equal(status.keylessGraceMs({ STEP_KEYLESS_STATUS_WAIT_MS: "-5" }), 1000);
  assert.equal(status.keylessFailOnError({}), false);
  assert.equal(status.keylessFailOnError({ STEP_KEYLESS_FAIL_ON_ERROR: "true" }), true);
  assert.equal(status.keylessFailOnError({ STEP_KEYLESS_FAIL_ON_ERROR: "1" }), false);
});

test("describeKeylessStatus names the cause and says the job is unprotected", () => {
  const text = status.describeKeylessStatus({
    status: "error",
    message: "secret not found",
    since: "2026-12-21T09:00:00Z",
  });
  assert.match(text, /secret not found/);
  assert.match(text, /since 2026-12-21T09:00:00Z/);
  assert.match(text, /NOT protected/);
});

test("describeKeylessStatus does not double the final period", () => {
  const text = status.describeKeylessStatus({
    status: "error",
    message: "can't find the specified secret.",
    since: "",
  });
  assert.match(text, /specified secret\. This job/);
});

test("reportKeylessStatus: annotates and logs, job continues by default", () => {
  let exitCode;
  const out = captureConsole(() =>
    status.reportKeylessStatus(
      { status: "error", message: "AccessDenied", since: "" },
      { failOnError: false, exit: (code) => { exitCode = code; } },
    ),
  );
  assert.equal(exitCode, undefined);
  assert.ok(
    out.log.some((l) => l.startsWith("::error title=StepSecurity keyless API key::") && l.includes("AccessDenied")),
    "missing error annotation",
  );
  assert.ok(out.error.some((l) => l.includes("[StepSecurity] Error:") && l.includes("AccessDenied")));
});

test("reportKeylessStatus: fails the job when asked to", () => {
  let exitCode;
  captureConsole(() =>
    status.reportKeylessStatus(
      { status: "error", message: "AccessDenied", since: "" },
      { failOnError: true, exit: (code) => { exitCode = code; } },
    ),
  );
  assert.equal(exitCode, 1);
});
