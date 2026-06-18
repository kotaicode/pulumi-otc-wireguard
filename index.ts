import * as pulumi from "@pulumi/pulumi";
import * as opentelekomcloud from "@pulumi/opentelekomcloud";

const wireguardPort = 51820;
const otcUbuntuMirror = "http://debmirror.eu-de.otc-service.com/ubuntu";
const wireguardPeersObjectKey = "wireguard/peers.conf";
/** OBS object for the ECS-published server WireGuard public key (public-read after upload). */
const wireguardServerPublicKeyObjectKey = "wireguard/server-public.key";

/** OTC VPC subnet IDs from the API are UUIDs (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx). */
const OTC_SUBNET_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Keystone ids are often shown in the OTC console as 32 hex chars without hyphens. */
const OTC_UUID_HEX32_PATTERN = /^[0-9a-f]{32}$/i;

/**
 * Valid IAM id for project/group paths: dashed UUID (e.g. from OpenStack `OS_PROJECT_ID`) or 32 hex chars
 * as in OTC project details — **do not** insert hyphens into 32-char hex; IAM may only resolve the compact form.
 */
function formatIamKeystoneId(raw: string): string | undefined {
    const t = raw.trim();
    if (OTC_SUBNET_ID_PATTERN.test(t)) {
        return t.toLowerCase();
    }
    if (OTC_UUID_HEX32_PATTERN.test(t)) {
        return t.toLowerCase();
    }
    return undefined;
}

type WireguardPeer = {
    publicKey: string;
    ip: string;
};

/** When client subnet comes from OTC only: pick a /24 tunnel IP inside that subnet, avoiding the gateway host. */
function deriveWireguardServerCidrFromOtcSubnet(subnetCidr: string, gatewayIp: string): string {
    const cidrMatch = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/.exec(subnetCidr.trim());
    if (!cidrMatch || cidrMatch[5] !== "24") {
        throw new Error(
            "OTC subnet must be IPv4 /24 when wireguardClientSubnet is unset (or set wireguardClientSubnet / wireguardServerAddress in config).",
        );
    }
    const a = Number(cidrMatch[1]);
    const b = Number(cidrMatch[2]);
    const c = Number(cidrMatch[3]);
    const gwParts = gatewayIp.split(".").map(Number);
    if (gwParts.length !== 4 || gwParts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
        throw new Error(`Invalid gateway IP from OTC subnet: ${gatewayIp}`);
    }
    let host = 2;
    if (gwParts[3] === 2) {
        host = 3;
    }
    return `${a}.${b}.${c}.${host}/24`;
}

/** Default tunnel server IP when client subnet is set in config but server is not (/24 only). */
function defaultWireguardServerInClientSubnet(clientCidr: string): string {
    const m = /^(\d+)\.(\d+)\.(\d+)\.\d+\/(24)$/.exec(clientCidr.trim());
    if (!m) {
        throw new Error(
            "Set wireguardServerAddress when wireguardClientSubnet is not IPv4 /24, or omit wireguardClientSubnet to use OTC subnet.",
        );
    }
    return `${m[1]}.${m[2]}.${m[3]}.1/24`;
}

const config = new pulumi.Config();
const projectName = pulumi.getProject();
/** OTC region (must match the region where the subnet and credentials live), e.g. eu-de, eu-nl. */
const region = config.get("region") ?? "eu-de";
/** Prefix for OTC resource display names (security groups, ECS, EIP, bandwidth). */
const resourceNamePrefix = config.get("resourceNamePrefix") ?? "wireguard";
/** EIP bandwidth limit in Mbit/s (`chargeMode: traffic`). Not related to `publicip.type` `5_bgp`. */
const eipBandwidthMbps = config.getNumber("eipBandwidthMbps") ?? 50;
/** OTC subnet ID; VPC CIDR, network ID, and AZ are read from the API (`getVpcSubnetV1` / `getVpcV1`). */
const existingSubnetId = config.require("existingSubnetId").trim();
/** Optional: must equal the VPC of `existingSubnetId` (fails the update if it does not). */
const existingVpcId = config.get("existingVpcId");

if (!OTC_SUBNET_ID_PATTERN.test(existingSubnetId)) {
    throw new pulumi.RunError(
        `${projectName}:existingSubnetId must be the full subnet UUID from the OTC console (VPC → Subnets → Subnet ID). ` +
            `If the ID is already correct, set ${projectName}:region to your OTC region (e.g. eu-de) so the lookup matches your project.`,
    );
}

const wireguardPoolStart = config.getNumber("wireguardPoolStart") ?? 2;
const wireguardPoolEnd = config.getNumber("wireguardPoolEnd") ?? 254;

function parseWireguardPeers(cfg: pulumi.Config): Record<string, WireguardPeer> {
    let parsed: unknown;
    try {
        parsed = cfg.getObject<unknown>("wireguardPeers");
    } catch {
        parsed = undefined;
    }
    if (parsed === undefined) {
        const raw = cfg.get("wireguardPeers");
        if (raw === undefined || raw.trim() === "") {
            return {};
        }
        try {
            parsed = JSON.parse(raw);
        } catch {
            return {};
        }
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return {};
    }
    const out: Record<string, WireguardPeer> = {};
    for (const [name, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (v && typeof v === "object" && !Array.isArray(v)) {
            const p = v as Record<string, unknown>;
            const publicKey = p.publicKey;
            const ip = p.ip;
            if (typeof publicKey === "string" && typeof ip === "string" && publicKey.trim() !== "" && ip.trim() !== "") {
                out[name] = { publicKey: publicKey.trim(), ip: ip.trim() };
            }
        }
    }
    return out;
}

const wireguardPeers = parseWireguardPeers(config);
const wireguardConfigBucketName =
    config.get("wireguardConfigBucketName") ?? `${pulumi.getProject()}-${pulumi.getStack()}-wireguard-peers`;
const wireguardAgencyNameConfig = config.get("wireguardAgencyName");
const wireguardAgencyIdConfig = config.get("wireguardAgencyId");
/** OTC project ID for `IdentityRoleAssignmentV3.project_id` (required when Pulumi assigns the OBS role; AK/SK auth cannot use token introspection). */
const wireguardIamRoleAssignmentProjectIdConfig =
    config.get("wireguardIamRoleAssignmentProjectId")?.trim() || process.env.OS_PROJECT_ID?.trim();
/** If unset: **false** — you attach IAM manually using stack output `wireguardAgencyManualPolicyDocument` (or role `wireguard_obs_sync`). Set `true` to let Pulumi call `IdentityRoleAssignmentV3` (needs `wireguardAgencyId` + `wireguardIamRoleAssignmentProjectId`). */
const wireguardManageAgencyAuthorizationExplicit = config.getBoolean("wireguardManageAgencyAuthorization");
const wireguardManageAgencyAuthorization =
    wireguardManageAgencyAuthorizationExplicit !== undefined
        ? wireguardManageAgencyAuthorizationExplicit
        : false;
const useAgencyPull = Boolean(wireguardAgencyNameConfig);
const wireguardPeersConfig = Object.entries(wireguardPeers)
    .map(([name, peer]) => `[Peer]
# ${name}
PublicKey = ${peer.publicKey}
AllowedIPs = ${peer.ip}/32`)
    .join("\n\n");
const wireguardPeersConfigDocument = wireguardPeersConfig.length > 0
    ? `# Managed peers from Pulumi config\n${wireguardPeersConfig}\n`
    : "# No managed peers configured yet\n";

const provider = new opentelekomcloud.Provider("provider", {
    cloud: "otc",
    region: region,
});

const subnetData = opentelekomcloud.getVpcSubnetV1Output({ id: existingSubnetId, region }, { provider });
const vpcData = opentelekomcloud.getVpcV1Output({ id: subnetData.vpcId, region }, { provider });

const effectiveVpcCidr = pulumi.all([vpcData.cidr]).apply(([c]) => {
    if (!c) {
        throw new Error("VPC lookup did not return a CIDR; check existingSubnetId and OTC permissions.");
    }
    return c;
});

/** Optional: existing OTC subnet UUID (e.g. private app subnet). When set, VPN FORWARD/NAT and client AllowedIPs use this CIDR only (same VPC as `existingSubnetId`). */
const serviceSubnetIdConfig = config.get("serviceSubnetId")?.trim();
if (serviceSubnetIdConfig && !OTC_SUBNET_ID_PATTERN.test(serviceSubnetIdConfig)) {
    throw new pulumi.RunError(
        `${projectName}:serviceSubnetId must be the full subnet UUID from the OTC console (same format as existingSubnetId).`,
    );
}

const serviceSubnetData = serviceSubnetIdConfig
    ? opentelekomcloud.getVpcSubnetV1Output({ id: serviceSubnetIdConfig, region }, { provider })
    : undefined;

/** Destinations reached through the tunnel (iptables + `routedVpcSubnet` / AllowedIPs): service subnet CIDR or full VPC. */
const vpnForwardCidr: pulumi.Output<string> = serviceSubnetData
    ? pulumi.all([serviceSubnetData.cidr, serviceSubnetData.vpcId, subnetData.vpcId]).apply(([svcCidr, svcVpcId, gatewayVpcId]) => {
        if (!svcCidr) {
            throw new Error("serviceSubnetId lookup did not return a CIDR; check ID and region.");
        }
        if (svcVpcId !== gatewayVpcId) {
            throw new Error(
                `${projectName}:serviceSubnetId must be in the same VPC as existingSubnetId (service subnet VPC ${svcVpcId}, gateway subnet VPC ${gatewayVpcId}).`,
            );
        }
        return svcCidr;
    })
    : effectiveVpcCidr;

const vpcIdForEcs = subnetData.vpcId.apply((vid) => {
    if (existingVpcId && vid !== existingVpcId) {
        throw new Error(
            `${projectName}:existingVpcId (${existingVpcId}) does not match the VPC of existingSubnetId (${vid}).`,
        );
    }
    return vid;
});

const networkIdForEcs = subnetData.networkId;
const ecsAvailabilityZoneForEcs = subnetData.availabilityZone;
const networkSubnetIdOutput = subnetData.subnetId;

const clientSubnetOverride = config.get("wireguardClientSubnet");
const serverAddressOverride = config.get("wireguardServerAddress");

/** Defaults to the OTC subnet CIDR (`subnetData.cidr`) when `wireguardClientSubnet` is not set. */
const wireguardClientSubnetCidr: pulumi.Output<string> = clientSubnetOverride
    ? pulumi.output(clientSubnetOverride)
    : subnetData.cidr;

const wireguardServerAddressCidr: pulumi.Output<string> = pulumi.all([
    wireguardClientSubnetCidr,
    subnetData.gatewayIp,
]).apply(([clientCidr, gw]) => {
    if (serverAddressOverride) {
        return serverAddressOverride;
    }
    if (!clientSubnetOverride) {
        return deriveWireguardServerCidrFromOtcSubnet(clientCidr, gw);
    }
    return defaultWireguardServerInClientSubnet(clientCidr);
});

const wireguardSecurityGroup = new opentelekomcloud.NetworkingSecgroupV2("wireguard-security-group", {
    name: `${resourceNamePrefix}-wg-public-sg`,
    description: "Allow WireGuard UDP access from the internet",
}, { provider: provider });

const wireguardInternalAccessSecurityGroup = new opentelekomcloud.NetworkingSecgroupV2("wireguard-internal-access-sg", {
    name: `${resourceNamePrefix}-wg-internal-sg`,
    description: "Full VPC + WireGuard client ingress (attach to VPN instance and optionally to other VPC resources)",
}, { provider: provider });

new opentelekomcloud.NetworkingSecgroupRuleV2("wireguard-udp-ingress", {
    securityGroupId: wireguardSecurityGroup.id,
    direction: "ingress",
    ethertype: "IPv4",
    protocol: "udp",
    portRangeMin: wireguardPort,
    portRangeMax: wireguardPort,
    remoteIpPrefix: "0.0.0.0/0",
    description: "WireGuard public endpoint",
}, { provider: provider });

// East–West and VPN: allow all TCP/UDP/ICMP from the whole VPC and from the WireGuard tunnel range.
// (NAT’d client traffic to other VMs appears with the gateway’s VPC IP; those targets should also allow this SG or the VPC CIDR.)
const internalIngressPairs: { id: string; cidr: pulumi.Input<string>; label: string }[] = [
    { id: "vpc", cidr: effectiveVpcCidr, label: "full VPC CIDR" },
    { id: "wg", cidr: wireguardClientSubnetCidr, label: "WireGuard client / tunnel subnet" },
];

for (const { id, cidr, label } of internalIngressPairs) {
    new opentelekomcloud.NetworkingSecgroupRuleV2(`wireguard-internal-tcp-all-${id}`, {
        securityGroupId: wireguardInternalAccessSecurityGroup.id,
        direction: "ingress",
        ethertype: "IPv4",
        protocol: "tcp",
        portRangeMin: 1,
        portRangeMax: 65535,
        remoteIpPrefix: cidr,
        description: `All TCP from ${label}`,
    }, { provider: provider });

    new opentelekomcloud.NetworkingSecgroupRuleV2(`wireguard-internal-udp-all-${id}`, {
        securityGroupId: wireguardInternalAccessSecurityGroup.id,
        direction: "ingress",
        ethertype: "IPv4",
        protocol: "udp",
        portRangeMin: 1,
        portRangeMax: 65535,
        remoteIpPrefix: cidr,
        description: `All UDP from ${label}`,
    }, { provider: provider });

    new opentelekomcloud.NetworkingSecgroupRuleV2(`wireguard-internal-icmp-${id}`, {
        securityGroupId: wireguardInternalAccessSecurityGroup.id,
        direction: "ingress",
        ethertype: "IPv4",
        protocol: "icmp",
        remoteIpPrefix: cidr,
        description: `ICMP from ${label}`,
    }, { provider: provider });
}

/**
 * Attach this group to **application / service NICs** (in your service subnet) that should be reachable from VPN clients.
 * Ingress: TCP+UDP ports 1–65535 and ICMP; source match is **remote security group** = the VPN ECS **internal** SG (not the WG tunnel CIDR), because after **SNAT** on the gateway, Neutron sees traffic from the gateway port that carries `wireguardInternalAccessSecurityGroup`.
 * Do **not** attach this SG to the WireGuard ECS — only to workloads users should reach through the VPN.
 */
const wireguardVpnTrustedIngressSecurityGroup = new opentelekomcloud.NetworkingSecgroupV2("wireguard-vpn-trusted-ingress-sg", {
    name: `${resourceNamePrefix}-wg-vpn-trusted-ingress`,
    description:
        "For app/service VMs: full ingress from VPN (TCP/UDP 1-65535 + ICMP) via remote SG = WireGuard gateway internal SG (SNAT). Attach to service NICs, not to VPN ECS.",
}, { provider: provider });

const wireguardGatewayRemoteGroupId = wireguardInternalAccessSecurityGroup.networkingSecgroupV2Id;

new opentelekomcloud.NetworkingSecgroupRuleV2("wireguard-vpn-trusted-tcp", {
    securityGroupId: wireguardVpnTrustedIngressSecurityGroup.id,
    direction: "ingress",
    ethertype: "IPv4",
    protocol: "tcp",
    portRangeMin: 1,
    portRangeMax: 65535,
    remoteGroupId: wireguardGatewayRemoteGroupId,
    description: "TCP from WireGuard gateway (VPN clients after NAT)",
}, { provider: provider });

new opentelekomcloud.NetworkingSecgroupRuleV2("wireguard-vpn-trusted-udp", {
    securityGroupId: wireguardVpnTrustedIngressSecurityGroup.id,
    direction: "ingress",
    ethertype: "IPv4",
    protocol: "udp",
    portRangeMin: 1,
    portRangeMax: 65535,
    remoteGroupId: wireguardGatewayRemoteGroupId,
    description: "UDP from WireGuard gateway (VPN clients after NAT)",
}, { provider: provider });

new opentelekomcloud.NetworkingSecgroupRuleV2("wireguard-vpn-trusted-icmp", {
    securityGroupId: wireguardVpnTrustedIngressSecurityGroup.id,
    direction: "ingress",
    ethertype: "IPv4",
    protocol: "icmp",
    remoteGroupId: wireguardGatewayRemoteGroupId,
    description: "ICMP from WireGuard gateway (VPN clients after NAT)",
}, { provider: provider });

let wireguardObsSyncRole: opentelekomcloud.IdentityRoleV3 | undefined;
let wireguardAgencyRoleAssignment: opentelekomcloud.IdentityRoleAssignmentV3 | undefined;

if (useAgencyPull) {
    wireguardObsSyncRole = new opentelekomcloud.IdentityRoleV3("wireguard-obs-sync-role", {
        displayName: "wireguard_obs_sync",
        displayLayer: "project",
        description: "WireGuard ECS agency: OBS access to pull peers config and publish server public key (GetObject/PutObject on scoped objects)",
        statements: [
            {
                effect: "Allow",
                actions: [
                    "obs:bucket:HeadBucket",
                    "obs:bucket:ListBucket",
                    "obs:bucket:GetBucketLocation",
                    "obs:object:GetObject",
                    "obs:object:PutObject",
                ],
                resources: [
                    pulumi.interpolate`OBS:*:*:bucket:${wireguardConfigBucketName}`,
                    pulumi.interpolate`OBS:*:*:object:${wireguardConfigBucketName}/${wireguardPeersObjectKey}`,
                    pulumi.interpolate`OBS:*:*:object:${wireguardConfigBucketName}/${wireguardServerPublicKeyObjectKey}`,
                ],
            },
            /** Upload script sets `x-amz-acl: public-read` so `wireguardServerPublicKeyUrl` works without signing — needs PutObjectAcl, not only PutObject. */
            {
                effect: "Allow",
                actions: ["obs:object:PutObjectAcl"],
                resources: [
                    pulumi.interpolate`OBS:*:*:object:${wireguardConfigBucketName}/${wireguardServerPublicKeyObjectKey}`,
                ],
            },
        ],
    }, { provider: provider });

    if (wireguardManageAgencyAuthorization) {
        if (!wireguardAgencyIdConfig?.trim()) {
            throw new Error(
                `${projectName}:wireguardAgencyId must be set to the IAM user group UUID for agency "${wireguardAgencyNameConfig}" when Pulumi manages the OBS role assignment.`,
            );
        }
        if (!wireguardIamRoleAssignmentProjectIdConfig) {
            throw new Error(
                `${projectName}:wireguardIamRoleAssignmentProjectId must be set to your OTC Keystone project UUID ` +
                    `(pulumi config set ${projectName}:wireguardIamRoleAssignmentProjectId "<uuid>" — or export OS_PROJECT_ID from OpenStack CLI). ` +
                    `Find it under IAM → Projects → ID (not OTC000… codes).`,
            );
        }
        const normalizedRoleAssignmentProjectId = formatIamKeystoneId(wireguardIamRoleAssignmentProjectIdConfig);
        const normalizedRoleAssignmentGroupId = formatIamKeystoneId(wireguardAgencyIdConfig.trim());
        if (!normalizedRoleAssignmentProjectId) {
            throw new pulumi.RunError(
                `${projectName}:wireguardIamRoleAssignmentProjectId must be a Keystone project UUID ` +
                    `(xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx or 32 hex chars without hyphens, as in IAM → Projects). ` +
                    `Strings like OTC000… are not project ids — IAM returns 404 for those.`,
            );
        }
        if (!normalizedRoleAssignmentGroupId) {
            throw new pulumi.RunError(
                `${projectName}:wireguardAgencyId must be a UUID or 32 hex chars (IAM user group id; console column User ID).`,
            );
        }

        wireguardAgencyRoleAssignment = new opentelekomcloud.IdentityRoleAssignmentV3("wireguard-agency-role-assignment", {
            projectId: normalizedRoleAssignmentProjectId,
            groupId: normalizedRoleAssignmentGroupId,
            roleId: wireguardObsSyncRole.identityRoleV3Id,
        }, {
            provider: provider,
        });
    }
}

if (
    useAgencyPull &&
    !wireguardManageAgencyAuthorization &&
    !wireguardAgencyIdConfig?.trim() &&
    wireguardManageAgencyAuthorizationExplicit !== false
) {
    pulumi.log.warn(
        `${projectName}: wireguardAgencyName is set but Pulumi will not attach the OBS role to your agency ` +
            `(set ${projectName}:wireguardAgencyId to the IAM user group UUID for that agency, then pulumi up). ` +
            `Otherwise attach custom role "wireguard_obs_sync" or use stack output wireguardAgencyManualPolicyDocument in OTC IAM — ` +
            `or peer sync fails with HTTP 403 on wireguard/peers.conf.`,
    );
}

const wireguardPeersBucket = new opentelekomcloud.ObsBucket("wireguard-peers-bucket", {
    bucket: wireguardConfigBucketName,
    acl: "private",
    forceDestroy: true,
    tags: {
        Env: "Test",
    },
}, { provider: provider });

const wireguardPeersObject = new opentelekomcloud.ObsBucketObject("wireguard-peers-object", {
    bucket: wireguardPeersBucket.bucket,
    key: wireguardPeersObjectKey,
    content: wireguardPeersConfigDocument,
    contentType: "text/plain",
    acl: useAgencyPull ? "private" : "public-read",
}, { provider: provider });

const wireguardPeersObjectUrl = pulumi.interpolate`https://${wireguardPeersBucket.bucketDomainName}/${wireguardPeersObject.key}`;

/** HTTPS URL for the server public key after the ECS uploads it at bootstrap (same bucket as peers). */
export const wireguardServerPublicKeyUrl = pulumi.interpolate`https://${wireguardPeersBucket.bucketDomainName}/${wireguardServerPublicKeyObjectKey}`;

const wireguardBootstrap = pulumi.interpolate`#!/bin/bash
set -euxo pipefail

date -Iseconds > /tmp/wg-bootstrap.started-at
exec > >(tee -a /var/log/wireguard-bootstrap.log /tmp/wireguard-bootstrap.log | logger -t wireguard-bootstrap) 2>&1

echo "wireguard bootstrap starting"
uname -a || true
cat /etc/os-release || true

install_wireguard() {
  export DEBIAN_FRONTEND=noninteractive

  if command -v apt-get >/dev/null 2>&1; then
    . /etc/os-release
    CODENAME="\${VERSION_CODENAME:-\${UBUNTU_CODENAME:-}}"
    if [ -z "\$CODENAME" ]; then
      echo "Could not detect Ubuntu codename from /etc/os-release"
      exit 1
    fi
    rm -f /etc/apt/sources.list.d/*.sources || true
    cat > /etc/apt/sources.list <<EOF
deb ${otcUbuntuMirror} $CODENAME main restricted universe multiverse
deb ${otcUbuntuMirror} $CODENAME-updates main restricted universe multiverse
deb ${otcUbuntuMirror} $CODENAME-security main restricted universe multiverse
deb ${otcUbuntuMirror} $CODENAME-backports main restricted universe multiverse
EOF
    apt-get update
    apt-get install -y wireguard-tools iptables curl python3
    return
  fi

  if command -v dnf >/dev/null 2>&1; then
    dnf install -y wireguard-tools iptables curl python3
    return
  fi

  if command -v yum >/dev/null 2>&1; then
    yum install -y epel-release || true
    yum install -y wireguard-tools iptables curl python3
    return
  fi

  echo "Unsupported OS: no apt-get/dnf/yum found"
  exit 1
}

install_wireguard

if ! command -v wg >/dev/null 2>&1; then
  echo "WireGuard tools are not installed correctly"
  exit 1
fi

sysctl -w net.ipv4.ip_forward=1
cat > /etc/sysctl.d/99-wireguard-forwarding.conf <<'SYSCTL_EOF'
net.ipv4.ip_forward=1
# Loose RP filter: clients ping the ECS primary IP (e.g. 192.168.10.x on eth) via wg0; strict mode drops it.
net.ipv4.conf.default.rp_filter=2
SYSCTL_EOF
sysctl --system

PRIMARY_IFACE="$(ip route show default | awk '/default/ {print $5; exit}')"

mkdir -p /etc/wireguard
chmod 700 /etc/wireguard

if [ ! -f /etc/wireguard/privatekey ]; then
  umask 077
  wg genkey | tee /etc/wireguard/privatekey | wg pubkey > /etc/wireguard/publickey
fi

# Publish server public key to OBS (only the public key; safe to read via HTTPS once uploaded).
# Script is re-run after each peer sync so a failed first upload can be retried.
mkdir -p /usr/local/libexec
cat > /usr/local/libexec/wireguard-obs-put-server-pubkey.py <<'PYINSTALL'
import datetime
import hashlib
import hmac
import json
import sys
import urllib.error
import urllib.parse
import urllib.request

SECURITYKEY_URL = "http://169.254.169.254/openstack/latest/securitykey"
METADATA_TOKEN_URL = "http://169.254.169.254/meta-data/latest/api/token"


def read_securitykey_creds():
    def load(req):
        with urllib.request.urlopen(req, timeout=5) as metadata_resp:
            return json.loads(metadata_resp.read().decode("utf-8"))

    plain = urllib.request.Request(SECURITYKEY_URL)
    try:
        return load(plain)
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace").strip()
        if e.code not in (400, 401, 403):
            raise SystemExit(
                "metadata securitykey HTTP %s: %s" % (e.code, err_body or e.reason),
            ) from None
    except urllib.error.URLError as e:
        raise SystemExit("metadata securitykey unreachable: %s" % (e,)) from e

    try:
        tok_req = urllib.request.Request(
            METADATA_TOKEN_URL,
            method="PUT",
            headers={"X-Metadata-Token-Ttl-Seconds": "21600"},
        )
        with urllib.request.urlopen(tok_req, timeout=5) as tr:
            session_tok = tr.read().decode("utf-8").strip()
    except Exception as e2:
        raise SystemExit(
            "metadata securitykey failed (HTTP 400/401/403); session token: %s. "
            "IAM: create agency delegated to ECS (not OBS), assign OBS via role on user group; match wireguardAgencyName."
            % (e2,),
        ) from e2

    req2 = urllib.request.Request(SECURITYKEY_URL, headers={"X-Metadata-Token": session_tok})
    try:
        return load(req2)
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace").strip()
        raise SystemExit(
            "metadata securitykey HTTP %s (with token): %s. "
            "Check IAM agency trusts ECS and agency name matches wireguardAgencyName."
            % (e.code, body or e.reason),
        ) from e


bucket, object_key, endpoint, region, pubkey_path = sys.argv[1:6]
with open(pubkey_path, "rb") as f:
    body = f.read()

creds = read_securitykey_creds()

def pick_first(obj, *keys):
    for key in keys:
        value = obj.get(key)
        if isinstance(value, str) and value:
            return value
    return ""

credential_obj = creds.get("credential")
if isinstance(credential_obj, dict):
    creds = credential_obj

access_key = pick_first(creds, "access", "ak", "accessKey", "access_key")
secret_key = pick_first(creds, "secret", "sk", "secretKey", "secret_key")
session_token = pick_first(creds, "securitytoken", "securityToken", "token", "sessionToken")
if not access_key or not secret_key:
    raise SystemExit("metadata has no OBS credentials; cannot upload server public key")

service = "s3"
method = "PUT"
host = urllib.parse.urlparse(endpoint).netloc
canonical_uri = "/" + urllib.parse.quote(f"{bucket}/{object_key}", safe="/-_.~")
canonical_querystring = ""
payload_hash = hashlib.sha256(body).hexdigest()
content_type = "text/plain"
now = datetime.datetime.utcnow()
amz_date = now.strftime("%Y%m%dT%H%M%SZ")
date_stamp = now.strftime("%Y%m%d")

header_pairs = [
    ("content-type", content_type),
    ("host", host),
    ("x-amz-acl", "public-read"),
    ("x-amz-content-sha256", payload_hash),
    ("x-amz-date", amz_date),
]
if session_token:
    header_pairs.append(("x-amz-security-token", session_token))

canonical_headers = "".join(f"{k}:{v}\\n" for k, v in header_pairs)
signed_headers = ";".join(k for k, _ in header_pairs)

request_headers = {
    "Content-Type": content_type,
    "Host": host,
    "X-Amz-Acl": "public-read",
    "X-Amz-Date": amz_date,
    "X-Amz-Content-Sha256": payload_hash,
}
if session_token:
    request_headers["X-Amz-Security-Token"] = session_token

canonical_request = (
    f"{method}\\n{canonical_uri}\\n{canonical_querystring}\\n"
    f"{canonical_headers}\\n"
    f"{signed_headers}\\n"
    f"{payload_hash}"
)
credential_scope = f"{date_stamp}/{region}/{service}/aws4_request"
string_to_sign = (
    "AWS4-HMAC-SHA256\\n"
    f"{amz_date}\\n"
    f"{credential_scope}\\n"
    f"{hashlib.sha256(canonical_request.encode('utf-8')).hexdigest()}"
)

def hmac_sha256(key: bytes, data: str) -> bytes:
    return hmac.new(key, data.encode("utf-8"), hashlib.sha256).digest()

k_date = hmac_sha256(("AWS4" + secret_key).encode("utf-8"), date_stamp)
k_region = hmac_sha256(k_date, region)
k_service = hmac_sha256(k_region, service)
k_signing = hmac_sha256(k_service, "aws4_request")
signature = hmac.new(k_signing, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()

authorization = (
    "AWS4-HMAC-SHA256 "
    f"Credential={access_key}/{credential_scope}, "
    f"SignedHeaders={signed_headers}, "
    f"Signature={signature}"
)

url = f"{endpoint}/{bucket}/{object_key}"
request_headers["Authorization"] = authorization
req = urllib.request.Request(url, data=body, method=method, headers=request_headers)
try:
    urllib.request.urlopen(req, timeout=30)
except urllib.error.HTTPError as e:
    detail = e.read().decode("utf-8", errors="replace").strip()
    raise SystemExit(
        "OBS PUT server public key failed HTTP %s: %s "
        "(if 403: ensure IAM allows obs:object:PutObjectAcl for public-read ACL on this object)"
        % (e.code, detail or e.reason),
    ) from e
PYINSTALL
chmod 700 /usr/local/libexec/wireguard-obs-put-server-pubkey.py

cat > /etc/wireguard/obs-publish.env <<EOF
WIREGUARD_OBS_BUCKET=${wireguardConfigBucketName}
WIREGUARD_OBS_PUBKEY_KEY=${wireguardServerPublicKeyObjectKey}
WIREGUARD_OBS_ENDPOINT=https://obs.${region}.otc.t-systems.com
WIREGUARD_OBS_REGION=${region}
EOF
chmod 600 /etc/wireguard/obs-publish.env

cat > /usr/local/bin/wireguard-publish-server-pubkey.sh <<'WGPKSH'
#!/bin/bash
set -euo pipefail
# shellcheck disable=SC1091
. /etc/wireguard/obs-publish.env
exec python3 /usr/local/libexec/wireguard-obs-put-server-pubkey.py \\
  "$WIREGUARD_OBS_BUCKET" \\
  "$WIREGUARD_OBS_PUBKEY_KEY" \\
  "$WIREGUARD_OBS_ENDPOINT" \\
  "$WIREGUARD_OBS_REGION" \\
  /etc/wireguard/publickey
WGPKSH
chmod 700 /usr/local/bin/wireguard-publish-server-pubkey.sh

BUCKET_NAME="${wireguardConfigBucketName}"
PUBKEY_OBS_KEY="${wireguardServerPublicKeyObjectKey}"
if /usr/local/bin/wireguard-publish-server-pubkey.sh; then
  echo "Published WireGuard server public key to OBS s3://$BUCKET_NAME/$PUBKEY_OBS_KEY"
else
  echo "Warning: could not upload server public key to OBS (needs agency/OBS credentials on the instance)."
fi

SERVER_PRIVATE_KEY="$(cat /etc/wireguard/privatekey)"
cat > /etc/wireguard/wg0.base.conf <<EOF
[Interface]
Address = ${wireguardServerAddressCidr}
ListenPort = ${wireguardPort}
PrivateKey = $SERVER_PRIVATE_KEY
PostUp = iptables -A FORWARD -i wg0 -d ${vpnForwardCidr} -j ACCEPT; iptables -A FORWARD -o wg0 -s ${vpnForwardCidr} -j ACCEPT; iptables -t nat -A POSTROUTING -s ${wireguardClientSubnetCidr} -d ${vpnForwardCidr} -o $PRIMARY_IFACE -j MASQUERADE
PostDown = iptables -D FORWARD -i wg0 -d ${vpnForwardCidr} -j ACCEPT; iptables -D FORWARD -o wg0 -s ${vpnForwardCidr} -j ACCEPT; iptables -t nat -D POSTROUTING -s ${wireguardClientSubnetCidr} -d ${vpnForwardCidr} -o $PRIMARY_IFACE -j MASQUERADE
EOF

if [ ! -f /etc/wireguard/peers.conf ]; then
  echo "# No managed peers configured yet" > /etc/wireguard/peers.conf
fi

cat > /usr/local/bin/wireguard-sync-peers.sh <<'EOF'
#!/bin/bash
set -euo pipefail

PEERS_URL="${wireguardPeersObjectUrl}"
PEERS_BUCKET="${wireguardConfigBucketName}"
PEERS_OBJECT_KEY="${wireguardPeersObjectKey}"
OBS_ENDPOINT="https://obs.${region}.otc.t-systems.com"
OBS_REGION="${region}"
PULL_MODE="${useAgencyPull ? "agency" : "public"}"
WG_DIR="/etc/wireguard"
PEERS_FILE="$WG_DIR/peers.conf"
BASE_FILE="$WG_DIR/wg0.base.conf"
LIVE_FILE="$WG_DIR/wg0.conf"

TMP_FILE="$(mktemp)"
cleanup() {
  rm -f "$TMP_FILE"
}
trap cleanup EXIT

log() {
  echo "[wireguard-sync-peers] $*"
}

replace_peers_file_if_valid() {
  if [ ! -s "$TMP_FILE" ]; then
    log "Downloaded peers file is empty; keeping existing peers file"
    return 1
  fi

  mv "$TMP_FILE" "$PEERS_FILE"
  chmod 600 "$PEERS_FILE"
  log "Updated peers file at $PEERS_FILE"
  return 0
}

log "Starting peers sync (mode=$PULL_MODE)"
log "Bucket=$PEERS_BUCKET Key=$PEERS_OBJECT_KEY URL=$PEERS_URL"
if [ "$PULL_MODE" = "agency" ]; then
  if python3 - "$PEERS_BUCKET" "$PEERS_OBJECT_KEY" "$OBS_ENDPOINT" "$OBS_REGION" "$TMP_FILE" <<'PY'
import datetime
import hashlib
import hmac
import json
import sys
import urllib.error
import urllib.parse
import urllib.request

SECURITYKEY_URL = "http://169.254.169.254/openstack/latest/securitykey"
METADATA_TOKEN_URL = "http://169.254.169.254/meta-data/latest/api/token"


def read_securitykey_creds():
    def load(req):
        with urllib.request.urlopen(req, timeout=5) as metadata_resp:
            return json.loads(metadata_resp.read().decode("utf-8"))

    plain = urllib.request.Request(SECURITYKEY_URL)
    try:
        return load(plain)
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace").strip()
        if e.code not in (400, 401, 403):
            raise SystemExit(
                "metadata securitykey HTTP %s: %s" % (e.code, err_body or e.reason),
            ) from None
    except urllib.error.URLError as e:
        raise SystemExit("metadata securitykey unreachable: %s" % (e,)) from e

    try:
        tok_req = urllib.request.Request(
            METADATA_TOKEN_URL,
            method="PUT",
            headers={"X-Metadata-Token-Ttl-Seconds": "21600"},
        )
        with urllib.request.urlopen(tok_req, timeout=5) as tr:
            session_tok = tr.read().decode("utf-8").strip()
    except Exception as e2:
        raise SystemExit(
            "metadata securitykey failed (HTTP 400/401/403); session token: %s. "
            "IAM: create agency delegated to ECS (not OBS), assign OBS via role on user group; match wireguardAgencyName."
            % (e2,),
        ) from e2

    req2 = urllib.request.Request(SECURITYKEY_URL, headers={"X-Metadata-Token": session_tok})
    try:
        return load(req2)
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace").strip()
        raise SystemExit(
            "metadata securitykey HTTP %s (with token): %s. "
            "Check IAM agency trusts ECS and agency name matches wireguardAgencyName."
            % (e.code, body or e.reason),
        ) from e


bucket, object_key, endpoint, region, out_file = sys.argv[1:6]

creds = read_securitykey_creds()

def pick_first(obj, *keys):
    for key in keys:
        value = obj.get(key)
        if isinstance(value, str) and value:
            return value
    return ""

credential_obj = creds.get("credential")
if isinstance(credential_obj, dict):
    creds = credential_obj

access_key = pick_first(creds, "access", "ak", "accessKey", "access_key")
secret_key = pick_first(creds, "secret", "sk", "secretKey", "secret_key")
session_token = pick_first(creds, "securitytoken", "securityToken", "token", "sessionToken")
if not access_key or not secret_key:
    available_keys = ",".join(sorted(str(k) for k in creds.keys()))
    raise SystemExit(f"Agency credentials from metadata are incomplete (available keys: {available_keys})")

service = "s3"
method = "GET"
host = urllib.parse.urlparse(endpoint).netloc
canonical_uri = "/" + urllib.parse.quote(f"{bucket}/{object_key}", safe="/-_.~")
canonical_querystring = ""
now = datetime.datetime.utcnow()
amz_date = now.strftime("%Y%m%dT%H%M%SZ")
date_stamp = now.strftime("%Y%m%d")
payload_hash = hashlib.sha256(b"").hexdigest()

canonical_headers = (
    f"host:{host}\\n"
    f"x-amz-content-sha256:{payload_hash}\\n"
    f"x-amz-date:{amz_date}\\n"
)
signed_headers = "host;x-amz-content-sha256;x-amz-date"
request_headers = {
    "Host": host,
    "X-Amz-Date": amz_date,
    "X-Amz-Content-Sha256": payload_hash,
}
if session_token:
    canonical_headers += f"x-amz-security-token:{session_token}\\n"
    signed_headers += ";x-amz-security-token"
    request_headers["X-Amz-Security-Token"] = session_token
canonical_request = (
    f"{method}\\n{canonical_uri}\\n{canonical_querystring}\\n"
    f"{canonical_headers}\\n{signed_headers}\\n{payload_hash}"
)
credential_scope = f"{date_stamp}/{region}/{service}/aws4_request"
string_to_sign = (
    "AWS4-HMAC-SHA256\\n"
    f"{amz_date}\\n"
    f"{credential_scope}\\n"
    f"{hashlib.sha256(canonical_request.encode('utf-8')).hexdigest()}"
)

def hmac_sha256(key: bytes, data: str) -> bytes:
    return hmac.new(key, data.encode("utf-8"), hashlib.sha256).digest()

k_date = hmac_sha256(("AWS4" + secret_key).encode("utf-8"), date_stamp)
k_region = hmac_sha256(k_date, region)
k_service = hmac_sha256(k_region, service)
k_signing = hmac_sha256(k_service, "aws4_request")
signature = hmac.new(k_signing, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()

authorization = (
    "AWS4-HMAC-SHA256 "
    f"Credential={access_key}/{credential_scope}, "
    f"SignedHeaders={signed_headers}, "
    f"Signature={signature}"
)

url = f"{endpoint}/{bucket}/{object_key}"
request = urllib.request.Request(
    url,
    method=method,
    headers={**request_headers, "Authorization": authorization},
)
with urllib.request.urlopen(request, timeout=15) as object_resp:
    content = object_resp.read()
with open(out_file, "wb") as f:
    f.write(content)
PY
  then
    replace_peers_file_if_valid || true
  else
    log "Could not fetch peers config from private OBS object; keeping existing peers"
  fi
elif curl -fsSL "$PEERS_URL" -o "$TMP_FILE"; then
  replace_peers_file_if_valid || true
else
  log "Could not fetch peers config from $PEERS_URL; keeping existing peers"
fi

cat "$BASE_FILE" "$PEERS_FILE" > "$LIVE_FILE"
chmod 600 "$LIVE_FILE"
log "Rendered live config to $LIVE_FILE"

if systemctl is-active --quiet wg-quick@wg0; then
  wg syncconf wg0 <(wg-quick strip wg0)
  log "Applied live config via wg syncconf"
else
  systemctl enable --now wg-quick@wg0
  log "Enabled and started wg-quick@wg0"
fi

if [ -x /usr/local/bin/wireguard-publish-server-pubkey.sh ]; then
  if /usr/local/bin/wireguard-publish-server-pubkey.sh; then
    log "Published WireGuard server public key to OBS"
  else
    log "Warning: could not upload server public key to OBS (credentials or network)"
  fi
fi
EOF

cat > /etc/systemd/system/wireguard-sync-peers.service <<'EOF'
[Unit]
Description=Sync WireGuard peers from OBS
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/bin/wireguard-sync-peers.sh
EOF

cat > /etc/systemd/system/wireguard-sync-peers.timer <<'EOF'
[Unit]
Description=Periodic WireGuard peers sync

[Timer]
OnBootSec=30s
OnUnitActiveSec=60s
Unit=wireguard-sync-peers.service

[Install]
WantedBy=timers.target
EOF

chmod 700 /usr/local/bin/wireguard-sync-peers.sh
systemctl daemon-reload
systemctl enable --now wireguard-sync-peers.timer
/usr/local/bin/wireguard-sync-peers.sh
touch /tmp/wg-bootstrap.finished
date -Iseconds > /tmp/wg-bootstrap.finished-at
`;

// Create an ECS instance
const ecs = new opentelekomcloud.EcsInstanceV1("ecs", {
    name: `${resourceNamePrefix}-vpn`,
    vpcId: vpcIdForEcs,
    imageId: "28ad70b0-09b5-4bf3-b968-65980a304c8d", // change to a recent image. This was grepped from the tcloud console UI for "Ubuntu Server 22.04 LTS" in the Frankfurt region at the time of writing; may not be available in all regions or accounts.
    flavor: "s2.medium.1",
    availabilityZone: ecsAvailabilityZoneForEcs,
    nics: [{
        networkId: networkIdForEcs,
    }],
    metadata: wireguardAgencyNameConfig ? { agencyName: wireguardAgencyNameConfig } : undefined,
    securityGroups: [
        wireguardSecurityGroup.networkingSecgroupV2Id,
        wireguardInternalAccessSecurityGroup.networkingSecgroupV2Id,
    ],
    userData: wireguardBootstrap,
}, {
    provider: provider,
    deleteBeforeReplace: true,
    dependsOn: wireguardAgencyRoleAssignment ? [wireguardAgencyRoleAssignment] : [],
});

// Create EIP without associating it directly to avoid recreating it on ECS changes
const wireguardEip = new opentelekomcloud.VpcEipV1("wireguard-eip", {
    bandwidth: {
        name: `${resourceNamePrefix}-wg-bw`,
        chargeMode: "traffic",
        shareType: "PER",
        size: eipBandwidthMbps,
    },
    publicip: {
        type: "5_bgp",
        name: `${resourceNamePrefix}-wg-eip`,
    },
}, {
    provider: provider,
});

// Associate EIP with ECS instance separately to avoid EIP recreation
const wireguardEipAssociation = new opentelekomcloud.ComputeFloatingipAssociateV2("wireguard-eip-association", {
    floatingIp: wireguardEip.publicip.ipAddress,
    instanceId: ecs.id,
}, {
    provider: provider,
});


/* export const vpnGatewayId = vpnGateway.id; */
export const ecsId = ecs.id;

export const wireguardEndpoint = pulumi.interpolate`${wireguardEip.publicip.ipAddress}:${wireguardPort}`;
export const wireguardClientSubnet = wireguardClientSubnetCidr;
export const wireguardServerAddress = wireguardServerAddressCidr;
export const wireguardPoolRange = `${wireguardPoolStart}-${wireguardPoolEnd}`;
/** WireGuard client AllowedIPs + wg-quick FORWARD/NAT destination (full VPC CIDR unless `serviceSubnetId` is set). */
export const routedVpcSubnet = vpnForwardCidr;
/** VPC CIDR of the gateway (always the full VPC), for SG/routing docs. */
export const vpcCidr = effectiveVpcCidr;
/** Set in config when routing VPN clients to a dedicated existing subnet; otherwise `not-configured`. */
export const wireguardServiceSubnetId = serviceSubnetIdConfig ?? "not-configured";
export const networkVpcId = vpcIdForEcs;
export const networkSubnetId = networkSubnetIdOutput;
export const wireguardConfiguredPeers = Object.keys(wireguardPeers);
export const wireguardPullMode = useAgencyPull ? "agency" : "public";
export const wireguardInternalAccessSecurityGroupName = wireguardInternalAccessSecurityGroup.name;
export const wireguardInternalAccessSecurityGroupId = wireguardInternalAccessSecurityGroup.networkingSecgroupV2Id;
/** Attach to app VMs/NICs: ingress from VPN (remote SG match = gateway internal SG). */
export const wireguardVpnTrustedIngressSecurityGroupId = wireguardVpnTrustedIngressSecurityGroup.networkingSecgroupV2Id;
export const wireguardVpnTrustedIngressSecurityGroupName = wireguardVpnTrustedIngressSecurityGroup.name;
/** Same SG the WireGuard ECS uses for “internal” access; referenced by trusted-ingress rules as `remote_group_id`. */
export const wireguardVpnGatewayRemoteGroupId = wireguardGatewayRemoteGroupId;
export const wireguardAgencyName = wireguardAgencyNameConfig ?? "not-configured";
export const wireguardAgencyId = wireguardAgencyIdConfig ?? "not-configured";
export const wireguardAgencyAuthorizationMode = useAgencyPull
    ? (wireguardManageAgencyAuthorization ? "managed-by-pulumi" : "external-or-manual")
    : "not-configured";
export const wireguardObsRoleName = wireguardObsSyncRole?.displayName ?? "not-configured";
export const wireguardPeersConfigBucket = wireguardPeersBucket.bucket;
export const wireguardPeersConfigObject = wireguardPeersObject.key;
export const wireguardPeersConfigUrl = wireguardPeersObjectUrl;
const wireguardAgencyManualPolicyJson = wireguardPeersBucket.bucket.apply((bucket) => JSON.stringify({
    Version: "1.1",
    Statement: [
        {
            Effect: "Allow",
            Action: [
                "obs:bucket:HeadBucket",
                "obs:bucket:ListBucket",
                "obs:bucket:GetBucketLocation",
            ],
            Resource: [
                `OBS:*:*:bucket:${bucket}`,
            ],
        },
        {
            Effect: "Allow",
            Action: [
                "obs:object:GetObject",
            ],
            Resource: [
                `OBS:*:*:object:${bucket}/${wireguardPeersObjectKey}`,
            ],
        },
        {
            Effect: "Allow",
            Action: [
                "obs:object:PutObject",
                "obs:object:PutObjectAcl",
            ],
            Resource: [
                `OBS:*:*:object:${bucket}/${wireguardServerPublicKeyObjectKey}`,
            ],
        },
    ],
}, null, 2));
export const wireguardAgencyManualPolicyDocument = wireguardAgencyManualPolicyJson;
export const wireguardAgencyManualPolicyCopyPaste = wireguardAgencyManualPolicyJson.apply((policy) =>
    `COPY_FROM_NEXT_LINE\n${policy}\nCOPY_UNTIL_PREVIOUS_LINE`,
);
export const wireguardAgencyManualPolicyNote =
    "Share this policy pattern with other teams: one dedicated agency per service, least-privilege GetObject on peers + PutObject on server public key object.";
export const wireguardServerPublicKeyCommand = "sudo cat /etc/wireguard/publickey";

/** Filled after deploy: Endpoint + AllowedIPs. Replace placeholders with your client key, IP, and the server public key from the ECS. */
export const wireguardClientConfigTemplate = pulumi.interpolate`[Interface]
PrivateKey = <CLIENT_PRIVATE_KEY>
Address = <CLIENT_IP>/32

[Peer]
PublicKey = <SERVER_PUBLIC_KEY>
Endpoint = ${wireguardEndpoint}
AllowedIPs = ${routedVpcSubnet}
PersistentKeepalive = 25
`;

/**
 * After deploy, use stack output wireguardServerPublicKeyUrl or sudo cat on the ECS.
 */
export const wireguardServerPublicKeyHowTo = `DE: Server-Public-Key liegt nach dem ersten Boot in OBS (Output wireguardServerPublicKeyUrl) und auf der VM unter /etc/wireguard/publickey.
  curl -fsS "$(pulumi stack output wireguardServerPublicKeyUrl)"
  Client-Config: npm run wg:gen-client-config -- <peer> --stack <stack> --server-public-key "$(curl -fsS "$(pulumi stack output wireguardServerPublicKeyUrl)")"

EN: Server public key is uploaded to OBS at bootstrap (see wireguardServerPublicKeyUrl) and exists on the VM at /etc/wireguard/publickey.
  curl -fsS "$(pulumi stack output wireguardServerPublicKeyUrl)"
  Client config: npm run wg:gen-client-config -- <peer> --stack <stack> --server-public-key "$(curl -fsS "$(pulumi stack output wireguardServerPublicKeyUrl)")"
`;

export const wireguardBootstrapLogCommand = "sudo cat /var/log/wireguard-bootstrap.log";
export const wireguardBootstrapTmpLogCommand = "sudo cat /tmp/wireguard-bootstrap.log";