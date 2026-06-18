#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { assertPeerName, getExistingPeers, getStackOutput } from "./lib/wg-common.mjs";
const DEFAULT_KEYS_DIR = "wireguard-client-keys";
const DEFAULT_OUTPUT_DIR = "wireguard-client-configs";
/** Same token as add-wireguard-peer snippet — user pastes real key from their WireGuard client. */
const PRIVATE_KEY_PLACEHOLDER = "<CLIENT_PRIVATE_KEY>";

function parseArgs(argv) {
    const args = [...argv];
    const options = {
        peerName: "",
        stack: "",
        keysDir: DEFAULT_KEYS_DIR,
        output: "",
        privateKey: "",
        privateKeyFile: "",
        serverPublicKey: "",
        serverPublicKeyFile: "",
        endpoint: "",
        allowedIps: "",
        dns: "",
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
        if (current === "--output") {
            options.output = args.shift() ?? "";
            continue;
        }
        if (current === "--private-key") {
            options.privateKey = args.shift() ?? "";
            continue;
        }
        if (current === "--private-key-file") {
            options.privateKeyFile = args.shift() ?? "";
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

function assertOptions(options) {
    assertPeerName(
        options.peerName,
        "Usage: node scripts/generate-wireguard-client-config.mjs <peer-name> [--stack <stack>] [--private-key <key>|--private-key-file <path>] [--server-public-key <key>|--server-public-key-file <path>] [--endpoint <host:port>] [--allowed-ips <cidr[,cidr]>] [--dns <ip[,ip]>] [--output <path>]\n" +
            "If no client private key is given and wireguard-client-keys/<peer-name>.key is missing, PrivateKey is written as <CLIENT_PRIVATE_KEY>.",
    );

    if (options.privateKey && options.privateKeyFile) {
        throw new Error("Use either --private-key or --private-key-file, not both.");
    }

    if (options.serverPublicKey && options.serverPublicKeyFile) {
        throw new Error("Use either --server-public-key or --server-public-key-file, not both.");
    }
}

function readFileTrimmed(filePath, description) {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) {
        throw new Error(`${description} file not found: ${resolved}`);
    }
    return fs.readFileSync(resolved, "utf8").trim();
}

function main() {
    const options = parseArgs(process.argv.slice(2));
    assertOptions(options);

    const peers = getExistingPeers(options.stack);
    const peer = peers[options.peerName];
    if (!peer || typeof peer !== "object") {
        const hint =
            Object.keys(peers).length === 0
                ? " No peers returned — run this command from the repo root, check `pulumi stack select <stack>`, and verify `pulumi config get pulumi-otc-wireguard:wireguardPeers --stack <stack>` (or `npm run wg:list-peers -- --stack <stack>`)."
                : ` Known peers: ${Object.keys(peers).join(", ")}.`;
        throw new Error(`Peer '${options.peerName}' not found in Pulumi config.${hint}`);
    }

    const peerIp = String(peer.ip ?? "").trim();
    if (!peerIp) {
        throw new Error(`Peer '${options.peerName}' has no configured IP.`);
    }

    let privateKey = options.privateKey.trim();
    if (options.privateKeyFile) {
        privateKey = readFileTrimmed(options.privateKeyFile, "Private key");
    }
    if (!privateKey) {
        const defaultPrivatePath = path.join(options.keysDir, `${options.peerName}.key`);
        if (fs.existsSync(defaultPrivatePath)) {
            privateKey = readFileTrimmed(defaultPrivatePath, "Private key");
        }
    }
    let usedPrivateKeyPlaceholder = false;
    if (!privateKey) {
        privateKey = PRIVATE_KEY_PLACEHOLDER;
        usedPrivateKeyPlaceholder = true;
    }

    let serverPublicKey = options.serverPublicKey.trim();
    if (options.serverPublicKeyFile) {
        serverPublicKey = readFileTrimmed(options.serverPublicKeyFile, "Server public key");
    }
    if (!serverPublicKey) {
        throw new Error("No server public key provided. Use --server-public-key or --server-public-key-file.");
    }

    const endpoint = options.endpoint || getStackOutput("wireguardEndpoint", options.stack);
    if (!endpoint) {
        throw new Error("No endpoint available. Run 'pulumi up' so 'wireguardEndpoint' exists, or pass --endpoint <host:port>.");
    }

    const allowedIps = options.allowedIps || getStackOutput("routedVpcSubnet", options.stack);
    if (!allowedIps) {
        throw new Error("No allowed IPs available. Run 'pulumi up' so 'routedVpcSubnet' exists, or pass --allowed-ips <cidr[,cidr]>.");
    }
    const dnsLine = options.dns ? `DNS = ${options.dns}\n` : "";

    const config = `[Interface]
PrivateKey = ${privateKey}
Address = ${peerIp}/32
${dnsLine}[Peer]
PublicKey = ${serverPublicKey}
Endpoint = ${endpoint}
AllowedIPs = ${allowedIps}
PersistentKeepalive = 25
`;

    const outputPath = options.output || path.join(DEFAULT_OUTPUT_DIR, `${options.peerName}.conf`);
    const resolvedOutput = path.resolve(outputPath);
    fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });
    fs.writeFileSync(resolvedOutput, config, { mode: 0o600 });

    console.log(`Client config written: ${resolvedOutput}`);
    console.log(`Peer: ${options.peerName}`);
    console.log(`Address: ${peerIp}/32`);
    console.log(`Endpoint: ${endpoint}`);
    if (usedPrivateKeyPlaceholder) {
        const defaultPrivatePath = path.join(options.keysDir, `${options.peerName}.key`);
        console.log(
            `PrivateKey is placeholder ${PRIVATE_KEY_PLACEHOLDER} — paste your client private key, or add ${path.resolve(defaultPrivatePath)} and re-run (or --private-key / --private-key-file).`,
        );
    }
}

try {
    main();
} catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
}
