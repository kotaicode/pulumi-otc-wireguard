#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { DEFAULT_KEYS_DIR, PROJECT_CONFIG_KEY, assertPeerName, getExistingPeers, runPulumi } from "./lib/wg-common.mjs";

function parseArgs(argv) {
    const args = [...argv];
    const options = {
        peerName: "",
        stack: "",
        keysDir: DEFAULT_KEYS_DIR,
        deleteKeys: false,
    };

    while (args.length > 0) {
        const current = args.shift();
        if (!current) {
            continue;
        }

        if (current === "--stack") {
            options.stack = args.shift() ?? "";
            continue;
        }

        if (current === "--keys-dir") {
            options.keysDir = args.shift() ?? DEFAULT_KEYS_DIR;
            continue;
        }

        if (current === "--delete-keys") {
            options.deleteKeys = true;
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

function setPeers(peers, stack) {
    const args = ["config", "set", "--json", PROJECT_CONFIG_KEY, JSON.stringify(peers)];
    if (stack) {
        args.push("--stack", stack);
    }
    runPulumi(args);
}

function deleteKeyFiles(keysDir, peerName) {
    const privateKeyPath = path.join(keysDir, `${peerName}.key`);
    const publicKeyPath = path.join(keysDir, `${peerName}.pub`);

    if (fs.existsSync(privateKeyPath)) {
        fs.unlinkSync(privateKeyPath);
    }

    if (fs.existsSync(publicKeyPath)) {
        fs.unlinkSync(publicKeyPath);
    }
}

function main() {
    const options = parseArgs(process.argv.slice(2));
    assertPeerName(options.peerName, "Usage: node scripts/remove-wireguard-peer.mjs <peer-name> [--stack <stack>] [--delete-keys] [--keys-dir <dir>]");

    const peers = getExistingPeers(options.stack);
    if (!Object.prototype.hasOwnProperty.call(peers, options.peerName)) {
        throw new Error(`Peer '${options.peerName}' not found in Pulumi config.`);
    }

    delete peers[options.peerName];
    setPeers(peers, options.stack);

    if (options.deleteKeys) {
        deleteKeyFiles(options.keysDir, options.peerName);
    }

    console.log(`Peer '${options.peerName}' removed from Pulumi config.`);
    if (options.deleteKeys) {
        console.log("Local key files removed (if present).");
    }
    console.log("Next step: run 'pulumi up' to apply removal on the server.");
}

try {
    main();
} catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
}
