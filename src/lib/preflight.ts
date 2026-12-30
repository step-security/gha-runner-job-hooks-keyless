const http = require("http") as typeof import("http");
const https = require("https") as typeof import("https");

import { logInfo, logWarning } from "./common";
import {
  ApiKeyConfig,
  ArtifactoryConfig,
  GhesConfig,
  Urls,
} from "./config";
import { isArtifactoryConfigured } from "./artifactory";
import { getGitHubEnv } from "./github-context";

const DefaultTimeoutMs = 5000;

export class EndpointPreflightError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EndpointPreflightError";
  }
}

export class HookConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HookConfigurationError";
  }
}

type ConfiguredEndpointPreflightOptions = {
  requireVmApiKey?: boolean;
  stepSecurityApiOnly?: boolean;
};

export async function runConfiguredEndpointPreflight(
  options: ConfiguredEndpointPreflightOptions = {},
): Promise<void> {
  const configFailures = collectConfigFailures(options);
  const endpoints = collectConfiguredEndpoints(options);

  logInfo(`Preflight action=start endpoint_count=${endpoints.length}`);

  const endpointFailures = await collectEndpointFailures(endpoints);
  const failures = [...configFailures, ...endpointFailures];

  for (const failure of failures) {
    logWarning(failure);
  }

  if (options.requireVmApiKey && configFailures.length > 0) {
    throw new HookConfigurationError(configFailures.join("; "));
  }
}

export async function runAzureEndpointPreflight(
  authorityHost: string,
  vaultHost: string,
): Promise<void> {
  const failures = await collectEndpointFailures([
    { label: "Microsoft Entra ID endpoint", url: authorityHost },
    { label: "Azure Key Vault endpoint", url: `https://${vaultHost}/` },
  ]);
  for (const failure of failures) {
    logWarning(failure);
  }
}

export async function runAwsEndpointPreflight(region: string): Promise<void> {
  const failures = await collectEndpointFailures([
    {
      label: "AWS STS regional endpoint",
      url: `https://sts.${region}.amazonaws.com/`,
    },
    {
      label: "AWS Secrets Manager regional endpoint",
      url: `https://secretsmanager.${region}.amazonaws.com/`,
    },
  ]);
  for (const failure of failures) {
    logWarning(failure);
  }
}

function collectEndpointFailures(
  endpoints: Array<{ label: string; url: string }>,
): Promise<string[]> {
  return Promise.all(
    endpoints.map(async (endpoint) => {
      try {
        await preflightEndpoint(endpoint.label, endpoint.url);
        return "";
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }),
  ).then((failures) => failures.filter(Boolean));
}

function collectConfigFailures(
  options: ConfiguredEndpointPreflightOptions,
): string[] {
  const failures: string[] = [];

  if (
    options.requireVmApiKey &&
    !ApiKeyConfig.envApiKey.trim() &&
    !isArtifactoryConfigured(ArtifactoryConfig)
  ) {
    failures.push(
      "Preflight status=config-invalid reason=missing-api-key-or-artifactory-config",
    );
  }

  if (options.requireVmApiKey && getGitHubEnv() !== "ghec") {
    if (!GhesConfig.customer.trim()) {
      failures.push(
        "Preflight status=config-invalid reason=missing-step-customer",
      );
    }
    if (!GhesConfig.serverName.trim()) {
      failures.push(
        "Preflight status=config-invalid reason=missing-step-server-name",
      );
    }
  }

  const artifactoryValues = [
    ArtifactoryConfig.base.trim(),
    ArtifactoryConfig.repo.trim(),
  ];
  const artifactoryValueCount = artifactoryValues.filter(Boolean).length;
  if (artifactoryValueCount > 0 && artifactoryValueCount < artifactoryValues.length) {
    failures.push(
      "Preflight status=config-invalid reason=partial-artifactory-config",
    );
  }

  return failures;
}

function collectConfiguredEndpoints(
  options: ConfiguredEndpointPreflightOptions,
): Array<{ label: string; url: string }> {
  const endpoints: Array<{ label: string; url: string }> = [
    { label: "StepSecurity API", url: Urls.stepSecurityApi },
  ];

  if (options.stepSecurityApiOnly) {
    return dedupeEndpoints(endpoints);
  }

  endpoints.push({
    label: "StepSecurity telemetry API",
    url: Urls.stepSecurityTelemetry,
  });

  if (ArtifactoryConfig.base.trim()) {
    endpoints.push({
      label: "Artifactory base URL",
      url: ArtifactoryConfig.base,
    });
  }

  return dedupeEndpoints(endpoints);
}

function dedupeEndpoints(
  endpoints: Array<{ label: string; url: string }>,
): Array<{ label: string; url: string }> {
  const seen = new Set<string>();
  const uniqueEndpoints: Array<{ label: string; url: string }> = [];

  for (const endpoint of endpoints) {
    const key = normalizeEndpointKey(endpoint.url);
    if (!key || seen.has(key)) {
      continue;
    }

    seen.add(key);
    uniqueEndpoints.push(endpoint);
  }

  return uniqueEndpoints;
}

function normalizeEndpointKey(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

async function preflightEndpoint(
  label: string,
  url: string | URL,
): Promise<void> {
  let parsedUrl: URL;
  try {
    parsedUrl = typeof url === "string" ? new URL(url) : url;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new EndpointPreflightError(
      `Preflight status=invalid-endpoint label=${toLogValue(label)} url=${toLogValue(String(url))} error=${toLogValue(message)}`,
    );
  }

  logInfo(
    `Preflight action=check label=${toLogValue(label)} origin=${toLogValue(parsedUrl.origin)}`,
  );

  try {
    await probeEndpoint(parsedUrl);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new EndpointPreflightError(
      `Preflight status=unreachable label=${toLogValue(label)} origin=${toLogValue(parsedUrl.origin)} error=${toLogValue(message)}`,
    );
  }
}

function toLogValue(value: string): string {
  return JSON.stringify(value);
}

function probeEndpoint(url: URL): Promise<void> {
  return new Promise((resolve, reject) => {
    const client = url.protocol === "http:" ? http : https;
    const request = client.request(
      url,
      {
        method: "HEAD",
        timeout: DefaultTimeoutMs,
        headers: {
          "User-Agent": "stepsecurity-jobhooks",
        },
      },
      (response) => {
        response.resume();
        response.on("end", () => resolve());
      },
    );

    request.on("timeout", () => {
      request.destroy(new Error(`timed out after ${DefaultTimeoutMs}ms`));
    });

    request.on("error", (error: Error) => {
      reject(error);
    });

    request.end();
  });
}
