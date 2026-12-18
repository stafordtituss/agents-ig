// Generates test/vectors.json with the AMEP reference package (@stafordtituss/amep, a dev dependency only), the
// implementation this package's statements must match byte for byte. Ed25519 is deterministic, so a fixed key and
// fixed inputs give fixed statements: test/vectors.test.mjs checks that this package reproduces every one exactly,
// and that each verifies under both implementations.
//
// Run (after installing dev dependencies):  node scripts/generate-vectors.mjs > test/vectors.json
import { createHash, createPrivateKey } from "node:crypto";
import { Key, keyset, sdk, sigOk, signingInput } from "@stafordtituss/amep";

// A fixed test key: the Ed25519 seed is SHA-256 of a label. Never use it for anything but these vectors.
const seed = createHash("sha256").update("io.modelcontextprotocol/call-statements test vector key 1").digest();
const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
const pem = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" }).export({ format: "pem", type: "pkcs8" });
const key = Key.fromPem(pem, "vector-observer-1", ["observer"]);

const T = 1797465600;   // 2026-12-18T00:00:00Z
const ARGS = [
  ["empty", {}],
  ["simple", { ticket_id: "4821", status: "closed" }],
  ["key order and nesting", { z: 1, a: { y: [3, 2, 1], b: null, a: true }, m: "x" }],
  ["numbers", { int: 42, neg: -7, zero: 0, negzero: -0, frac: 0.1, big: 9007199254740991, exp: 1e15, small: 1.5e-7, f: 123.456 }],
  ["unicode", { "é": "café", "€": "\u20ac", emoji: "😀", "\u{1F600}": 1, "\uFFFF": 2, nul: "\u0000", ctl: "\u001f", quote: "\"\\/" }],
  ["utf16 sort", { "\u00e9": 1, "e\u0301": 2, "\uD83D\uDE00": 3, "\uFB33": 4, "a": 5, "A": 6, "_": 7 }],
  ["array of objects", { items: [{ b: 2, a: 1 }, [], {}, "", false] }],
];
const CASES = [
  { args: "simple", disposition: "completed", effectCount: 1 },
  { args: "empty", disposition: "not_executed", effectCount: 0 },
  { args: "key order and nesting", disposition: "failed_after_effects", effectCount: 3 },
  { args: "numbers", disposition: "completed", effectCount: 2 },
  { args: "unicode", disposition: "completed", effectCount: 1 },
  { args: "utf16 sort", disposition: "not_executed", effectCount: 0 },
  { args: "array of objects", disposition: "completed", effectCount: 100 },
  { args: "simple", disposition: "completed", effectCount: 1, task: "task-7f3a" },
  { args: "empty", disposition: "not_executed", effectCount: 0, task: "task-0" },
];

const args = Object.fromEntries(ARGS);
const vectors = CASES.map((c, i) => {
  const id = `server:vectors.example:c-${i + 1}`, invocation = `i-vector-${i + 1}`;
  const digest = sdk.argsDigest(args[c.args]);
  // As stafordtituss/amep packages/mcp-evidence builds it (task added inside the signature, amep#171).
  const body = sdk.callStatement(id, invocation, "server:vectors.example", c.disposition, c.effectCount, T + i, { argsDigest: digest });
  if (c.task !== undefined) body.task = c.task;
  const statement = key.sign(body, { v: 2 });
  if (!sigOk(statement, keyset(key)[key.kid])) throw new Error(`vector ${i} does not verify`);
  return {
    name: `${c.args}: ${c.disposition}${c.task ? " (task)" : ""}`,
    input: { id, invocation, observedBy: "server:vectors.example", disposition: c.disposition, effectCount: c.effectCount,
      t: T + i, args: c.args, ...(c.task !== undefined ? { task: c.task } : {}) },
    argsDigest: digest,
    signingInputHex: Buffer.from(signingInput(statement), "utf8").toString("hex"),
    statementJson: JSON.stringify(statement),
  };
});

process.stdout.write(JSON.stringify({
  generator: "@stafordtituss/amep (sdk.callStatement, Key.sign v 2), via scripts/generate-vectors.mjs",
  key: { kid: key.kid, roles: key.roles, pkcs8Pem: pem, publicEntry: key.publicEntry() },
  args,
  vectors,
}, null, 2) + "\n");
