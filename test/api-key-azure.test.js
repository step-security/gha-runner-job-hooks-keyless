const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const {
  azureErrorText,
  azureVaultTarget,
  downloadAzureHookConfig,
  fetchApiKeyFromAzureVault,
  getAzureVaultSecret,
  requestAzureVaultToken,
  requestManagedIdentityToken,
} = require("../src/lib/api-key.ts");

const ok = (body) => ({ statusCode: 200, body: JSON.stringify(body) });
const config = {
  clientId: "11111111-1111-1111-1111-111111111111",
  tenantId: "22222222-2222-2222-2222-222222222222",
  vaultUrl: "https://kv-test.vault.azure.net",
};

// Routes the three calls of the key chain to canned answers.
function fakeAzure(overrides = {}) {
  const calls = [];
  const request = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    const u = String(url);
    if (u.startsWith("http://169.254.169.254/")) {
      return overrides.imds || ok({ access_token: "MI-ASSERTION" });
    }
    if (u.includes("/oauth2/v2.0/token")) {
      return overrides.token || ok({ access_token: "VAULT-TOKEN" });
    }
    return overrides.vault || ok({ value: '{"api_key":"the-real-key"}' });
  };
  return { calls, request };
}

test("azureVaultTarget derives base and scope for each cloud", () => {
  assert.deepEqual(azureVaultTarget("https://kv-test.vault.azure.net"), {
    base: "https://kv-test.vault.azure.net",
    host: "kv-test.vault.azure.net",
    scope: "https://vault.azure.net/.default",
  });
  assert.equal(
    azureVaultTarget("https://KV.vault.usgovcloudapi.net/").scope,
    "https://vault.usgovcloudapi.net/.default",
  );
  assert.equal(
    azureVaultTarget("https://kv.vault.azure.cn").scope,
    "https://vault.azure.cn/.default",
  );
});

test("azureVaultTarget rejects hosts a token must never be sent to", () => {
  for (const url of [
    "http://kv.vault.azure.net",
    "https://vault.azure.net",
    "https://evil.example.com",
    "https://kv.vault.azure.net.evil.com",
    "https://user:pw@kv.vault.azure.net",
    "https://kv.vault.azure.net/secrets",
    "https://kv.vault.azure.net/?x=1",
    "https://kv.vault.azure.net/#f",
    "not a url",
  ]) {
    assert.throws(() => azureVaultTarget(url), /config-invalid/, url);
  }
});

test("downloadAzureHookConfig parses clientId, tenantId and vaultUrl", async () => {
  let headers;
  const result = await downloadAzureHookConfig(
    "https://artifactory.example.com/cfg.json",
    async (_url, h) => {
      headers = h;
      return { statusCode: 200, body: JSON.stringify({ ...config, clientId: " c-1 " }) };
    },
  );
  assert.deepEqual(result, { ...config, clientId: "c-1" });
  assert.equal(headers["User-Agent"], "stepsecurity-jobhooks");
});

test("downloadAzureHookConfig rejects bad downloads and fields", async () => {
  const get = (statusCode, body) => async () => ({ statusCode, body });
  await assert.rejects(downloadAzureHookConfig("https://a.example/c.json", get(404, "")), /http_status=404/);
  await assert.rejects(downloadAzureHookConfig("https://a.example/c.json", get(200, "nope")), /invalid-config-json/);
  await assert.rejects(downloadAzureHookConfig("https://a.example/c.json", get(200, "[]")), /invalid-config-json/);
  for (const field of ["clientId", "tenantId", "vaultUrl"]) {
    const { [field]: _omit, ...rest } = config;
    await assert.rejects(
      downloadAzureHookConfig("https://a.example/c.json", get(200, JSON.stringify(rest))),
      new RegExp(`field=${field}`),
    );
  }
  await assert.rejects(
    downloadAzureHookConfig("https://a.example/c.json", get(200, JSON.stringify({ ...config, tenantId: "a/b" }))),
    /field=tenantId/,
  );
  await assert.rejects(
    downloadAzureHookConfig("https://a.example/c.json", get(200, JSON.stringify({ ...config, clientId: "a b" }))),
    /field=clientId/,
  );
});

test("azureErrorText keeps one capped line and removes the secret", () => {
  assert.equal(azureErrorText("line one\nline two"), "line one");
  assert.equal(azureErrorText("  a   b \t c "), "a b c");
  assert.equal(azureErrorText("x".repeat(500)).length, 300);
  assert.equal(azureErrorText("bad SECRET-VALUE here", "SECRET-VALUE"), "bad [redacted] here");
  assert.equal(azureErrorText(undefined), "");
  assert.equal(
    azureErrorText("AADSTS70025: The client 'c'(app) has no configured federated identity credentials. Trace ID: 3005417a Correlation ID: 26492c04 Timestamp: 2026-12-30 05:17:05Z"),
    "AADSTS70025: The client 'c'(app) has no configured federated identity credentials.",
  );
  assert.equal(azureErrorText("first\r\nsecond"), "first");
  assert.equal(azureErrorText("first\rsecond"), "first");
});

test("managed identity token request targets the metadata service directly", async () => {
  const { calls, request } = fakeAzure();
  assert.equal(await requestManagedIdentityToken("", request), "MI-ASSERTION");
  const [{ url, options }] = calls;
  assert.ok(url.startsWith("http://169.254.169.254/metadata/identity/oauth2/token?"));
  assert.match(url, /api-version=2018-02-01/);
  assert.match(url, /resource=api%3A%2F%2FAzureADTokenExchange/);
  assert.doesNotMatch(url, /client_id=/);
  assert.equal(options.headers.Metadata, "true");
});

test("managed identity token request selects the identity when set", async () => {
  const { calls, request } = fakeAzure();
  await requestManagedIdentityToken("runner-identity-client-id", request);
  assert.match(calls[0].url, /client_id=runner-identity-client-id/);
});

test("managed identity failures name the cause", async () => {
  await assert.rejects(
    requestManagedIdentityToken("", fakeAzure({ imds: { statusCode: 400, body: JSON.stringify({ error: "invalid_request", error_description: "Identity not found" }) } }).request),
    (e) => e.name === "ManagedIdentityTokenError" && /status 400: Identity not found/.test(e.message),
  );
  await assert.rejects(
    requestManagedIdentityToken("", async () => { throw new Error("connect ECONNREFUSED 169.254.169.254:80"); }),
    (e) => e.name === "ManagedIdentityTokenError" && /ECONNREFUSED/.test(e.message) && /NO_PROXY/.test(e.message),
  );
  await assert.rejects(
    requestManagedIdentityToken("", fakeAzure({ imds: ok({}) }).request),
    /no access_token/,
  );
});

test("Azure token request is a federated client-credentials exchange", async () => {
  const { calls, request } = fakeAzure();
  const token = await requestAzureVaultToken(config, "https://vault.azure.net/.default", "MI-ASSERTION", "https://login.microsoftonline.com/", request);
  assert.equal(token, "VAULT-TOKEN");
  const [{ url, options }] = calls;
  assert.equal(url, `https://login.microsoftonline.com/${config.tenantId}/oauth2/v2.0/token`);
  assert.equal(options.method, "POST");
  const form = new URLSearchParams(options.body);
  assert.equal(form.get("grant_type"), "client_credentials");
  assert.equal(form.get("client_id"), config.clientId);
  assert.equal(form.get("scope"), "https://vault.azure.net/.default");
  assert.equal(form.get("client_assertion_type"), "urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
  assert.equal(form.get("client_assertion"), "MI-ASSERTION");
});

test("Azure token request surfaces AADSTS text without quoting the assertion", async () => {
  const body = JSON.stringify({ error: "invalid_client", error_description: "AADSTS70021: No matching federated identity record found for presented assertion MI-ASSERTION.\r\nTrace ID: x" });
  await assert.rejects(
    requestAzureVaultToken(config, "s", "MI-ASSERTION", "https://login.microsoftonline.com/", fakeAzure({ token: { statusCode: 401, body } }).request),
    (e) => {
      assert.equal(e.name, "AzureTokenError");
      assert.match(e.message, /status 401: AADSTS70021: No matching federated identity record found/);
      assert.doesNotMatch(e.message, /MI-ASSERTION|Trace ID/);
      return true;
    },
  );
});

test("Azure token request never sends the assertion over plain http", async () => {
  const { calls, request } = fakeAzure();
  await assert.rejects(requestAzureVaultToken(config, "s", "a", "http://login.example.com/", request), /must be an https/);
  assert.equal(calls.length, 0);
});

test("Key Vault read encodes the secret name and sends the bearer token", async () => {
  const { calls, request } = fakeAzure();
  assert.equal(await getAzureVaultSecret("https://kv-test.vault.azure.net", "a/b c", "VAULT-TOKEN", request), '{"api_key":"the-real-key"}');
  assert.equal(calls[0].url, "https://kv-test.vault.azure.net/secrets/a%2Fb%20c?api-version=7.4");
  assert.equal(calls[0].options.headers.Authorization, "Bearer VAULT-TOKEN");
});

test("Key Vault errors keep code, inner code and message but never the token", async () => {
  const body = JSON.stringify({ error: { code: "Forbidden", innererror: { code: "ForbiddenByRbac" }, message: "Caller is not authorized to perform action on resource. VAULT-TOKEN" } });
  await assert.rejects(
    getAzureVaultSecret("https://kv-test.vault.azure.net", "s", "VAULT-TOKEN", fakeAzure({ vault: { statusCode: 403, body } }).request),
    (e) => {
      assert.equal(e.name, "KeyVaultError");
      assert.match(e.message, /reading Key Vault secret s: status 403: Forbidden\/ForbiddenByRbac: Caller is not authorized/);
      assert.doesNotMatch(e.message, /VAULT-TOKEN/);
      return true;
    },
  );
  await assert.rejects(
    getAzureVaultSecret("https://kv-test.vault.azure.net", "s", "VAULT-TOKEN", fakeAzure({ vault: { statusCode: 404, body: JSON.stringify({ error: { code: "SecretNotFound" } }) } }).request),
    /status 404: SecretNotFound/,
  );
  await assert.rejects(
    getAzureVaultSecret("https://kv-test.vault.azure.net", "s", "VAULT-TOKEN", fakeAzure({ vault: { statusCode: 502, body: "<html>" } }).request),
    (e) => /status 502$/.test(e.message),
  );
});

test("full chain returns the api_key field", async () => {
  const { calls, request } = fakeAzure();
  const key = await fetchApiKeyFromAzureVault({ ...config, secretName: "stepsecurity-orgs-ghec-my-org-vm-api-key", keyField: "api_key" }, request);
  assert.equal(key, "the-real-key");
  assert.equal(calls.length, 3);
  assert.match(calls[2].url, /\/secrets\/stepsecurity-orgs-ghec-my-org-vm-api-key\?/);
});

test("a bare or malformed secret value is rejected without quoting it", async () => {
  for (const value of ["bare-key-SECRET", '{"other":"x"}', '{"api_key":""}', '{"api_key":42}', "{broken-SECRET"]) {
    await assert.rejects(
      fetchApiKeyFromAzureVault({ ...config, secretName: "s", keyField: "api_key" }, fakeAzure({ vault: ok({ value }) }).request),
      (e) => {
        assert.equal(e.name, "KeyVaultError");
        assert.doesNotMatch(e.message, /SECRET/);
        return true;
      },
      value,
    );
  }
});

test("a rejected vault host stops the chain before any request", async () => {
  const { calls, request } = fakeAzure();
  await assert.rejects(fetchApiKeyFromAzureVault({ ...config, vaultUrl: "https://evil.example.com", secretName: "s", keyField: "api_key" }, request), /not-a-key-vault-host/);
  assert.equal(calls.length, 0);
});

function loadConfig(env) {
  const run = spawnSync(
    process.execPath,
    ["--require", "./test/register-typescript.js", "-e",
     'const c=require("./src/lib/config.ts");console.log(JSON.stringify([c.CloudProviderConfig,c.ApiKeyConfig.secretName]))'],
    { env: { PATH: process.env.PATH, ...env }, encoding: "utf8", cwd: __dirname + "/.." },
  );
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

test("provider defaults to aws with the slash-separated secret name", () => {
  const [provider, secret] = loadConfig({});
  assert.equal(provider.provider, "aws");
  assert.equal(secret, "stepsecurity/orgs/<github_env>/<owner>/vm-api-key");
});

test("azure provider defaults to the hyphenated secret name and honors overrides", () => {
  const [provider, secret] = loadConfig({ STEP_CLOUD_PROVIDER: " Azure ", STEP_AZURE_IDENTITY_CLIENT_ID: "cid" });
  assert.equal(provider.provider, "azure");
  assert.equal(provider.azureIdentityClientId, "cid");
  assert.equal(provider.azureAuthorityHost, "https://login.microsoftonline.com/");
  assert.equal(secret, "stepsecurity-orgs-<github_env>-<owner>-vm-api-key");
  const [, custom] = loadConfig({ STEP_CLOUD_PROVIDER: "azure", STEP_API_KEY_SECRET_NAME: "my-secret" });
  assert.equal(custom, "my-secret");
});
