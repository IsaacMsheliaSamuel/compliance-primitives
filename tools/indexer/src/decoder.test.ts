/**
 * Unit tests for decoder.ts — compliance-aggregator and policy-engine events.
 *
 * Each test builds a minimal RawSorobanEvent with hand-crafted XDR topics/data
 * (base64-encoded) and asserts that decodeEvent returns the expected RawEvent
 * shape.
 *
 * XDR encoding reference (ScVal discriminants):
 *   Bool    =  0  — followed by u32 (0 = false, 1 = true)
 *   Void    =  1  — no payload
 *   Symbol  = 15  — u32 length + utf-8 bytes + padding to 4-byte boundary
 *   Map     = 17  — u32 nullable(1=Some) + u32 count + (ScVal key, ScVal val)×n
 *   Address = 18  — u32 addrType(0=account,1=contract) + 32-byte payload
 *                   account: u32 pubkey-type(0=ED25519) + 32 raw bytes
 *                   contract: 32-byte hash
 */

import { describe, it, expect } from "vitest";
import { decodeEvent } from "./decoder.js";
import type { RawSorobanEvent } from "./rpc.js";

// ─── XDR builder helpers ────────────────────────────────────────────────────

/** Write a big-endian u32 into `buf` at `offset`, return next offset. */
function writeU32(buf: number[], v: number): void {
  buf.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
}

/** XDR-encode a variable-length byte string (length prefix + padding). */
function writeVarBytes(buf: number[], bytes: Uint8Array): void {
  writeU32(buf, bytes.length);
  for (const b of bytes) buf.push(b);
  const pad = (4 - (bytes.length % 4)) % 4;
  for (let i = 0; i < pad; i++) buf.push(0);
}

function bytesToBase64(bytes: number[]): string {
  const arr = new Uint8Array(bytes);
  let bin = "";
  for (const b of arr) bin += String.fromCharCode(b);
  return btoa(bin);
}

// ── Scalar ScVal encoders ────────────────────────────────────────────────────

function encodeSymbol(name: string): string {
  const buf: number[] = [];
  writeU32(buf, 15); // ScType.Symbol
  writeVarBytes(buf, new TextEncoder().encode(name));
  return bytesToBase64(buf);
}

function encodeBool(value: boolean): string {
  const buf: number[] = [];
  writeU32(buf, 0); // ScType.Bool
  writeU32(buf, value ? 1 : 0);
  return bytesToBase64(buf);
}

function encodeVoid(): string {
  const buf: number[] = [];
  writeU32(buf, 1); // ScType.Void
  return bytesToBase64(buf);
}

/**
 * Encode a contract address (32-byte hash) as a base64 XDR ScVal(Address).
 * The hash is supplied as a 64-char hex string for readability.
 */
function encodeContractAddress(hexHash: string): string {
  const buf: number[] = [];
  writeU32(buf, 18); // ScType.Address
  writeU32(buf, 1);  // ScAddressType.Contract
  for (let i = 0; i < 64; i += 2) buf.push(parseInt(hexHash.slice(i, i + 2), 16));
  return bytesToBase64(buf);
}

/**
 * Encode a Stellar account address (ED25519) as a base64 XDR ScVal(Address).
 * `raw32` is a 32-byte Uint8Array with the raw key bytes.
 */
function encodeAccountAddress(raw32: Uint8Array): string {
  const buf: number[] = [];
  writeU32(buf, 18); // ScType.Address
  writeU32(buf, 0);  // ScAddressType.Account
  writeU32(buf, 0);  // PublicKey type ED25519
  for (const b of raw32) buf.push(b);
  return bytesToBase64(buf);
}

/**
 * Encode a Map ScVal with Symbol keys.
 * `entries` is an array of [keyName, encodedValueBytes] pairs where
 * encodedValueBytes is a pre-built ScVal byte array.
 */
function encodeMapWithSymbolKeys(
  entries: Array<[string, number[]]>
): string {
  const buf: number[] = [];
  writeU32(buf, 17); // ScType.Map
  writeU32(buf, 1);  // nullable: Some
  writeU32(buf, entries.length);
  for (const [key, valBytes] of entries) {
    // key: ScVal(Symbol)
    writeU32(buf, 15); // ScType.Symbol
    writeVarBytes(buf, new TextEncoder().encode(key));
    // value: pre-encoded bytes
    for (const b of valBytes) buf.push(b);
  }
  return bytesToBase64(buf);
}

/** Build the raw bytes for a ScVal(Address, contract). */
function contractAddressBytes(hexHash: string): number[] {
  const buf: number[] = [];
  writeU32(buf, 18); // ScType.Address
  writeU32(buf, 1);  // ScAddressType.Contract
  for (let i = 0; i < 64; i += 2) buf.push(parseInt(hexHash.slice(i, i + 2), 16));
  return buf;
}

/** Build the raw bytes for a ScVal(Void). */
function voidBytes(): number[] {
  const buf: number[] = [];
  writeU32(buf, 1); // ScType.Void
  return buf;
}

// ── Minimal RawSorobanEvent factory ─────────────────────────────────────────

function makeRawEvent(
  contractId: string,
  topic: string[],
  value: string
): RawSorobanEvent {
  return {
    type: "contract",
    ledger: 1000,
    ledgerClosedAt: "2026-08-28T12:00:00Z",
    contractId,
    id: "0000000000001000-0000000001",
    pagingToken: "0000000000001000-0000000001",
    inSuccessfulContractCall: true,
    topic,
    value,
  };
}

// ── Fixed test addresses ─────────────────────────────────────────────────────

const CONTRACT_A = "aabbccdd".repeat(8); // 64 hex chars = 32 bytes
const CONTRACT_B = "11223344".repeat(8);
const CONTRACT_C = "deadbeef".repeat(8);
const AGGREGATOR_CONTRACT_ID = "ca" + "00".repeat(31);
const POLICY_CONTRACT_ID     = "pe" + "00".repeat(31);

// ─── compliance-aggregator tests ────────────────────────────────────────────

describe("compliance-aggregator events", () => {
  it("decodes admin_set", () => {
    const raw = makeRawEvent(
      AGGREGATOR_CONTRACT_ID,
      [encodeSymbol("admin_set"), encodeContractAddress(CONTRACT_A)],
      encodeVoid()
    );

    const event = decodeEvent(raw);

    expect(event).not.toBeNull();
    expect(event!.eventType).toBe("admin_set");
    expect(event!.contractId).toBe(AGGREGATOR_CONTRACT_ID);
    // address must be set to the contract hash in hex
    expect(event!.address).toBe(CONTRACT_A);
    expect(event!.addressTo).toBeNull();
    expect(event!.amount).toBeNull();
    expect(event!.jurisdiction).toBeNull();
    expect(event!.ledgerSequence).toBe(1000);
    expect(event!.timestamp).toBe(1787918400); // 2026-08-28T12:00:00Z
  });

  it("decodes denylist_gate_set", () => {
    const raw = makeRawEvent(
      AGGREGATOR_CONTRACT_ID,
      [encodeSymbol("denylist_gate_set"), encodeContractAddress(CONTRACT_B)],
      encodeVoid()
    );

    const event = decodeEvent(raw);

    expect(event).not.toBeNull();
    expect(event!.eventType).toBe("denylist_gate_set");
    expect(event!.address).toBe(CONTRACT_B);
    expect(event!.addressTo).toBeNull();
    expect(event!.amount).toBeNull();
    expect(event!.jurisdiction).toBeNull();
  });

  it("decodes jurisdiction_flag_set", () => {
    const raw = makeRawEvent(
      AGGREGATOR_CONTRACT_ID,
      [encodeSymbol("jurisdiction_flag_set"), encodeContractAddress(CONTRACT_C)],
      encodeVoid()
    );

    const event = decodeEvent(raw);

    expect(event).not.toBeNull();
    expect(event!.eventType).toBe("jurisdiction_flag_set");
    expect(event!.address).toBe(CONTRACT_C);
    expect(event!.addressTo).toBeNull();
    expect(event!.amount).toBeNull();
    expect(event!.jurisdiction).toBeNull();
  });

  it("returns null for unknown event name from aggregator contract", () => {
    const raw = makeRawEvent(
      AGGREGATOR_CONTRACT_ID,
      [encodeSymbol("unknown_event"), encodeContractAddress(CONTRACT_A)],
      encodeVoid()
    );

    expect(decodeEvent(raw)).toBeNull();
  });
});

// ─── policy-engine tests ─────────────────────────────────────────────────────

describe("policy-engine events", () => {
  // Two deterministic 32-byte account keys for from/to
  const FROM_RAW = new Uint8Array(32).fill(0xaa);
  const TO_RAW   = new Uint8Array(32).fill(0xbb);

  function makePolicyResultEvent(passed: boolean): RawSorobanEvent {
    // data = Map{ from: Address, to: Address }
    const dataXdr = encodeMapWithSymbolKeys([
      ["from", contractAddressBytes(CONTRACT_A)],
      ["to",   contractAddressBytes(CONTRACT_B)],
    ]);

    return makeRawEvent(
      POLICY_CONTRACT_ID,
      [encodeSymbol("policy_result"), encodeBool(passed)],
      dataXdr
    );
  }

  it("decodes policy_result where passed=true", () => {
    const event = decodeEvent(makePolicyResultEvent(true));

    expect(event).not.toBeNull();
    expect(event!.eventType).toBe("policy_result");
    expect(event!.contractId).toBe(POLICY_CONTRACT_ID);
    // passed=true stored in jurisdiction field as "true"
    expect(event!.jurisdiction).toBe("true");
    expect(event!.address).toBe(CONTRACT_A);   // from
    expect(event!.addressTo).toBe(CONTRACT_B); // to
    expect(event!.amount).toBeNull();
  });

  it("decodes policy_result where passed=false", () => {
    const event = decodeEvent(makePolicyResultEvent(false));

    expect(event).not.toBeNull();
    expect(event!.eventType).toBe("policy_result");
    expect(event!.jurisdiction).toBe("false");
    expect(event!.address).toBe(CONTRACT_A);
    expect(event!.addressTo).toBe(CONTRACT_B);
    expect(event!.amount).toBeNull();
  });

  it("decodes policy_result with account addresses for from/to", () => {
    // Use Stellar account addresses (ED25519) instead of contract addresses
    const dataXdr = encodeMapWithSymbolKeys([
      ["from", (() => {
        const b: number[] = [];
        writeU32(b, 18); writeU32(b, 0); writeU32(b, 0); // Address, Account, ED25519
        for (const x of FROM_RAW) b.push(x);
        return b;
      })()],
      ["to", (() => {
        const b: number[] = [];
        writeU32(b, 18); writeU32(b, 0); writeU32(b, 0);
        for (const x of TO_RAW) b.push(x);
        return b;
      })()],
    ]);

    const raw = makeRawEvent(
      POLICY_CONTRACT_ID,
      [encodeSymbol("policy_result"), encodeBool(true)],
      dataXdr
    );

    const event = decodeEvent(raw);

    expect(event).not.toBeNull();
    expect(event!.eventType).toBe("policy_result");
    expect(event!.jurisdiction).toBe("true");
    // Both should be non-null G-addresses (StrKey encoded)
    expect(event!.address).toMatch(/^G[A-Z2-7]{55}$/);
    expect(event!.addressTo).toMatch(/^G[A-Z2-7]{55}$/);
  });

  it("returns null when policy_result topic[1] is not a Bool", () => {
    // Corrupt the Bool topic by substituting an Address instead
    const raw = makeRawEvent(
      POLICY_CONTRACT_ID,
      [encodeSymbol("policy_result"), encodeContractAddress(CONTRACT_A)],
      encodeVoid()
    );

    expect(decodeEvent(raw)).toBeNull();
  });
});

// ─── Regression: primitive events still decode correctly ────────────────────

describe("primitive events (regression)", () => {
  it("decodes allow_add", () => {
    const raw = makeRawEvent(
      "allowlist000" + "00".repeat(26),
      [encodeSymbol("allow_add"), encodeContractAddress(CONTRACT_A)],
      encodeVoid()
    );

    const event = decodeEvent(raw);
    expect(event).not.toBeNull();
    expect(event!.eventType).toBe("allow_add");
    expect(event!.address).toBe(CONTRACT_A);
  });

  it("decodes deny_add", () => {
    const raw = makeRawEvent(
      "denylist0000" + "00".repeat(26),
      [encodeSymbol("deny_add"), encodeContractAddress(CONTRACT_B)],
      encodeVoid()
    );

    const event = decodeEvent(raw);
    expect(event).not.toBeNull();
    expect(event!.eventType).toBe("deny_add");
    expect(event!.address).toBe(CONTRACT_B);
  });

  it("decodes jurisdiction_set with code from data Map", () => {
    // data = Map{ code: String("US") }
    const codeBytes: number[] = [];
    writeU32(codeBytes, 14); // ScType.String
    writeVarBytes(codeBytes, new TextEncoder().encode("US"));

    const dataXdr = encodeMapWithSymbolKeys([["code", codeBytes]]);

    const raw = makeRawEvent(
      "juris00000000" + "00".repeat(26),
      [encodeSymbol("jurisdiction_set"), encodeContractAddress(CONTRACT_C)],
      dataXdr
    );

    const event = decodeEvent(raw);
    expect(event).not.toBeNull();
    expect(event!.eventType).toBe("jurisdiction_set");
    expect(event!.address).toBe(CONTRACT_C);
    expect(event!.jurisdiction).toBe("US");
  });
});
