// The shared btauth/1 conformance vectors from omniaura/gamma-go, the Go
// verifier Ditto's gateway runs. test/fixtures/btauth/v1/vectors.json is a
// copy of gamma-go's testdata/btauth/v1/vectors.json at the commit recorded
// in SOURCE.json; its README there explains every field. Every key in it is
// a public Substrate dev key. Nothing here touches the network.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { hexToU8a } from "@polkadot/util";
import {
  BtauthRefusal, bodyHash, buildPayload, requestTarget, signRequest, verifyRequest, verifySignature,
} from "../dist/gamma/btauth.js";
import { loadHotkey } from "../dist/gamma/hotkey.js";

const dir = new URL("./fixtures/btauth/v1/", import.meta.url);
const raw = readFileSync(new URL("vectors.json", dir));
const source = JSON.parse(readFileSync(new URL("SOURCE.json", dir), "utf8"));
const file = JSON.parse(raw.toString("utf8"));

test("the vectors are gamma-go's file, unedited: its sha256 matches SOURCE.json", () => {
  assert.equal(source.repository, "omniaura/gamma-go");
  assert.equal(source.path, "testdata/btauth/v1/vectors.json");
  assert.match(source.commit, /^[0-9a-f]{40}$/, "pin a full gamma-go commit");
  assert.equal(createHash("sha256").update(raw).digest("hex"), source.sha256,
    "vectors.json differs from the gamma-go copy SOURCE.json records: copy the file from that commit, or update commit and sha256 together");
  assert.equal(file.format, "btauth-conformance-vectors/1");
  assert.equal(file.protocol, "btauth/1");
});

const signers = new Map();
async function signerFor(name) {
  if (!signers.has(name)) {
    const k = file.keys.find((x) => x.name === name);
    assert.ok(k, `unknown key ${name}`);
    const loaded = await loadHotkey({ hotkeyUri: k.uri, crypto: k.scheme }, true);
    assert.equal(loaded.address, k.ss58, `${name} derives ${loaded.address}`);
    signers.set(name, loaded.signer);
  }
  return signers.get(name);
}

// Received headers the way Node's http server hands them to a handler with
// headersDistinct: lowercase names, a repeated header as several values.
function receivedHeaders(pairs) {
  const out = {};
  for (const [name, value] of pairs) {
    const k = name.toLowerCase();
    out[k] = k in out ? [].concat(out[k], value) : value;
  }
  return out;
}

const nowNs = BigInt(file.verifier.nowNs);
assert.equal(nowNs % 1_000_000n, 0n, "the vector clock must be whole milliseconds");

for (const v of file.vectors) {
  test(`btauth/1 vector ${v.name}`, async () => {
    const s = v.sign;
    const signer = await signerFor(s.key);
    const body = Buffer.from(s.bodyHex, "hex");

    // Payload construction.
    assert.equal(bodyHash(body), s.bodySha256);
    assert.equal(requestTarget(s.url), s.target);
    const payload = buildPayload({
      scheme: signer.scheme, method: s.method, target: s.target, bodySha256: s.bodySha256,
      nonce: s.nonce, sender: signer.address, receiver: s.receiver,
    });
    assert.equal(Buffer.from(payload).toString("hex"), Buffer.from(s.payload, "utf8").toString("hex"), "payload bytes");

    // Signing: exactly the header set; the exact signature where ed25519
    // makes it deterministic.
    const headers = signRequest(signer, { method: s.method, url: s.url, body, receiver: s.receiver, nonce: s.nonce });
    assert.deepEqual(Object.keys(headers).sort(), Object.keys(s.headers).sort());
    for (const [name, want] of Object.entries(s.headers)) {
      if (name === "X-Bittensor-Signature" && !s.deterministic) continue;
      assert.equal(headers[name], want, name);
    }
    assert.equal(s.deterministic, signer.scheme === "ed25519");
    if (!s.deterministic) {
      // sr25519 is randomized: the CLI's own signature must verify over the
      // vector payload, as the recorded one does.
      assert.equal(verifySignature(signer.scheme, payload, hexToU8a(headers["X-Bittensor-Signature"]), signer.address), true);
    }
    assert.equal(verifySignature(signer.scheme, payload, hexToU8a(s.signature), signer.address), true, "recorded signature");

    // The request as received gets the vector's verdict from the CLI's port
    // of the gateway rules.
    const r = v.verify;
    let got = "accept";
    try {
      verifyRequest({
        headers: receivedHeaders(r.headers), method: r.method, target: r.target, body: Buffer.from(r.bodyHex, "hex"),
        receivers: file.verifier.receivers, seen: new Set(), nowMs: Number(nowNs / 1_000_000n),
        maxAgeMs: file.verifier.maxAgeMs, skewMs: file.verifier.allowedSkewMs,
      });
    } catch (e) {
      if (!(e instanceof BtauthRefusal)) throw e;
      got = `refuse:${e.kind}`;
    }
    assert.equal(got, r.expect.result === "accept" ? "accept" : `refuse:${r.expect.kind}`);
  });
}

test("the vectors cover every case the shared file promises", () => {
  const names = new Set(file.vectors.map((v) => v.name));
  for (const scheme of ["sr25519", "ed25519"]) {
    for (const c of ["post-json", "get-empty-body-encoded-target", "binary-body", "lowercase-method", "bytes-wrapped-signature", "wrong-hotkey", "bad-signature"]) {
      assert.ok(names.has(`${scheme}-${c}`), `${scheme}-${c}`);
    }
  }
  for (const n of ["nonce-at-max-age", "nonce-expired", "nonce-at-max-skew", "nonce-future", "wrong-receiver",
    "strict-duplicate-header", "strict-0x0X-signature-prefix", "strict-empty-version", "strict-absolute-form-target"]) {
    assert.ok(names.has(n), n);
  }
});
