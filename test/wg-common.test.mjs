import test from "node:test";
import assert from "node:assert/strict";
import {
    assertPeerName,
    CLIENT_SUBNET_CONFIG_KEY,
    getPoolSettings,
    POOL_END_CONFIG_KEY,
    POOL_START_CONFIG_KEY,
    parseIpv4,
    SERVER_ADDRESS_CONFIG_KEY,
} from "../scripts/lib/wg-common.mjs";

test("parseIpv4 parses valid IPv4", () => {
    assert.deepEqual(parseIpv4("10.66.0.1"), [10, 66, 0, 1]);
});

test("parseIpv4 returns undefined for invalid IPv4", () => {
    assert.equal(parseIpv4("300.1.1.1"), undefined);
    assert.equal(parseIpv4("10.66.1"), undefined);
});

test("assertPeerName validates format", () => {
    assert.doesNotThrow(() => assertPeerName("alice_01", "usage"));
    assert.throws(() => assertPeerName("", "usage"));
    assert.throws(() => assertPeerName("bad name", "usage"));
});

test("getPoolSettings builds prefix and range from config getter", () => {
    const fakeGet = (key) => {
        const values = {
            [CLIENT_SUBNET_CONFIG_KEY]: "10.77.0.0/24",
            [SERVER_ADDRESS_CONFIG_KEY]: "10.77.0.1/24",
            [POOL_START_CONFIG_KEY]: "10",
            [POOL_END_CONFIG_KEY]: "99",
        };
        return values[key];
    };

    const settings = getPoolSettings("dev", fakeGet);
    assert.equal(settings.poolPrefix, "10.77.0.");
    assert.equal(settings.serverIp, "10.77.0.1");
    assert.equal(settings.poolStart, 10);
    assert.equal(settings.poolEnd, 99);
});
