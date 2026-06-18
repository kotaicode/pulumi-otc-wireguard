import { spawnSync } from "node:child_process";
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { name: pulumiProjectName } = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));

/** Pulumi must run with cwd = repo root so `pulumi config` resolves the stack and namespaced keys. */
const pulumiSpawnOpts = { encoding: "utf8", cwd: repoRoot, env: process.env };

/** @param {string} key Config key without project prefix */
export const configKey = (key) => `${pulumiProjectName}:${key}`;

export const PROJECT_CONFIG_KEY = configKey("wireguardPeers");
export const CLIENT_SUBNET_CONFIG_KEY = configKey("wireguardClientSubnet");
export const SERVER_ADDRESS_CONFIG_KEY = configKey("wireguardServerAddress");
export const POOL_START_CONFIG_KEY = configKey("wireguardPoolStart");
export const POOL_END_CONFIG_KEY = configKey("wireguardPoolEnd");
export const DEFAULT_CLIENT_SUBNET = "10.66.0.0/24";
export const DEFAULT_SERVER_ADDRESS = "10.66.0.1/24";
export const DEFAULT_POOL_START = 2;
export const DEFAULT_POOL_END = 254;
export const DEFAULT_KEYS_DIR = "wireguard-client-keys";

export function runPulumi(args, allowFailure = false) {
    const result = spawnSync("pulumi", args, pulumiSpawnOpts);
    if (result.status !== 0 && !allowFailure) {
        throw new Error(`pulumi ${args.join(" ")} failed:\n${result.stderr || result.stdout}`);
    }
    return result;
}

export function assertPeerName(peerName, usage) {
    if (!peerName) {
        throw new Error(usage);
    }
    if (!/^[a-zA-Z0-9._-]+$/.test(peerName)) {
        throw new Error("Peer name may only contain letters, numbers, dot, dash and underscore.");
    }
}

/**
 * @param {unknown} parsed
 * @returns {Record<string, unknown> | null}
 */
function unwrapPeersConfigJson(parsed) {
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return null;
    }
    /** @type {unknown} */
    let inner = parsed;
    // Wrapped: { "value": { ... } } or { "value": "<json string>" }
    if ("value" in /** @type {Record<string, unknown>} */ (parsed)) {
        inner = /** @type {Record<string, unknown>} */ (parsed).value;
    }
    if (typeof inner === "string") {
        try {
            inner = JSON.parse(inner);
        } catch {
            return null;
        }
    }
    if (typeof inner !== "object" || inner === null || Array.isArray(inner)) {
        return null;
    }
    return /** @type {Record<string, unknown>} */ (inner);
}

function getExistingPeersForKey(configKey, stack) {
    const args = ["config", "get", "--json", configKey];
    if (stack) {
        args.push("--stack", stack);
    }

    const result = runPulumi(args, true);
    if (result.status !== 0) {
        return {};
    }

    const raw = result.stdout.trim();
    if (!raw) {
        return {};
    }

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return {};
    }

    const unwrapped = unwrapPeersConfigJson(parsed);
    return unwrapped && typeof unwrapped === "object" ? /** @type {Record<string, unknown>} */ (unwrapped) : {};
}

export function getExistingPeers(stack) {
    const full = getExistingPeersForKey(PROJECT_CONFIG_KEY, stack);
    if (Object.keys(full).length > 0) {
        return full;
    }
    // Short key resolves the same map when cwd is the project (some CLI versions differ).
    return getExistingPeersForKey("wireguardPeers", stack);
}

export function getConfigValue(key, stack) {
    const args = ["config", "get", key];
    if (stack) {
        args.push("--stack", stack);
    }

    const result = runPulumi(args, true);
    if (result.status !== 0) {
        return undefined;
    }

    const raw = result.stdout.trim();
    return raw.length > 0 ? raw : undefined;
}

export function getStackOutput(name, stack) {
    const args = ["stack", "output", name];
    if (stack) {
        args.push("--stack", stack);
    }

    const result = runPulumi(args, true);
    if (result.status !== 0) {
        return "";
    }

    return result.stdout.trim();
}

/** @param {string} url */
export async function fetchText(url) {
    const res = await fetch(url, { redirect: "follow" });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status} when fetching ${url}`);
    }
    return (await res.text()).trim();
}

/**
 * @param {{ privateKey: string, peerIp: string, serverPublicKey: string, endpoint: string, allowedIps: string, dns?: string }} opts
 */
export function buildWireGuardClientConfig({ privateKey, peerIp, serverPublicKey, endpoint, allowedIps, dns }) {
    const dnsLine = dns ? `DNS = ${dns}\n` : "";
    return `[Interface]
PrivateKey = ${privateKey}
Address = ${peerIp}/32
${dnsLine}[Peer]
PublicKey = ${serverPublicKey}
Endpoint = ${endpoint}
AllowedIPs = ${allowedIps}
PersistentKeepalive = 25
`;
}

export function parseIpv4(ip) {
    const parts = ip.split(".");
    if (parts.length !== 4) {
        return undefined;
    }

    const numbers = parts.map((part) => Number(part));
    if (numbers.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) {
        return undefined;
    }

    return numbers;
}

export function getPoolSettings(stack, getConfigValueFn = getConfigValue) {
    const clientSubnetFromConfig = getConfigValueFn(CLIENT_SUBNET_CONFIG_KEY, stack);
    const clientSubnetFromOutput = getStackOutput("wireguardClientSubnet", stack);
    const clientSubnet =
        clientSubnetFromConfig ?? (clientSubnetFromOutput || undefined) ?? DEFAULT_CLIENT_SUBNET;

    const serverFromConfig = getConfigValueFn(SERVER_ADDRESS_CONFIG_KEY, stack);
    const serverFromOutput = getStackOutput("wireguardServerAddress", stack);
    const serverAddress =
        serverFromConfig ?? (serverFromOutput || undefined) ?? DEFAULT_SERVER_ADDRESS;
    const poolStartRaw = getConfigValueFn(POOL_START_CONFIG_KEY, stack);
    const poolEndRaw = getConfigValueFn(POOL_END_CONFIG_KEY, stack);

    const poolStart = poolStartRaw ? Number(poolStartRaw) : DEFAULT_POOL_START;
    const poolEnd = poolEndRaw ? Number(poolEndRaw) : DEFAULT_POOL_END;
    if (!Number.isInteger(poolStart) || !Number.isInteger(poolEnd) || poolStart < 1 || poolEnd > 254 || poolStart > poolEnd) {
        throw new Error(`Invalid pool range ${poolStart}-${poolEnd}.`);
    }

    const [subnetIp, prefix] = clientSubnet.split("/");
    if (prefix !== "24") {
        throw new Error(`Only /24 wireguardClientSubnet is supported by this script (got ${clientSubnet}).`);
    }

    const subnetParts = parseIpv4(subnetIp);
    if (!subnetParts) {
        throw new Error(`Invalid wireguardClientSubnet: ${clientSubnet}`);
    }
    const poolPrefix = `${subnetParts[0]}.${subnetParts[1]}.${subnetParts[2]}.`;

    const serverIp = serverAddress.split("/")[0];
    if (!serverIp.startsWith(poolPrefix)) {
        throw new Error(`wireguardServerAddress (${serverAddress}) is outside wireguardClientSubnet (${clientSubnet}).`);
    }

    return {
        poolPrefix,
        poolStart,
        poolEnd,
        serverIp,
        subnet: clientSubnet,
    };
}
