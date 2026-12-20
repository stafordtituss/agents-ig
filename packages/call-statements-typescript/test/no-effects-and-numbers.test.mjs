// Two rules the TypeScript and Python implementations first disagreed on (clarifications to revision 0.5):
//
// 1. A normal result with no effect recorded. `not_executed` is signed only when the server knows the tool did not
//    run (a refusal before acting). `completed` with 0 is signed only when the server knows the tool has no effects:
//    it is registered with `readOnlyHint: true`, or it called `recordNoEffect()` during the call. Otherwise the tool
//    may have run and forgotten `recordEffect`, so no statement is signed.
// 2. Arguments holding a number outside I-JSON (beyond +/-(2^53 - 1), or not finite). The call is never failed: the
//    statement carries `args_unbound: "non_ijson_number"` instead of `args_digest`, and a checker reads the argument
//    binding as not established, never as a mismatch.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import {
  callStatements, callStatementsClient, recordEffect, recordNoEffect, NotExecuted, CALL_STATEMENT_KEY, INVOCATION_ID_KEY,
} from "../src/extension.mjs";
import { StatementClient, checkStatement } from "../src/client.mjs";
import { SigningKey, argsDigest, hasNonIJsonNumber, parseStrict } from "../src/statement.mjs";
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
  test("read-only tool (readOnlyHint: true): completed, 0", async () => {
    const { statement, outcome } = await call("lookup");
    assert.deepEqual([statement.disposition, statement.effect_count], ["completed", 0]);
    assert.equal(outcome.established, true);
  });

  test("write tool that calls recordNoEffect(): completed, 0", async () => {
    const { statement } = await call("dry_run");
    assert.deepEqual([statement.disposition, statement.effect_count], ["completed", 0]);
  });

  test("write tool that records nothing: no statement, outcome not established", async () => {
    const { statement, ext, sc, outcome } = await call("forgets");
    assert.equal(statement, undefined);
    assert.equal(await ext.store.get(sc.lastInvocationId), undefined);
    assert.equal(outcome.established, false);
  });

  test("refusal before acting (NotExecuted): not_executed", async () => {
    const { statement } = await call("refuses");
    assert.deepEqual([statement.disposition, statement.effect_count], ["not_executed", 0]);
  });

  test("effects plus recordNoEffect(): the effects are signed, and the tool bug is reported", async () => {
    const { statement, reports } = await call("confused");
    assert.deepEqual([statement.disposition, statement.effect_count], ["completed", 1]);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].detail.tool, "confused");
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
      assert.deepEqual(outcome, { established: true, disposition: "completed", effectCount: 1, argumentsBound: false });
    });
  }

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
    assert.deepEqual(check, { evidence: true, disposition: "completed", effectCount: 1, argumentsBound: false });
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
    assert.deepEqual([call_statement.args_unbound, "args_digest" in call_statement], ["non_ijson_number", false]);
  });
});
