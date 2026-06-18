export function validatePublicKey(publicKey) {
    if (!publicKey) {
        throw new Error("Public key is empty.");
    }

    if (!/^[A-Za-z0-9+/=]+$/.test(publicKey)) {
        throw new Error("Public key contains invalid characters.");
    }
}

export function allocateIp(peers, poolSettings) {
    const used = new Set(
        Object.values(peers)
            .map((peer) => (typeof peer === "object" && peer !== null ? peer.ip : ""))
            .filter((value) => typeof value === "string" && value.startsWith(poolSettings.poolPrefix)),
    );
    used.add(poolSettings.serverIp);

    for (let host = poolSettings.poolStart; host <= poolSettings.poolEnd; host += 1) {
        const candidate = `${poolSettings.poolPrefix}${host}`;
        if (!used.has(candidate)) {
            return candidate;
        }
    }

    throw new Error(`No free IP left in pool ${poolSettings.poolPrefix}${poolSettings.poolStart}-${poolSettings.poolPrefix}${poolSettings.poolEnd}.`);
}

export function validateAssignedIp(ip, poolSettings) {
    if (!ip.startsWith(poolSettings.poolPrefix)) {
        throw new Error(`IP ${ip} is outside pool subnet ${poolSettings.subnet}.`);
    }

    const lastOctet = Number(ip.split(".")[3]);
    if (!Number.isInteger(lastOctet) || lastOctet < poolSettings.poolStart || lastOctet > poolSettings.poolEnd) {
        throw new Error(`IP ${ip} is outside configured pool range ${poolSettings.poolStart}-${poolSettings.poolEnd}.`);
    }

    if (ip === poolSettings.serverIp) {
        throw new Error(`IP ${ip} is reserved for the server address.`);
    }
}
