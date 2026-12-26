# StepSecurity Job Hooks

GitHub Actions self-hosted runner job hooks for running StepSecurity pre-job and post-job logic around every workflow job. The hooks use the native GitHub Actions runner hook environment variables to run a pre-job script when a job starts and a post-job script when a job completes.

The hook scripts are published as GitHub release assets and can be mirrored internally for runner teams to consume through small wrapper scripts.

## Prerequisites

Before configuring the hooks, ensure the runner has:

- A GitHub Actions self-hosted runner installed and running.
- Node.js available on `PATH` as `node`.
- Network access to the configured hook asset URL and the StepSecurity API endpoint. If the runner reaches the internet only through an explicit HTTP proxy, see [Runners behind an explicit proxy](#runners-behind-an-explicit-proxy).
- Permission to create a directory for the hook wrapper scripts, for example `/opt/step-security` on Linux.
- Permission to set the GitHub Actions runner hook variables: `ACTIONS_RUNNER_HOOK_JOB_STARTED` and `ACTIONS_RUNNER_HOOK_JOB_COMPLETED`.

Platform-specific requirements:

- Linux: `bash`, `curl`, and `sudo` if writing hook variables to `/etc/environment`.
- Windows: PowerShell and permission to set machine-level environment variables for the runner service.

Additional requirements for the Artifactory-hosted wrapper flow in `scripts/wrapper.sh`:

- Linux: `jq` and `sha256sum`

## Usage

This README describes internal hosting options for StepSecurity job hooks, including an Artifactory-based wrapper flow for centrally managed hook assets.

The simplest model is for a central platform or security team to publish approved hook assets to stable internal URLs, and for the DevOps team to configure each runner to use those URLs.

### Central team hosts hook assets internally

If your organization does not want runners downloading hook assets from GitHub directly, split the setup into two distinct steps:

1. The central platform or security team mirrors `pre.js` and `post.js` to an internal artifact repository such as Artifactory and exposes stable internal URLs.
2. The DevOps team configures each runner with local wrapper scripts that download those internally hosted assets.

In this model, use stable internal URLs so the central team can roll out hook updates without requiring runner teams to edit wrapper scripts. The central team can still keep versioned artifacts internally and repoint the stable URLs during rollout.

#### Step 1: Central team publishes internal hook assets

The central team publishes approved `pre.js` and `post.js` assets and exposes stable internal URLs such as:

- `https://artifactory.example.com/stepsecurity/jobhooks/pre.js`
- `https://artifactory.example.com/stepsecurity/jobhooks/post.js`

#### Step 2: DevOps team configures each runner

After the internal assets are available, the DevOps team creates local wrapper scripts on each runner that point to those internal URLs.

For example:

```sh
sudo mkdir -p /opt/step-security

cat <<EOF | sudo tee /opt/step-security/step-prejob-hook.sh >/dev/null
#!/bin/bash
export STEP_AGENT_ROOT="/home/agent"
export STEP_AGENT_VERSION_LINUX="latest"
curl -fsSL "https://artifactory.example.com/stepsecurity/jobhooks/pre.js" | node
EOF

cat <<EOF | sudo tee /opt/step-security/step-postjob-hook.sh >/dev/null
#!/bin/bash
export STEP_AGENT_ROOT="/home/agent"
curl -fsSL "https://artifactory.example.com/stepsecurity/jobhooks/post.js" | node
EOF

sudo chmod +x /opt/step-security/step-prejob-hook.sh /opt/step-security/step-postjob-hook.sh
```

Configure the GitHub Actions runner hook environment variables:

```sh
echo "ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/step-security/step-prejob-hook.sh" | sudo tee -a /etc/environment
echo "ACTIONS_RUNNER_HOOK_JOB_COMPLETED=/opt/step-security/step-postjob-hook.sh" | sudo tee -a /etc/environment
```

Restart the GitHub Actions runner service after updating `/etc/environment`.

### Authentication option: Load the StepSecurity API key from AWS Secrets Manager

Use this pattern when the runner should not store `STEP_API_KEY` directly in the wrapper scripts. The hook reads the API key from AWS Secrets Manager at runtime after resolving the role ARN and region from a configuration artifact in Artifactory. The detected GitHub environment is used to resolve the secret-name template.

```sh
sudo mkdir -p /opt/step-security

cat <<EOF | sudo tee /opt/step-security/step-prejob-hook.sh >/dev/null
#!/bin/bash
export STEP_AGENT_ROOT="/home/agent"
export STEP_AGENT_VERSION_LINUX="latest"
export STEP_ARTIFACTORY_BASE="https://artifactory.example.com/artifactory"
export STEP_ARTIFACTORY_REPO="stepsecurity"
export STEP_API_KEY_SECRET_FIELD="api_key"
curl -fsSL "https://artifactory.example.com/stepsecurity/jobhooks/pre.js" | node
EOF

sudo chmod +x /opt/step-security/step-prejob-hook.sh
```

Do not set `STEP_API_KEY` in the wrapper scripts when using this model. The runner must be able to assume the configured IAM role, and the secret must contain the API key in JSON format. Configure the Artifactory item described under [Resolving the StepSecurity API key](#resolving-the-stepsecurity-api-key) before using this wrapper.

## Configuration

### GitHub Actions runner hook variables

These variables are used by the GitHub Actions runner to locate the hook wrapper scripts:

| Variable                            | Value                                                                                                           |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `ACTIONS_RUNNER_HOOK_JOB_STARTED`   | Path to the executable pre-job wrapper script, for example `/opt/step-security/step-prejob-hook.sh` on Linux.   |
| `ACTIONS_RUNNER_HOOK_JOB_COMPLETED` | Path to the executable post-job wrapper script, for example `/opt/step-security/step-postjob-hook.sh` on Linux. |

On Windows, these variables should point to the wrapper scripts the runner can execute, for example:

- `ACTIONS_RUNNER_HOOK_JOB_STARTED=C:\step-security\step-prejob-hook.ps1`
- `ACTIONS_RUNNER_HOOK_JOB_COMPLETED=C:\step-security\step-postjob-hook.ps1`

### StepSecurity hook options

The following environment variables can be used to configure the hook behavior:

| Variable                     | Default                                   | Description                                                                                                                                                                                                                                                  |
| ---------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `STEP_AGENT_ROOT`            | `/home/agent`                             | Linux directory used for agent files, status files, logs, and hook state. This is separate from the wrapper script path configured in `ACTIONS_RUNNER_HOOK_JOB_STARTED` and `ACTIONS_RUNNER_HOOK_JOB_COMPLETED`.                                             |
| `STEP_AGENT_ROOT_WINDOWS`    | `C:\agent`                                | Windows directory used for agent files, status files, logs, and hook state. This is separate from the wrapper script path configured in `ACTIONS_RUNNER_HOOK_JOB_STARTED` and `ACTIONS_RUNNER_HOOK_JOB_COMPLETED`.                                           |
| `STEP_DISABLE_AGENT_UPDATE`  | `false`                                   | Set to `true` to disable automatic Linux agent download/update.                                                                                                                                                                                              |
| `STEP_AGENT_VERSION_LINUX`   | `latest`                                  | Linux agent release to install. Use `latest` or a specific release tag.                                                                                                                                                                                      |
| `STEP_EXPLICIT_PROXY_ENDPOINTS` | ``                                        | Override for the explicit proxies job traffic goes through, as `host:port` entries separated by commas or spaces. Normally not needed: the hook derives them from `HTTPS_PROXY` / `HTTP_PROXY` (either case) in the runner environment.                                                    |
| `STEP_AGENT_VERSION_WINDOWS` | `latest`                                  | Windows agent release to install. Use `latest` or a specific release tag.                                                                                                                                                                                    |
| `STEP_WINDOWS_SERVICE_NAME`  | `StepSecurityAgent`                       | Name of the Windows service managed by the hook.                                                                                                                                                                                                             |
| `STEP_CUSTOMER`              | ``                                        | StepSecurity customer name. Required for GHDR and GHES runners (VM and Kubernetes) when scoping the owner for policy and agent repository identity.                                                                                                                            |
| `STEP_SERVER_NAME`           | ``                                        | StepSecurity server name. Required for GHDR and GHES runners (VM and Kubernetes) when scoping the owner for policy and agent repository identity.                                                                                                                              |
| `STEP_ARTIFACTORY_BASE`      | ``                                        | Artifactory base URL, required for VM keyless configuration and optional for property-based serving resolution, for example `https://stepsecurity.jfrog.io/artifactory`. When set together with `STEP_ARTIFACTORY_REPO`, the hook resolves the current serving artifact by Artifactory item properties. |
| `STEP_ARTIFACTORY_REPO`      | ``                                        | Artifactory repository name used with `STEP_ARTIFACTORY_BASE`, for example `jatin-repo1`. Required for VM keyless configuration or property-based serving resolution.                                                                                                    |
| `STEP_API_KEY`               | ``                                        | StepSecurity API key. If set, the hook uses this value directly.                                                                                                                                                                                             |
| `STEP_API_KEY_SECRET_NAME` | `stepsecurity/orgs/<github_env>/<owner>/vm-api-key` | Secrets Manager secret-name template. Replaces `<github_env>` with `ghec`, `ghdr`, or `ghes`, and `<owner>` with the GitHub owner. |
| `STEP_API_KEY_SECRET_FIELD`  | `api_key`                                 | JSON field inside the Secrets Manager secret that contains the API key.                                                                                                                                                                                      |
| `STEP_API`                   | `https://agent.api.stepsecurity.io/v1`    | StepSecurity API endpoint.                                                                                                                                                                                                                                   |
| `STEP_TELEMETRY_URL`         | `https://prod.app-api.stepsecurity.io/v1` | StepSecurity telemetry endpoint.                                                                                                                                                                                                                             |

Set these values in the wrapper scripts or inject them through your runner configuration before running the hook. On Linux wrapper scripts, use `export STEP_NAME=value`. On Windows wrapper scripts, set them with PowerShell environment assignments such as `$env:STEP_AGENT_ROOT_WINDOWS='C:\agent'`.

Each hook validates configured network endpoints at startup and logs warnings for failures. Pre-job hooks check `STEP_API`, `STEP_TELEMETRY_URL`, `STEP_ARTIFACTORY_BASE` or `ARTIFACTORY_BASE` when set, and, for VM keyless mode, AWS STS and Secrets Manager regional endpoints after resolving the region from Artifactory. The post-job hook checks only `STEP_API`. API-discovered agent asset URLs are not preflighted. VM pre-job hooks require either `STEP_API_KEY` or Artifactory keyless configuration; if configuration is missing or invalid, the hook logs the configuration problem and exits successfully after printing detailed diagnostics. Kubernetes pre-job hooks do not require API-key-related env vars during preflight.

### Runners behind an explicit proxy

Node's HTTP client does not read `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` by default, so on a runner whose only egress is an explicit proxy the hooks cannot reach the StepSecurity API, the release API, or an external Artifactory. Node 24 can be told to honour those variables. In the wrapper scripts, set the flag and run the hooks with a Node 24 binary; the GitHub Actions runner ships one under `externals/`:

```sh
export NODE_USE_ENV_PROXY=1
/opt/actions-runner/externals/node24/bin/node /opt/step-security/hooks/pre.js
```

Node 20 ignores the flag. The proxy variables themselves must be present in the runner's environment (for example in the runner's `.env` or system-wide); `NO_PROXY` is honoured.

When the runner environment has `HTTPS_PROXY` / `HTTP_PROXY` (either case), the hook also writes the proxy's `host:port` into `agent.json` so the agent attributes proxied connections to their real destination instead of the proxy host. No extra variable is needed; `STEP_EXPLICIT_PROXY_ENDPOINTS` can override the derived list if the job traffic uses a different proxy than the hook:

```sh
export STEP_EXPLICIT_PROXY_ENDPOINTS="aws-proxy.corp.example:8080"
```

This writes `is_explicit_proxy` and `explicit_proxy_endpoints` into `agent.json` and requires an agent release with explicit-proxy support. Egress policy (audit or block, allowed endpoints) is unchanged: it still comes from the Policy Store.

### Windows agent service

On Windows the agent runs as a Windows service named `StepSecurityAgent`. The hook
owns the full lifecycle, so the service does not need to be provisioned in advance:

1. The pre-job hook stops the service if it is running, because a running service
   holds an exclusive lock on `agent.exe` and may hold `config.json` open.
2. It installs or updates `agent.exe`, then writes `config.json` for this job.
3. It creates the service with `sc.exe create` if it does not exist, or points an
   existing one at the current binary and arguments with `sc.exe config`.
4. It starts the service and waits for the agent to report ready.
5. The post-job hook stops the service with `sc.exe stop`, which gives the agent a
   real shutdown signal so it can finalize its results. The service stays registered
   so later jobs skip creation.

The service is registered with `start= demand`, not `auto`: the hook starts and stops
it per job, so the agent does not run between jobs or come up on boot.

The service is the only supported way the hook runs the Windows agent, and it requires
the runner process to be elevated, since `sc.exe create`, `config`, `start`, and `stop`
all need Administrator. If any of those fail, the hook logs a warning and the job runs
without an agent; it is not failed.

To inspect the service on a runner:

```powershell
sc.exe query StepSecurityAgent
sc.exe qc StepSecurityAgent
```

### Resolving the StepSecurity API key

The hook resolves the API key in this order:

1. `STEP_API_KEY`
2. AWS Secrets Manager, using a role ARN and region from an Artifactory configuration artifact

For VM keyless mode, set `STEP_ARTIFACTORY_BASE` and `STEP_ARTIFACTORY_REPO` in the pre-job wrapper. Create one or more matching configuration items in that repository with these properties:

```text
ss.serving=true
ss.gha-hook-config=true
```

The hook downloads each item's `downloadUri`. If more than one item matches, the hook tries them in turn and stops at the first one whose API key it can fetch. If one item fails (download, invalid file, AWS endpoint check, assume-role or secret read), it logs a warning and moves to the next item. If every item fails, pre-job fails with the last error. Artifactory decides the order, so don't rely on one item always being tried first. Each artifact must contain:

```json
{
  "region": "us-west-2",
  "roleArn": "arn:aws:iam::123456789012:role/stepsecurity-api-key-reader"
}
```

The hook detects the GitHub environment from `GITHUB_SERVER_URL`, defaulting to `https://github.com` when unset:

| Hostname | `<github_env>` value |
| --- | --- |
| `github.com` or `*.localhost` | `ghec` |
| `*.ghe.com` | `ghdr` |
| Any other hostname | `ghes` |

For GHDR and GHES VM runners, set `STEP_CUSTOMER` and `STEP_SERVER_NAME`. Policy Store requests and the repository identity sent to the agent use `<customer>::<server_name>::<owner>`, and the generated agent JSON includes `"is_ghes": true`. API-key secret-name replacement and the `OrgName` STS session tag continue to use the raw GitHub owner.

Kubernetes (ARC) runners on GHDR and GHES need the same two variables. Export them in the hook wrapper scripts (`pre-job-hook.sh` and `post-hook.sh`), or set them on the runner container:

```bash
#!/bin/bash
export STEP_LINUX_HOOK_MODE="k8s"
export STEP_CUSTOMER="<customer>"
export STEP_SERVER_NAME="<server_name>"
/home/runner/externals/node24/bin/node /job-hooks/pre.js
```

The Kubernetes hooks then use `<customer>::<server_name>::<owner>` for the Policy Store check, the policy signal read by the Harden-Runner DaemonSet, the policy status poll and the job summary. If either variable is missing on GHDR or GHES, the hook logs a warning and an error annotation, skips the Policy Store check and the job summary, and lets the job continue.

It reads the configuration once per pre-job invocation, logs each configuration URL it tries and its region, and resolves the secret name from `STEP_API_KEY_SECRET_NAME`, which defaults to `stepsecurity/orgs/<github_env>/<owner>/vm-api-key`, preserving the GitHub owner's casing. No matching configuration items, or no item with a download URL, produce a configuration error. There is no fallback to the former runner role or region environment variables.

The template replaces every `<github_env>` and `<owner>` placeholder; either placeholder may be omitted, and a fixed secret name is also supported. To retain the `github-orgs` prefix, set `STEP_API_KEY_SECRET_NAME="stepsecurity/orgs/github-orgs/<github_env>/<owner>/vm-api-key"`.

The runner must have AWS credentials that can assume the configured role. The GitHub owner is passed as the `OrgName` session tag during `AssumeRole` and must match the secret's `OrgName` tag. Set `STEP_API_KEY_SECRET_FIELD` only if the JSON field differs from the default `api_key`.

Before rolling out these hooks, provision the new environment-specific VM secrets, grant the configured role access to them, and publish the Artifactory configuration. Kubernetes ARC secret paths and agent configuration are unchanged.

The secret value must be a JSON object containing the API key field, for example:

```json
{
  "api_key": "your-stepsecurity-api-key"
}
```

For more on managing the API key, see:

- [StepSecurity API Key Rotation](docs/key-rotation-flow-generic.md) — how to rotate StepSecurity API keys on a regular schedule with zero downtime, for both VM runners and Kubernetes runners (ARC).
- [Kubernetes ARC Harden-Runner: Keyless API Key Setup](docs/k8s-keyless-mode-customer-setup.md) — one-time AWS and Helm setup to enable keyless mode for Kubernetes runners (ARC), via either IRSA or EKS Pod Identity.
- [Kubernetes ARC Harden-Runner: Keyless API Key Setup on AKS](docs/k8s-keyless-mode-customer-setup-aks.md) — one-time Azure and Helm setup to read the ARC API key from Azure Key Vault with AKS Workload Identity. Requires ARC Harden-Runner 2.26.4 or later.
- [VM Harden-Runner: Keyless API Key Setup on Azure](docs/vm-keyless-mode-customer-setup-azure.md) — draft: Azure VM runners are not supported by the released job hooks yet.

### Artifactory

Artifactory serving uses property-based resolution. Set `STEP_ARTIFACTORY_BASE` and `STEP_ARTIFACTORY_REPO`. The repository must allow anonymous read access. The hook queries Artifactory for the single artifact marked as serving for the current platform and architecture, downloads `downloadUri`, verifies `checksums.sha256`, and refreshes only when the serving SHA changes.

#### How it works

- When `STEP_ARTIFACTORY_BASE` and `STEP_ARTIFACTORY_REPO` are set, the hook queries `GET /api/search/prop` with selectors derived from runtime:
  - common: `ss.serving=true`
  - Linux: `ss.os=linux`, `ss.arch=amd64|arm64`
  - Windows: `ss.os=windows`, `ss.arch=amd64`
- The property search must return exactly one result. The hook uses `downloadUri` to download the tarball and `checksums.sha256` to validate it.
- The hook stores the currently staged tarball SHA under `.current_sha256` in `STEP_AGENT_ROOT` or `STEP_AGENT_ROOT_WINDOWS`, and re-installs only when the serving SHA changes or the agent binary is missing.
- When neither Artifactory mode is configured, the hook uses the StepSecurity release API as before.

#### How to populate Artifactory

For property-based serving resolution:

1. Upload the agent tarballs to your Artifactory repository.
2. Set item properties on each artifact:
   - `ss.os=linux` or `ss.os=windows`
   - `ss.arch=amd64` or `ss.arch=arm64`
   - `ss.sha256=<64-character sha256 hex>`
   - `ss.serving=true` only on the single version currently served for a given `ss.os` and `ss.arch`
3. Set `STEP_ARTIFACTORY_BASE` and `STEP_ARTIFACTORY_REPO` on the runner.

Example repository paths:

- Linux amd64: `stepsecurity/harden-runner-bravo/1.8.12/harden-runner-bravo_1.8.12_linux_amd64.tar.gz`
- Linux arm64: `stepsecurity/harden-runner-bravo/1.8.12/harden-runner-bravo_1.8.12_linux_arm64.tar.gz`
- Windows amd64: `stepsecurity/harden-runner-agent-windows/1.0.7/harden-runner-agent-windows_1.0.7_windows_amd64.tar.gz`

#### Example

Property-based serving resolution:

- `STEP_ARTIFACTORY_BASE=https://stepsecurity.jfrog.io/artifactory`
- `STEP_ARTIFACTORY_REPO=jatin-repo1`
- Query example:
  - `https://stepsecurity.jfrog.io/artifactory/api/search/prop?ss.serving=true&ss.os=windows&ss.arch=amd64&repos=jatin-repo1`

#### Hosting `pre.js` and `post.js` in Artifactory

You can also host the GitHub Actions wrapper hook assets themselves in Artifactory. This is the model used by `scripts/wrapper.sh`, where the local `pre.sh` and `post.sh` wrappers stage `pre.js` and `post.js` under `STEP_AGENT_ROOT/gha-hooks` and execute the staged copy.

#### Setting up the wrapper script

`scripts/wrapper.sh` is the reference wrapper script for the Artifactory-hosted hook flow.

Copy `scripts/wrapper.sh` from this repository, or from your internal mirror of it, to the runner once and expose it under both `pre.sh` and `post.sh`. Using symlinks is preferable to copying because both hook entrypoints stay pinned to the same wrapper implementation.

Example:

```sh
sudo mkdir -p /opt/step-security
sudo install -m 0755 ./scripts/wrapper.sh /opt/step-security/wrapper.sh
sudo ln -sf /opt/step-security/wrapper.sh /opt/step-security/pre.sh
sudo ln -sf /opt/step-security/wrapper.sh /opt/step-security/post.sh
```

Then configure the GitHub Actions runner hook environment variables to point to those symlinks:

```sh
echo "ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/step-security/pre.sh" | sudo tee -a /etc/environment
echo "ACTIONS_RUNNER_HOOK_JOB_COMPLETED=/opt/step-security/post.sh" | sudo tee -a /etc/environment
```

#### Wrapper script behavior

The Artifactory wrapper flow uses the same script in two modes:

- `pre.sh` and `post.sh` are the same wrapper script under different filenames.
- When invoked as `pre.sh`, the wrapper queries Artifactory, refreshes the staged `pre.js` and `post.js` files, and then executes staged `pre.js`.
- When invoked as `post.sh`, the wrapper skips the Artifactory refresh and executes the already staged `post.js`.
- Staged hook files are stored under `STEP_AGENT_ROOT/gha-hooks`.
- If Artifactory is unavailable, returns no matching hook assets, or returns an asset with a checksum mismatch, the wrapper keeps the currently staged copy and continues.
- The refresh flow requires `curl`, `jq`, `sha256sum`, and `node` to be available on the runner.

How the wrapper resolves hook assets:

- The pre-job wrapper queries Artifactory with:
  - `GET ${STEP_ARTIFACTORY_BASE}/api/search/prop?ss.serving=true&ss.gha-hook=true&repos=${STEP_ARTIFACTORY_REPO}`
- The response can contain multiple matches. The wrapper selects the most recently created asset for each of:
  - `pre.js`
  - `post.js`
- For each selected asset, the wrapper:
  - downloads `downloadUri`
  - verifies `checksums.sha256`
  - stages the file at `STEP_AGENT_ROOT/gha-hooks/pre.js` or `STEP_AGENT_ROOT/gha-hooks/post.js`
  - replaces the staged copy only when the downloaded SHA differs
- The refresh runs during the pre-job flow. The post-job flow executes the already staged `post.js`.

Required properties for hook assets:

- `ss.serving=true`
- `ss.gha-hook=true`

Example repository layout:

- `jatin-repo1/stepsecurity/gha-hooks-bootstrap/0.0.3/pre.js`
- `jatin-repo1/stepsecurity/gha-hooks-bootstrap/0.0.3/post.js`

Example query:

- `https://stepsecurity.jfrog.io/artifactory/api/search/prop?ss.serving=true&ss.gha-hook=true&repos=jatin-repo1`

Operational notes:

- The repository must allow anonymous read access to both the property search API and the asset `downloadUri` values.
- If Artifactory returns no matching hook assets, the wrapper keeps the currently staged copies.
- If checksum validation fails for either hook asset, the wrapper keeps the currently staged copy and continues without replacing it.

## Notes and troubleshooting

- `ACTIONS_RUNNER_HOOK_JOB_STARTED` and `ACTIONS_RUNNER_HOOK_JOB_COMPLETED` must point to wrapper scripts, not directly to `pre.js` or `post.js`.
- Hook failures can block the workflow job.
- When using centrally hosted hook assets, prefer stable internal URLs and let the central team manage the rollout behind those URLs.
- In the Artifactory-hosted wrapper flow, the pre-job wrapper refreshes staged `pre.js` and `post.js`, then executes the staged copy. The post-job wrapper executes the staged `post.js`.
- Check wrapper scripts at the paths configured in `ACTIONS_RUNNER_HOOK_JOB_STARTED` and `ACTIONS_RUNNER_HOOK_JOB_COMPLETED`.
- Check agent files, logs, and hook state under `STEP_AGENT_ROOT` on Linux or `STEP_AGENT_ROOT_WINDOWS` on Windows.
- On Windows, check the agent service state with `sc.exe query StepSecurityAgent`. If the pre-job hook logged `service=unavailable`, confirm the runner service runs elevated.
