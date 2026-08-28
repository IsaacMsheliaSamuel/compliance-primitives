/**
 * Decodes raw Soroban event topics/data (base64-encoded XDR) into typed
 * compliance events.
 *
 * Soroban #[contractevent] structs with #[topic] fields are published as
 * a topic array where:
 *   topic[0]  = ScVal::Symbol — the event name (snake_case of the struct name)
 *   topic[1+] = the fields annotated #[topic] in declaration order
 *   data      = ScVal — Map encoding of any non-topic fields
 *
 * Primitive contracts (allowlist-token, denylist-gate, jurisdiction-flag):
 *
 *   allow_add         topics: [Symbol("allow_add"), Address]           data: Void
 *   allow_remove      topics: [Symbol("allow_remove"), Address]         data: Void
 *   blocked           topics: [Symbol("blocked"), Address, Address]     data: Map{amount: I128}
 *   deny_add          topics: [Symbol("deny_add"), Address]             data: Void
 *   deny_remove       topics: [Symbol("deny_remove"), Address]          data: Void
 *   jurisdiction_set  topics: [Symbol("jurisdiction_set"), Address]     data: Map{code: String}
 *
 * compliance-aggregator:
 *
 *   admin_set            topics: [Symbol("admin_set"), Address]         data: Void
 *   denylist_gate_set    topics: [Symbol("denylist_gate_set"), Address] data: Void
 *   jurisdiction_flag_set topics: [Symbol("jurisdiction_flag_set"), Address] data: Void
 *
 * policy-engine:
 *
 *   policy_result  topics: [Symbol("policy_result"), Bool(passed)]
 *                  data:   Map{from: Address, to: Address}
 *
 * We parse XDR manually using DataView — no external XDR lib — because the
 * values we need are simple enough and we want zero extra dependencies.
 * If you need full XDR fidelity, swap in @stellar/stellar-base.
 */

import type { RawSorobanEvent } from "./rpc.js";
import type { RawEvent } from "./db.js";

// ─── Minimal XDR helpers ─────────────────────────────────────────────────────

/** XDR ScVal type discriminants we care about */
const enum ScType {
  Bool = 0,
  Void = 1,
  Error = 2,
  U32 = 3,
  I32 = 4,
  U64 = 5,
  I64 = 6,
  Timepoint = 7,
  Duration = 8,
  U128 = 9,
  I128 = 10,
  U256 = 11,
  I256 = 12,
  Bytes = 13,
  String = 14,
  Symbol = 15,
  Vec = 16,
  Map = 17,
  Address = 18,
  LedgerKeyContractInstance = 19,
  LedgerKeyNonce = 20,
  ContractInstance = 21,
}

/** Address sub-types in XDR */
const enum ScAddressType {
  Account = 0,
  Contract = 1,
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

class XdrReader {
  private view: DataView;
  private pos: number;

  constructor(bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = 0;
  }

  readU32(): number {
    const v = this.view.getUint32(this.pos);
    this.pos += 4;
    return v;
  }

  readI32(): number {
    const v = this.view.getInt32(this.pos);
    this.pos += 4;
    return v;
  }

  readI64(): bigint {
    const hi = BigInt(this.view.getInt32(this.pos));
    const lo = BigInt(this.view.getUint32(this.pos + 4));
    this.pos += 8;
    return (hi << 32n) | lo;
  }

  readU64(): bigint {
    const hi = BigInt(this.view.getUint32(this.pos));
    const lo = BigInt(this.view.getUint32(this.pos + 4));
    this.pos += 8;
    return (hi << 32n) | lo;
  }

  readBytes(n: number): Uint8Array {
    const slice = new Uint8Array(
      this.view.buffer,
      this.view.byteOffset + this.pos,
      n
    );
    this.pos += n;
    // XDR pads to 4-byte boundary
    const pad = (4 - (n % 4)) % 4;
    this.pos += pad;
    return slice;
  }

  readVarBytes(): Uint8Array {
    const len = this.readU32();
    return this.readBytes(len);
  }

  readString(): string {
    return new TextDecoder().decode(this.readVarBytes());
  }
}

// ─── ScVal decoder ────────────────────────────────────────────────────────────

type ScVal =
  | { type: "Void" }
  | { type: "Bool"; value: boolean }
  | { type: "Symbol"; value: string }
  | { type: "String"; value: string }
  | { type: "Address"; value: string }
  | { type: "I128"; value: bigint }
  | { type: "U32"; value: number }
  | { type: "Vec"; value: ScVal[] }
  | { type: "Map"; entries: Array<{ key: ScVal; val: ScVal }> }
  | { type: "Other"; discriminant: number };

function decodeScVal(r: XdrReader): ScVal {
  const disc = r.readU32();
  switch (disc) {
    case ScType.Bool: {
      const value = r.readU32() !== 0;
      return { type: "Bool", value };
    }

    case ScType.Void:
      return { type: "Void" };

    case ScType.Symbol: {
      const value = r.readString();
      return { type: "Symbol", value };
    }

    case ScType.String: {
      const value = r.readString();
      return { type: "String", value };
    }

    case ScType.U32:
      return { type: "U32", value: r.readU32() };

    case ScType.I128: {
      // hi (i64) then lo (u64)
      const hi = r.readI64();
      const lo = r.readU64();
      const value = (hi << 64n) | lo;
      return { type: "I128", value };
    }

    case ScType.Address: {
      const addrType = r.readU32();
      if (addrType === ScAddressType.Account) {
        // AccountID: PublicKey (discriminant u32 = 0) + 32 raw bytes
        r.readU32(); // PublicKey type discriminant (ED25519 = 0)
        const raw = r.readBytes(32);
        return { type: "Address", value: encodeG(raw) };
      } else {
        // Contract: 32-byte hash
        const raw = r.readBytes(32);
        return { type: "Address", value: bufToHex(raw) };
      }
    }

    case ScType.Vec: {
      // nullable union: discriminant 1 = Some, 0 = None
      const present = r.readU32();
      if (!present) return { type: "Vec", value: [] };
      const len = r.readU32();
      const items: ScVal[] = [];
      for (let i = 0; i < len; i++) items.push(decodeScVal(r));
      return { type: "Vec", value: items };
    }

    case ScType.Map: {
      // nullable union: discriminant 1 = Some, 0 = None
      const present = r.readU32();
      if (!present) return { type: "Map", entries: [] };
      const len = r.readU32();
      const entries: Array<{ key: ScVal; val: ScVal }> = [];
      for (let i = 0; i < len; i++) {
        const key = decodeScVal(r);
        const val = decodeScVal(r);
        entries.push({ key, val });
      }
      return { type: "Map", entries };
    }

    default:
      return { type: "Other", discriminant: disc };
  }
}

// ─── Address encoding helpers ────────────────────────────────────────────────

/** Hex-encode bytes (used for contract addresses) */
function bufToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Encode a 32-byte Ed25519 public key as a Stellar G-address (StrKey).
 * We do the full StrKey base32 + checksum here so there's no dep on
 * @stellar/stellar-base.
 */
function encodeG(raw: Uint8Array): string {
  // Version byte for account (G) = 6 << 3 = 48 (0x30)
  const versionByte = 6 << 3; // 0x30
  const payload = new Uint8Array(raw.length + 1);
  payload[0] = versionByte;
  payload.set(raw, 1);
  const checksum = crc16xmodem(payload);
  const full = new Uint8Array(payload.length + 2);
  full.set(payload);
  full[payload.length] = checksum & 0xff;
  full[payload.length + 1] = (checksum >> 8) & 0xff;
  return base32Encode(full);
}

function crc16xmodem(data: Uint8Array): number {
  let crc = 0x0000;
  for (const byte of data) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1;
      crc &= 0xffff;
    }
  }
  return crc;
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32Encode(data: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of data) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

// ─── Event decoding ───────────────────────────────────────────────────────────

const KNOWN_EVENTS = new Set([
  // allowlist-token
  "allow_add",
  "allow_remove",
  "blocked",
  // denylist-gate
  "deny_add",
  "deny_remove",
  // jurisdiction-flag
  "jurisdiction_set",
  // compliance-aggregator
  "admin_set",
  "denylist_gate_set",
  "jurisdiction_flag_set",
  // policy-engine
  "policy_result",
]);

/**
 * Helper: look up a value by Symbol key in an ScVal Map.
 * Returns undefined if the key is not found or the data is not a Map.
 */
function mapGet(data: ScVal, key: string): ScVal | undefined {
  if (data.type !== "Map") return undefined;
  for (const entry of data.entries) {
    if (entry.key.type === "Symbol" && entry.key.value === key) {
      return entry.val;
    }
  }
  return undefined;
}

export function decodeEvent(
  raw: RawSorobanEvent
): RawEvent | null {
  try {
    // topics is an array of base64 XDR ScVal strings
    if (!raw.topic || raw.topic.length < 1) return null;

    const topics = raw.topic.map((t) => decodeScVal(new XdrReader(base64ToBytes(t))));

    // topics[0] must be a Symbol naming the event
    const nameVal = topics[0];
    if (nameVal.type !== "Symbol") return null;
    const eventType = nameVal.value;
    if (!KNOWN_EVENTS.has(eventType)) return null;

    // Decode data field (may be Void or a Map)
    const dataVal =
      raw.value
        ? decodeScVal(new XdrReader(base64ToBytes(raw.value)))
        : { type: "Void" as const };

    const timestamp = raw.ledgerClosedAt
      ? Math.floor(new Date(raw.ledgerClosedAt).getTime() / 1000)
      : null;

    let address: string | null = null;
    let addressTo: string | null = null;
    let amount: string | null = null;
    let jurisdiction: string | null = null;

    // ── Primitive contract events ──────────────────────────────────────────

    if (
      eventType === "allow_add" ||
      eventType === "allow_remove" ||
      eventType === "deny_add" ||
      eventType === "deny_remove"
    ) {
      // topics[1] = primary address
      if (!topics[1] || topics[1].type !== "Address") return null;
      address = topics[1].value;
    } else if (eventType === "blocked") {
      // topics[1] = from, topics[2] = to, data = Map{amount: I128}
      if (!topics[1] || topics[1].type !== "Address") return null;
      address = topics[1].value;
      if (topics[2]?.type === "Address") addressTo = topics[2].value;
      const amountVal = mapGet(dataVal, "amount");
      if (amountVal?.type === "I128") amount = amountVal.value.toString();
    } else if (eventType === "jurisdiction_set") {
      // topics[1] = address, data = Map{code: String}
      if (!topics[1] || topics[1].type !== "Address") return null;
      address = topics[1].value;
      const codeVal = mapGet(dataVal, "code");
      if (codeVal?.type === "String") jurisdiction = codeVal.value;

    // ── compliance-aggregator events ───────────────────────────────────────

    } else if (
      eventType === "admin_set" ||
      eventType === "denylist_gate_set" ||
      eventType === "jurisdiction_flag_set"
    ) {
      // topics[1] = the configured address (admin / gate / flag)
      if (!topics[1] || topics[1].type !== "Address") return null;
      address = topics[1].value;

    // ── policy-engine events ───────────────────────────────────────────────

    } else if (eventType === "policy_result") {
      // topics[1] = passed (Bool), data = Map{from: Address, to: Address}
      if (!topics[1] || topics[1].type !== "Bool") return null;
      // Store the pass/fail outcome in the `jurisdiction` column (repurposed
      // as a generic string payload field) for queryability.
      jurisdiction = topics[1].value ? "true" : "false";
      const fromVal = mapGet(dataVal, "from");
      const toVal = mapGet(dataVal, "to");
      if (fromVal?.type === "Address") address = fromVal.value;
      if (toVal?.type === "Address") addressTo = toVal.value;
    }

    return {
      ledgerSequence: raw.ledger,
      timestamp,
      contractId: raw.contractId,
      eventType,
      address,
      addressTo,
      amount,
      jurisdiction,
      rawTopics: JSON.stringify(raw.topic),
      rawData: raw.value ?? "",
    };
  } catch (err) {
    console.error(`Failed to decode event from contract ${raw.contractId}:`, err);
    return null;
  }
}
