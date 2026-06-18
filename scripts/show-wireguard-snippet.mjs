#!/usr/bin/env node

import { assertPeerName, getExistingPeers, getStackOutput } from "./lib/wg-common.mjs";

function parseArgs(argv) {
    const args = [...argv];
    const options = {
        peerName: "",
        stack: "",
        endpoint: "",
        allowedIps: "",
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

        if (current === "--endpoint") {
            options.endpoint = args.shift() ?? "";
            continue;
        }

        if (current === "--allowed-ips") {
            options.allowedIps = args.shift() ?? "";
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

function main() {
    const options = parseArgs(process.argv.slice(2));
    assertPeerName(options.peerName, "Usage: node scripts/show-wireguard-snippet.mjs <peer-name> [--stack <stack>] [--endpoint <host:port>] [--allowed-ips <cidr[,cidr]>]");

    const peers = getExistingPeers(options.stack);
    const peer = peers[options.peerName];
    if (!peer || typeof peer !== "object") {
        throw new Error(`Peer '${options.peerName}' not found in Pulumi config.`);
    }

    const ip = String(peer.ip ?? "").trim();
    if (!ip) {
        throw new Error(`Peer '${options.peerName}' has no configured IP.`);
    }

    const endpoint = options.endpoint || getStackOutput("wireguardEndpoint", options.stack);
    if (!endpoint) {
        throw new Error("No endpoint available. Run 'pulumi up' so 'wireguardEndpoint' exists, or pass --endpoint <host:port>.");
    }

    const allowedIps = options.allowedIps || getStackOutput("routedVpcSubnet", options.stack);
    if (!allowedIps) {
        throw new Error("No allowed IPs available. Run 'pulumi up' so 'routedVpcSubnet' exists, or pass --allowed-ips <cidr[,cidr]>.");
    }

    console.log(`[Interface]
PrivateKey = <CLIENT_PRIVATE_KEY>
Address = ${ip}/32

[Peer]
PublicKey = <SERVER_PUBLIC_KEY>
Endpoint = ${endpoint}
AllowedIPs = ${allowedIps}
PersistentKeepalive = 25`);
}

try {
    main();
} catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
}
