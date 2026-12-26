# VM Harden-Runner: Keyless API Key Setup on Azure

> **Status: draft.** This guide describes Azure support for keyless mode. It
> needs a job hook release that can read the API key from Azure Key Vault.
> Items marked **(new)** do not exist in the current releases, which support
> AWS Secrets Manager only. Do not roll this out until StepSecurity confirms
> the release.

This guide describes the one-time setup that enables keyless mode for
self-hosted VM runners on Azure (virtual machines and Virtual Machine Scale
Sets). The StepSecurity pre-job hook reads the VM API key from Azure Key
Vault for every job.

It splits the work between the **DevOps teams**, which own the runner VMs,
and the **Central team**, which owns the secret and the identity that reads
it.

In keyless mode the API key lives only in Azure Key Vault. Rotating it
requires no image rebuild, no restart, and no involvement from the DevOps
teams.

## The model: one reader identity, as on AWS

On AWS, keyless mode uses one **reader role** in the Central account. VM
instance roles assume it, and the Artifactory keyless config names it with
`roleArn` and `region`.

On Azure the reader role is an **app registration** in the Central tenant:

- It has **no secret or certificate**. Nothing can sign in as it except the
  workloads it trusts through **federated identity credentials**, the Azure
  counterpart of a role trust policy.
- It trusts each runner VM's user-assigned managed identity, the counterpart
  of the EC2 instance role.
- Its only permission is `Key Vault Secrets User` on the API key secret.
- The Artifactory keyless config names it with `clientId`, `tenantId` and
  `vaultUrl`.

If you also run Kubernetes runners (ARC) on AKS, they use the same app
registration and the same Artifactory config; see the
[AKS keyless setup guide](k8s-keyless-mode-customer-setup-aks.md).

| AWS | Azure | Owner |
| --- | --- | --- |
| Reader IAM role in the Central account | App registration (and its service principal) in the Central tenant | Central |
| Trust policy entry for the VM instance role | Federated credential: issuer `https://login.microsoftonline.com/<tenant>/v2.0`, subject = the VM managed identity's principal ID | Central |
| `secretsmanager:GetSecretValue` on the secret | `Key Vault Secrets User` on the secret | Central |
| `roleArn` and `region` in the Artifactory config | `clientId`, `tenantId` and `vaultUrl` in the Artifactory config | Central |
| EC2 instance role | User-assigned managed identity on the VM | DevOps |
| Trust policy size limit | 20 federated credentials per app registration | Central |

Because the identity comes from the Artifactory config, runner VMs may be in
other subscriptions than the vault.

## Contents

- [How it works end to end](#how-it-works-end-to-end)
- [Prerequisites](#prerequisites)
- [Naming the secret](#naming-the-secret)
- [Responsibilities at a glance](#responsibilities-at-a-glance)
- [Part A: DevOps teams](#part-a-devops-teams)
- [Part B: Central team](#part-b-central-team)
- [Part C: DevOps rollout](#part-c-devops-rollout)
- [Verify](#verify)
- [Troubleshooting](#troubleshooting)
- [Ongoing operations](#ongoing-operations)
- [Least privilege summary](#least-privilege-summary)

## How it works end to end

For every job, the pre-job hook:

1. Asks the Azure Instance Metadata Service for a token for the VM's managed
   identity, with the audience `api://AzureADTokenExchange`.
2. Reads the Artifactory config: `clientId`, `tenantId`, `vaultUrl`.
3. Asks Entra ID in `tenantId` for a Key Vault token for `clientId`, with the
   managed identity token as the client assertion. Entra ID matches a
   federated credential on the app whose subject is the managed identity's
   principal ID.
4. Reads the VM secret from the vault and starts the agent with it.

```mermaid
sequenceDiagram
    participant Hook as Pre-job hook<br/>(runner VM)
    participant IMDS as Instance Metadata Service<br/>(169.254.169.254)
    participant Art as Artifactory
    participant Entra as Microsoft Entra ID<br/>(Central tenant)
    participant KV as Key Vault<br/>(Central subscription)

    Hook->>IMDS: Managed identity token<br/>(aud api://AzureADTokenExchange)
    IMDS-->>Hook: Signed token
    Hook->>Art: Keyless config (ss.gha-hook-config)
    Art-->>Hook: clientId, tenantId, vaultUrl
    Hook->>Entra: Token request for clientId<br/>(managed identity token as assertion)
    Entra->>Entra: Match a federated credential<br/>on the app (issuer, subject, audience)
    Entra-->>Hook: Access token for the app
    Hook->>KV: GET /secrets/<vm secret>
    KV->>KV: RBAC: Key Vault Secrets User<br/>on this secret?
    KV-->>Hook: {"api_key": "..."}
```

## Prerequisites

Shared:

- Your StepSecurity organization name (`<ORG_NAME>` below).
- The VM API key provided by StepSecurity. Use the primary key of the pair.
  See
  [key rotation](key-rotation-flow-generic.md).
- An Artifactory repository that the runner VMs can read, for the keyless
  config, and that serves the Harden-Runner agent to the VMs.
- Azure CLI 2.53 or later (`az version`) and `jq`.

DevOps teams:

- Permission to create a user-assigned managed identity and assign it to the
  runner VMs or scale sets (`Managed Identity Contributor` and `Virtual
  Machine Contributor`), and to install the job hooks on the VM image.

Central team:

- Permission to create app registrations in Microsoft Entra ID. Members of
  the tenant can do this by default; if your tenant restricts it, the
  `Application Developer` role is enough.
- Permission to create a Key Vault, or an existing vault that uses the
  **Azure RBAC** permission model. Vaults on the legacy access policy model
  ignore role assignments.
- `Key Vault Secrets Officer` on the vault, to write the secret.
- Permission to create role assignments on the vault (`Owner`, `User Access
  Administrator` or `Role Based Access Control Administrator`).
- Permission to deploy artifacts and set properties in the Artifactory
  repository.

Network, from the VMs:

- Artifactory, on 443.
- `login.microsoftonline.com` (or your cloud's authority host), on 443.
- `<vault-name>.vault.azure.net`, on 443. If the vault's firewall is enabled,
  allow the VMs' egress addresses, or use a private endpoint.
- The Instance Metadata Service at `169.254.169.254` over HTTP. If the VMs
  use a proxy, add `169.254.169.254` to `NO_PROXY`: the metadata service
  answers only direct requests.

## Naming the secret

Key Vault secret names may contain only letters, digits and hyphens (1 to 127
characters), so the AWS name with `/` cannot be used. Use the same segments
joined with hyphens:

| AWS secret name | Azure secret name |
| --- | --- |
| `stepsecurity/orgs/<ghec\|ghdr\|ghes>/<ORG_NAME>/vm-api-key` | `stepsecurity-orgs-<ghec\|ghdr\|ghes>-<ORG_NAME>-vm-api-key` |

Use `ghec` for github.com, `ghdr` for `*.ghe.com` data residency, `ghes` for
GitHub Enterprise Server. With the Azure provider, the hook uses this name by
default **(new)**.

The secret value is a JSON object, the same as on AWS: `{"api_key": "..."}`.

## Responsibilities at a glance

| Phase | Task | Team |
| --- | --- | --- |
| A1 | Create a user-assigned managed identity and assign it to the runner VMs | DevOps |
| A2 | Hand identity details to Central | DevOps |
| B1 | Create the app registration (the reader identity) | Central |
| B2 | Trust each runner managed identity | Central |
| B3 | Create or choose the Key Vault (RBAC model) | Central |
| B4 | Create the VM API key secret | Central |
| B5 | Assign `Key Vault Secrets User` on the secret to the app | Central |
| B6 | Publish the keyless config in Artifactory, hand the repository to DevOps | Central |
| C1 | Install the job hooks with the Azure provider | DevOps |
| C2 | Verify | DevOps |
| Ongoing | Key rotation | Central |
| Ongoing | New runner identity: DevOps sends details, Central adds a federated credential | Both |

**Handoffs:**

- DevOps → Central: for each runner identity, its principal ID and tenant ID.
  Also the StepSecurity org name and GitHub environment.
- Central → DevOps: the Artifactory base URL and repository. Nothing else:
  the identity and vault come from the config.

```mermaid
sequenceDiagram
    participant D as DevOps teams<br/>(runner VMs)
    participant C as Central team<br/>(app, vault, Artifactory)

    Note over D: A1 User-assigned managed identity
    D->>C: A2 Principal ID, tenant ID
    Note over C: B1 App registration
    Note over C: B2 Federated credential<br/>for the runner identity
    Note over C: B3-B5 Vault, secret,<br/>Key Vault Secrets User for the app
    Note over C: B6 Keyless config in Artifactory
    C->>D: Artifactory base URL, repository
    Note over D: C1 Job hooks
    Note over D: C2 Verify
```

---

# Part A: DevOps teams

## A1: Give the runner VMs a managed identity

The managed identity is the counterpart of the EC2 instance role. It needs
**no Azure roles**: its only use is to sign in as the Central app.

```bash
export VM_RESOURCE_GROUP="<runner-resource-group>"
export RUNNER_IDENTITY="stepsecurity-runner"
export LOCATION="<region>"

az identity create --name "$RUNNER_IDENTITY" \
  --resource-group "$VM_RESOURCE_GROUP" --location "$LOCATION"

# Attach it to each runner VM ...
az vm identity assign --resource-group "$VM_RESOURCE_GROUP" --name "<vm-name>" \
  --identities "$(az identity show -n "$RUNNER_IDENTITY" -g "$VM_RESOURCE_GROUP" --query id -o tsv)"
# ... or to a scale set:
# az vmss identity assign --resource-group "$VM_RESOURCE_GROUP" --name "<vmss-name>" --identities <same id>

az identity show -n "$RUNNER_IDENTITY" -g "$VM_RESOURCE_GROUP" \
  --query "{principalId: principalId, tenantId: tenantId, clientId: clientId}"
```

Use one identity for all runner VMs and scale sets of a team, so new and
rebuilt VMs need no Central action. Use a **user-assigned** identity, not
the VM's system-assigned one, which changes whenever a VM is recreated.

If a VM has more than one managed identity, the hook must be told which one
to use: keep the `clientId` printed above for Part C1.

## A2: Hand off to the Central team

| Item | Value |
| --- | --- |
| Per runner identity: principal ID and tenant ID | From A1 (the principal ID, not the client ID) |
| Per runner identity: label | A short name, used to name its federated credential |
| StepSecurity org name, GitHub environment | `<ORG_NAME>`; `ghec`, `ghdr` or `ghes` |

---

# Part B: Central team

**Run with Central subscription credentials.**

```bash
export CENTRAL_RESOURCE_GROUP="<resource-group-for-the-vault>"
export LOCATION="<region>"
export VAULT_NAME="<globally-unique-vault-name>"   # 3-24 chars, letters, digits, hyphens
export APP_NAME="stepsecurity-api-key-reader"
export ORG_NAME="<ORG_NAME>"
export GITHUB_ENV="ghec"                           # ghec | ghdr | ghes
export VM_SECRET="stepsecurity-orgs-${GITHUB_ENV}-${ORG_NAME}-vm-api-key"
```

## B1: Create the app registration

Skip this step if you already created the app registration for AKS runners:
reuse it, and set `CLIENT_ID` and `SP_OBJECT_ID` from it.

```bash
export CLIENT_ID=$(az ad app create --display-name "$APP_NAME" \
  --sign-in-audience AzureADMyOrg --query appId -o tsv)
export SP_OBJECT_ID=$(az ad sp create --id "$CLIENT_ID" --query id -o tsv)
export TENANT_ID=$(az account show --query tenantId -o tsv)
```

Do not add a client secret or certificate to it. It signs in only through
the federated credentials below, so there is no credential to leak or
rotate. Give it no API permissions and no Azure roles other than those in B5.

## B2: Trust each runner identity

For each runner managed identity from the DevOps handoff:

```bash
export RUNNER_PRINCIPAL_ID="<principal ID>"
export RUNNER_TENANT_ID="<tenant ID>"
export RUNNER_LABEL="<short name>"

az ad app federated-credential create --id "$CLIENT_ID" --parameters "$(jq -n \
  --arg n "vm-${RUNNER_LABEL}" \
  --arg i "https://login.microsoftonline.com/${RUNNER_TENANT_ID}/v2.0" \
  --arg s "$RUNNER_PRINCIPAL_ID" \
  '{name: $n, issuer: $i, subject: $s, audiences: ["api://AzureADTokenExchange"]}')"
```

The subject is the identity's principal (object) ID. Any other identity,
including another identity on the same VM, is refused.

An app registration holds at most **20** federated credentials, shared with
any AKS clusters. Beyond that, create a second app registration with the same
role assignment, and serve its config from a separate Artifactory repository
for those VMs.

New federated credentials can take a few minutes to take effect.

## B3: Create or choose the Key Vault

```bash
az keyvault create --name "$VAULT_NAME" --resource-group "$CENTRAL_RESOURCE_GROUP" \
  --location "$LOCATION" --enable-rbac-authorization true
```

For an existing vault, `az keyvault show --name "$VAULT_NAME" --query
properties.enableRbacAuthorization -o tsv` must print `true`.

Give yourself rights to write secrets if you do not already have them:

```bash
export VAULT_ID=$(az keyvault show --name "$VAULT_NAME" --query id -o tsv)
az role assignment create --role "Key Vault Secrets Officer" \
  --assignee "$(az ad signed-in-user show --query id -o tsv)" --scope "$VAULT_ID"
```

## B4: Create the secret

The key is read from a silent prompt and passed through a private file, so it
never appears in shell history or on a command line:

```bash
read -r -s -p "VM API key: " STEPSECURITY_API_KEY; echo
KEYFILE=$(mktemp); chmod 600 "$KEYFILE"
printf '{"api_key": "%s"}' "$STEPSECURITY_API_KEY" > "$KEYFILE"
unset STEPSECURITY_API_KEY
az keyvault secret set --vault-name "$VAULT_NAME" --name "$VM_SECRET" \
  --content-type application/json --file "$KEYFILE" --encoding utf-8 --output none
rm -f "$KEYFILE"
```

## B5: Grant the app read access to this secret only

Assign the role at the **secret's** scope, not the vault's, so the app cannot
read any other secret in the vault:

```bash
az role assignment create --role "Key Vault Secrets User" \
  --assignee-object-id "$SP_OBJECT_ID" --assignee-principal-type ServicePrincipal \
  --scope "${VAULT_ID}/secrets/${VM_SECRET}"
```

Role assignments can take a few minutes to take effect.

## B6: Publish the keyless config in Artifactory

Skip this step if the config already exists for AKS runners: VMs read the
same one.

```bash
jq -n --arg c "$CLIENT_ID" --arg t "$TENANT_ID" \
  --arg v "$(az keyvault show --name "$VAULT_NAME" --query properties.vaultUri -o tsv)" \
  '{clientId: $c, tenantId: $t, vaultUrl: $v}' > keyless-config.json

curl -fsS -u "<artifactory-user>" -T keyless-config.json \
  "https://<artifactory>/artifactory/<repo>/stepsecurity/keyless-config.json;ss.serving=true;ss.gha-hook-config=true"
```

This is the same artifact, with the same properties, that holds `roleArn` and
`region` on AWS. None of its values is secret: only the trusted managed
identities can use the app.

Hand the Artifactory base URL and repository to the DevOps teams.

---

# Part C: DevOps rollout

## C1: Install the job hooks

Follow the StepSecurity VM install instructions for Azure. Compared with AWS,
the pre-job wrapper sets the provider:

```bash
export STEP_CLOUD_PROVIDER="azure"                        # (new)
export STEP_ARTIFACTORY_BASE="<Artifactory base URL>"
export STEP_ARTIFACTORY_REPO="<repository>"
# Only if the VM has more than one managed identity:
# export STEP_AZURE_IDENTITY_CLIENT_ID="<runner identity client ID>"   # (new)
```

Bake the hooks into the VM image or scale set model. The image holds no key.

# Verify

## C2: Check the chain from a runner VM

Run this on a runner VM. It checks each link of the chain and prints only
results, never a token or the key. Fill in the values from
`keyless-config.json`:

```bash
mi_resp=$(curl -s --noproxy '*' -H "Metadata: true" \
  "http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=api://AzureADTokenExchange")
mi=$(printf '%s' "$mi_resp" | sed -n 's/.*"access_token":"\([^"]*\)".*/\1/p')
if [ -n "$mi" ]; then echo "1. managed identity token: ok"; else echo "1. managed identity token: FAILED $(printf '%s' "$mi_resp" | head -c 200)"; fi
app_resp=$(curl -s "https://login.microsoftonline.com/<tenantId>/oauth2/v2.0/token" \
  -d grant_type=client_credentials -d client_id=<clientId> \
  -d scope=https://vault.azure.net/.default \
  -d client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer \
  --data-urlencode client_assertion="$mi")
token=$(printf '%s' "$app_resp" | sed -n 's/.*"access_token":"\([^"]*\)".*/\1/p')
if [ -n "$token" ]; then echo "2. app registration token: ok"; else echo "2. app registration token: FAILED $(printf '%s' "$app_resp" | grep -o 'AADSTS[0-9]*' | head -1)"; fi
echo "3. vault: $(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $token" \
  "https://<vault>.vault.azure.net/secrets/<VM secret name>?api-version=7.4")"
```

All three must succeed, with `3. vault: 200`. If the VM has several managed
identities, add `&client_id=<runner identity client ID>` to the metadata URL.

# Troubleshooting

| Symptom | Likely cause | Fix owner |
| --- | --- | --- |
| Step 1 fails | VM has no managed identity, several identities without a client ID, or a proxy intercepts `169.254.169.254` | DevOps |
| Artifactory config not found, or missing `clientId`, `tenantId` or `vaultUrl` | Wrong base URL or repository, artifact missing `ss.serving` or `ss.gha-hook-config`, or incomplete content | DevOps or Central |
| `AADSTS70021: No matching federated identity record found` | No federated credential for this identity; wrong tenant in the issuer; or the client ID used as the subject instead of the principal ID | Central |
| `AADSTS70025: The client has no configured federated identity credentials` | The app registration has no federated credentials yet: B2 not run, or run against another app | Central |
| `AADSTS700016: Application ... was not found in the directory` | `clientId` or `tenantId` in the config is wrong | Central |
| `AADSTS700024: Client assertion is not within its valid time range` | Clock skew on the VM | DevOps |
| Key Vault `403`, `ForbiddenByRbac` | `Key Vault Secrets User` missing on this secret for the app's service principal, or assigned minutes ago | Central |
| Key Vault `403`, `ForbiddenByPolicy` | The vault uses access policies; switch it to RBAC | Central |
| Key Vault `403`, `ForbiddenByFirewall` | Vault firewall does not allow the VM's egress | Central, DevOps |
| Key Vault `404 SecretNotFound` | Secret name or `vaultUrl` wrong | Central |
| `missing api_key field` or a JSON parse error | Secret value is the bare key, not `{"api_key": "..."}` | Central |
| Timeouts | Egress to Artifactory, `login.microsoftonline.com` or the vault blocked | DevOps |

The Central team can see every read: the vault's `AuditEvent` diagnostic
logs record each `SecretGet` with the caller (the app's service principal),
and Entra ID records each sign-in under **Sign-in logs → Service principal
sign-ins**, including which federated credential was used.

---

# Ongoing operations

**Key rotation (Central).** Add a new secret version with the B4 command.
VMs pick it up at their next job. Then disable the old version:
`az keyvault secret set-attributes --vault-name "$VAULT_NAME" --name <secret> --version <old version> --enabled false`.

**New VMs (DevOps only).** Attach the existing runner identity; no Central
action.

**New runner identity (both).** DevOps sends its principal ID and tenant ID;
Central runs B2.

**Changing the vault or app (Central).** Update the Artifactory config. The
hook re-reads it at every job; no image rebuild is needed.

# Least privilege summary

- Nothing can sign in as the app except the managed identities listed in its
  federated credentials. It has no secret or certificate.
- The app's only permission is `Key Vault Secrets User` on the API key
  secrets. It cannot list secrets, read other secrets, or change anything.
- The runner identities hold no Azure roles. DevOps teams cannot widen the
  app's access.
- The API key never appears in VM images, Artifactory, shell history, or the
  DevOps subscriptions.
