// The conformance fixture (src/conformance-fixture.mjs) and the loopback rule for the key set URL.
// The full conformance scenario runs in modelcontextprotocol/conformance (sep-9997-call-statements); these tests
// check the fixture's four outcomes in process, on both protocol eras.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SigningKey } from "../src/statement.mjs";
import {
  CALL_STATEMENT_KEY, INVOCATION_ID_KEY, callStatements, callStatementsClient, isKeysUrl, newInvocationId,
  supportsStatements,
} from "../src/extension.mjs";
import {
  FIXTURE_TASK_RUNS_TOOL, FIXTURE_TASK_TOOL, FIXTURE_TOOL, KEYS_PATH, conformanceFixture, fixtureHandler,
} from "../src/conformance-fixture.mjs";
import { REPLAY_KEY } from "../src/extension.mjs";

describe("key set URL", () => {
  test("HTTPS anywhere, plain HTTP only to a loopback host", () => {
    for (const ok of ["https://keys.example/k", "http://localhost:3410/k", "http://127.0.0.1/k", "http://[::1]:8/k"])
      assert.equal(isKeysUrl(ok), true, ok);
    for (const bad of ["http://keys.example/k", "http://127.0.0.2/k", "http://localhost.example/k", "ftp://localhost/k",
      "", undefined, "not a url"])
      assert.equal(isKeysUrl(bad), false, String(bad));
  });

  test("the server accepts a loopback HTTP keys URL and refuses plain HTTP elsewhere", () => {
    const observerKey = SigningKey.generate("k1");
    assert.doesNotThrow(() => callStatements({ observerKey, observedBy: "s", keysUrl: "http://localhost:3410/k" }));
    assert.throws(() => callStatements({ observerKey, observedBy: "s", keysUrl: "http://keys.example/k" }), /HTTPS/);
  });

  test("client-side discovery stays strict: a server cannot point a client at its own localhost", () => {
    const fake = keys => ({ getServerCapabilities: () => ({ extensions: {
      "io.modelcontextprotocol/call-statements": { revision: "0.6", keys } } }) });
    assert.equal(supportsStatements(fake("https://keys.example/k")), true);
    assert.equal(supportsStatements(fake("http://localhost:3410/k")), false);
  });
});

for (const era of ["legacy", "modern"]) {
  test(`fixture outcomes (${era})`, async () => {
    const origin = "http://localhost:3410";
    const handler = fixtureHandler(conformanceFixture({ origin }));
    const fetch = (url, init) => handler(new Request(url, init));
    const keys = await (await fetch(`${origin}${KEYS_PATH}`)).json();
    assert.deepEqual(keys.keys[0].roles, ["observer"]);
    const client = new Client({ name: "t", version: "0" }, {
      extensions: [callStatementsClient()],
      ...(era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {}),
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { fetch }));
    const call = async args => (await client.callTool({ name: FIXTURE_TOOL, arguments: args,
      _meta: { [INVOCATION_ID_KEY]: newInvocationId() } }))._meta?.[CALL_STATEMENT_KEY];
    const done = await call({ outcome: "completed", effects: 2 });
    assert.deepEqual([done.disposition, done.effect_count], ["completed", 2]);
    const refused = await call({ outcome: "not_executed" });
    assert.deepEqual([refused.disposition, refused.effect_count], ["not_executed", 0]);
    const failed = await call({ outcome: "failed_after_effects", effects: 1 });
    assert.deepEqual([failed.disposition, failed.effect_count], ["failed_after_effects", 1]);
    assert.equal(await call({ outcome: "unknown" }), undefined);
    const noBasisId = newInvocationId();
    const noBasis = await client.callTool({ name: FIXTURE_TOOL, arguments: { outcome: "no_basis" }, _meta: { [INVOCATION_ID_KEY]: noBasisId } });
    assert.notEqual(noBasis.isError, true);
    assert.equal(noBasis._meta?.[CALL_STATEMENT_KEY], undefined, "a success with nothing known about its effects gets no statement");
    await assert.rejects(client.readResource({ uri: `amep-receipt://${noBasisId}` }), "and none is recoverable");
    await client.close();
  });

  test(`fixture task tool: a repeat returns the same task, marked as a replay, and runs once (${era})`, async () => {
    const origin = "http://localhost:3410";
    const handler = fixtureHandler(conformanceFixture({ origin }));
    const fetch = (url, init) => handler(new Request(url, init));
    const client = new Client({ name: "t", version: "0" }, {
      extensions: [callStatementsClient()],
      ...(era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {}),
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { fetch }));
    const raw = params => client.request({ method: "tools/call", params }, z.any());
    const id = newInvocationId();
    const params = { name: FIXTURE_TASK_TOOL, arguments: { run: id, ms: 0 }, task: { ttl: 60000 }, _meta: { [INVOCATION_ID_KEY]: id } };
    const first = await raw(params);
    assert.equal(first._meta?.[REPLAY_KEY], undefined, "the answer that creates the task is not a replay");
    assert.equal(first._meta?.[CALL_STATEMENT_KEY], undefined, "and carries no statement");
    await new Promise(r => setTimeout(r, 50));
    const again = await raw(params);
    assert.equal(again.task.taskId, first.task.taskId);
    const replay = again._meta[REPLAY_KEY];
    assert.deepEqual([replay.replayed, replay.status, again.task.status], [true, "completed", "completed"], "refreshed from the task store");
    assert.ok(!Number.isNaN(Date.parse(replay.as_of)));
    const runs = await client.callTool({ name: FIXTURE_TASK_RUNS_TOOL, arguments: { run: id } });
    assert.deepEqual(JSON.parse(runs.content[0].text), { run: id, runs: 1 });
    const recovered = JSON.parse((await client.readResource({ uri: `amep-receipt://${id}` })).contents[0].text).call_statement;
    assert.deepEqual([recovered.task, recovered.disposition, recovered.effect_count], [first.task.taskId, "completed", 1]);
    await client.close();
  });
}
