import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from "@aws-sdk/client-secrets-manager";

import { getWithRetry, httpRequest, logInfo, logWarning } from "./common";
import { ApiKeyConfig, ArtifactoryConfig, CloudProviderConfig } from "./config";
import {
  ArtifactoryConfigValues,
  isArtifactoryConfigured,
  searchArtifactsByProperties,
  toLogValue,
} from "./artifactory";
import { getGitHubEnv, GitHubEnv } from "./github-context";
import { runAwsEndpointPreflight, runAzureEndpointPreflight } from "./preflight";

export interface FetchApiKeyOptions {
  roleArn: string;
  secretName: string;
  orgName: string;
  region?: string;
  keyField?: string;
}

export type HookConfig = {
  roleArn: string;
  region: string;
};

type SearchHookConfig = (
  config: ArtifactoryConfigValues,
  selectors: Record<string, string>,
) => Promise<Array<{ downloadUri?: string }>>;

type GetHookConfig = (
  url: string | URL,
  headers?: Record<string, string>,
) => Promise<{ statusCode: number; body: string }>;

export async function resolveApiKey(
  options: { owner?: string } = {},
): Promise<string> {
  const envApiKey = ApiKeyConfig.envApiKey;
  if (envApiKey) {
    logInfo("ApiKey source=environment");
    return envApiKey;
  }

  if (!options.owner) {
    logWarning(
      "ApiKey status=skipped source=secrets-manager reason=missing-owner",
    );
    return "";
  }

  const provider = CloudProviderConfig.provider;
  if (provider !== "aws" && provider !== "azure") {
    throw new Error(
      `ApiKey status=config-invalid reason=unsupported-cloud-provider provider=${toLogValue(provider)}`,
    );
  }

  const githubEnv = getGitHubEnv();
  const downloadUris = await resolveHookConfigUris();
  const secretName = getApiKeyName(
    githubEnv,
    options.owner,
    ApiKeyConfig.secretName,
  );
  logInfo(
    `ApiKey source=${provider === "azure" ? "azure-key-vault" : "secrets-manager"} secret_name=${secretName}`,
  );

  let lastError: unknown;
  for (const [index, downloadUri] of downloadUris.entries()) {
    const attempt = `${index + 1}/${downloadUris.length}`;
    logInfo(
      `HookConfig action=try attempt=${attempt} url=${toLogValue(downloadUri)}`,
    );
    try {
      if (provider === "azure") {
        const config = await downloadAzureHookConfig(downloadUri);
        const target = azureVaultTarget(config.vaultUrl);
        logInfo(`HookConfig status=resolved vault=${target.host}`);
        await runAzureEndpointPreflight(
          CloudProviderConfig.azureAuthorityHost,
          target.host,
        );
        return await fetchApiKeyFromAzureVault({
          ...config,
          secretName,
          keyField: ApiKeyConfig.secretField,
        });
      }
      const config = await downloadHookConfig(downloadUri);
      logInfo(`HookConfig status=resolved region=${config.region}`);
      await runAwsEndpointPreflight(config.region);
      return await fetchApiKeyFromSecret({
        ...config,
        secretName,
        orgName: options.owner,
        keyField: ApiKeyConfig.secretField,
      });
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      logWarning(`ApiKey status=failed attempt=${attempt} error=${message}`);
    }
  }
  throw lastError;
}

export async function fetchApiKeyFromSecret(
  opts: FetchApiKeyOptions,
): Promise<string> {
  const region = opts.region;
  const keyField = opts.keyField;

  const sts = new STSClient({ region });
  const { Credentials } = await sts.send(
    new AssumeRoleCommand({
      RoleArn: opts.roleArn,
      RoleSessionName: `secret-read-${Date.now()}`,
      DurationSeconds: 900,
      Tags: [{ Key: "OrgName", Value: opts.orgName }],
    }),
  );

  if (!Credentials) {
    throw new Error(`assume-role returned no credentials for ${opts.roleArn}`);
  }

  const sm = new SecretsManagerClient({
    region,
    credentials: {
      accessKeyId: Credentials.AccessKeyId!,
      secretAccessKey: Credentials.SecretAccessKey!,
      sessionToken: Credentials.SessionToken!,
    },
  });

  const { SecretString } = await sm.send(
    new GetSecretValueCommand({ SecretId: opts.secretName }),
  );

  if (!SecretString) {
    throw new Error(`secret ${opts.secretName} has no SecretString`);
  }

  const parsed = JSON.parse(SecretString) as Record<string, unknown>;
  const value = keyField ? parsed[keyField] : undefined;

  if (typeof value !== "string" || value.length === 0) {
    throw new Error(
      `field "${keyField}" not found in secret ${opts.secretName}`,
    );
  }

  return value;
}

export function getApiKeyName(
  githubEnv: GitHubEnv,
  owner: string,
  template: string,
): string {
  return template
    .replace(/<github_env>/g, () => githubEnv)
    .replace(/<owner>/g, () => owner);
}

export async function resolveHookConfigUris(
  artifactoryConfig: ArtifactoryConfigValues = ArtifactoryConfig,
  search: SearchHookConfig = searchArtifactsByProperties,
): Promise<string[]> {
  if (!isArtifactoryConfigured(artifactoryConfig)) {
    throw new Error(
      "ApiKey status=config-invalid reason=missing-artifactory-config",
    );
  }

  const results = await search(artifactoryConfig, {
    "ss.serving": "true",
    "ss.gha-hook-config": "true",
  });
  if (results.length === 0) {
    throw new Error(
      `ApiKey status=config-invalid reason=unexpected-result-count count=${results.length}`,
    );
  }

  const downloadUris = results
    .map((result) => result.downloadUri?.trim() || "")
    .filter(Boolean);
  if (downloadUris.length === 0) {
    throw new Error(
      "ApiKey status=config-invalid reason=missing-download-uri",
    );
  }

  logInfo(`HookConfig status=found count=${downloadUris.length}`);
  return downloadUris;
}

export async function downloadHookConfig(
  downloadUri: string,
  get: GetHookConfig = getWithRetry,
): Promise<HookConfig> {
  const { statusCode, body } = await get(new URL(downloadUri), {
    "User-Agent": "stepsecurity-jobhooks",
  });
  if (statusCode !== 200) {
    throw new Error(
      `ApiKey status=config-invalid reason=config-download-failed http_status=${statusCode}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("ApiKey status=config-invalid reason=invalid-config-json");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("ApiKey status=config-invalid reason=invalid-config-json");
  }

  const values = parsed as Record<string, unknown>;
  return {
    region: readConfigField(values, "region"),
    roleArn: readConfigField(values, "roleArn"),
  };
}

function readConfigField(
  config: Record<string, unknown>,
  name: string,
): string {
  const value = config[name];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`ApiKey status=config-invalid field=${name}`);
  }
  return value.trim();
}

// ---- Azure Key Vault ------------------------------------------------------
//
// The runner VM's user-assigned managed identity is exchanged for an access
// token of the reader app registration through a federated credential, and the
// token reads the API key secret. Nothing in this chain is a stored secret.

export type AzureHookConfig = {
  clientId: string;
  tenantId: string;
  vaultUrl: string;
};

export type FetchAzureApiKeyOptions = AzureHookConfig & {
  secretName: string;
  keyField?: string;
};

export class AzureKeyError extends Error {
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
  }
}

const AzureVaultSuffixes = [
  ".vault.azure.net",
  ".vault.azure.cn",
  ".vault.usgovcloudapi.net",
  ".vault.microsoftazure.de",
];
const AzureErrorTextMax = 300;
const ImdsTokenUrl = "http://169.254.169.254/metadata/identity/oauth2/token";

// Validate vaultUrl and return its host and token scope. Unknown hosts are
// rejected so a bearer token is never sent to them.
export function azureVaultTarget(vaultUrl: string): {
  base: string;
  host: string;
  scope: string;
} {
  let url: URL;
  try {
    url = new URL(vaultUrl);
  } catch {
    throw new Error("ApiKey status=config-invalid reason=invalid-vault-url");
  }
  const host = url.host.toLowerCase();
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (url.pathname !== "" && url.pathname !== "/") ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      `ApiKey status=config-invalid reason=invalid-vault-url host=${toLogValue(host)}`,
    );
  }
  const hostname = url.hostname.toLowerCase();
  if (/[^a-z0-9.-]/.test(hostname)) {
    throw new Error(
      `ApiKey status=config-invalid reason=not-a-key-vault-host host=${toLogValue(host)}`,
    );
  }
  for (const suffix of AzureVaultSuffixes) {
    if (hostname.length > suffix.length && hostname.endsWith(suffix)) {
      return {
        base: `https://${host}`,
        host,
        // ".vault.azure.net" -> "https://vault.azure.net/.default"
        scope: `https://${suffix.slice(1)}/.default`,
      };
    }
  }
  throw new Error(
    `ApiKey status=config-invalid reason=not-a-key-vault-host host=${toLogValue(host)}`,
  );
}

export async function downloadAzureHookConfig(
  downloadUri: string,
  get: GetHookConfig = getWithRetry,
): Promise<AzureHookConfig> {
  const { statusCode, body } = await get(new URL(downloadUri), {
    "User-Agent": "stepsecurity-jobhooks",
  });
  if (statusCode !== 200) {
    throw new Error(
      `ApiKey status=config-invalid reason=config-download-failed http_status=${statusCode}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("ApiKey status=config-invalid reason=invalid-config-json");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("ApiKey status=config-invalid reason=invalid-config-json");
  }

  const values = parsed as Record<string, unknown>;
  const config = {
    clientId: readConfigField(values, "clientId"),
    tenantId: readConfigField(values, "tenantId"),
    vaultUrl: readConfigField(values, "vaultUrl"),
  };
  // Both IDs end up in a request, so they must be path-safe.
  for (const field of ["tenantId", "clientId"] as const) {
    if (/[/?#\s]/.test(config[field])) {
      throw new Error(`ApiKey status=config-invalid field=${field}`);
    }
  }
  return config;
}

// Reduce provider error text to one capped line with any secret removed, in
// case the provider echoes it.
export function azureErrorText(text: unknown, secret = ""): string {
  if (typeof text !== "string") {
    return "";
  }
  let value = secret ? text.split(secret).join("[redacted]") : text;
  // Entra ID appends "Trace ID", "Correlation ID" and "Timestamp" after the
  // message, separated by a line break or only a space. They only add noise.
  value = value.trim().split(/[\r\n]/)[0] || "";
  value = value.replace(/\s+Trace ID:.*$/, "");
  value = value.split(/\s+/).filter(Boolean).join(" ");
  return value.slice(0, AzureErrorTextMax);
}

function parseJsonObject(body: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

// The managed identity token that is presented to Entra ID as the client
// assertion. The metadata service answers only direct requests, never a proxy.
export async function requestManagedIdentityToken(
  identityClientId = CloudProviderConfig.azureIdentityClientId,
  request = httpRequest,
): Promise<string> {
  const query = new URLSearchParams({
    "api-version": "2018-02-01",
    resource: "api://AzureADTokenExchange",
  });
  if (identityClientId) {
    query.set("client_id", identityClientId);
  }

  let response: { statusCode: number; body: string };
  try {
    response = await request(`${ImdsTokenUrl}?${query.toString()}`, {
      headers: { Metadata: "true" },
      timeoutMs: 3000,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new AzureKeyError(
      "ManagedIdentityTokenError",
      `requesting managed identity token from the instance metadata service: ${azureErrorText(message)}; the VM needs a user-assigned managed identity, and 169.254.169.254 must be in NO_PROXY`,
    );
  }

  const payload = parseJsonObject(response.body);
  if (response.statusCode !== 200) {
    const text = azureErrorText(
      payload?.error_description ?? payload?.error,
      "",
    );
    throw new AzureKeyError(
      "ManagedIdentityTokenError",
      `requesting managed identity token: status ${response.statusCode}${text ? `: ${text}` : ""}`,
    );
  }
  const token = payload?.access_token;
  if (typeof token !== "string" || !token) {
    throw new AzureKeyError(
      "ManagedIdentityTokenError",
      "requesting managed identity token: response has no access_token",
    );
  }
  return token;
}

export async function requestAzureVaultToken(
  config: AzureHookConfig,
  scope: string,
  assertion: string,
  authorityHost = CloudProviderConfig.azureAuthorityHost,
  request = httpRequest,
): Promise<string> {
  // The assertion is a credential: plain http would send it in cleartext.
  if (!authorityHost.toLowerCase().startsWith("https://")) {
    throw new AzureKeyError(
      "AzureTokenError",
      "requesting Azure token: AZURE_AUTHORITY_HOST must be an https:// URL",
    );
  }
  const tokenUrl = `${authorityHost.replace(/\/+$/, "")}/${encodeURIComponent(config.tenantId)}/oauth2/v2.0/token`;
  const form = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: config.clientId,
    scope,
    client_assertion_type:
      "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    client_assertion: assertion,
  });

  let response: { statusCode: number; body: string };
  try {
    response = await request(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      timeoutMs: 10000,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new AzureKeyError(
      "AzureTokenError",
      `requesting Azure token: ${azureErrorText(message, assertion)}`,
    );
  }

  const payload = parseJsonObject(response.body);
  if (response.statusCode !== 200) {
    // The body is never quoted whole: only the provider's error text is.
    const text = azureErrorText(payload?.error_description, assertion);
    throw new AzureKeyError(
      "AzureTokenError",
      `requesting Azure token: status ${response.statusCode}${text ? `: ${text}` : ""}`,
    );
  }
  const token = payload?.access_token;
  if (typeof token !== "string" || !token) {
    throw new AzureKeyError(
      "AzureTokenError",
      "requesting Azure token: response has no access_token",
    );
  }
  return token;
}

export async function getAzureVaultSecret(
  vaultBase: string,
  secretName: string,
  token: string,
  request = httpRequest,
): Promise<string> {
  const url = `${vaultBase}/secrets/${encodeURIComponent(secretName)}?api-version=7.4`;

  let response: { statusCode: number; body: string };
  try {
    response = await request(url, {
      headers: { Authorization: `Bearer ${token}` },
      timeoutMs: 10000,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new AzureKeyError(
      "KeyVaultError",
      `reading Key Vault secret ${secretName}: ${azureErrorText(message, token)}`,
    );
  }

  const payload = parseJsonObject(response.body);
  if (response.statusCode !== 200) {
    const err = (payload?.error ?? {}) as Record<string, unknown>;
    let detail = azureErrorText(err.code, token);
    if (detail) {
      const inner = azureErrorText(
        (err.innererror as Record<string, unknown> | undefined)?.code,
        token,
      );
      if (inner) {
        detail += `/${inner}`;
      }
      const text = azureErrorText(err.message, token);
      if (text) {
        detail += `: ${text}`;
      }
    }
    throw new AzureKeyError(
      "KeyVaultError",
      `reading Key Vault secret ${secretName}: status ${response.statusCode}${detail ? `: ${detail}` : ""}`,
    );
  }
  const value = payload?.value;
  if (typeof value !== "string" || !value) {
    throw new AzureKeyError(
      "KeyVaultError",
      `secret ${secretName} has no value`,
    );
  }
  return value;
}

export async function fetchApiKeyFromAzureVault(
  opts: FetchAzureApiKeyOptions,
  request = httpRequest,
): Promise<string> {
  const target = azureVaultTarget(opts.vaultUrl);
  const assertion = await requestManagedIdentityToken(
    CloudProviderConfig.azureIdentityClientId,
    request,
  );
  const token = await requestAzureVaultToken(
    opts,
    target.scope,
    assertion,
    CloudProviderConfig.azureAuthorityHost,
    request,
  );
  const value = await getAzureVaultSecret(
    target.base,
    opts.secretName,
    token,
    request,
  );

  // The secret holds {"api_key": "..."}. The text of a parse error could quote
  // part of the secret, so it is never passed on.
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new AzureKeyError(
      "KeyVaultError",
      `secret ${opts.secretName} is not a JSON object; store {"${opts.keyField || "api_key"}": "<key>"}`,
    );
  }
  const field = opts.keyField;
  const key =
    parsed && typeof parsed === "object" && field
      ? (parsed as Record<string, unknown>)[field]
      : undefined;
  if (typeof key !== "string" || key.length === 0) {
    throw new AzureKeyError(
      "KeyVaultError",
      `field "${field}" not found in secret ${opts.secretName}`,
    );
  }
  return key;
}
