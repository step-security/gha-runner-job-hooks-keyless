# Kubernetes ARC Harden-Runner: Keyless API Key Setup on AKS

> **Requires** ARC Harden-Runner 2.26.4 or later (Helm chart and agent).

This guide describes the one-time setup that enables keyless mode for
Kubernetes runners (ARC) on Azure Kubernetes Service (AKS). The Harden-Runner
agent DaemonSet reads the ARC API key from Azure Key Vault.

It splits the work between the **DevOps teams**, which own the clusters, and
the **Central team**, which owns the secret and the identity that reads it.

In keyless mode the API key lives only in Azure Key Vault. Rotating it
requires no Helm upgrade, no restart, and no involvement from the DevOps
teams.

## The model: one reader identity, as on AWS

On AWS, keyless mode uses one **reader role** in the Central account. ARC pods
reach it through IRSA, and the Artifactory keyless config names it with
`roleArn` and `region`.

On Azure the reader role is an **app registration** in the Central tenant:

- It has **no secret or certificate**. Nothing can sign in as it except the
  workloads it trusts through **federated identity credentials**, the Azure
  counterpart of a role trust policy.
- It trusts each AKS cluster's `hardenrunner` service account.
- Its only permission is `Key Vault Secrets User` on the API key secret.
- The Artifactory keyless config names it with `clientId`, `tenantId` and
  `vaultUrl`.

If you also run VM runners on Azure, they use the same app registration and
the same Artifactory config; see the
[Azure VM keyless setup guide](vm-keyless-mode-customer-setup-azure.md).

| AWS | Azure | Owner |
| --- | --- | --- |
| Reader IAM role in the Central account | App registration (and its service principal) in the Central tenant | Central |
| Trust policy entry for an EKS cluster's service account | Federated credential: cluster OIDC issuer, subject `system:serviceaccount:<ns>:hardenrunner` | Central |
| `secretsmanager:GetSecretValue` on the secret | `Key Vault Secrets User` on the secret | Central |
| `roleArn` and `region` in the Artifactory config | `clientId`, `tenantId` and `vaultUrl` in the Artifactory config | Central |
| EKS OIDC issuer, IRSA | AKS OIDC issuer, AKS Workload Identity | DevOps |
| Service account annotation `eks.amazonaws.com/role-arn` | Pod label `azure.workload.identity/use: "true"` **(new chart value)** | DevOps (Helm) |
| Trust policy size limit | 20 federated credentials per app registration | Central |

Because the identity comes from the Artifactory config, clusters may be in
other subscriptions or other Microsoft Entra tenants than the vault.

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

1. AKS runs the Workload Identity webhook. A pod with the label
   `azure.workload.identity/use: "true"` gets a service account token with
   the audience `api://AzureADTokenExchange`, at the path in
   `AZURE_FEDERATED_TOKEN_FILE`.
2. The agent reads the Artifactory config: `clientId`, `tenantId`,
   `vaultUrl`.
3. The agent asks Entra ID in `tenantId` for a Key Vault token for
   `clientId`, with the service account token as the client assertion.
   Entra ID verifies the token against the cluster's public OIDC issuer and
   matches a federated credential on the app (issuer, subject, audience).
4. The agent reads the ARC secret from the vault.
5. The agent repeats steps 2 to 4 at startup and every
   `env.keyless.refreshIntervalHours` (default 3). A failed refresh keeps the
   last good key.

```mermaid
sequenceDiagram
    participant Pod as Harden-Runner pod<br/>(DevOps cluster)
    participant WI as AKS Workload Identity<br/>(projected token)
    participant Art as Artifactory
    participant Entra as Microsoft Entra ID<br/>(Central tenant)
    participant KV as Key Vault<br/>(Central subscription)

    WI-->>Pod: Service account token<br/>(aud api://AzureADTokenExchange)
    Pod->>Art: Keyless config (ss.gha-hook-config)
    Art-->>Pod: clientId, tenantId, vaultUrl
    Pod->>Entra: Token request for clientId<br/>(service account token as assertion)
    Entra->>Entra: Match a federated credential<br/>on the app (issuer, subject, audience)
    Entra-->>Pod: Access token for the app
    Pod->>KV: GET /secrets/<arc secret>
    KV->>KV: RBAC: Key Vault Secrets User<br/>on this secret?
    KV-->>Pod: {"api_key": "..."}
```

## Prerequisites

Shared:

- Your StepSecurity organization name (`<ORG_NAME>` below).
- The ARC API key provided by StepSecurity. Use the primary key of the pair.
  See
  [key rotation](key-rotation-flow-generic.md).
- An Artifactory repository that the clusters can read, for the keyless
  config.
- Azure CLI 2.53 or later (`az version`) and `jq`.

DevOps teams:

- Permission to update the cluster (`Azure Kubernetes Service Contributor` or
  higher), and to upgrade the Harden-Runner Helm release. The DaemonSet runs
  on Linux nodes only.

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

Network, from the pods, on 443:

- Artifactory.
- `login.microsoftonline.com` (or your cloud's authority host).
- `<vault-name>.vault.azure.net`. If the vault's firewall is enabled, allow
  the clusters' egress addresses, or use a private endpoint.

## Naming the secret

Key Vault secret names may contain only letters, digits and hyphens (1 to 127
characters), so the AWS name with `/` cannot be used. Use the same segments
joined with hyphens:

| AWS secret name | Azure secret name |
| --- | --- |
| `stepsecurity/orgs/<ghec\|ghdr\|ghes>/<ORG_NAME>/arc-api-key` | `stepsecurity-orgs-<ghec\|ghdr\|ghes>-<ORG_NAME>-arc-api-key` |

Use `ghec` for github.com, `ghdr` for `*.ghe.com` data residency, `ghes` for
GitHub Enterprise Server. The agent does not build this name by itself: set it
as `env.keyless.secretName` in the Helm values (see C1).

The secret value is a JSON object, the same as on AWS: `{"api_key": "..."}`.

## Responsibilities at a glance

| Phase | Task | Team |
| --- | --- | --- |
| A1 | Enable the OIDC issuer and Workload Identity | DevOps |
| A2 | Hand cluster details to Central | DevOps |
| B1 | Create the app registration (the reader identity) | Central |
| B2 | Trust each cluster's service account | Central |
| B3 | Create or choose the Key Vault (RBAC model) | Central |
| B4 | Create the ARC API key secret | Central |
| B5 | Assign `Key Vault Secrets User` on the secret to the app | Central |
| B6 | Publish the keyless config in Artifactory, hand the repository and secret name to DevOps | Central |
| C1 | Helm values and rollout | DevOps |
| C2 | Verify | DevOps |
| Ongoing | Key rotation | Central |
| Ongoing | New or rebuilt cluster: DevOps sends details, Central adds a federated credential | Both |

**Handoffs:**

- DevOps → Central: for each cluster, the OIDC issuer URL, namespace and
  service account. Also the StepSecurity org name and GitHub environment.
- Central → DevOps: the Artifactory base URL and repository, and the secret
  name. The identity and vault come from the config.

```mermaid
sequenceDiagram
    participant D as DevOps teams<br/>(clusters)
    participant C as Central team<br/>(app, vault, Artifactory)

    Note over D: A1 OIDC issuer + Workload Identity
    D->>C: A2 Issuer URL, namespace,<br/>service account
    Note over C: B1 App registration
    Note over C: B2 Federated credential<br/>for the cluster service account
    Note over C: B3-B5 Vault, secret,<br/>Key Vault Secrets User for the app
    Note over C: B6 Keyless config in Artifactory
    C->>D: Artifactory base URL, repository,<br/>secret name
    Note over D: C1 Helm values and rollout
    Note over D: C2 Verify
```

---

# Part A: DevOps teams

## A1: Enable the OIDC issuer and Workload Identity

**Run with the cluster's subscription credentials.**

```bash
export AKS_RESOURCE_GROUP="<cluster-resource-group>"
export CLUSTER_NAME="<your-aks-cluster>"
export NAMESPACE="kube-system"                  # where the chart is installed
export SERVICE_ACCOUNT="hardenrunner"           # or your serviceAccount.name override

az aks update \
  --resource-group "$AKS_RESOURCE_GROUP" \
  --name "$CLUSTER_NAME" \
  --enable-oidc-issuer \
  --enable-workload-identity

az aks show --resource-group "$AKS_RESOURCE_GROUP" --name "$CLUSTER_NAME" \
  --query "oidcIssuerProfile.issuerUrl" -o tsv
# e.g. https://eastus.oic.prod-aks.azure.com/<tenant-id>/<guid>/
```

Skip `az aks update` if both are already enabled. Keep the issuer's trailing
`/` exactly as printed: the federated credential must match it exactly.
Enabling the OIDC issuer cannot be undone. Pods get the new token when they
are recreated; Part C restarts the DaemonSet.

## A2: Hand off to the Central team

| Item | Value |
| --- | --- |
| Per cluster: OIDC issuer URL | Exactly as printed in A1, including the trailing `/` |
| Per cluster: namespace and service account | `kube-system` and `hardenrunner` by default |
| Per cluster: label | A short name, used to name its federated credential |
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
export ARC_SECRET="stepsecurity-orgs-${GITHUB_ENV}-${ORG_NAME}-arc-api-key"
```

## B1: Create the app registration

Skip this step if you already created the app registration for Azure VM
runners: reuse it, and set `CLIENT_ID` and `SP_OBJECT_ID` from it.

```bash
export CLIENT_ID=$(az ad app create --display-name "$APP_NAME" \
  --sign-in-audience AzureADMyOrg --query appId -o tsv)
export SP_OBJECT_ID=$(az ad sp create --id "$CLIENT_ID" --query id -o tsv)
export TENANT_ID=$(az account show --query tenantId -o tsv)
```

Do not add a client secret or certificate to it. It signs in only through
the federated credentials below, so there is no credential to leak or
rotate. Give it no API permissions and no Azure roles other than those in B5.

## B2: Trust each cluster

For each cluster from the DevOps handoff:

```bash
export OIDC_ISSUER="<issuer URL>"
export CLUSTER_LABEL="<cluster label>"
export NAMESPACE="kube-system" SERVICE_ACCOUNT="hardenrunner"

az ad app federated-credential create --id "$CLIENT_ID" --parameters "$(jq -n \
  --arg n "aks-${CLUSTER_LABEL}" --arg i "$OIDC_ISSUER" \
  --arg s "system:serviceaccount:${NAMESPACE}:${SERVICE_ACCOUNT}" \
  '{name: $n, issuer: $i, subject: $s, audiences: ["api://AzureADTokenExchange"]}')"
```

The subject pins the trust to one service account in one namespace on one
cluster. Any other pod, even on the same cluster, is refused.

An app registration holds at most **20** federated credentials, shared with
any VM runner identities. Beyond that, create a second app registration with
the same role assignment, and serve its config from a separate Artifactory
repository for those clusters.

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
read -r -s -p "ARC API key: " STEPSECURITY_API_KEY; echo
KEYFILE=$(mktemp); chmod 600 "$KEYFILE"
printf '{"api_key": "%s"}' "$STEPSECURITY_API_KEY" > "$KEYFILE"
unset STEPSECURITY_API_KEY
az keyvault secret set --vault-name "$VAULT_NAME" --name "$ARC_SECRET" \
  --content-type application/json --file "$KEYFILE" --encoding utf-8 --output none
rm -f "$KEYFILE"
```

## B5: Grant the app read access to this secret only

Assign the role at the **secret's** scope, not the vault's, so the app cannot
read any other secret in the vault:

```bash
az role assignment create --role "Key Vault Secrets User" \
  --assignee-object-id "$SP_OBJECT_ID" --assignee-principal-type ServicePrincipal \
  --scope "${VAULT_ID}/secrets/${ARC_SECRET}"
```

Role assignments can take a few minutes to take effect.

## B6: Publish the keyless config in Artifactory

Skip this step if the config already exists for Azure VM runners: clusters
read the same one.

```bash
jq -n --arg c "$CLIENT_ID" --arg t "$TENANT_ID" \
  --arg v "$(az keyvault show --name "$VAULT_NAME" --query properties.vaultUri -o tsv)" \
  '{clientId: $c, tenantId: $t, vaultUrl: $v}' > keyless-config.json

curl -fsS -u "<artifactory-user>" -T keyless-config.json \
  "https://<artifactory>/artifactory/<repo>/stepsecurity/keyless-config.json;ss.serving=true;ss.gha-hook-config=true"
```

This is the same artifact, with the same properties, that holds `roleArn` and
`region` on AWS. None of its values is secret: only the trusted service
accounts can use the app.

Hand the Artifactory base URL and repository, and the secret name from B4, to
the DevOps teams.

---

# Part C: DevOps rollout

## C1: Helm values

```yaml
env:
  customer: "<ORG_NAME>"
  keyless:
    enabled: "true"
    provider: "azure"                    # aws (default) | azure
    secretName: "stepsecurity-orgs-<ghec|ghdr|ghes>-<ORG_NAME>-arc-api-key"
    # refreshIntervalHours: "3"
  customEnvVars:
    - name: keylessArtifactoryBase
      value: "<Artifactory base URL>"
    - name: keylessArtifactoryRepo
      value: "<repository>"

podLabels:
  azure.workload.identity/use: "true"
```

- The pod label is required: without it the pod gets no token.
- `secretName` is required: the built-in default name contains `/`, which Key
  Vault does not allow. Use the name of the secret created in B4.
- No service account annotation is needed: the app comes from the config.
- `apiKey` and `apiKeySecretName` are ignored in keyless mode and can be
  removed.

Apply and restart, because the token is mounted only when a pod is created:

```bash
helm upgrade arc-harden-runner <chart> -f values.yaml -n "$NAMESPACE"
kubectl -n "$NAMESPACE" rollout restart daemonset -l app.kubernetes.io/app=hardenrunner
```

# Verify

## C2: Check the pods and the secret read

```bash
# Pods carry the label and got the token
kubectl -n "$NAMESPACE" get pod -l app.kubernetes.io/app=hardenrunner \
  -o jsonpath='{.items[0].metadata.labels.azure\.workload\.identity/use}{"\n"}{.items[0].spec.containers[0].env[?(@.name=="AZURE_FEDERATED_TOKEN_FILE")].value}{"\n"}'
# true
# /var/run/secrets/azure/tokens/azure-identity-token

kubectl -n "$NAMESPACE" logs -l app.kubernetes.io/app=hardenrunner -c hardenrunner --tail=200 | grep -i keyless
```

A successful startup logs `Keyless: API key fetched successfully`. To test access without the agent, run a throwaway pod as the same
service account. It prints `OK`, never the key; fill in the values from
`keyless-config.json`:

```bash
export CLIENT_ID="<clientId>" TENANT_ID="<tenantId>" VAULT_NAME="<vault>" ARC_SECRET="<ARC secret name>"

kubectl -n "$NAMESPACE" run wi-test --rm -i --restart=Never \
  --image=mcr.microsoft.com/azure-cli --labels="azure.workload.identity/use=true" \
  --env="CFG_CLIENT_ID=$CLIENT_ID" --env="CFG_TENANT_ID=$TENANT_ID" \
  --overrides='{"spec":{"serviceAccountName":"hardenrunner"}}' \
  -- sh -c 'az login --service-principal -u "$CFG_CLIENT_ID" -t "$CFG_TENANT_ID" \
        --federated-token "$(cat "$AZURE_FEDERATED_TOKEN_FILE")" --allow-no-subscriptions >/dev/null \
      && az keyvault secret show --vault-name '"$VAULT_NAME"' --name '"$ARC_SECRET"' \
        --query id -o tsv >/dev/null && echo OK'
```

# Troubleshooting

| Symptom | Likely cause | Fix owner |
| --- | --- | --- |
| No `AZURE_FEDERATED_TOKEN_FILE` in the pod | Pod label missing, Workload Identity not enabled, or pods created before the change | DevOps |
| Artifactory config not found, or missing `clientId`, `tenantId` or `vaultUrl` | Wrong base URL or repository, artifact missing `ss.serving` or `ss.gha-hook-config`, or incomplete content | DevOps or Central |
| `AADSTS70021: No matching federated identity record found` | No federated credential for this cluster; issuer differs (often the trailing `/`); namespace or service account wrong; or a rebuilt cluster | Central |
| `AADSTS70025: The client has no configured federated identity credentials` | The app registration has no federated credentials yet: B2 not run, or run against another app | Central |
| `AADSTS700016: Application ... was not found in the directory` | `clientId` or `tenantId` in the config is wrong | Central |
| `AADSTS700024: Client assertion is not within its valid time range` | Clock skew, or a pod holding a token from before the issuer was enabled | DevOps |
| Key Vault `403`, `ForbiddenByRbac` | `Key Vault Secrets User` missing on this secret for the app's service principal, or assigned minutes ago | Central |
| Key Vault `403`, `ForbiddenByPolicy` | The vault uses access policies; switch it to RBAC | Central |
| Key Vault `403`, `ForbiddenByFirewall` | Vault firewall does not allow the cluster's egress | Central, DevOps |
| Key Vault `404 SecretNotFound` | Secret name or `vaultUrl` wrong | Central |
| Key Vault error for a name starting `stepsecurity/orgs/` | `env.keyless.secretName` not set, so the agent asked for the built-in default name | DevOps |
| `missing api_key field` or a JSON parse error | Secret value is the bare key, not `{"api_key": "..."}` | Central |
| Timeouts | Egress to Artifactory, `login.microsoftonline.com` or the vault blocked | DevOps |

The Central team can see every read: the vault's `AuditEvent` diagnostic
logs record each `SecretGet` with the caller (the app's service principal),
and Entra ID records each sign-in under **Sign-in logs → Service principal
sign-ins**, including which federated credential was used.

---

# Ongoing operations

**Key rotation (Central).** Add a new secret version with the B4 command.
Clusters pick it up at their next refresh. Then disable the old version:
`az keyvault secret set-attributes --vault-name "$VAULT_NAME" --name <secret> --version <old version> --enabled false`.

**New cluster, or a cluster rebuild (both).** A rebuilt cluster has a new
issuer, so pods log `AADSTS70021`. DevOps runs A1 and sends the issuer;
Central runs B2 and deletes the old credential
(`az ad app federated-credential delete --id "$CLIENT_ID" --federated-credential-id aks-<label>`).

**Changing the vault or app (Central).** Update the Artifactory config. The
agent re-reads it at every refresh; no Helm change or restart is needed.

# Least privilege summary

- Nothing can sign in as the app except the service accounts listed in its
  federated credentials. It has no secret or certificate.
- The app's only permission is `Key Vault Secrets User` on the API key
  secrets. It cannot list secrets, read other secrets, or change anything.
- The clusters hold no Azure roles on the vault. DevOps teams cannot widen
  the app's access.
- The API key never appears in Helm values, Artifactory, shell history, the
  DevOps subscriptions, or Kubernetes secrets.
