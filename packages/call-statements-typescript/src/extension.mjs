// The MCP extension `io.modelcontextprotocol/call-statements` (revision 0.6, modelcontextprotocol/agents-ig#31), on
// the MCP TypeScript SDK's extension API (`{ id, setup(ctx) }`, typescript-sdk#2820). The call statement is AMEP's
// (Agentic Mandate Evidence Protocol, spec 5.14; https://github.com/stafordtituss/amep), where the extension started.
//
// Server side: `callStatements(options)` is a server extension. Its setup advertises the extension with
// `ctx.capability(...)`, registers statement recovery as a resource template (unless turned off), and wraps
// `tools/call` with `ctx.use(...)`. Tools stay plain `mcp.registerTool` tools; they report each effect they actually
// execute with `recordEffect(...)`, on the execution path, as it happens. Around each call the middleware:
//   1. digests the arguments exactly as the client sent them (the raw request, before schema validation). Arguments
//      holding a number outside I-JSON (beyond +/-(2^53 - 1), or not finite) can't be digested the same way by every
//      implementation: the statement then carries `args_unbound: "non_ijson_number"` instead of `args_digest`, with
//      `args_unbound_paths`, the JSON Pointer of each such number (never its value), and the call is never failed for it;
//   2. signs one call statement: whether the call ran, how many effects it had, and that digest. "Nothing was
//      executed" (not_executed) is signed only when the server knows the tool did not run: it refused before acting
//      by throwing `NotExecuted`. A normal result with no effect recorded is `completed` with `effect_count` 0 only
//      when the server knows the tool has no effects, and the statement says how it knows in `effects_basis`:
//      `tool_affirmed` when the tool called `recordNoEffect()` during the call, else `declared_readonly` when it is
//      registered with `readOnlyHint: true`. Neither is proof that nothing happened. Otherwise "nothing recorded" may
//      mean "forgot to record", so the outcome is unknown and no statement is signed, as for an error result with
//      nothing recorded (the SDK turns thrown errors into error results before middleware sees them);
//   3. stores the statement before the result is returned, so a client whose response was lost can fetch it with
//      resources/read at the advertised `receiptRecovery` URI;
//   4. returns it in the result's `_meta` under `io.modelcontextprotocol/call-statement`.
// It does so only when the client advertised revision 0.6 with `wantsReceipts: true`, and the request carries an
// invocation id under `io.modelcontextprotocol/invocation-id`.
//
// Calls run as tasks (proposal, "Composition with Tasks"). A task-augmented `tools/call` (params.task) gets no statement
// in the response that creates the task. The invocation id is the idempotency key for task creation: a repeat of an
// accepted invocation id returns the existing task and never creates a second one, and a repeat whose arguments differ
// is rejected. The server's task runner executes the work through `extension.runTask(taskId, work)`, which signs the
// statement at the terminal status, naming the task in `task`, stores it under the invocation id (so it outlives the
// task and stays recoverable), and returns the final result with the statement in its `_meta`.
//
// Client side: `callStatementsClient()` is a client extension that advertises `wantsReceipts`; `statementSettings()`
// and `supportsStatements()` let a client discover, before calling any tool, whether a server signs call statements.
// Checking statements and recovering lost ones is in client.mjs.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { ProtocolError, ProtocolErrorCode, ResourceTemplate } from "@modelcontextprotocol/server";
import { argsBinding, callStatementBody } from "./statement.mjs";

export const EXTENSION_ID = "io.modelcontextprotocol/call-statements";
export const INVOCATION_ID_KEY = "io.modelcontextprotocol/invocation-id";
export const CALL_STATEMENT_KEY = "io.modelcontextprotocol/call-statement";
export const CLIENT_CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
export const REVISION = "0.6";
export const RECOVERY_SCHEME = "amep-receipt";   // the URI scheme in the proposal's example settings
export const RECOVERY_TEMPLATE = `${RECOVERY_SCHEME}://{invocation}`;

const MAX_ID_LENGTH = 256;

/** Loopback hosts, for which a plain-HTTP key set URL is accepted. */
export const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/**
 * True for an HTTPS URL, or plain HTTP to a loopback host. The proposal types `keys` as an HTTPS URL; as for
 * loopback redirect URIs in OAuth (RFC 8252 section 7.3), a server's operator may configure plain HTTP to localhost
 * so the server can run and be tested locally. Only the server side accepts it: client-side discovery
 * (`supportsStatements`) and `fetchKeySet` still require HTTPS.
 */
export function isKeysUrl(value) {
  if (typeof value !== "string") return false;
  try {
    const u = new URL(value);
    return u.protocol === "https:" || (u.protocol === "http:" && LOOPBACK_HOSTS.includes(u.hostname));
  } catch {
    return false;
  }
}

/**
 * A fresh invocation identifier: `i-` followed by 128 bits from the CSPRNG in base64url (22 characters), as in the
 * proposal's example. It is a nonce: generated before the call, never computed from it, and never recomputed.
 */
export const newInvocationId = () => `i-${randomBytes(16).toString("base64url")}`;

// The call in progress: the effects its tool recorded, and whether it refused before acting. AsyncLocalStorage keeps
// concurrent tool calls apart.
const recording = new AsyncLocalStorage();

/**
 * Called by a tool to report an effect it actually executed, as it executes it. The statement counts these
 * (`effect_count`); revision 0.6 carries only the count, so the arguments (any description of the effect, for
 * example `recordEffect("tickets.update", "tickets/4821")`) are kept for the call but not signed. Outside a call that
 * asked for a statement it does nothing.
 */
export function recordEffect(...detail) {
  const call = recording.getStore();
  if (call) call.effects.push(detail);
}

/**
 * Called by a tool, during the call, to affirm that the call has no effects (a lookup, a validation, a dry run).
 * Without it, or the tool's `readOnlyHint: true` annotation, a normal result with nothing recorded gets no statement:
 * the server can't tell "had no effects" from "forgot to record them". Effects recorded in the same call are a tool
 * bug: the effects are signed, and the extension reports it.
 */
export function recordNoEffect() {
  const call = recording.getStore();
  if (call) call.noEffect = true;
}

/**
 * Thrown by a tool that refuses before doing anything (validation failed, a precondition wasn't met): the only error
 * the extension reports as "nothing was executed". Throw it before any effect, never after one. Creating it marks the
 * call in progress as refused, because the SDK turns the thrown error into an error result before middleware sees it.
 */
export class NotExecuted extends Error {
  constructor(message = "refused before execution") {
    super(message);
    this.name = "NotExecuted";
    const call = recording.getStore();
    if (call && call.effects.length === 0) call.refused = true;
  }
}

/**
 * Where a server keeps the statements of recent calls, so a client whose response was lost can fetch them. The
 * default keeps the most recent `max` calls in memory; a production server supplies a durable store with the same
 * interface and documents its retention period.
 */
export class MemoryStatementStore {
  #m = new Map();
  constructor({ max = 10_000 } = {}) { this.max = max; }
  async put(invocationId, statement) {
    this.#m.delete(invocationId);
    this.#m.set(invocationId, statement);
    while (this.#m.size > this.max) this.#m.delete(this.#m.keys().next().value);
  }
  async get(invocationId) { return this.#m.get(invocationId); }
}

/**
 * The extension settings the client advertised for this request, or undefined.
 * - Protocol 2026-07-28 and later: each request carries the client's capabilities in
 *   `_meta["io.modelcontextprotocol/clientCapabilities"]`, which is authoritative for that request.
 * - Protocol 2025-11-25 and earlier: the client advertised them once, in `initialize`.
 */
function clientSettings(request, ctx, server) {
  const envelope = ctx?.mcpReq?.envelope ?? request?.params?._meta;
  if (envelope && CLIENT_CAPABILITIES_KEY in envelope) return envelope[CLIENT_CAPABILITIES_KEY]?.extensions?.[EXTENSION_ID];
  return server.getClientCapabilities()?.extensions?.[EXTENSION_ID];
}

/** True when a client's settings ask for statements under a revision this implementation knows. */
const wantsStatements = s => !!(s && typeof s === "object" && s.revision === REVISION && s.wantsReceipts === true);

/**
 * The server half, as an MCP server extension: `new McpServer(info, { extensions: [callStatements({...})] })`.
 *
 * @param {object} o
 * @param {import("./statement.mjs").SigningKey} o.observerKey  this server's Ed25519 signing key, with the `observer`
 *   role. Publish it in the JWK Set at `keysUrl` (see `toJwk` and `jwkSet`).
 * @param {string} o.observedBy  identifier of this server, for example `server:tickets.example`
 * @param {string} o.keysUrl     HTTPS URL where this server publishes its JWK Set (plain HTTP only for a loopback host)
 * @param {boolean} [o.receiptRecovery]  serve statements through resources/read (default true); false omits
 *   `receiptRecovery` from the settings
 * @param {object} [o.store]     statement store with async put(id, statement) / get(id); in memory by default
 * @param {() => number} [o.now] seconds since the epoch, for `t` (default: the system clock)
 * @param {(message: string, detail: object) => void} [o.report] told about tool bugs, such as effects recorded in a
 *   call that also affirmed it had none (default: console.warn)
 * @param {{ get(taskId: string, access?: { principal?: string }): Promise<object | undefined> }} [o.taskStore] the
 *   server's task store. When given, a repeat of an accepted invocation id returns the task's current status
 *   instead of the one it had at creation, and names it (see `currentTaskHandle`).
 * @param {(requestCtx: object) => string | undefined} [o.taskPrincipal] the principal for `taskStore.get` (default:
 *   the OAuth client id with the token subject, as the SDK's Tasks extension reads it; see `defaultTaskPrincipal`)
 */
export function callStatements({ observerKey, observedBy, keysUrl, receiptRecovery = true, store = new MemoryStatementStore(),
  now = () => Math.floor(Date.now() / 1000), report = (message, detail) => console.warn(`call-statements: ${message}`, detail),
  taskStore, taskPrincipal = defaultTaskPrincipal }) {
  if (!observerKey?.roles?.includes("observer")) throw new Error("observerKey must hold the observer role");
  if (typeof observerKey.publicEntry !== "function" || observerKey.publicEntry().alg !== "Ed25519")
    throw new Error("observerKey must be an Ed25519 key: this implementation signs with Ed25519 only");
  if (typeof observedBy !== "string" || !observedBy) throw new Error("observedBy must be a non-empty string");
  if (!isKeysUrl(keysUrl)) throw new Error("keysUrl must be an HTTPS URL (or plain HTTP to localhost)");
  let counter = 0;
  // Task-augmented calls: invocation id -> { argsDigest, response (a promise of the task-creating result) }, and
  // task id -> the call that created it, until the task's statement is signed.
  const accepted = new Map(), pending = new Map();
  // Signs and stores one statement, or returns undefined when the outcome is unknown (proposal, requirement 2).
  const mint = async (invocationId, binding, call, result, taskId) => {
    const outcome = dispositionOf(call, result);
    if (call.noEffect && call.effects.length > 0)
      report("a tool recorded effects and also affirmed it had none; the effects are signed",
        { invocation: invocationId, tool: call.tool, effectCount: call.effects.length });
    if (!outcome) return undefined;   // unknown outcome: no statement signed, none stored (proposal, requirement 2)
    // `task` is inside the signature: a statement for one task can't serve another.
    const statement = observerKey.sign(callStatementBody({ id: `${observedBy}:c-${++counter}`, invocation: invocationId,
      observedBy, disposition: outcome.disposition, effectCount: outcome.effectCount, effectsBasis: outcome.effectsBasis,
      t: now(), ...binding, task: taskId }));
    await store.put(invocationId, statement);   // persisted before the result leaves the server
    return statement;
  };
  const withStatement = (result, statement) =>
    statement ? { ...result, _meta: { ...(result?._meta ?? {}), [CALL_STATEMENT_KEY]: statement } } : result;
  const settings = { revision: REVISION, ...(receiptRecovery ? { receiptRecovery: RECOVERY_TEMPLATE } : {}), keys: keysUrl };

  return {
    id: EXTENSION_ID,
    settings,
    store,
    /**
     * Runs a task's work and, if the call that created the task asked for a statement, signs one at the terminal
     * status with `task` set. `work` returns the CallToolResult the task ends with; tools inside it report effects with
     * `recordEffect`. A thrown `NotExecuted` ends the task as not executed; any other throw (a failure or a
     * cancellation whose effects aren't known) ends it as an error result with no statement. Returns the final
     * CallToolResult, with the statement in its `_meta` when one was signed: the result `tasks/result` returns.
     */
    async runTask(taskId, work) {
      const created = pending.get(taskId);
      if (!created) return work();
      const call = newCall(created.tool, created.readOnly);
      let result;
      try { result = await recording.run(call, work); }
      catch (e) { result = { isError: true, content: [{ type: "text", text: String(e?.message ?? e) }] }; }
      pending.delete(taskId);
      return withStatement(result, await mint(created.invocationId, created.binding, call, result, taskId));
    },
    setup(ctx) {
      ctx.capability(settings);
      // The tools' own registrations, to read MCP's `readOnlyHint` annotation: the server's declaration that a tool
      // has no effects. Kept as the handles registerTool returns, so a later `update({ annotations })` counts.
      const tools = new Map();
      if (typeof ctx.mcp?.registerTool === "function") {
        const register = ctx.mcp.registerTool.bind(ctx.mcp);
        ctx.mcp.registerTool = (name, config, cb) => {
          const handle = register(name, config, cb);
          tools.set(name, handle);
          return handle;
        };
      }
      const readOnly = name => tools.get(name)?.annotations?.readOnlyHint === true;
      // Recovery through the existing resources/read method: no new protocol method. Invocation ids are
      // unguessable (128 random bits), the resources are never listed, and a statement carries a digest of the
      // arguments, never the arguments.
      if (receiptRecovery) ctx.mcp.registerResource("call-statement", new ResourceTemplate(RECOVERY_TEMPLATE, { list: undefined }),
        { title: "Signed call statement for one tool call", mimeType: "application/json" },
        async (uri, { invocation }) => {
          const statement = await store.get(decodeURIComponent(String(invocation)));
          if (!statement) throw new Error(`no call statement for ${uri.href}`);
          return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify({ call_statement: statement }) }] };
        });

      ctx.use("tools/call", async (request, requestCtx, next) => {
        const params = request?.params ?? {};
        const invocationId = params._meta?.[INVOCATION_ID_KEY];
        const optedIn = typeof invocationId === "string" && invocationId.length > 0 && invocationId.length <= MAX_ID_LENGTH &&
          wantsStatements(clientSettings(request, requestCtx, ctx.mcp.server));
        if (!optedIn) return next(request, requestCtx);

        // The raw arguments, as the client sent them, before any defaults are applied.
        const binding = argsBinding(params.arguments ?? {});
        // What a repeat of this invocation id must match. Unbound arguments still have to be the same arguments.
        const sameArgs = binding.argsDigest ?? `unbound:${JSON.stringify(params.arguments ?? {})}`;
        const tool = params.name;

        if (params.task && typeof params.task === "object") {
          // One task per invocation (proposal, Composition with Tasks, item 5).
          const prior = accepted.get(invocationId);
          if (prior) {
            if (prior.sameArgs !== sameArgs)
              throw new ProtocolError(ProtocolErrorCode.InvalidParams, "this invocation id was already accepted with different arguments");
            // The existing task, never a second one, naming the state it reports: its current status when the task
            // store is at hand, otherwise the one it had when it was created.
            const earlier = await prior.response;
            return currentTaskHandle(earlier, { taskStore, access: { principal: taskPrincipal(requestCtx) }, recordedAt: prior.recordedAt });
          }
          const direct = newCall(tool, readOnly(tool));
          const entry = { sameArgs };
          // `recordedAt`: when the task's handle came back, the time a repeat's creation-time handle reports.
          const response = entry.response = Promise.resolve(recording.run(direct, () => next(request, requestCtx)))
            .then(r => { entry.recordedAt = new Date().toISOString(); return r; });
          accepted.set(invocationId, entry);   // set before awaiting, so concurrent repeats wait for it
          let result;
          try { result = await response; } catch (e) { accepted.delete(invocationId); throw e; }
          const taskId = taskIdOf(result);
          if (taskId !== undefined) {
            pending.set(taskId, { invocationId, binding, tool, readOnly: readOnly(tool) });
            return result;   // the response that creates a task carries no statement
          }
          accepted.delete(invocationId);   // the server ran it directly: no task was created, so sign as for any call
          return withStatement(result, await mint(invocationId, binding, direct, result));
        }

        const call = newCall(tool, readOnly(tool));
        const result = await recording.run(call, () => next(request, requestCtx));
        return withStatement(result, await mint(invocationId, binding, call, result));
      });
    },
  };
}

/**
 * The task id of a response that hands back a task, or undefined: the nested `task.taskId` this package's task
 * support reads, or the flat handle of SDK 2.6 and the Tasks extension (SEP-2663), `resultType: "task"` and `taskId`.
 */
export function taskIdOf(result) {
  if (result?.resultType === "task" && typeof result.taskId === "string") return result.taskId;
  if (typeof result?.task?.taskId === "string") return result.task.taskId;
  return undefined;
}

/** The default task principal, as the SDK's `TasksExtension` reads it: the OAuth client id, with the token subject. */
export function defaultTaskPrincipal(requestCtx) {
  const authInfo = requestCtx?.http?.authInfo;
  if (authInfo === undefined) return undefined;
  const subject = authInfo.extra?.sub;
  return typeof subject === "string" || typeof subject === "number" ? JSON.stringify([authInfo.clientId, subject]) : authInfo.clientId;
}

/**
 * The `_meta` member that marks the answer to a repeat of an accepted invocation id as a replay, and names the state
 * it reports: `{ replayed: true, status, as_of }` (proposal, Composition with Tasks, item 6).
 */
export const REPLAY_KEY = "io.modelcontextprotocol/invocation-replay";

/**
 * The task handle a repeat of an accepted invocation id returns (proposal, Composition with Tasks, items 5 and 6),
 * marked as a replay in `_meta[REPLAY_KEY]`: `{ replayed: true, status, as_of }`, where `as_of` is when that status
 * was read, so "working when the task was created" is never read as "working now". Without a task store this is the handle from
 * creation time, and `as_of` is `recordedAt`, when the server recorded it; the client learns the current status with
 * `tasks/get`. With one, the handle takes the task's current `status`, `statusMessage` and `lastUpdatedAt` from
 * `taskStore.get(taskId, access)`, and `as_of` is the time of that read. A task the store doesn't return (unknown,
 * expired, another principal), or a store that throws, leaves the creation-time handle. Only the status is refreshed:
 * a completed task's result, and its statement, still come from `tasks/get`.
 */
export async function currentTaskHandle(handle, { taskStore, access, recordedAt, now = () => new Date().toISOString() } = {}) {
  const taskId = taskIdOf(handle);
  if (taskId === undefined) return handle;
  const nested = handle.resultType !== "task";
  const named = (h, status, asOf) => ({ ...h, _meta: { ...(h._meta ?? {}), [REPLAY_KEY]: { replayed: true, status, as_of: asOf } } });
  const asRecorded = () => {
    const t = nested ? handle.task : handle;
    return named(handle, t.status, recordedAt ?? t.lastUpdatedAt ?? t.createdAt);
  };
  if (!taskStore) return asRecorded();
  let task;
  try { task = await taskStore.get(taskId, access); } catch { return asRecorded(); }
  if (!task || typeof task.status !== "string" || (task.taskId !== undefined && task.taskId !== taskId)) return asRecorded();
  const asOf = now();
  const refresh = old => {
    const { statusMessage: _, ...rest } = old;
    return { ...rest, status: task.status, ...(typeof task.statusMessage === "string" ? { statusMessage: task.statusMessage } : {}),
      ...(typeof task.lastUpdatedAt === "string" ? { lastUpdatedAt: task.lastUpdatedAt } : {}) };
  };
  return named(nested ? { ...handle, task: refresh(handle.task) } : refresh(handle), task.status, asOf);
}

/** A call in progress. `readOnly`: the tool is registered with `readOnlyHint: true`. */
const newCall = (tool, readOnly) => ({ tool, readOnly, effects: [], refused: false, noEffect: false });

/**
 * What a call's statement says, or undefined when its outcome is unknown and no statement may be signed.
 * - Effects recorded: `completed`, or `failed_after_effects` for an error result, with their count.
 * - Nothing recorded and the tool refused before acting (`NotExecuted`): `not_executed`. Only a refusal is signed
 *   as "nothing ran": a tool that ran and forgot `recordEffect` must never get a signed claim that nothing ran.
 * - Nothing recorded, a normal result, and the server knows the tool has no effects: `completed` with 0, and
 *   `effectsBasis` says how it knows. `tool_affirmed` when the tool called `recordNoEffect()` during the call (its
 *   own word, about this call), else `declared_readonly` when it is registered with `readOnlyHint: true` (a hint,
 *   given at registration). This implementation has no independent effect ledger, so it never says `ledger_observed`.
 * - Anything else (an error result, or a normal result with no such knowledge): unknown.
 */
export function dispositionOf(call, result) {
  const count = call.effects.length;
  const failed = result?.isError === true;
  if (count > 0) return { disposition: failed ? "failed_after_effects" : "completed", effectCount: count };
  if (call.refused) return { disposition: "not_executed", effectCount: 0 };
  if (!failed && call.noEffect) return { disposition: "completed", effectCount: 0, effectsBasis: "tool_affirmed" };
  if (!failed && call.readOnly) return { disposition: "completed", effectCount: 0, effectsBasis: "declared_readonly" };
  return undefined;
}

// ---- client side ----

/** The client half, as an MCP client extension: `new Client(info, { extensions: [callStatementsClient()] })`. */
export function callStatementsClient({ wantsReceipts = true } = {}) {
  return {
    id: EXTENSION_ID,
    setup(ctx) { ctx.capability({ revision: REVISION, wantsReceipts }); },
  };
}

/** The server's advertised settings for the extension (from `initialize` or `server/discover`), or undefined. */
export function statementSettings(client) {
  return client.getServerCapabilities()?.extensions?.[EXTENSION_ID];
}

/**
 * Discovery and filtering: true when a connected server advertises revision 0.6 with an HTTPS key set. Clients stay
 * strict: a remote server must not be able to point a client at its own localhost. A server that advertises a
 * revision this client doesn't know is treated as not supporting the extension.
 */
export function supportsStatements(client) {
  const s = statementSettings(client);
  return !!(s && s.revision === REVISION && typeof s.keys === "string" && /^https:\/\//.test(s.keys));
}
