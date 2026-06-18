#!/usr/bin/env node

import { getExistingPeers } from "./lib/wg-common.mjs";

function parseArgs(argv) {
    const args = [...argv];
    const options = {
        stack: "",
        json: false,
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

        if (current === "--json") {
            options.json = true;
            continue;
        }

        throw new Error(`Unknown argument: ${current}`);
    }

    return options;
}

function renderTable(peers) {
    const entries = Object.entries(peers)
        .map(([name, peer]) => ({
            name,
            ip: typeof peer === "object" && peer !== null ? peer.ip ?? "" : "",
            publicKey: typeof peer === "object" && peer !== null ? peer.publicKey ?? "" : "",
        }))
        .sort((a, b) => a.name.localeCompare(b.name));

    if (entries.length === 0) {
        console.log("No peers configured.");
        return;
    }

    const nameWidth = Math.max("NAME".length, ...entries.map((entry) => entry.name.length));
    const ipWidth = Math.max("IP".length, ...entries.map((entry) => entry.ip.length));

    console.log(`${"NAME".padEnd(nameWidth)}  ${"IP".padEnd(ipWidth)}  PUBLIC KEY`);
    for (const entry of entries) {
        console.log(`${entry.name.padEnd(nameWidth)}  ${entry.ip.padEnd(ipWidth)}  ${entry.publicKey}`);
    }
}

function main() {
    const options = parseArgs(process.argv.slice(2));
    const peers = getExistingPeers(options.stack);

    if (options.json) {
        console.log(JSON.stringify(peers, null, 2));
        return;
    }

    renderTable(peers);
}

try {
    main();
} catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
}
