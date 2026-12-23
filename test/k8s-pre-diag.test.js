// Runs runK8sPreJobHook against a stubbed backend and echo, to check what the
// hook sends the agent and how it reacts to the diag in the status response.
const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const https = require("node:https");
const { EventEmitter } = require("node:events");
const test = require("node:test");

process.env.GITHUB_REPOSITORY = "acme/repo";
process.env.GITHUB_WORKFLOW_REF = "acme/repo/.github/workflows/ci.yml@refs/heads/main";
process.env.GITHUB_RUN_ID = "4242";
process.env.GITHUB_JOB = "build";
process.env.RUNNER_NAME = "runner-abc";
process.env.STEP_DIAG_WAIT_MS = "300";
delete process.env.STEP_DIAG_FAIL_ON_ERROR;
delete process.env.GITHUB_STEP_SUMMARY;

const { runK8sPreJobHook } = require("../src/linux/k8s/pre.ts");

// backend({path, query}) -> {code, body}
function stubWorld(backend) {
  const requests = [];
  const echoes = [];
  const realGet = https.get;
  const realSpawn = childProcess.spawnSync;
  https.get = (url, opts, cb) => {
    const u = new URL(url);
    requests.push(u);
    const { code, body } = backend(u);
    const req = new EventEmitter();
    req.destroy = () => {};
    setImmediate(() => {
      const res = new EventEmitter();
      res.statusCode = code;
      res.setEncoding = () => {};
      cb(res);
      res.emit("data", body);
      res.emit("end");
    });
    return req;
  };
  childProcess.spawnSync = (cmd, args) => {
    echoes.push(args[0]);
    return { status: 0 };
  };
  return {
    requests,
    echoes,
    restore() {
      https.get = realGet;
      childProcess.spawnSync = realSpawn;
    },
  };
}

function captureConsole() {
  const out = { log: [], error: [] };
  const original = { log: console.log, error: console.error };
  console.log = (line) => out.log.push(String(line));
  console.error = (line) => out.error.push(String(line));
  out.restore = () => {
    console.log = original.log;
    console.error = original.error;
  };
  return out;
}

const check = (shouldSleep) => ({
  code: 200,
  body: JSON.stringify({ has_policy: true, should_sleep: shouldSleep }),
});

async function run(backend) {
  const world = stubWorld(backend);
  const out = captureConsole();
  try {
    await runK8sPreJobHook();
  } finally {
    out.restore();
    world.restore();
  }
  const statusReqs = world.requests.filter((u) => u.pathname.endsWith("/workflow-policy/status"));
  return { world, out, statusReqs };
}

const annotations = (out) =>
  out.error.filter((l) => /^\[StepSecurity\] Warning: (ApiKey|Agent) status=failed/.test(l));

test("sends the diag nonce before the prejob echo, and polls with it", async () => {
  const { world, statusReqs, out } = await run((u) =>
    u.pathname.endsWith("/workflow-check")
      ? check(true)
      : { code: 200, body: JSON.stringify({ status: "APPLIED", diag: { status: "ok" } }) },
  );
  assert.equal(world.echoes.length, 2);
  assert.match(world.echoes[0], /^step_policy_diag_[0-9a-f]{32}$/);
  assert.match(world.echoes[1], /^step_policy_prejob_/);
  const nonce = world.echoes[0].slice("step_policy_diag_".length);
  assert.equal(statusReqs[0].searchParams.get("diag_nonce"), nonce);
  assert.equal(statusReqs[0].searchParams.get("correlation_id"), "runner-abc");
  assert.equal(annotations(out).length, 0);
});

test("block mode: an agent error ends the wait and is shown", async () => {
  let polls = 0;
  const { out, statusReqs } = await run((u) => {
    if (u.pathname.endsWith("/workflow-check")) return check(true);
    polls += 1;
    return {
      code: 200,
      body: JSON.stringify({
        status: "NOT_APPLIED",
        diag: { status: "error", logs: ["[keyless] API key unavailable: AccessDenied"] },
      }),
    };
  });
  assert.equal(polls, 1);
  assert.equal(statusReqs.length, 1);
  const a = annotations(out);
  assert.equal(a.length, 1);
  assert.match(a[0], /AccessDenied/);
  assert.ok(!out.log.some((l) => l.includes("PRE-JOB HOOK: Completed successfully")));
});

test("block mode: an error report shows even when the policy then applied", async () => {
  const { out } = await run((u) =>
    u.pathname.endsWith("/workflow-check")
      ? check(true)
      : {
          code: 200,
          body: JSON.stringify({ status: "APPLIED", diag: { status: "error", logs: ["late"] } }),
        },
  );
  // The agent said something went wrong: the hook reports it first.
  assert.equal(annotations(out).length, 1);
});

test("block mode: an old backend (no diag field) behaves as before", async () => {
  const { out, statusReqs } = await run((u) =>
    u.pathname.endsWith("/workflow-check")
      ? check(true)
      : { code: 200, body: JSON.stringify({ status: "APPLIED" }) },
  );
  assert.equal(statusReqs.length, 1);
  assert.equal(annotations(out).length, 0);
  assert.ok(out.log.some((l) => l.includes("PRE-JOB HOOK: Completed successfully")));
});

test("audit mode: an agent error is shown", async () => {
  const { out } = await run((u) =>
    u.pathname.endsWith("/workflow-check")
      ? check(false)
      : {
          code: 200,
          body: JSON.stringify({ status: "NOT_APPLIED", diag: { status: "error", logs: ["invalid API key"] } }),
        },
  );
  assert.match(annotations(out)[0], /invalid API key/);
});

test("audit mode: a clean report ends the wait at once", async () => {
  const started = Date.now();
  const { out, statusReqs } = await run((u) =>
    u.pathname.endsWith("/workflow-check")
      ? check(false)
      : { code: 200, body: JSON.stringify({ status: "APPLIED", diag: { status: "ok" } }) },
  );
  assert.equal(statusReqs.length, 1);
  assert.ok(Date.now() - started < 250, "waited although the agent had answered");
  assert.equal(annotations(out).length, 0);
});

test("audit mode: no answer within the wait is not an error", async () => {
  const { out, statusReqs } = await run((u) =>
    u.pathname.endsWith("/workflow-check")
      ? check(false)
      : { code: 200, body: JSON.stringify({ status: "NOT_APPLIED" }) },
  );
  assert.ok(statusReqs.length >= 2, `polled ${statusReqs.length}x`);
  assert.equal(annotations(out).length, 0);
  assert.ok(out.log.some((l) => l.includes("PRE-JOB HOOK: Completed successfully")));
});

test("audit mode: a backend that answers applied without diag does not cost the wait", async () => {
  const started = Date.now();
  await run((u) =>
    u.pathname.endsWith("/workflow-check")
      ? check(false)
      : { code: 200, body: JSON.stringify({ status: "APPLIED" }) },
  );
  assert.ok(Date.now() - started < 250);
});

test("no policy: nothing is echoed and no status poll happens", async () => {
  const { world, statusReqs } = await run(() => ({
    code: 200,
    body: JSON.stringify({ has_policy: false, should_sleep: false }),
  }));
  assert.equal(world.echoes.length, 0);
  assert.equal(statusReqs.length, 0);
});
