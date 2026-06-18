# WireGuard VPN on OTC (Pulumi)

> **German:** [README_de.md](README_de.md)

This stack deploys a WireGuard server on OTC ECS and manages peers from Pulumi config.

## What this project does

- Uses an **existing** OTC VPC/subnet (by subnet UUID), creates **security groups** (see [Security groups](#security-groups)), ECS, EIP.
- Bootstraps **WireGuard** on the ECS; optional **`serviceSubnetId`** to route only a chosen subnet CIDR through the tunnel.
- Stores peer config in **OBS** (`wireguard/peers.conf`); ECS syncs peers on a timer.
- **IAM**: creates the OBS role **`wireguard_obs_sync`** (bucket access); you **delegate the agency to ECS** in OTC — attach the role/policy to the **user group** in the console (or optional Pulumi automation; see [IAM agency](#iam-agency-and-obs-bucket)).

## Prerequisites

- Pulumi CLI configured for your stack (`dev`).
- OTC credentials configured for the provider (see [OpenStack config](#openstack-config-for-the-provider) below).
- Node.js + npm installed.
- Optional for local key generation: `wg` CLI installed on your machine.

### OpenStack config for the provider

The OpenTelekomCloud Pulumi/Terraform provider reads **OpenStack-style** cloud definitions. Put your **`clouds.yaml`** under:

- **`~/.config/openstack/clouds.yaml`**

Set credentials with **environment variables** (e.g. `OS_USERNAME` / `OS_PASSWORD`, or application credentials as documented by OTC), not a separate secrets file.

A minimal **`clouds`** entry for OTC (region **eu-de**) is in the repo as **[openstack-clouds.sample.yaml](openstack-clouds.sample.yaml)** — copy it to `~/.config/openstack/clouds.yaml` and replace **`domain_name`**.

If you use **S3-compatible access keys** for OBS/Pulumi state only, that is separate from `clouds.yaml`; the OTC API for this stack still expects valid IAM/API access as configured for the provider.

### Pulumi state backend (OBS)

You can store the **Pulumi stack state** in an **OBS bucket** using the **S3-compatible backend** (`pulumi login s3://…`). That is independent of the WireGuard peer bucket this project creates; use a **separate** bucket (or prefix) dedicated to Pulumi state.

1. **Create an OBS bucket** in the OTC console (same region you deploy to, e.g. **eu-de**).
2. **Create OBS access keys** (IAM user → **Access keys** for object storage, or equivalent) with permission to **list** the bucket and **read/write/delete** objects under your chosen prefix (Pulumi stores checkpoints and metadata as objects).
3. **Export credentials** the way the AWS SDK expects them (Pulumi’s S3 backend uses these variable names):

   ```bash
   export OS_ACCESS_KEY="<obs-access-key-id>"
   export OS_SECRET_KEY="<obs-secret-key>"
   export AWS_ACCESS_KEY_ID="$OS_ACCESS_KEY"
   export AWS_SECRET_ACCESS_KEY="$OS_SECRET_KEY"
   ```

4. **Log in to the backend** (replace bucket, optional path prefix, region, and endpoint with your values):

   ```bash
   pulumi login "s3://<bucket-name>/<optional-prefix>?region=eu-de&endpoint=obs.eu-de.otc.t-systems.com"
   ```

   The **`endpoint`** must match your region’s OBS endpoint (see OTC OBS documentation). **`region`** is the object storage region code (often **`eu-de`** for the Darmstadt region).

5. **Optional — encrypt config secrets in state:** set **`PULUMI_CONFIG_PASSPHRASE`** to a strong passphrase before `pulumi login` / `pulumi up` so encrypted values in stack config are protected at rest in the bucket.

A minimal **shell template** (placeholders only) is **[setup-sample.sh](setup-sample.sh)** — copy it, fill in keys and bucket URL, and source it before running Pulumi. **Do not commit real keys**; keep `setup.sh` (or similar) out of version control (see `.gitignore`).

After `pulumi login`, create or select your stack as usual (`pulumi stack init dev`, etc.); state files are then stored under that S3 URL.

## Contents

- [OpenStack config (provider)](#openstack-config-for-the-provider)
- [Pulumi state backend (OBS)](#pulumi-state-backend-obs)
- [Deploy / Rollout](#deploy--rollout)
- [Security groups](#security-groups)
- [IAM agency and OBS bucket](#iam-agency-and-obs-bucket)
- [Server public key and client config](#server-public-key-and-client-config)
- [Peers and scripts](#add-peers)
- [Network and configuration](#network-range-config)

## Deploy / Rollout

1. Install dependencies:

```bash
npm install
```

2. Set required stack config (example `dev`):

```bash
pulumi config set pulumi-otc-wireguard:region eu-de --stack dev
pulumi config set pulumi-otc-wireguard:existingSubnetId "<subnet-uuid-from-otc-console>" --stack dev
```

For **private OBS** peer sync, set the **agency name** only (same name you will use when creating the agency in OTC — see [IAM agency and OBS bucket](#iam-agency-and-obs-bucket)):

```bash
pulumi config set pulumi-otc-wireguard:wireguardAgencyName ecs_wireguard_obs_reader --stack dev
```

3. Deploy:

```bash
pulumi up --stack dev
```

4. Read outputs:

- `wireguardEndpoint` (server endpoint)
- `wireguardClientSubnet` (client subnet)
- `wireguardServerAddress` (server tunnel IP)
- `routedVpcSubnet` / `vpcCidr` (tunnel `AllowedIPs` CIDR vs full VPC; see `serviceSubnetId` below)
- `wireguardClientConfigTemplate` (WireGuard client skeleton with real Endpoint + AllowedIPs)
- `wireguardServerPublicKeyUrl` (HTTPS URL of the server public key in OBS, after ECS bootstrap upload)
- `wireguardServerPublicKeyHowTo` (short curl / gen-client-config hints)
- `wireguardAgencyManualPolicyDocument` — **JSON policy** to attach to your agency user group (after `pulumi up`; see [IAM agency](#iam-agency-and-obs-bucket))
- `wireguardVpnTrustedIngressSecurityGroupId` — attach this SG to **services** that should accept traffic from VPN users (see [Security groups](#security-groups))
- `wireguardVpnGatewayRemoteGroupId` — internal SG id on the WireGuard ECS (used as `remote_group_id` in the trusted-ingress rules)

## Security groups

The stack creates **four** Neutron security groups (names are prefixed with `resourceNamePrefix`, default `wireguard`):

| Group | Purpose |
|--------|---------|
| **Public** (`…-wg-public-sg`) | **UDP 51820** from `0.0.0.0/0` — attach **only** to the VPN ECS together with the internal group. |
| **Gateway internal** (`…-wg-internal-sg`) | Ingress **TCP/UDP/ICMP** from the **full VPC CIDR** and from the **WireGuard tunnel CIDR** — attached to the VPN ECS so the gateway can be managed and speak East–West. This SG id is output as **`wireguardVpnGatewayRemoteGroupId`**. |
| **VPN trusted ingress** (`…-wg-vpn-trusted-ingress`) | **Attach this to application NICs** (or alongside their existing SGs) that should accept traffic from **VPN clients**. Rules use **`remote_group_id`** = gateway internal SG: after **SNAT** on the VPN box, Neutron still attributes traffic to the gateway port that carries that SG. Covers **TCP/UDP 1–65535** and **ICMP** (same breadth as the old “allow gateway IP /32” pattern, but stable if the gateway IP changes). |
| *(implicit)* | Your workload VMs still need **egress** and any extra rules (e.g. only SSH) — tighten ports in the OTC console if “all TCP” is too wide. |

**Typical use:** `pulumi stack output wireguardVpnTrustedIngressSecurityGroupId --stack dev` → add that security group to the ECS/EVS NIC of servers in your service subnet.

**In short:** `…-wg-vpn-trusted-ingress` is the “services reachable from VPN” group: **inbound TCP/UDP 1–65535 and ICMP** from the VPN path (implemented with `remote_group_id` = **gateway internal** SG because of SNAT — not the WireGuard tunnel CIDR as source).

## IAM agency and OBS bucket

**Important — two layers:** (1) **Agency** under **IAM → Agencies**: when creating it, set **Cloud service = ECS** so the **ECS** service may use the agency and the instance receives temporary keys (`securitykey`). **Do not** pick **OBS** as the delegated cloud service here. (2) **Access to the OBS peers bucket:** via IAM role **`wireguard_obs_sync`** or stack output **`wireguardAgencyManualPolicyDocument`** on the **user group** — that is separate from the agency’s cloud-service choice.

**Default:** You create the **agency in the OTC console** and attach permissions to the agency’s **user group** yourself. Pulumi outputs ready-to-paste **JSON** (`wireguardAgencyManualPolicyDocument`) and creates the **`wireguard_obs_sync`** role — **no** `wireguardAgencyId` or project id in config.

ECS gets `metadata: { agencyName: "<name>" }` from `wireguardAgencyName`.

### Recommended flow

1. **Config:** set `wireguardAgencyName` (same name you will use for the agency).
2. **`pulumi up`** — creates the peers bucket, objects, and IAM role **`wireguard_obs_sync`**.
3. **IAM → Agencies → Create Agency:** **Agency Name** = same as `wireguardAgencyName`, **Agency Type** = **Cloud service**, **Cloud Service** = **ECS** (not OBS — the ECS instance assumes the agency and exposes credentials via metadata). **Validity** = **Unlimited**. If a **policy** wizard appears after save → **Cancel** — OBS access is granted via IAM role **`wireguard_obs_sync`** / policy on the **user group**, not via that wizard.
4. Use or create the **user group** tied to that agency (per your OTC agency docs).
5. **Grant access** — pick **one**:
   - **A)** **IAM → User Groups** → your group → **Assign role** → custom role **`wireguard_obs_sync`** (created by this stack), or  
   - **B)** Copy policy JSON from the stack and attach it as a **custom policy** to that group:

```bash
pulumi stack output wireguardAgencyManualPolicyDocument --stack dev
```

### What Pulumi creates

- **`IdentityRoleV3`** `wireguard_obs_sync` (OBS: pull `peers.conf`, upload server public key — scoped Get/Put, not bucket-wide read-only) — for option **A** above.
- **`ObsBucket`** and objects for `wireguard/peers.conf` / `wireguard/server-public.key`.
- **`wireguardAgencyManualPolicyDocument`** — same permissions as JSON for option **B**.
- **No** automatic `IdentityRoleAssignmentV3` by default.

### Optional: let Pulumi assign the role

If your Pulumi API user may call `iam:permissions:grantRoleToGroupOnProject`, you can automate assignment:

```bash
pulumi config set pulumi-otc-wireguard:wireguardManageAgencyAuthorization true --stack dev
pulumi config set pulumi-otc-wireguard:wireguardAgencyId "<user-group-uuid>" --stack dev
pulumi config set pulumi-otc-wireguard:wireguardIamRoleAssignmentProjectId "<project-id-from-iam-projects>" --stack dev
pulumi up --stack dev
```

Group id is often under **User ID** in **IAM → User Groups**; project id under **IAM → Projects** → **ID** (often 32 hex without hyphens). If you get **403** on deploy, use the **manual** flow above instead.

### Bucket policy vs IAM

- Access is via IAM role/policy and temporary keys; bucket **`acl: private`**.
- Extra OBS bucket policy JSON is optional; this stack does not create one.

### If you see HTTP 403 on peer sync (OBS / ECS)

- Wrong or missing `wireguardAgencyName` → fix it.
- Role/policy not on the group → complete step **5** (A or B) above.

### Server public key not appearing in OBS (upload fails)

The bootstrap upload sends **`x-amz-acl: public-read`** so `wireguardServerPublicKeyUrl` works without signing. That requires **`obs:object:PutObjectAcl`** on `wireguard/server-public.key` in addition to **`obs:object:PutObject`**. This stack includes both — after `pulumi up`, re-attach the updated role/policy in IAM, or add **`PutObjectAcl`** manually if you still use an older custom policy.

### HTTP 400 on `securitykey` (instance metadata)

On the ECS: `curl -sS -D- http://169.254.169.254/openstack/latest/securitykey`

- **400 Bad Request** means the metadata service is **not issuing** temporary AK/SK — usually an **agency** problem, not OBS IAM yet: the instance has no valid agency delegation.
- In **IAM**: create the agency and delegate to **ECS** (which cloud service may use the agency — your WireGuard **ECS**). **OBS** permissions are separate: IAM role / policy on the **user group**. The name must match **`wireguardAgencyName`** in Pulumi.
- In the **ECS console**, confirm **Management / metadata** shows that agency (same as `metadata.agencyName` from the stack; if you change it, you may need a **new ECS** or an update in the console).
- Some tenants require a metadata **session token** (`PUT` `/meta-data/latest/api/token`); the scripts in this stack retry with `X-Metadata-Token` when the first `GET` returns 400/401/403.

## Server public key and client config

The **server private key** stays only on the ECS. The **server public key** is uploaded to your **OBS bucket** at `wireguard/server-public.key` during bootstrap (SigV4 PUT with the instance/agency credentials). The same upload runs again on each **peer sync** (timer on the ECS), so a failed first upload can succeed later without redeploying. That object is set **public-read** so you can fetch it without SSH.

1. **Fetch the public key** (after `pulumi up` and ECS first boot):

   ```bash
   pulumi stack output wireguardServerPublicKeyUrl --stack dev
   curl -fsS "$(pulumi stack output wireguardServerPublicKeyUrl --stack dev)"
   ```

   Or on the instance: `sudo cat /etc/wireguard/publickey` (SSH may require VPC access or OTC console).

2. **Full client config** (uses stack outputs for endpoint and routes):

   ```bash
   npm run wg:gen-client-config -- alice --stack dev --server-public-key "$(curl -fsS "$(pulumi stack output wireguardServerPublicKeyUrl --stack dev)")"
   ```

   Run from the **repository root** so `pulumi config` can read `wireguardPeers`. Peer `alice` must exist in `wireguardPeers`. If `wireguard-client-keys/alice.key` is missing, the script writes **`PrivateKey = <CLIENT_PRIVATE_KEY>`** as a placeholder — paste your key or add the file and run again.

   **Shortcut (default stack `dev`, server key loaded from `wireguardServerPublicKeyUrl`):**

   ```bash
   npm run wg:print-client-config -- alice
   npm run wg:print-client-config -- alice --stack dev -o wireguard-client-configs/alice.conf
   ```

   **Batch export** (writes `wireguard-client-configs/<peer>.conf` for every peer that has `wireguard-client-keys/<peer>.key`):

   ```bash
   npm run wg:export-client-configs -- --stack dev
   ```

3. **Template only** (Endpoint + `AllowedIPs` filled from the stack; placeholders for keys):

   ```bash
   npm run wg:show-client-template -- --stack dev
   ```

   Or: `pulumi stack output wireguardClientConfigTemplate --stack dev`

IAM/OBS details: [IAM agency and OBS bucket](#iam-agency-and-obs-bucket).

### Kurzfassung (DE)

- **Server-Public-Key:** `curl "$(pulumi stack output wireguardServerPublicKeyUrl)"` oder auf der VM `sudo cat /etc/wireguard/publickey`.
- **Client-Config:** `npm run wg:print-client-config -- <peer>` (Stack `dev`, Key aus OBS-URL), `npm run wg:export-client-configs -- --stack dev` für alle Peers mit lokalem `.key`, oder `wg:gen-client-config` wie oben.
- **Vorlage:** `npm run wg:show-client-template -- --stack dev`

## Run tests

```bash
npm test
```

## Add peers

### Option A: Generate keypair locally (default)

```bash
npm run wg:add-peer -- alice --stack dev
pulumi up --stack dev
```

This creates:

- `wireguard-client-keys/alice.key` (private)
- `wireguard-client-keys/alice.pub` (public)
- Pulumi config entry in `wireguardPeers`

### Option B: Use existing public key only

If a user generates keys on their own device, only provide the public key:

```bash
npm run wg:add-peer -- bob --stack dev --public-key "BASE64_PUBLIC_KEY"
pulumi up --stack dev
```

or from file:

```bash
npm run wg:add-peer -- bob --stack dev --public-key-file ./bob.pub
pulumi up --stack dev
```

Optional fixed IP:

```bash
npm run wg:add-peer -- bob --stack dev --public-key-file ./bob.pub --ip 10.66.0.20
```

## List and remove peers

List peers:

```bash
npm run wg:list-peers -- --stack dev
```

List as JSON:

```bash
npm run wg:list-peers -- --stack dev --json
```

Remove a peer:

```bash
npm run wg:remove-peer -- bob --stack dev
pulumi up --stack dev
```

Remove a peer and local key files:

```bash
npm run wg:remove-peer -- bob --stack dev --delete-keys
pulumi up --stack dev
```

## User-generated keys (manual)

### macOS / Linux

```bash
wg genkey | tee client.key | wg pubkey > client.pub
```

### Windows

- WireGuard UI can generate a keypair in a new tunnel.
- Or with CLI (if installed):

```powershell
wireguard.exe /generatekeypair
```

Then pass only the public key to the add-peer script.

## Generate client config files

Generate a client config from stack/config data:

```bash
npm run wg:gen-client-config -- alice --stack dev --server-public-key "<SERVER_PUBLIC_KEY>"
```

This writes `wireguard-client-configs/alice.conf`. If `wireguard-client-keys/alice.key` is absent (and you did not pass `--private-key`), the file contains **`PrivateKey = <CLIENT_PRIVATE_KEY>`** for you to replace manually.

Use explicit private key file:

```bash
npm run wg:gen-client-config -- alice --stack dev --private-key-file ./alice.key --server-public-key-file ./server.pub
```

Optional overrides:

- `--endpoint <host:port>`
- `--allowed-ips <cidr[,cidr]>`
- `--dns <ip[,ip]>`
- `--output <path>`

## Re-print paste snippet later

If you forgot the snippet shown during `wg:add-peer`, print it again:

```bash
npm run wg:show-snippet -- alice --stack dev
```

Optional overrides:

```bash
npm run wg:show-snippet -- alice --stack dev --endpoint 1.2.3.4:51820 --allowed-ips 192.168.1.0/24
```

## Client configuration (Windows / macOS / Linux)

Use the WireGuard app on all platforms and import a tunnel with:

```ini
[Interface]
PrivateKey = <client private key>
Address = <assigned ip>/32

[Peer]
PublicKey = <server public key>
Endpoint = <wireguardEndpoint>
AllowedIPs = 192.168.1.0/24
PersistentKeepalive = 25
```

Where:

- `<assigned ip>` is the IP assigned by `wg:add-peer`
- `<server public key>` is from the ECS server:
  - `sudo cat /etc/wireguard/publickey`

## Network range config

### VPC and subnet (required, existing resources only)

This stack **does not** create a VPC or subnet. Set the OTC **subnet ID** (the **full UUID** from **VPC → Subnets → Subnet ID** in the OTC console—not a short display name) and the **region** that matches your project and credentials (default `eu-de`).

```bash
pulumi config set pulumi-otc-wireguard:region eu-de --stack dev
pulumi config set pulumi-otc-wireguard:existingSubnetId "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" --stack dev
```

If you see **no matching subnet found**, the subnet UUID is wrong for the account/region, or **`region`** does not match where the subnet lives. Fix the ID and/or set `pulumi-otc-wireguard:region` to the correct OTC region (e.g. `eu-de`, `eu-nl`).

Optional: set `pulumi-otc-wireguard:existingVpcId` to the same VPC as that subnet; if it does not match, the update fails.

Optional **`serviceSubnetId`**: another **existing** subnet UUID in the **same VPC** (for example a private app subnet). When set, the VPN gateway **only** forwards and **MASQUERADE**s traffic to that subnet’s CIDR, and stack output **`routedVpcSubnet`** (plus client snippets / `AllowedIPs`) uses **that CIDR** instead of the full VPC — split-tunnel style toward your service network only. Pulumi does **not** create this subnet; you only pass its ID.

```bash
pulumi config set pulumi-otc-wireguard:serviceSubnetId "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" --stack dev
```

Outputs: `networkVpcId`, `networkSubnetId`, **`vpcCidr`** (full VPC), **`routedVpcSubnet`** (CIDR sent through the tunnel: service subnet if `serviceSubnetId` is set, else same as `vpcCidr`), **`wireguardServiceSubnetId`** (`not-configured` or the configured UUID).

### Reaching other VPC resources

Traffic from VPN clients is **SNAT’d** on the WireGuard ECS. Attach **`wireguardVpnTrustedIngressSecurityGroupId`** to service NICs (see [Security groups](#security-groups)) instead of hand-maintaining the gateway `/32`. The VPN ECS itself still uses the **public** + **gateway internal** groups.

### WireGuard tunnel addressing

- If **`wireguardClientSubnet` is omitted**, the stack uses the **OTC subnet CIDR** from the API (same subnet as `existingSubnetId`). It must be **IPv4 /24** (required by the peer scripts).
- If **`wireguardServerAddress` is omitted** and the client subnet comes from OTC, the server tunnel IP defaults to **`x.x.x.2/24`**, or **`x.x.x.3/24`** if the subnet gateway is `.2` (avoids colliding with the usual `.1` gateway).
- Set `wireguardClientSubnet` and/or `wireguardServerAddress` in config to override either value.

Stack outputs `wireguardClientSubnet` and `wireguardServerAddress` reflect the values used. The `wg:*` scripts read config first, then fall back to those outputs after `pulumi up`.

### Config namespace and resource names

Pulumi config keys are prefixed with the **project name** (`name` in `Pulumi.yaml`, same as the `name` field in `package.json`). Rename the project there if you need a different prefix.

Optional **`resourceNamePrefix`** (default `wireguard`) sets OTC display names for security groups, ECS, bandwidth, and EIP (for example `wireguard-wg-public-sg`, `wireguard-vpn`).

Optional **`eipBandwidthMbps`** (default `50`) is the OTC **bandwidth** cap for the Elastic IP in Mbit/s (traffic billing). It is **not** the same as `publicip.type` `5_bgp`, which selects the IP line product.

### All range keys

WireGuard and related settings:

- `pulumi-otc-wireguard:region` (optional; default `eu-de`)
- `pulumi-otc-wireguard:existingSubnetId` (required; full subnet UUID)
- `pulumi-otc-wireguard:serviceSubnetId` (optional; full subnet UUID in the **same VPC** — VPN routes/`routedVpcSubnet` target this CIDR only)
- `pulumi-otc-wireguard:existingVpcId` (optional validation)
- `pulumi-otc-wireguard:resourceNamePrefix` (optional; default `wireguard`)
- `pulumi-otc-wireguard:eipBandwidthMbps` (optional; default `50`; EIP bandwidth in Mbit/s)
- `pulumi-otc-wireguard:wireguardClientSubnet` (optional; default = OTC subnet CIDR)
- `pulumi-otc-wireguard:wireguardServerAddress` (optional; default `x.x.x.1/24` in the configured client subnet, or derived from OTC when client subnet is omitted)
- `pulumi-otc-wireguard:wireguardPoolStart`
- `pulumi-otc-wireguard:wireguardPoolEnd`

Agency / OBS (private peer pull):

- `pulumi-otc-wireguard:wireguardAgencyName` (optional; ECS metadata → agency credentials)
- `pulumi-otc-wireguard:wireguardAgencyId` (optional; IAM **user group** UUID — OTC often labels this **User ID** in the UI; only needed when **`wireguardManageAgencyAuthorization: true`**)
- `pulumi-otc-wireguard:wireguardIamRoleAssignmentProjectId` (required for automatic role assignment unless **`OS_PROJECT_ID`** is set: Keystone **project UUID** for `IdentityRoleAssignmentV3`; omit when using manual IAM only)
- `pulumi-otc-wireguard:wireguardManageAgencyAuthorization` (optional; default **`false`** — manual policy/role on the user group; set **`true`** with `wireguardAgencyId` + project id to let Pulumi call `IdentityRoleAssignmentV3`)

Example (manual tunnel range):

```bash
pulumi config set pulumi-otc-wireguard:wireguardClientSubnet 10.77.0.0/24 --stack dev
pulumi config set pulumi-otc-wireguard:wireguardServerAddress 10.77.0.1/24 --stack dev
pulumi config set pulumi-otc-wireguard:wireguardPoolStart 10 --stack dev
pulumi config set pulumi-otc-wireguard:wireguardPoolEnd 200 --stack dev
```
