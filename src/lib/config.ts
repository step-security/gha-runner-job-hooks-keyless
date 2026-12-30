export const AgentRuntimeConfig = {
  linuxRoot: process.env.STEP_AGENT_ROOT || "/home/agent",
  windowsRoot: process.env.STEP_AGENT_ROOT_WINDOWS || "C:\\agent",
  disableLinuxAgentUpdate: process.env.STEP_DISABLE_AGENT_UPDATE === "true",
  linuxAgentVersion: process.env.STEP_AGENT_VERSION_LINUX || "latest",
  isEphemeralLinux: process.env.STEP_IS_EPHEMERAL === "true",
} as const;

// Explicit HTTP proxies job traffic goes through. Normally taken from the
// proxy variables the runner already has (HTTPS_PROXY / HTTP_PROXY, either
// case); STEP_EXPLICIT_PROXY_ENDPOINTS (host:port, comma or space separated)
// overrides them. When any are set, the agent attributes proxied connections
// to their real destination instead of the proxy.
export const ExplicitProxyConfig = {
  endpoints: process.env.STEP_EXPLICIT_PROXY_ENDPOINTS || "",
  proxyUrls: [
    process.env.HTTPS_PROXY,
    process.env.https_proxy,
    process.env.HTTP_PROXY,
    process.env.http_proxy,
  ],
} as const;

export const WindowsAgentReleaseConfig = {
  windowsAgentVersion: process.env.STEP_AGENT_VERSION_WINDOWS || "latest",
} as const;

export const HookModeConfig = {
  linux: process.env.STEP_LINUX_HOOK_MODE || "",
} as const;

export const GhesConfig = {
  customer: process.env.STEP_CUSTOMER || "",
  serverName: process.env.STEP_SERVER_NAME || "",
} as const;

export const WindowsAgentServiceConfig = {
  name: process.env.STEP_WINDOWS_SERVICE_NAME || "StepSecurityAgent",
  displayName: "StepSecurity Agent",
  description: "StepSecurity Harden Runner Agent",
} as const;

// Where the VM API key is read from: AWS Secrets Manager (default) or Azure
// Key Vault. The artifactory keyless config carries the matching identity.
export const CloudProviderConfig = {
  provider: (process.env.STEP_CLOUD_PROVIDER || "aws").trim().toLowerCase(),
  // Only needed when the VM has more than one user-assigned managed identity.
  azureIdentityClientId: process.env.STEP_AZURE_IDENTITY_CLIENT_ID || "",
  azureAuthorityHost:
    process.env.AZURE_AUTHORITY_HOST || "https://login.microsoftonline.com/",
} as const;

export const ApiKeyConfig = {
  envApiKey: process.env.STEP_API_KEY || "",
  // Key Vault secret names allow letters, digits and hyphens only, so the
  // Azure default joins the same segments with hyphens.
  secretName:
    process.env.STEP_API_KEY_SECRET_NAME ||
    (CloudProviderConfig.provider === "azure"
      ? "stepsecurity-orgs-<github_env>-<owner>-vm-api-key"
      : "stepsecurity/orgs/<github_env>/<owner>/vm-api-key"),
  secretField: process.env.STEP_API_KEY_SECRET_FIELD || "api_key",
} as const;

export const AgentFiles = {
  linux: {
    agentJson: `${AgentRuntimeConfig.linuxRoot}/agent.json`,
    agentStatus: `${AgentRuntimeConfig.linuxRoot}/agent.status`,
    agentDone: `${AgentRuntimeConfig.linuxRoot}/done.json`,
    agentBinary: `${AgentRuntimeConfig.linuxRoot}/agent`,
    agentLog: `${AgentRuntimeConfig.linuxRoot}/agent.log`,
    agentStdout: `${AgentRuntimeConfig.linuxRoot}/agent.stdout`,
    agentPid: `${AgentRuntimeConfig.linuxRoot}/agent.pid`,
    currentSha256: `${AgentRuntimeConfig.linuxRoot}/.current_sha256`,
  },
  windows: {
    agentJson: `${AgentRuntimeConfig.windowsRoot}\\config.json`,
    agentStatus: `${AgentRuntimeConfig.windowsRoot}\\agent.status`,
    agentDone: `${AgentRuntimeConfig.windowsRoot}\\done.json`,
    agentBinary: `${AgentRuntimeConfig.windowsRoot}\\agent.exe`,
    agentLog: `${AgentRuntimeConfig.windowsRoot}\\agent.log`,
    postEvent: `${AgentRuntimeConfig.windowsRoot}\\post_event.json`,
    currentSha256: `${AgentRuntimeConfig.windowsRoot}\\.current_sha256`,
  },
} as const;

export const Urls = {
  stepSecurityApi:
    process.env.STEP_API || "https://agent.api.stepsecurity.io/v1",
  stepSecurityTelemetry:
    process.env.STEP_TELEMETRY_URL || "https://prod.app-api.stepsecurity.io/v1",
} as const;

export const ArtifactoryConfig = {
  base: process.env.STEP_ARTIFACTORY_BASE || process.env.ARTIFACTORY_BASE || "",
  repo: process.env.STEP_ARTIFACTORY_REPO || process.env.ARTIFACTORY_REPO || "",
} as const;
