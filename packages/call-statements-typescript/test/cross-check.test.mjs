// Live cross-check against the AMEP reference package (@stafordtituss/amep, a dev dependency only; skipped when it
// is not installed). For random arguments and statements, both implementations must produce the same digest and the
// same statement bytes from the same key, and each must accept the other's signatures under its strict rule.
import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { SigningKey, argsDigest, callStatementBody, jcs, verifySignature } from "../src/statement.mjs";
import { callStatements, callStatementsClient, recordEffect, newInvocationId, INVOCATION_ID_KEY, CALL_STATEMENT_KEY } from "../src/extension.mjs";

let amep, core;
try {
  amep = await import("@stafordtituss/amep");
  core = await import("@stafordtituss/amep/core");
} catch { /* not installed */ }
const skip = amep ? false : "@stafordtituss/amep (dev dependency) is not installed";

// A small deterministic PRNG, so a failure can be replayed.
function prng(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const CHARS = ["a", "Z", "_", "0", " ", "é", "e\u0301", "€", "😀", "\uFB33", "\u0000", "\u001f", "\"", "\\", "/", "\n", "\u2028", "\uFFFF"];
function value(r, depth = 0) {
  const kind = Math.floor(r() * (depth > 3 ? 5 : 7));
  const str = () => Array.from({ length: Math.floor(r() * 6) }, () => CHARS[Math.floor(r() * CHARS.length)]).join("");
  switch (kind) {
    case 0: return null;
    case 1: return r() < 0.5;
    case 2: return Math.floor((r() - 0.5) * 2 ** (Math.floor(r() * 53)));
    case 3: return Number(((r() - 0.5) * 10 ** Math.floor(r() * 30 - 15)).toPrecision(1 + Math.floor(r() * 17)));
    case 4: return str();
    case 5: return Array.from({ length: Math.floor(r() * 4) }, () => value(r, depth + 1));
    default: return Object.fromEntries(Array.from({ length: Math.floor(r() * 5) }, () => [str(), value(r, depth + 1)]));
  }
}

test("JCS and args_digest match AMEP's on 2000 random argument objects", { skip }, () => {
  const r = prng(31);
  for (let i = 0; i < 2000; i++) {
    const args = Object.fromEntries(Array.from({ length: 1 + Math.floor(r() * 4) }, (_, j) => [`k${j}${CHARS[Math.floor(r() * CHARS.length)]}`, value(r)]));
    assert.equal(jcs(args), core.canon(args), `case ${i}`);
    assert.equal(argsDigest(args), amep.sdk.argsDigest(args), `case ${i}`);
  }
});

test("same key, same inputs: byte-identical statements, and each side accepts the other's", { skip }, () => {
  const ours = SigningKey.generate("x-observer-1");
  const theirs = amep.Key.fromPem(ours.toPem(), ours.kid, ["observer"]);
  const entry = amep.keyset(theirs)[theirs.kid];
  assert.deepEqual(ours.publicEntry(), entry);
  const r = prng(7);
  for (let i = 0; i < 200; i++) {
    const disposition = ["completed", "not_executed", "failed_after_effects"][Math.floor(r() * 3)];
    const effectCount = disposition === "not_executed" ? 0 : 1 + Math.floor(r() * 50);
    const digest = argsDigest({ i, v: value(r) });
    const t = 1_700_000_000 + Math.floor(r() * 1e8);
    const task = r() < 0.3 ? `task-${i}` : undefined;
    const a = ours.sign(callStatementBody({ id: `s:c-${i}`, invocation: `i-${i}`, observedBy: "server:x", disposition, effectCount, t, argsDigest: digest, task }));
    const body = amep.sdk.callStatement(`s:c-${i}`, `i-${i}`, "server:x", disposition, effectCount, t, { argsDigest: digest });
    if (task !== undefined) body.task = task;
    const b = theirs.sign(body, { v: 2 });
    assert.equal(JSON.stringify(a), JSON.stringify(b), `case ${i}`);
    assert.ok(core.ed25519StrictOk(entry.x, a.proof.sig) && amep.sigOk(a, entry), `AMEP accepts ours, case ${i}`);
    assert.ok(verifySignature(b, entry), `we accept AMEP's, case ${i}`);
  }
});

test("statements the extension signs in a live MCP session verify under AMEP's checks", { skip }, async () => {
  const observerKey = SigningKey.generate("live-observer-1");
  const mcp = new McpServer({ name: "t", version: "0" },
    { extensions: [callStatements({ observerKey, observedBy: "server:t", keysUrl: "https://t.example/k" })] });
  mcp.registerTool("act", {}, async () => { recordEffect("x"); recordEffect("y"); return { content: [] }; });
  const [s, c] = InMemoryTransport.createLinkedPair();
  await mcp.connect(s);
  const client = new Client({ name: "c", version: "0" }, { extensions: [callStatementsClient()] });
  await client.connect(c);
  const r = await client.callTool({ name: "act", arguments: { a: 1 }, _meta: { [INVOCATION_ID_KEY]: newInvocationId() } });
  await client.close();
  const st = r._meta[CALL_STATEMENT_KEY];
  const entry = observerKey.publicEntry();
  assert.equal(st.args_digest, amep.sdk.argsDigest({ a: 1 }));
  assert.ok(core.ed25519StrictOk(entry.x, st.proof.sig) && amep.sigOk(st, entry));
});
