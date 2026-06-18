import test from "node:test";
import assert from "node:assert/strict";
import { allocateIp, validateAssignedIp, validatePublicKey } from "../scripts/lib/wg-peer-utils.mjs";

const poolSettings = {
    poolPrefix: "10.66.0.",
    poolStart: 2,
    poolEnd: 5,
    serverIp: "10.66.0.1",
    subnet: "10.66.0.0/24",
};

test("validatePublicKey accepts base64-like keys", () => {
    assert.doesNotThrow(() => validatePublicKey("AbCdEf0123+/=="));
});

test("validatePublicKey rejects invalid chars", () => {
    assert.throws(() => validatePublicKey("bad key"));
});

test("allocateIp returns first free IP in pool", () => {
    const peers = {
        alice: { ip: "10.66.0.2" },
        bob: { ip: "10.66.0.4" },
    };
    assert.equal(allocateIp(peers, poolSettings), "10.66.0.3");
});

test("validateAssignedIp enforces subnet/range/server reservation", () => {
    assert.doesNotThrow(() => validateAssignedIp("10.66.0.3", poolSettings));
    assert.throws(() => validateAssignedIp("10.66.1.3", poolSettings));
    assert.throws(() => validateAssignedIp("10.66.0.1", poolSettings));
    assert.throws(() => validateAssignedIp("10.66.0.99", poolSettings));
});
