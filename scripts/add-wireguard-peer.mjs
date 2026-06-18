#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
    DEFAULT_KEYS_DIR,
    PROJECT_CONFIG_KEY,
    assertPeerName,
    getExistingPeers,
    getPoolSettings,
    getStackOutput,
    runPulumi,
} from "./lib/wg-common.mjs";
import { allocateIp, validateAssignedIp, validatePublicKey } from "./lib/wg-peer-utils.mjs";

function parseArgs(argv) {
    const args = [...argv];
    const result = {
        peerName: "",
        stack: "",
        keysDir: DEFAULT_KEYS_DIR,
        publicKey: "",
        publicKeyFile: "",
        ip: "",
    };

    while (args.length > 0) {
        const current = args.shift();
        if (!current) {
            continue;
        }

        if (current === "--stack") {
            result.stack = args.shift() ?? "";
            continue;
        }

        if (current === "--keys-dir") {
            result.keysDir = args.shift() ?? DEFAULT_KEYS_DIR;
            continue;
        }

        if (current === "--public-key") {
            result.publicKey = args.shift() ?? "";
            continue;
        }

        if (current === "--public-key-file") {
            result.publicKeyFile = args.shift() ?? "";
            continue;
        }

        if (current === "--ip") {
            result.ip = args.shift() ?? "";
            continue;
        }

        if (!result.peerName) {
            result.peerName = current;
            continue;
        }

        throw new Error(`Unknown argument: ${current}`);
    }

    return result;
}

function ensureWgInstalled() {
    try {
        execFileSync("wg", ["--version"], { stdio: "ignore" });
    } catch {
        throw new Error("wg command not found. Install wireguard-tools first.");
    }
}

function generateKeyPair() {
    const privateKey = execFileSync("wg", ["genkey"], { encoding: "utf8" }).trim();
    const publicKey = execFileSync("wg", ["pubkey"], {
        input: `${privateKey}\n`,
        encoding: "utf8",
    }).trim();

    return { privateKey, publicKey };
}

function writeKeys(keysDir, peerName, privateKey, publicKey) {
    fs.mkdirSync(keysDir, { recursive: true });

    const privateKeyPath = path.join(keysDir, `${peerName}.key`);
    const publicKeyPath = path.join(keysDir, `${peerName}.pub`);

    if (fs.existsSync(privateKeyPath) || fs.existsSync(publicKeyPath)) {
        throw new Error(`Key files already exist for peer '${peerName}' in ${keysDir}.`);
    }

    fs.writeFileSync(privateKeyPath, `${privateKey}\n`, { mode: 0o600 });
    fs.writeFileSync(publicKeyPath, `${publicKey}\n`, { mode: 0o644 });

    return { privateKeyPath, publicKeyPath };
}

function setPeerConfig(peerName, publicKey, ip, stack) {
    const baseArgs = ["config", "set", "--path"];
    if (stack) {
        baseArgs.push("--stack", stack);
    }

    runPulumi([...baseArgs, `${PROJECT_CONFIG_KEY}.${peerName}.publicKey`, publicKey]);
    runPulumi([...baseArgs, `${PROJECT_CONFIG_KEY}.${peerName}.ip`, ip]);
}

function loadPublicKeyFromFile(filePath) {
    const expanded = path.resolve(filePath);
    if (!fs.existsSync(expanded)) {
        throw new Error(`Public key file not found: ${expanded}`);
    }

    return fs.readFileSync(expanded, "utf8").trim();
}

function main() {
    const { peerName, stack, keysDir, publicKey, publicKeyFile, ip } = parseArgs(process.argv.slice(2));
    assertPeerName(peerName, "Usage: node scripts/add-wireguard-peer.mjs <peer-name> [--stack <stack>] [--keys-dir <dir>] [--public-key <key> | --public-key-file <path>] [--ip <ip>]");

    if (publicKey && publicKeyFile) {
        throw new Error("Use either --public-key or --public-key-file, not both.");
    }

    const peers = getExistingPeers(stack);
    const poolSettings = getPoolSettings(stack);
    if (Object.prototype.hasOwnProperty.call(peers, peerName)) {
        throw new Error(`Peer '${peerName}' already exists in Pulumi config.`);
    }

    const assignedIp = ip || allocateIp(peers, poolSettings);
    validateAssignedIp(assignedIp, poolSettings);

    const existingIps = new Set(
        Object.values(peers)
            .map((peer) => (typeof peer === "object" && peer !== null ? peer.ip : ""))
            .filter((value) => typeof value === "string"),
    );
    if (existingIps.has(assignedIp)) {
        throw new Error(`IP ${assignedIp} is already assigned to another peer.`);
    }

    let finalPublicKey = publicKey.trim();
    let privateKeyPath = "";
    let publicKeyPath = "";

    if (publicKeyFile) {
        finalPublicKey = loadPublicKeyFromFile(publicKeyFile);
    }

    if (!finalPublicKey) {
        ensureWgInstalled();
        const { privateKey, publicKey: generatedPublicKey } = generateKeyPair();
        const paths = writeKeys(keysDir, peerName, privateKey, generatedPublicKey);
        privateKeyPath = paths.privateKeyPath;
        publicKeyPath = paths.publicKeyPath;
        finalPublicKey = generatedPublicKey;
    }

    validatePublicKey(finalPublicKey);
    setPeerConfig(peerName, finalPublicKey, assignedIp, stack);

    const endpoint = getStackOutput("wireguardEndpoint", stack);
    const routedSubnet = getStackOutput("routedVpcSubnet", stack);
    const endpointForSnippet = endpoint || "<WIREGUARD_ENDPOINT>";
    const routedSubnetForSnippet = routedSubnet || "<ROUTED_SUBNET_CIDR>";
    const snippet = `[Interface]
PrivateKey = <CLIENT_PRIVATE_KEY>
Address = ${assignedIp}/32

[Peer]
PublicKey = <SERVER_PUBLIC_KEY>
Endpoint = ${endpointForSnippet}
AllowedIPs = ${routedSubnetForSnippet}
PersistentKeepalive = 25`;

    console.log(`Peer '${peerName}' created.`);
    console.log(`Assigned IP: ${assignedIp}/32`);
    console.log(`Pool: ${poolSettings.subnet} (${poolSettings.poolStart}-${poolSettings.poolEnd})`);
    if (privateKeyPath && publicKeyPath) {
        console.log(`Private key: ${privateKeyPath}`);
        console.log(`Public key: ${publicKeyPath}`);
    } else {
        console.log("Public key source: external input");
    }
    console.log("");
    console.log("Client snippet (paste into WireGuard tunnel editor):");
    console.log(snippet);
    console.log("");
    if (!endpoint || !routedSubnet) {
        console.log("Note: stack outputs are missing. Run 'pulumi up' and reprint with:");
        console.log(`  npm run wg:show-snippet -- ${peerName}${stack ? ` --stack ${stack}` : ""}`);
        console.log("");
    }
    console.log("Replace <CLIENT_PRIVATE_KEY> with the private key generated in your WireGuard client.");
    console.log("Get <SERVER_PUBLIC_KEY> from the server with: sudo cat /etc/wireguard/publickey");
    console.log("Next step: run 'pulumi up' to render the peer into wg0.conf.");
}

try {
    main();
} catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
}
