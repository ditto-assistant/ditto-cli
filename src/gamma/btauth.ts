/**
 * Bittensor btauth/1 hotkey-signed HTTP requests (bt.http_auth in the
 * Python SDK), the credential of the Gamma Integration Standard V1.3: the
 * signing hotkey is the whole account, so a signed request carries no API key.
 *
 * The signature is over the UTF-8 bytes of exactly eight lines joined by "\n"
 * with no trailing newline: `btauth/1`, the scheme, the uppercase method, the
 * request target exactly as sent (path plus ?query, percent-encoded), the
 * lowercase hex sha256 of the raw body bytes, the nonce (unix nanoseconds,
 * decimal), the sender SS58 and the receiver SS58. sr25519 signs with the
 * `substrate` signing context, ed25519 is plain RFC 8032, and the payload is
 * signed as-is, never `<Bytes>`-wrapped.
 *
 * `verifyRequest` ports the receiving side's rules (shape, receiver,
 * freshness, signature, replay) so tests and local mocks check exactly what
 * Ditto's gateway checks. Nothing here touches the network or stores keys.
 */
import { createHash } from "node:crypto";
import { u8aToHex, hexToU8a } from "@polkadot/util";
import { decodeAddress, ed25519Verify, sr25519Verify } from "@polkadot/util-crypto";

export const BTAUTH_TAG = "btauth/1";
export const BTAUTH_VERSION = "1";

export const HEADER_VERSION = "X-Bittensor-Version";
export const HEADER_HOTKEY = "X-Bittensor-Hotkey";
export const HEADER_RECEIVER = "X-Bittensor-Receiver";
export const HEADER_NONCE = "X-Bittensor-Nonce";
export const HEADER_CRYPTO = "X-Bittensor-Crypto";
export const HEADER_SIGNATURE = "X-Bittensor-Signature";

export type BtauthScheme = "sr25519" | "ed25519";

/** A hotkey that can sign. `sign` must return the raw 64-byte signature over exactly `message`. */
export interface HotkeySigner {
  readonly address: string;
  readonly scheme: BtauthScheme;
  sign(message: Uint8Array): Uint8Array;
}

/** Lowercase hex sha256 of the raw body bytes (of the empty string when there is no body). */
export function bodyHash(body: Uint8Array | string | undefined): string {
  return createHash("sha256").update(body ?? "").digest("hex");
}

/**
 * The request target exactly as an HTTP client sends it: the URL's
 * percent-encoded path plus `?query`. Never decoded.
 */
export function requestTarget(url: URL | string): string {
  const u = typeof url === "string" ? new URL(url) : url;
  return `${u.pathname}${u.search}`;
}

/**
 * The path and query of an absolute-form request target
 * (`http://host/a%20b?q`, RFC 9112 section 3.2.2, as a client sends to a
 * forward proxy), unchanged otherwise. The client signed the path plus query,
 * not the scheme and authority. Same rule as gamma-go's btauth.RequestTarget.
 */
export function originForm(target: string): string {
  if (target.startsWith("/")) return target;
  const i = target.indexOf("://");
  if (i <= 0 || /[/?]/.test(target.slice(0, i))) return target;
  const rest = target.slice(i + 3);
  const j = rest.search(/[/?]/);
  if (j < 0) return "/";
  return rest[j] === "?" ? `/${rest.slice(j)}` : rest.slice(j);
}

export interface PayloadFields {
  scheme: BtauthScheme;
  method: string;
  target: string;
  /** Lowercase hex sha256 of the body. */
  bodySha256: string;
  /** Unix nanoseconds as a decimal string. Never a JS number: it exceeds 2^53. */
  nonce: string;
  sender: string;
  /** Receiver SS58, or "-" for an unbound request (which Ditto refuses). */
  receiver: string;
}

/** The exact signed bytes. */
export function buildPayload(f: PayloadFields): Uint8Array {
  return new TextEncoder().encode([
    BTAUTH_TAG, f.scheme, f.method.toUpperCase(), f.target, f.bodySha256, f.nonce, f.sender, f.receiver,
  ].join("\n"));
}

let lastNonce = 0n;

/**
 * A fresh unix-nanosecond nonce, strictly increasing within this process so
 * two signatures in the same millisecond never share one.
 */
export function freshNonce(nowMs: number = Date.now()): string {
  const sub = process.hrtime.bigint() % 1_000_000n;
  let n = BigInt(Math.trunc(nowMs)) * 1_000_000n + sub;
  if (n <= lastNonce) n = lastNonce + 1n;
  lastNonce = n;
  return n.toString();
}

export interface SignInput {
  method: string;
  /** The full request URL; its target is taken in wire form. */
  url: URL | string;
  /** The exact bytes that will be sent. */
  body?: Uint8Array | string;
  receiver: string;
  /** Override for tests (golden vectors). Production callers omit it so every attempt gets a fresh nonce. */
  nonce?: string;
}

/** The btauth/1 headers for one request attempt. Call it again for any retry. */
export function signRequest(signer: HotkeySigner, input: SignInput): Record<string, string> {
  if (!input.receiver || input.receiver === "-") throw new Error("btauth/1: a receiver hotkey is required");
  const nonce = input.nonce ?? freshNonce();
  const payload = buildPayload({
    scheme: signer.scheme,
    method: input.method,
    target: requestTarget(input.url),
    bodySha256: bodyHash(input.body),
    nonce,
    sender: signer.address,
    receiver: input.receiver,
  });
  const headers: Record<string, string> = {
    [HEADER_VERSION]: BTAUTH_VERSION,
    [HEADER_HOTKEY]: signer.address,
    [HEADER_RECEIVER]: input.receiver,
    [HEADER_NONCE]: nonce,
    [HEADER_SIGNATURE]: u8aToHex(signer.sign(payload)),
  };
  if (signer.scheme === "ed25519") headers[HEADER_CRYPTO] = "ed25519";
  return headers;
}

/** Verifies one raw signature under exactly one scheme; never falls back to another. */
export function verifySignature(scheme: BtauthScheme, message: Uint8Array, signature: Uint8Array, address: string): boolean {
  try {
    const pub = decodeAddress(address);
    return scheme === "ed25519" ? ed25519Verify(message, signature, pub) : sr25519Verify(message, signature, pub);
  } catch {
    return false;
  }
}

export type RefusalKind = "malformed_auth" | "unsupported_scheme" | "wrong_receiver" | "stale_request" | "bad_signature" | "replayed_request";

export class BtauthRefusal extends Error {
  constructor(readonly kind: RefusalKind, message: string) { super(message); }
}

export interface VerifyOptions {
  /**
   * The received headers, one entry per header line: pass Node's
   * `req.headersDistinct`, not `req.headers`. `req.headers` comma-joins a
   * repeated custom header into one string, which hides the repeat that
   * gamma-go refuses as `malformed_auth`. A value is never split on commas,
   * as gamma-go never splits one.
   */
  headers: Record<string, string | string[] | undefined>;
  method: string;
  /** The request target as received (raw, percent-encoded). An absolute-form target is reduced to path plus query. */
  target: string;
  body: Uint8Array | string;
  receivers: string[];
  /** Replay memory of accepted `${hotkey}:${nonce}` pairs. */
  seen: Set<string>;
  /** The scheme pinned for this sender, when known. */
  trusted?: BtauthScheme;
  nowMs?: number;
  maxAgeMs?: number;
  skewMs?: number;
}

/**
 * The receiving side's checks, in the normative order (shape, receiver,
 * freshness, signature, replay), matching Ditto's gateway (gamma-go's
 * verifier; test/btauth-vectors.test.mjs holds both to its shared vectors).
 * A btauth header sent more than once is malformed. Returns the
 * authenticated sender SS58 or throws BtauthRefusal.
 */
export function verifyRequest(o: VerifyOptions): { hotkey: string; scheme: BtauthScheme } {
  // Every btauth header must appear exactly once, under any spelling of its name.
  const get = (name: string): string => {
    const values: string[] = [];
    for (const [k, v] of Object.entries(o.headers)) {
      if (v !== undefined && k.toLowerCase() === name.toLowerCase()) values.push(...(Array.isArray(v) ? v : [v]));
    }
    if (values.length > 1) throw new BtauthRefusal("malformed_auth", `${name} must appear once`);
    return values[0] ?? "";
  };
  if (get(HEADER_VERSION).trim() !== BTAUTH_VERSION) throw new BtauthRefusal("malformed_auth", "X-Bittensor-Version must be 1");
  const crypto = get(HEADER_CRYPTO);
  let scheme: BtauthScheme;
  if (crypto === "") scheme = "sr25519";
  else if (crypto === "ed25519") scheme = "ed25519";
  else if (crypto === "hashed" || crypto === "hashed-ed25519") throw new BtauthRefusal("unsupported_scheme", "hashed hotkeys are not supported");
  else throw new BtauthRefusal("malformed_auth", "X-Bittensor-Crypto must be omitted (sr25519) or ed25519");
  const hotkey = get(HEADER_HOTKEY);
  try { decodeAddress(hotkey); } catch { throw new BtauthRefusal("malformed_auth", "X-Bittensor-Hotkey is not a valid SS58 address"); }
  const nonceRaw = get(HEADER_NONCE);
  if (!/^[1-9][0-9]{0,18}$/.test(nonceRaw) || BigInt(nonceRaw) > 9223372036854775807n) {
    throw new BtauthRefusal("malformed_auth", "X-Bittensor-Nonce must be unix time in nanoseconds, as a decimal string");
  }
  const sigRaw = get(HEADER_SIGNATURE);
  if (!/^0x[0-9a-fA-F]{128}$/.test(sigRaw)) throw new BtauthRefusal("malformed_auth", "X-Bittensor-Signature must be 0x followed by 128 hex digits");
  const receiver = get(HEADER_RECEIVER);
  if (receiver === "" || receiver === "-") throw new BtauthRefusal("wrong_receiver", "X-Bittensor-Receiver is required and must be this service's hotkey");
  if (o.trusted && o.trusted !== scheme) throw new BtauthRefusal("bad_signature", "the signature scheme does not match the one this hotkey first signed with");
  let receiverKey: string;
  try { receiverKey = u8aToHex(decodeAddress(receiver)); } catch { throw new BtauthRefusal("wrong_receiver", "X-Bittensor-Receiver must be this service's hotkey"); }
  // An undecodable configured receiver is a non-match, never a raw decoder error.
  const matches = (r: string): boolean => { try { return u8aToHex(decodeAddress(r)) === receiverKey; } catch { return false; } };
  if (!o.receivers.some(matches)) {
    throw new BtauthRefusal("wrong_receiver", "X-Bittensor-Receiver must be this service's hotkey");
  }
  const nowNs = BigInt(Math.trunc(o.nowMs ?? Date.now())) * 1_000_000n;
  const signedAt = BigInt(nonceRaw);
  if (nowNs - signedAt > BigInt(o.maxAgeMs ?? 10_000) * 1_000_000n) throw new BtauthRefusal("stale_request", "the request is too old; sign a fresh nonce for every attempt");
  if (signedAt - nowNs > BigInt(o.skewMs ?? 2_000) * 1_000_000n) throw new BtauthRefusal("stale_request", "the request nonce is in the future; check the client clock");
  const payload = buildPayload({ scheme, method: o.method, target: originForm(o.target), bodySha256: bodyHash(o.body), nonce: nonceRaw, sender: hotkey, receiver });
  if (!verifySignature(scheme, payload, hexToU8a(sigRaw), hotkey)) throw new BtauthRefusal("bad_signature", "the signature does not match this request");
  const key = `${u8aToHex(decodeAddress(hotkey))}:${nonceRaw}`;
  if (o.seen.has(key)) throw new BtauthRefusal("replayed_request", "this request was already accepted; sign a fresh nonce for every attempt");
  o.seen.add(key);
  return { hotkey, scheme };
}
