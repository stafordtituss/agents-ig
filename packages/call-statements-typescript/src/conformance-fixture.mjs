// A server for the MCP conformance suite's call statements scenario (`sep-9997-call-statements` in
// modelcontextprotocol/conformance; 9997 is a placeholder number until the proposal has a SEP).
//
// It installs the extension and one diagnostic tool, `call_statements_conformance_fixture`, which takes
// `{ outcome, effects }` and does what it is told:
//   completed             execute `effects` effects (default 1) and return a normal result
//   not_executed          refuse before executing anything (throws NotExecuted)
//   failed_after_effects  execute `effects` effects (default 1), then return a tool error
//   unknown               return a tool error with nothing recorded, so the outcome is unknown and no statement is signed
//   no_basis              return a normal result with nothing recorded and no affirmation: the server doesn't know
//                         whether the call had effects, so no statement is signed (proposal, requirement 4)
// The effects are counted, not real.
//
// For "Composition with Tasks" it also has `call_statements_conformance_task`, taking `{ run, ms }`: called with
// `params.task`, it creates a task that executes one effect and completes after `ms` milliseconds (default 20), and
// answers with the task handle (`{ task: { taskId, status, ... } }`). Each run of its handler is counted under `run`, and
// `call_statements_conformance_task_runs`, taking `{ run }`, answers `{"run": ..., "runs": n}` as text, so a repeat that
// executed again is visible. The fixture keeps the tasks in memory and passes them to the extension as its task store,
// so the answer to a repeat reports the task's current status.
//
// It serves on localhost over plain HTTP. The proposal types the key set URL as HTTPS; the extension accepts plain
// HTTP to a loopback host on the server side only, as OAuth does for loopback redirect URIs (RFC 8252 section 7.3),
// and the conformance scenario accepts it only when the server under test is itself on a loopback host.
//   - /mcp: the 2026-07-28 era per request (createMcpHandler), and the 2025 era over a sessionful streamable HTTP
//     transport, since a stateless 2025-era client has nowhere to keep its initialize-time capabilities;
//   - /.well-known/call-statement-keys.json: the JWK Set.
//
// Run:
//   PORT=3410 node src/conformance-fixture.mjs
// and point the suite at it:
//   node dist/index.js server --url http://localhost:3410/mcp --scenario sep-9997-call-statements
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  McpServer, WebStandardStreamableHTTPServerTransport, createMcpHandler, isLegacyRequest,
} from "@modelcontextprotocol/server";
import { SigningKey } from "./statement.mjs";
import { z } from "zod";
import { NotExecuted, callStatements, recordEffect, recordNoEffect } from "./extension.mjs";
import { jwkSet, toJwk } from "./keys.mjs";

export const FIXTURE_TOOL = "call_statements_conformance_fixture";
export const FIXTURE_TASK_TOOL = "call_statements_conformance_task";
export const FIXTURE_TASK_RUNS_TOOL = "call_statements_conformance_task_runs";
export const KEYS_PATH = "/.well-known/call-statement-keys.json";

/** The MCP server factory, the shared extension instance and the published JWK Set. */
export function conformanceFixture({ origin, observerKey = SigningKey.generate("fixture-observer-1", ["observer"]) }) {
  const now = Math.floor(Date.now() / 1000);
  // The fixture's tasks, by id: what a task store would return for them.
  const tasks = new Map();
  const runs = new Map();
  const taskStore = { get: async taskId => tasks.get(taskId) };
  const evidence = callStatements({ observerKey, observedBy: "server:call-statements-fixture", keysUrl: `${origin}${KEYS_PATH}`,
    taskStore });
  const jwks = jwkSet(toJwk(observerKey, { nbf: now - 60, exp: now + 7 * 86400, revoked: false }));
  const factory = () => {
    const mcp = new McpServer({ name: "call-statements-fixture", version: "0.1.0" }, { extensions: [evidence] });
    mcp.registerTool(FIXTURE_TOOL, {
      description: "Conformance fixture: performs the outcome it is asked for, with counted effects.",
      inputSchema: z.object({
        outcome: z.enum(["completed", "not_executed", "failed_after_effects", "unknown", "no_basis"]).optional(),
        effects: z.number().int().min(0).max(100).optional(),
      }),
    }, async ({ outcome = "completed", effects }) => {
      const n = effects ?? 1;
      const act = () => { for (let i = 0; i < n; i++) recordEffect("fixture.effect", `fixture:effect/${i}`, "write_local"); };
      switch (outcome) {
        case "not_executed":
          throw new NotExecuted("refused by the fixture before executing anything");
        case "failed_after_effects":
          act();
          return { isError: true, content: [{ type: "text", text: `failed after ${n} effect(s)` }] };
        case "unknown":
          return { isError: true, content: [{ type: "text", text: "downstream system crashed; outcome unknown" }] };
        case "no_basis":
          // Succeeds without recording effects or affirming it had none: nothing tells the server it had no effects.
          return { content: [{ type: "text", text: "done; effects not recorded" }] };
        default:
          act();
          if (n === 0) recordNoEffect();   // the fixture knows it executed nothing: completed with 0
          return { content: [{ type: "text", text: `completed with ${n} effect(s)` }] };
      }
    });
    mcp.registerTool(FIXTURE_TASK_TOOL, {
      description: "Conformance fixture: creates a task that executes one counted effect and completes.",
      inputSchema: z.object({ run: z.string().max(256).optional(), ms: z.number().int().min(0).max(5000).optional() }),
    }, async ({ run = "", ms = 20 }) => {
      runs.set(run, (runs.get(run) ?? 0) + 1);
      const at = new Date().toISOString();
      const task = { taskId: `fixture-task-${randomUUID()}`, status: "working", createdAt: at, lastUpdatedAt: at, ttl: 60000 };
      tasks.set(task.taskId, { ...task });
      setTimeout(async () => {
        await evidence.runTask(task.taskId, async () => {
          recordEffect("fixture.task", `fixture:task/${task.taskId}`, "write_local");
          return { content: [{ type: "text", text: "task completed with 1 effect" }] };
        });
        tasks.set(task.taskId, { ...task, status: "completed", lastUpdatedAt: new Date().toISOString() });
      }, ms);
      return { task, content: [] };
    });
    mcp.registerTool(FIXTURE_TASK_RUNS_TOOL, {
      description: "Conformance fixture: how many times the task tool's handler ran for one run key.",
      inputSchema: z.object({ run: z.string().max(256).optional() }),
    }, async ({ run = "" }) => ({ content: [{ type: "text", text: JSON.stringify({ run, runs: runs.get(run) ?? 0 }) }] }));
    return mcp;
  };
  return { factory, evidence, jwks };
}

/** A fetch-style handler: modern traffic per request, legacy traffic over sessions, and the key set. */
export function fixtureHandler(fixture) {
  const modern = createMcpHandler(fixture.factory, { legacy: "reject" });
  const sessions = new Map();

  async function legacy(request) {
    const id = request.headers.get("mcp-session-id");
    if (id) {
      const t = sessions.get(id);
      if (!t) return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Session not found" } }),
        { status: 404, headers: { "content-type": "application/json" } });
      if (request.method === "DELETE") sessions.delete(id);
      return t.handleRequest(request);
    }
    const t = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: sid => { sessions.set(sid, t); },
    });
    await fixture.factory().connect(t);
    return t.handleRequest(request);
  }

  return async request => {
    const url = new URL(request.url);
    if (url.pathname === KEYS_PATH && request.method === "GET")
      return new Response(JSON.stringify(fixture.jwks), { headers: { "content-type": "application/json" } });
    if (url.pathname !== "/mcp") return new Response("not found", { status: 404 });
    return (await isLegacyRequest(request.clone())) ? legacy(request) : modern.fetch(request);
  };
}

/** Adapt a fetch-style handler to node's http server, streaming the response (SSE included). */
function nodeAdapter(handler, origin) {
  return async (req, res) => {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
      const response = await handler(new Request(new URL(req.url, origin), {
        method: req.method, headers, body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
      }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (!response.body) return res.end();
      for await (const chunk of response.body) res.write(chunk);
      res.end();
    } catch (e) {
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
      res.end(String(e?.message ?? e));
    }
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 3410);
  const origin = `http://localhost:${port}`;
  const handler = fixtureHandler(conformanceFixture({ origin }));
  createServer(nodeAdapter(handler, origin))
    .listen(port, "localhost", () => console.log(`call statements conformance fixture on ${origin}/mcp`));
}
