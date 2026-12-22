// Two rules the TypeScript and Python implementations first disagreed on (clarifications to revision 0.5, folded into revision 0.6):
//
// 1. A normal result with no effect recorded. `not_executed` is signed only when the server knows the tool did not
//    run (a refusal before acting). `completed` with 0 is signed only when the server knows the tool has no effects:
//    it is registered with `readOnlyHint: true`, or it called `recordNoEffect()` during the call. The statement says
//    which in `effects_basis` (Brandon, Voicescape), and a checker reports it. Otherwise the tool may have run and
//    forgotten `recordEffect`, so no statement is signed, and the client grades the call unattested.
// 2. Arguments holding a number outside I-JSON (beyond +/-(2^53 - 1), or not finite). The call is never failed: the
//    statement carries `args_unbound: "non_ijson_number"` instead of `args_digest`, with `args_unbound_paths`, and a
//    checker that holds the arguments sent reads the binding as not established, never as a mismatch, unless the
//    paths differ from where its own big numbers are: then the call was rewritten.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import {
  callStatements, callStatementsClient, recordEffect, recordNoEffect, NotExecuted, CALL_STATEMENT_KEY, INVOCATION_ID_KEY,
} from "../src/extension.mjs";
import { StatementClient, checkStatement } from "../src/client.mjs";
import {
  SigningKey, argsDigest, callStatementBody, hasNonIJsonNumber, isUnboundPaths, nonIJsonPaths, parseStrict,
} from "../src/statement.mjs";
import { observerKeys } from "./helpers.mjs";

async function server() {
  const observerKey = SigningKey.generate("rules-observer-1");
  const reports = [];
  const ext = callStatements({ observerKey, observedBy: "server:rules.example", keysUrl: "https://rules.example/k",
    report: (message, detail) => reports.push({ message, detail }) });
  const mcp = new McpServer({ name: "rules", version: "0" }, { extensions: [ext] });
  const any = { inputSchema: z.object({}).passthrough() };
  const ok = { content: [{ type: "text", text: "ok" }] };
  mcp.registerTool("lookup", { ...any, annotations: { readOnlyHint: true } }, async () => ok);
  mcp.registerTool("dry_run", any, async () => { recordNoEffect(); return ok; });
  mcp.registerTool("forgets", any, async () => ok);   // ran, may have acted, recorded nothing
  mcp.registerTool("refuses", any, async () => { throw new NotExecuted("ticket is locked"); });
  mcp.registerTool("confused", any, async () => { recordEffect("tickets.update", "tickets/1"); recordNoEffect(); return ok; });
  mcp.registerTool("writes", any, async () => { recordEffect("tickets.update", "tickets/1"); return ok; });
  mcp.registerTool("lookup_fails", { ...any, annotations: { readOnlyHint: true } }, async () => { throw new Error("backend down"); });
  mcp.registerTool("lookup_affirms", { ...any, annotations: { readOnlyHint: true } }, async () => { recordNoEffect(); return ok; });
  mcp.registerTool("lookup_writes", { ...any, annotations: { readOnlyHint: true } },
    async () => { recordEffect("tickets.update", "tickets/1"); return ok; });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcp.connect(a);
  const client = new Client({ name: "c", version: "0" }, { extensions: [callStatementsClient()] });
  await client.connect(b);
  return { client, ext, reports, sc: new StatementClient(client, observerKeys(observerKey)) };
}

async function call(name, args = {}) {
  const s = await server();
  const result = await s.sc.callTool(name, args);
  await s.client.close();
  return { ...s, result, statement: result._meta?.[CALL_STATEMENT_KEY], outcome: s.sc.outcome(s.sc.lastInvocationId) };
}

describe("a call with no effects recorded", () => {
  test("read-only tool (readOnlyHint: true): completed, 0, effects_basis declared_readonly", async () => {
    const { statement, outcome } = await call("lookup");
    assert.deepEqual([statement.disposition, statement.effect_count, statement.effects_basis], ["completed", 0, "declared_readonly"]);
    assert.deepEqual(outcome, { established: true, disposition: "completed", effectCount: 0, effectsBasis: "declared_readonly" });
  });

  test("write tool that calls recordNoEffect(): completed, 0, effects_basis tool_affirmed", async () => {
    const { statement, outcome } = await call("dry_run");
    assert.deepEqual([statement.disposition, statement.effect_count, statement.effects_basis], ["completed", 0, "tool_affirmed"]);
    assert.equal(outcome.effectsBasis, "tool_affirmed");
  });

  test("read-only tool that also calls recordNoEffect(): tool_affirmed, the claim about this call", async () => {
    const { statement } = await call("lookup_affirms");
    assert.equal(statement.effects_basis, "tool_affirmed");
  });

  test("effects_basis is inside the signature: changing it breaks the check", async () => {
    const { statement, sc } = await call("lookup");
    const check = checkStatement({ ...statement, effects_basis: "ledger_observed" },
      { invocationId: statement.invocation, args: {}, keys: sc.serverKeys });
    assert.deepEqual([check.evidence, check.step], [false, 3]);
  });

  test("a checker treats completed/0 without a known effects_basis, or effects_basis elsewhere, as malformed", () => {
    // Signed correctly by a server that left the member out (or put it where it doesn't belong).
    const key = SigningKey.generate("rules-observer-2"), keys = observerKeys(key);
    const body = { id: "x:c-1", kind: "call_statement", invocation: "i-1", observed_by: "x", t: 1, args_digest: argsDigest({}) };
    const check = extra => checkStatement(key.sign({ ...body, ...extra }), { invocationId: "i-1", args: {}, keys });
    for (const extra of [{ disposition: "completed", effect_count: 0 },
      { disposition: "completed", effect_count: 0, effects_basis: "readOnlyHint" },
      { disposition: "completed", effect_count: 1, effects_basis: "tool_affirmed" },
      { disposition: "not_executed", effect_count: 0, effects_basis: "declared_readonly" }]) {
      const r = check(extra);
      assert.deepEqual([r.evidence, r.step, /^malformed statement/.test(r.reason)], [false, 4, true], JSON.stringify(extra));
    }
    // ledger_observed is accepted and reported, though these implementations never sign it.
    assert.equal(check({ disposition: "completed", effect_count: 0, effects_basis: "ledger_observed" }).effectsBasis, "ledger_observed");
  });

  test("write tool that records nothing: no statement; the outcome is unattested, never not_executed", async () => {
    const { statement, ext, sc, outcome } = await call("forgets");
    assert.equal(statement, undefined);
    assert.equal(await ext.store.get(sc.lastInvocationId), undefined);
    assert.deepEqual(outcome, { established: false, reason: "no statement returned: unattested" });
  });

  test("refusal before acting (NotExecuted): not_executed, and no effects_basis", async () => {
    const { statement } = await call("refuses");
    assert.deepEqual([statement.disposition, statement.effect_count], ["not_executed", 0]);
    assert.equal("effects_basis" in statement, false);
  });

  test("effects plus recordNoEffect(): the effects are signed with no effects_basis, and the tool bug is reported", async () => {
    const { statement, reports } = await call("confused");
    assert.deepEqual([statement.disposition, statement.effect_count], ["completed", 1]);
    assert.equal("effects_basis" in statement, false);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].detail.tool, "confused");
  });

  test("a read-only tool that records an effect: completed, 1, no effects_basis (the hint loses to the record)", async () => {
    const { statement } = await call("lookup_writes");
    assert.deepEqual([statement.disposition, statement.effect_count, "effects_basis" in statement], ["completed", 1, false]);
  });

  test("a read-only tool whose call fails with nothing recorded: no statement", async () => {
    const { statement } = await call("lookup_fails");
    assert.equal(statement, undefined);
  });
});

describe("arguments holding a number outside I-JSON", () => {
  const unbound = {
    "2^53 + 1": { n: 2 ** 53 + 1 },   // parses to 2^53, already beyond the range
    "-(2^53 + 1)": { n: -(2 ** 53 + 1) },
    "1e21, an integer": { n: 1e21 },
    "nested": { order: { lines: [{ qty: 1 }, { qty: 2 ** 60 }] } },
  };
  for (const [label, args] of Object.entries(unbound)) {
    test(`${label}: the call runs, the statement has args_unbound and no args_digest; the binding is not established`, async () => {
      const { result, statement, outcome } = await call("writes", args);
      assert.equal(result.isError, undefined);
      assert.equal(statement.args_unbound, "non_ijson_number");
      assert.equal("args_digest" in statement, false);
      assert.deepEqual(statement.args_unbound_paths, nonIJsonPaths(args));
      assert.deepEqual(outcome, { established: true, disposition: "completed", effectCount: 1, argumentsBound: false,
        argsUnboundPaths: nonIJsonPaths(args) });
    });
  }

  test("args_unbound_paths: JSON Pointers into nested objects and arrays, sorted, never the values", () => {
    assert.deepEqual(nonIJsonPaths({ order: { lines: [{ qty: 1 }, { qty: 2 ** 60 }] } }), ["/order/lines/1/qty"]);
    assert.deepEqual(nonIJsonPaths({ z: 2 ** 60, a: [1, Infinity, [-(2 ** 60)]], m: { n: 1.5 } }), ["/a/1", "/a/2/0", "/z"]);
    assert.deepEqual(nonIJsonPaths({ "a/b": 2 ** 60, "c~d": 1e21, "": [2 ** 60] }), ["//0", "/a~1b", "/c~0d"]);
    assert.deepEqual(nonIJsonPaths({ n: 2 ** 53 - 1, s: "9007199254740993" }), []);
    // sorted by UTF-16 code units, as JCS sorts member names: U+FF5E sorts after U+1F600's surrogates
    assert.deepEqual(nonIJsonPaths({ "\uff5e": 2 ** 60, "\u{1f600}": 2 ** 60 }), ["/\u{1f600}", "/\uff5e"]);
    assert.equal(isUnboundPaths(["/a", "/b"]), true);
    for (const bad of [[], ["/b", "/a"], ["/a", "/a"], ["a"], [""], ["/a~2"], [1], "/a"]) assert.equal(isUnboundPaths(bad), false, JSON.stringify(bad));
  });

  test("1e400 parses to Infinity and JSON.stringify writes it as null: flagged at its path, never digested", async () => {
    const args = JSON.parse('{"amount":1e400,"memo":"x"}');
    assert.equal(args.amount, Infinity);
    assert.equal(JSON.stringify(args), '{"amount":null,"memo":"x"}');   // a careless pipeline changes the type
    assert.deepEqual(nonIJsonPaths(args), ["/amount"]);
  });

  test("a caller-checker detects a rewrite that moves the big number to another path", async () => {
    const sent = { order: { lines: [{ qty: 2 ** 60 }, { qty: 1 }] } };
    const { statement, sc } = await call("writes", sent);
    assert.deepEqual(statement.args_unbound_paths, ["/order/lines/0/qty"]);
    // What a hop delivered instead: a big number at a new path (and the original one gone, or kept).
    for (const delivered of [{ order: { lines: [{ qty: 1 }, { qty: 2 ** 60 }] } }, { ...sent, fee: 2 ** 60 }]) {
      const rewritten = await call("writes", delivered);
      // The server signed for what it received; the caller checks against what it sent.
      const check = checkStatement(rewritten.statement, { invocationId: rewritten.statement.invocation, args: sent,
        keys: rewritten.sc.serverKeys });
      assert.deepEqual([check.evidence, check.step, check.reason], [false, 2, "arguments differ from those sent (args_unbound_paths)"]);
    }
    // The statement for the arguments actually sent still checks.
    const ok = checkStatement(statement, { invocationId: statement.invocation, args: sent, keys: sc.serverKeys });
    assert.deepEqual([ok.evidence, ok.argumentsBound, ok.argsUnboundPaths], [true, false, ["/order/lines/0/qty"]]);
  });

  test("args_unbound_paths is inside the signature, and required with args_unbound", async () => {
    const { statement, sc } = await call("writes", { n: 2 ** 60 });
    // Editing the paths to match other arguments breaks the signature.
    const edited = checkStatement({ ...statement, args_unbound_paths: ["/m"] },
      { invocationId: statement.invocation, args: { m: 2 ** 60 }, keys: sc.serverKeys });
    assert.deepEqual([edited.evidence, edited.step], [false, 3]);
    // Signed correctly, but without the paths, or with them and no args_unbound: malformed.
    const key = SigningKey.generate("rules-observer-3"), keys = observerKeys(key);
    const body = { id: "x:c-1", kind: "call_statement", invocation: "i-1", observed_by: "x", disposition: "completed",
      effect_count: 1, t: 1 };
    for (const extra of [{ args_unbound: "non_ijson_number" }, { args_digest: argsDigest({}), args_unbound_paths: ["/n"] },
      { args_unbound: "non_ijson_number", args_unbound_paths: [] }, { args_unbound: "non_ijson_number", args_unbound_paths: ["n"] }]) {
      const r = checkStatement(key.sign({ ...body, ...extra }), { invocationId: "i-1", args: { n: 2 ** 60 }, keys });
      assert.deepEqual([r.evidence, r.step], [false, 0], JSON.stringify(extra));
    }
  });

  test("the statement body refuses effects_basis and args_unbound_paths where they don't belong", () => {
    const base = { id: "x", invocation: "i-1", observedBy: "s", t: 1, argsDigest: "00".repeat(32) };
    assert.throws(() => callStatementBody({ ...base, disposition: "completed", effectCount: 0 }), /effects_basis/);
    assert.throws(() => callStatementBody({ ...base, disposition: "completed", effectCount: 0, effectsBasis: "hint" }), /effects_basis/);
    assert.throws(() => callStatementBody({ ...base, disposition: "completed", effectCount: 1, effectsBasis: "tool_affirmed" }), /effects_basis/);
    assert.throws(() => callStatementBody({ ...base, disposition: "not_executed", effectCount: 0, effectsBasis: "tool_affirmed" }), /effects_basis/);
    assert.equal(callStatementBody({ ...base, disposition: "completed", effectCount: 0, effectsBasis: "ledger_observed" }).effects_basis,
      "ledger_observed");
    const unbound = { ...base, argsDigest: undefined, argsUnbound: "non_ijson_number", disposition: "completed", effectCount: 1 };
    assert.throws(() => callStatementBody(unbound), /args_unbound_paths/);
    assert.throws(() => callStatementBody({ ...unbound, argsUnboundPaths: ["/b", "/a"] }), /args_unbound_paths/);
    assert.throws(() => callStatementBody({ ...base, disposition: "completed", effectCount: 1, argsUnboundPaths: ["/a"] }), /args_unbound_paths/);
  });

  const bound = { "2^53 - 1": { n: 2 ** 53 - 1 }, "-(2^53 - 1)": { n: -(2 ** 53 - 1) }, "1.5": { n: 1.5 } };
  for (const [label, args] of Object.entries(bound)) {
    test(`${label}: args_digest as before`, async () => {
      const { statement, outcome } = await call("writes", args);
      assert.equal(statement.args_digest, argsDigest(args));
      assert.equal("args_unbound" in statement, false);
      assert.deepEqual(outcome, { established: true, disposition: "completed", effectCount: 1 });
    });
  }

  test("detection over parsed JSON text: big integers, exponents, 1e400, and nesting", () => {
    for (const text of ['{"n":9007199254740993}', '{"n":-9007199254740993}', '{"n":1000000000000000000000}', '{"n":1e21}',
      '{"n":1e400}', '{"a":[{"b":[9007199254740992]}]}'])
      assert.equal(hasNonIJsonNumber(JSON.parse(text)), true, text);
    for (const text of ['{"n":9007199254740991}', '{"n":-9007199254740991}', '{"n":1.5}', '{"n":1e-300}', '{"s":"9007199254740993"}'])
      assert.equal(hasNonIJsonNumber(JSON.parse(text)), false, text);
  });

  test("a checker never reads args_unbound as a mismatch when the arguments sent hold such a number", async () => {
    const { statement, sc } = await call("writes", { n: 2 ** 53 + 1 });
    const keys = sc.serverKeys;
    const check = checkStatement(statement, { invocationId: statement.invocation, args: { n: 2 ** 53 + 1 }, keys });
    assert.deepEqual(check, { evidence: true, disposition: "completed", effectCount: 1, argumentsBound: false, argsUnboundPaths: ["/n"] });
  });

  test("args_unbound for arguments that hold no such number: the server received other arguments (step 2)", async () => {
    const { statement, sc } = await call("writes", { n: 2 ** 53 + 1 });
    const check = checkStatement(statement, { invocationId: statement.invocation, args: { n: 1 }, keys: sc.serverKeys });
    assert.deepEqual([check.evidence, check.step], [false, 2]);
    // and a statement with both members, or another reason, is malformed
    const both = checkStatement({ ...statement, args_digest: argsDigest({ n: 1 }) },
      { invocationId: statement.invocation, args: { n: 2 ** 53 + 1 }, keys: sc.serverKeys });
    assert.deepEqual([both.evidence, both.step], [false, 0]);
  });

  test("a statement recovered with resources/read carries args_unbound the same way", async () => {
    const s = await server();
    const id = "i-unbound-recovery-1";
    await s.client.callTool({ name: "writes", arguments: { n: 2 ** 53 + 1 }, _meta: { [INVOCATION_ID_KEY]: id } });
    const r = await s.client.readResource({ uri: `amep-receipt://${id}` });
    await s.client.close();
    const { call_statement } = parseStrict(r.contents[0].text);
    assert.deepEqual([call_statement.args_unbound, call_statement.args_unbound_paths, "args_digest" in call_statement],
      ["non_ijson_number", ["/n"], false]);
  });
});
