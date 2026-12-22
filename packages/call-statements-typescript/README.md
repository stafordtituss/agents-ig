# call-statements (TypeScript)

Reference implementation of the MCP extension `io.modelcontextprotocol/call-statements`, **revision 0.6**, proposed in [modelcontextprotocol/agents-ig#31](https://github.com/modelcontextprotocol/agents-ig/pull/31). It runs on the MCP TypeScript SDK's extension API (`{ id, setup(ctx) }`, typescript-sdk#2820), which ships in `@modelcontextprotocol/server` and `@modelcontextprotocol/client` **2.5.0**.

For each tool call a client opts in for, a server that installs the extension signs one **call statement**:
- whether the call ran: `completed`, `not_executed` or `failed_after_effects`;
- how many effects it executed;
- the SHA-256 digest of the arguments exactly as the server received them;
- for a call run as a task, the task identifier.

The extension grew out of AMEP, the Agentic Mandate Evidence Protocol (see [Origin](#origin)).

The server stores the statement before it returns the result, so a client whose response was lost can fetch it. Anyone holding the statement can check it offline against the server's published key set.

**Status: experimental.** The SDK's extension API is itself experimental, and the proposal has not been accepted. The package is not published yet (`"private": true`); releases will be cut from this folder with package-specific tags.

## Origin

This extension grew out of the Agentic Mandate Evidence Protocol (AMEP), by Staford Titus Selvaraj: <https://github.com/stafordtituss/amep>. The call statement is the one AMEP defines in spec section 5.14, and AMEP's `packages/mcp-evidence` was the extension's first implementation. It was proposed in #31 as the **AMEP Evidence Extension**, with the identifier `io.github.stafordtituss/amep-evidence` in revisions 0.3 and 0.4, and took the reserved `io.modelcontextprotocol/call-statements` identifier in revision 0.5, so that it can become an official extension. The statement, its signing input and the meaning of each field didn't change with the name. The statements this package signs are AMEP evidence. The signed bytes keep AMEP's domain separator, `"AMEP-v0.3" 0x00 "call_statement" 0x00`, which is part of the extension's wire format.

This package doesn't depend on AMEP. Its statements are byte-identical to those of AMEP's own implementation (`packages/mcp-evidence` there) for the same key and inputs, and AMEP's verifiers accept them. The tests check this: `test/vectors.test.mjs` against vectors that AMEP's package generated, and `test/cross-check.test.mjs` live against `@stafordtituss/amep`, which is a dev dependency only.

## Install

Until the first release, use it from this folder:

```bash
cd packages/call-statements-typescript
npm install
npm test
```

`@modelcontextprotocol/server` and `@modelcontextprotocol/client` (2.5.0 or later) are peer dependencies. Node 20 or later.

## Names and negotiation

| | |
|---|---|
| Extension | `io.modelcontextprotocol/call-statements` |
| Request `_meta` | `io.modelcontextprotocol/invocation-id` |
| Result `_meta` | `io.modelcontextprotocol/call-statement` |
| Server settings | `{ "revision": "0.6", "receiptRecovery": "amep-receipt://{invocation}", "keys": "https://…" }`, `receiptRecovery` optional |
| Client settings | `{ "revision": "0.6", "wantsReceipts": true }` |

- **Protocol `2026-07-28` and later:** the server advertises its settings in `server/discover`. The client sends its settings on each request, in `_meta["io.modelcontextprotocol/clientCapabilities"]`, and those are authoritative for that request.
- **Protocol `2025-11-25` and earlier:** both sides use `capabilities.extensions` in `initialize`. Served statelessly over HTTP, a 2025-era client gets no statements, because no session holds its `initialize` capabilities (`test/stateless.test.mjs`).
- A peer that advertises another revision is treated as not supporting the extension.

## Server

```js
import { McpServer } from "@modelcontextprotocol/server";
import { SigningKey, callStatements, recordEffect, recordNoEffect, NotExecuted, jwkSet, toJwk } from "@modelcontextprotocol/call-statements";

const observerKey = SigningKey.fromPem(pem, "tickets-observer-1", ["observer"]);   // Ed25519, PKCS#8
const statements = callStatements({ observerKey, observedBy: "server:tickets.example",
  keysUrl: "https://tickets.example/.well-known/call-statement-keys.json" });
const mcp = new McpServer({ name: "tickets", version: "1.0.0" }, { extensions: [statements] });

// Serve this at keysUrl: a JWK Set (RFC 7517) with roles, nbf/exp and revoked.
const published = jwkSet(toJwk(observerKey, { nbf: 1767225600, exp: 1798761600, revoked: false }));

mcp.registerTool("update_ticket", { inputSchema }, async ({ ticket_id, status }) => {
  if (locked(ticket_id)) throw new NotExecuted("ticket is locked");   // refused before acting: signed not_executed
  await tickets.update(ticket_id, status);
  recordEffect("tickets.update", ticket_id);                          // counted in effect_count
  return { content: [{ type: "text", text: "updated" }] };
});

// A tool with no effects says so: with MCP's readOnlyHint annotation, or with recordNoEffect() during the call.
mcp.registerTool("get_ticket", { inputSchema, annotations: { readOnlyHint: true } }, async ({ ticket_id }) => read(ticket_id));
```

Tools stay ordinary `registerTool` tools. The extension wraps `tools/call` with `ctx.use(...)` and only adds the statement to the result's `_meta`. It digests the raw request, so `args_digest` covers the arguments as sent, before schema defaults (`test/raw-arguments.test.mjs`).

Arguments holding a number outside I-JSON (magnitude above 2^53 − 1, or not finite, such as `1e400`) can't be digested the same way by every implementation (AMEP spec 12.1, "Number range"). `1e400` is the worst case: JavaScript parses it to `Infinity`, which `JSON.stringify` then writes as `null`, so a careless pipeline changes the value's type, not only its precision. The call still runs, and the statement carries `args_unbound: "non_ijson_number"` instead of `args_digest`, with `args_unbound_paths`: the JSON Pointer (RFC 6901) of each such number, sorted by UTF-16 code units, never the number itself (`{ order: { lines: [{ qty: 1 }, { qty: 2 ** 60 }] } }` gives `["/order/lines/1/qty"]`). Both are signed.

What that proves depends on who checks. The caller, holding the arguments it sent, gets `argumentsBound: false` and `argsUnboundPaths` from `checkStatement` only when its own numbers outside I-JSON sit at exactly those paths: the binding is not established, which is never a mismatch. If the arguments it sent hold no such number, or hold them elsewhere (a hop moved one, or added one at a new path), the server received other arguments, and step 2 fails as a rewrite. A third party holding only the statement can't verify any of that: for it, no binding was established, for a reason the signer asserts (`test/no-effects-and-numbers.test.mjs`).

Options:
- `receiptRecovery: false` serves no statements through `resources/read` and leaves `receiptRecovery` out of the settings.
- `store` replaces the in-memory `MemoryStatementStore` with a durable one, with the same `put(id, statement)` / `get(id)` interface. A production server documents how long it keeps statements.
- `keysUrl` must be HTTPS. Plain HTTP is accepted only to a loopback host (`localhost`, `127.0.0.1`, `[::1]`), as for OAuth loopback redirect URIs (RFC 8252 section 7.3), so a server can run and be tested locally. Clients stay strict: `supportsStatements` and `fetchKeySet` require HTTPS.

### When "nothing was executed" is signed

`not_executed` is signed only when the server knows the tool did not run: it threw `NotExecuted` before acting. A tool that ran and forgot `recordEffect` must never get a signed claim that nothing ran.

A normal result with no effect recorded is `completed` with `effect_count` 0 only when the server knows the tool has no effects, and the statement says how it knows in `effects_basis`, inside the signature:
- `tool_affirmed`: the tool called `recordNoEffect()` during the call (this wins when both apply, as the claim about this call);
- `declared_readonly`: the tool is registered with MCP's `readOnlyHint: true` annotation, a hint given at registration.

Neither is proof that nothing happened: only `ledger_observed`, an effect ledger independent of the tool, would be, and this package has none, so it never signs that. `checkStatement` returns the basis as `effectsBasis` with every completed/0 outcome, so a hint never reads as proof, and treats a completed/0 statement without a known `effects_basis`, or one that carries it with any other outcome, as malformed (step 4). `effects_basis`, `args_unbound_paths` and the unattested grade below were suggested by Brandon (Voicescape) in review of the proposal.

Otherwise, and for an error result with nothing recorded (the SDK turns a thrown tool error into an error result before middleware sees it), the outcome is unknown, so **no statement is signed or stored** (`test/failure-window.test.mjs`, `test/no-effects-and-numbers.test.mjs`). Effects recorded and then an error give `failed_after_effects` with the count. Effects recorded in a call that also called `recordNoEffect()` are a tool bug: the effects are signed, with no `effects_basis`, and the `report` option (default `console.warn`) is told.

No statement is never "nothing happened". `StatementClient` grades a call that came back without one as unattested (`{ established: false, reason: "no statement returned: unattested" }`), and never infers `not_executed` from the silence.

### Calls run as tasks

The proposal's "Composition with Tasks". The SDK carries the Tasks wire types but leaves running tasks to the server, so the extension provides two pieces and the server's task runner supplies the rest:
- **One task per invocation.** For a task-augmented `tools/call` (`params.task`), the invocation id is the idempotency key for task creation. A repeat returns the existing task, even when repeats arrive together. A repeat with other arguments is rejected with `InvalidParams`. Direct calls are not deduplicated; a lost direct response is recovered with `resources/read`.
- **The statement at the terminal status.** The response that creates the task carries no statement. The task runner executes the work through `statements.runTask(taskId, work)`. At the end it signs the statement with `task` set to the task id, inside the signature, stores it under the invocation id so it outlives the task, and returns the final result with the statement in `_meta`.

```js
const final = await statements.runTask(taskId, async () => {
  recordEffect("tickets.update", "4821");
  return { content: [{ type: "text", text: "closed" }] };
});
```

A thrown `NotExecuted` ends the task as `not_executed`. Any other throw ends it with no statement.

A repeat of an accepted invocation id returns the task handle, never the result. Without a task store, that's the handle from creation time, so its `status` can be stale: a repeat after the task completed still says `working`, and the client learns the current status with `tasks/get`. Pass `taskStore` (anything with `get(taskId, { principal })`, such as SDK 2.6.0's `TaskStore`) and the repeat carries the task's current `status`, `statusMessage` and `lastUpdatedAt`. `taskPrincipal` sets the principal, by default the OAuth client id with the token subject, as the SDK's Tasks extension reads it. A task the store doesn't return, or a store that throws, leaves the creation-time handle. Either way the answer is marked as a replay, in `_meta["io.modelcontextprotocol/invocation-replay"]` as `{ replayed: true, status, as_of }`: `status` is the status the handle reports, and `as_of` is when the server recorded the creation-time handle, or when it read the store for this answer, so "working when created" is never read as "working now". The answer that creates the task carries no marker. A client should take no status as current beyond its `as_of`, and should read a repeat's answer without the marker, from a server written before revision 0.6, as a status of unknown age. Found by Maxim Frolov on SDK 2.6.0 (agents-ig#31); naming the state was Brandon's (Voicescape) pin.

## Client

```js
import { Client } from "@modelcontextprotocol/client";
import { callStatementsClient, supportsStatements, StatementClient } from "@modelcontextprotocol/call-statements";

const client = new Client(info, { extensions: [callStatementsClient()] });
// after connecting:
if (supportsStatements(client)) {
  const sc = new StatementClient(client, await StatementClient.discoverKeys(client));
  await sc.callTool("update_ticket", { ticket_id: "4821", status: "closed" });
  sc.outcome(sc.lastInvocationId);   // { established: true, disposition: "completed", effectCount: 1 }
}
```

- **Invocation ids.** `newInvocationId()` gives `i-` and 128 CSPRNG bits in base64url. It is a nonce: nobody recomputes it. The value checkers recompute is `args_digest`.
- **Checking.** `checkStatement(statement, { invocationId, args, keys })` follows the proposal's four steps: the invocation id; the arguments digest; the key (in the set, same `alg`, `observer` role, not revoked, inside `nbf`–`exp` at the statement's `t`) and the signature; then the disposition and count. A statement that fails a step is not evidence, and `StatementClient` records why in `rejected` and `outcome(id)`. One that fails only step 2 is genuine but covers other arguments: something between client and server changed the call.
- **Recovery.** After a lost response, `StatementClient` reads `resources/read` at the server's `receiptRecovery` URI. If the statement can't be recovered, the outcome is **not established**: never evidence that the call did not run, nor that it did.

### Signatures: Ed25519 only

The signature covers `"AMEP-v0.3" 0x00 "call_statement" 0x00` followed by the RFC 8785 (JCS) form of the statement without `proof`; `proof.v` is `2`. Acceptance is strict: canonical `R` and `S`, no small-order keys. The proposal makes ML-DSA-65 optional, and this package doesn't implement it: a statement with another algorithm is not evidence, recorded as `unsupported algorithm: <alg>`.

## Conformance

The conformance scenario `sep-9997-call-statements` (9997 is a placeholder until the proposal has a SEP number) is in [modelcontextprotocol/conformance#640](https://github.com/modelcontextprotocol/conformance/pull/640). The package bundles a fixture server for it. Its tool `call_statements_conformance_fixture` takes `{ outcome, effects }` and does what it is told (`completed`, `not_executed`, `failed_after_effects`, `unknown`, which signs nothing, or `no_basis`, a success with nothing recorded, which signs nothing either). `call_statements_conformance_task` creates a task that executes one effect and completes, so the scenario can repeat its invocation id, and `call_statements_conformance_task_runs` says how many times its handler ran. It serves both protocol eras on `/mcp` and its JWK Set at `/.well-known/call-statement-keys.json`, over plain HTTP on localhost.

```bash
PORT=3410 npm run fixture
```

Then, in a checkout of the conformance repository with that pull request's branch, built:

```bash
node dist/index.js server --url http://localhost:3410/mcp --scenario sep-9997-call-statements --spec-version 2026-07-28 --force
```

```bash
node dist/index.js server --url http://localhost:3410/mcp --scenario sep-9997-call-statements --spec-version 2025-11-25 --force
```

Both pass 30 of 30 checks, including the no-statement row for `no_basis` and the two rows for a repeated task invocation. (`--force` because an extension scenario is not on the spec timeline.)

## Tests

```bash
npm test
```

120 tests. They run real MCP sessions on both protocol eras (`initialize`, and `2026-07-28` with `server/discover`), over in-memory, HTTP and stdio transports, and cover:
- the key set and each step of checking a statement, including an ML-DSA-65 statement, which is not evidence;
- recovery, and the cases where it fails;
- the failure window between an effect and `recordEffect`;
- when a call with no effect recorded is signed (`readOnlyHint`, `recordNoEffect()`, a refusal, or nothing) and its `effects_basis`, and arguments holding a number outside I-JSON (`args_unbound`, `args_unbound_paths`, and a rewrite that moves a big number);
- calls run as tasks, including a repeat after completion with and without `taskStore` (`test/tasks.test.mjs` drives the middleware directly, since the SDK runs no tasks itself);
- the conformance fixture's outcomes, and a repeat of its task tool's invocation id;
- byte-identical statements with AMEP's implementation (`test/vectors.test.mjs`, and `test/cross-check.test.mjs`, which is skipped when the dev dependency `@stafordtituss/amep` isn't installed). `npm run vectors` regenerates the vectors.

## License

Apache-2.0, as the rest of this repository.
