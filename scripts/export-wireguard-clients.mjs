#!/usr/bin/env node
/**
 * Write one .conf per peer from Pulumi wireguardPeers + stack outputs (same rules as wg:print-client-config).
 * Skips peers without a private key file under --keys-dir.
 *
 * Usage:
 *   npm run wg:export-client-configs -- --stack dev
 *   npm run wg:export-client-configs -- --stack dev --out-dir wireguard-client-configs --keys-dir wireguard-client-keys
 */

import fs from "node:fs";
import path from "node:path";
import {
    buildWireGuardClientConfig,
    fetchText,
    getExistingPeers,
    getStackOutput,
} from "./lib/wg-common.mjs";

const DEFAULT_STACK = "dev";
const DEFAULT_KEYS_DIR = "wireguard-client-keys";
const DEFAULT_OUT_DIR = "wireguard-client-configs";

function readFileTrimmed(filePath, description) {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) {
        throw new Error(`${description} file not found: ${resolved}`);
    }
    return fs.readFileSync(resolved, "utf8").trim();
}

function parseArgs(argv) {
    const args = [...argv];
    const options = {
        stack: DEFAULT_STACK,
        keysDir: DEFAULT_KEYS_DIR,
        outDir: DEFAULT_OUT_DIR,
        serverPublicKey: "",
        serverPublicKeyFile: "",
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
        if (current === "--out-dir" || current === "-o") {
            options.outDir = args.shift() ?? DEFAULT_OUT_DIR;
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
        if (current === "--dns") {
            options.dns = args.shift() ?? "";
            continue;
        }

        throw new Error(`Unknown argument: ${current}`);
    }

    return options;
}

async function main() {
    const options = parseArgs(process.argv.slice(2));

    const peers = getExistingPeers(options.stack);
    const names = Object.keys(peers).sort();
    if (names.length === 0) {
        console.error(`No peers in Pulumi config for stack '${options.stack}'.`);
        process.exit(1);
    }

    let serverPublicKey = options.serverPublicKey.trim();
    if (options.serverPublicKeyFile) {
        serverPublicKey = readFileTrimmed(options.serverPublicKeyFile, "Server public key");
    }
    if (!serverPublicKey) {
        const keyUrl = getStackOutput("wireguardServerPublicKeyUrl", options.stack);
        if (!keyUrl) {
            throw new Error(
                "No server public key: set --server-public-key or ensure stack output wireguardServerPublicKeyUrl exists.",
            );
        }
        serverPublicKey = await fetchText(keyUrl);
    }

    const endpoint = getStackOutput("wireguardEndpoint", options.stack);
    if (!endpoint) {
        throw new Error("Missing wireguardEndpoint. Run pulumi up first.");
    }

    const allowedIps = getStackOutput("routedVpcSubnet", options.stack);
    if (!allowedIps) {
        throw new Error("Missing routedVpcSubnet. Run pulumi up first.");
    }

    const outRoot = path.resolve(options.outDir);
    fs.mkdirSync(outRoot, { recursive: true });

    let written = 0;
    for (const name of names) {
        const peer = peers[name];
        if (!peer || typeof peer !== "object") {
            continue;
        }
        const peerIp = String(peer.ip ?? "").trim();
        if (!peerIp) {
            console.error(`Skipping '${name}': no IP in config.`);
            continue;
        }

        const keyPath = path.join(options.keysDir, `${name}.key`);
        if (!fs.existsSync(keyPath)) {
            console.error(`Skipping '${name}': no private key at ${path.resolve(keyPath)}`);
            continue;
        }

        const privateKey = readFileTrimmed(keyPath, "Client private key");
        const text = buildWireGuardClientConfig({
            privateKey,
            peerIp,
            serverPublicKey,
            endpoint,
            allowedIps,
            dns: options.dns,
        });

        const dest = path.join(outRoot, `${name}.conf`);
        fs.writeFileSync(dest, text, { mode: 0o600 });
        console.error(dest);
        written += 1;
    }

    if (written === 0) {
        throw new Error("No client configs written (missing keys or invalid peers).");
    }
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
});
