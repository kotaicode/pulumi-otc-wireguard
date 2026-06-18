#!/usr/bin/env node
/**
 * Build a WireGuard client config from Pulumi stack config (wireguardPeers) + stack outputs.
 * Defaults to stack "dev". Fetches the server public key from wireguardServerPublicKeyUrl unless overridden.
 *
 * Usage:
 *   npm run wg:print-client-config -- alice
 *   npm run wg:print-client-config -- alice --stack dev --output wireguard-client-configs/alice.conf
 */

import fs from "node:fs";
import path from "node:path";
import {
    assertPeerName,
    buildWireGuardClientConfig,
    fetchText,
    getExistingPeers,
    getStackOutput,
} from "./lib/wg-common.mjs";

const DEFAULT_STACK = "dev";
const DEFAULT_KEYS_DIR = "wireguard-client-keys";

function parseArgs(argv) {
    const args = [...argv];
    const options = {
        peerName: "",
        stack: DEFAULT_STACK,
        keysDir: DEFAULT_KEYS_DIR,
        output: "",
        serverPublicKey: "",
        serverPublicKeyFile: "",
        endpoint: "",
        allowedIps: "",
        dns: "",
    };

    while (args.length > 0) {
        const current = args.shift();
        if (!current) continue;

        if (current === "--stack") {
            options.stack = args.shift() ?? DEFAULT_STACK;
            continue;
        }
        if (current === "--keys-dir") {
            options.keysDir = args.shift() ?? DEFAULT_KEYS_DIR;
            continue;
        }
        if (current === "--output" || current === "-o") {
            options.output = args.shift() ?? "";
            continue;
        }
        if (current === "--server-public-key") {
            options.serverPublicKey = args.shift() ?? "";
            continue;
        }
        if (current === "--server-public-key-file") {
            options.serverPublicKeyFile = args.shift() ?? "";
            continue;
        }
        if (current === "--endpoint") {
            options.endpoint = args.shift() ?? "";
            continue;
        }
        if (current === "--allowed-ips") {
            options.allowedIps = args.shift() ?? "";
            continue;
        }
        if (current === "--dns") {
            options.dns = args.shift() ?? "";
            continue;
        }

        if (!options.peerName) {
            options.peerName = current;
            continue;
        }

        throw new Error(`Unknown argument: ${current}`);
    }

    return options;
}

function readFileTrimmed(filePath, description) {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) {
        throw new Error(`${description} file not found: ${resolved}`);
    }
    return fs.readFileSync(resolved, "utf8").trim();
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    assertPeerName(
        options.peerName,
        `Usage: node scripts/print-wireguard-client-from-stack.mjs <peer-name> [--stack ${DEFAULT_STACK}] [--output <path>] [--server-public-key <key>|--server-public-key-file <path>]`,
    );

    const peers = getExistingPeers(options.stack);
    const peer = peers[options.peerName];
    if (!peer || typeof peer !== "object") {
        throw new Error(
            `Peer '${options.peerName}' not found in Pulumi config for stack '${options.stack}'. Add with: npm run wg:add-peer -- ${options.peerName} --stack ${options.stack}`,
        );
    }

    const peerIp = String(peer.ip ?? "").trim();
    if (!peerIp) {
        throw new Error(`Peer '${options.peerName}' has no IP in config.`);
    }

    const defaultKeyPath = path.join(options.keysDir, `${options.peerName}.key`);
    let privateKey;
    if (fs.existsSync(defaultKeyPath)) {
        privateKey = readFileTrimmed(defaultKeyPath, "Client private key");
    } else {
        throw new Error(
            `No private key at ${path.resolve(defaultKeyPath)}. Run wg:add-peer for this peer or place ${options.peerName}.key there.`,
        );
    }

    let serverPublicKey = options.serverPublicKey.trim();
    if (options.serverPublicKeyFile) {
        serverPublicKey = readFileTrimmed(options.serverPublicKeyFile, "Server public key");
    }
    if (!serverPublicKey) {
        const keyUrl = getStackOutput("wireguardServerPublicKeyUrl", options.stack);
        if (!keyUrl) {
            throw new Error(
                "No server public key: set --server-public-key or ensure stack output wireguardServerPublicKeyUrl exists (after pulumi up + ECS upload).",
            );
        }
        serverPublicKey = await fetchText(keyUrl);
    }

    const endpoint = options.endpoint || getStackOutput("wireguardEndpoint", options.stack);
    if (!endpoint) {
        throw new Error("Missing wireguardEndpoint. Run pulumi up or pass --endpoint <host:port>.");
    }

    const allowedIps = options.allowedIps || getStackOutput("routedVpcSubnet", options.stack);
    if (!allowedIps) {
        throw new Error("Missing routedVpcSubnet. Run pulumi up or pass --allowed-ips <cidr>.");
    }

    const text = buildWireGuardClientConfig({
        privateKey,
        peerIp,
        serverPublicKey,
        endpoint,
        allowedIps,
        dns: options.dns,
    });

    if (options.output) {
        const resolved = path.resolve(options.output);
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        fs.writeFileSync(resolved, text, { mode: 0o600 });
        console.error(`Written: ${resolved}`);
    } else {
        process.stdout.write(`${text}\n`);
    }
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
});
