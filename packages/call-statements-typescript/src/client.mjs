// The client half of `io.modelcontextprotocol/call-statements` (revision 0.5): fetching a server's key set, checking a
// statement in the proposal's four steps ("Checking a Statement"), and a small client wrapper that sends a fresh
// invocation id with each call, checks the statement that comes back, and recovers it with resources/read when the
// response is lost.
//
// Signatures: Ed25519 only. A statement whose algorithm is anything else (for example ML-DSA-65) is not evidence:
// the check records "unsupported algorithm" and the call's outcome is not established, as if no statement had come.
import { CALL_STATEMENT_KEY, INVOCATION_ID_KEY, newInvocationId, statementSettings } from "./extension.mjs";
import { ED25519, SUPPORTED_ALGS, keySetFromJwks } from "./keys.mjs";
import { DISPOSITIONS, NON_IJSON_NUMBER, argsDigest as digestOf, hasNonIJsonNumber, parseStrict, verifySignature } from "./statement.mjs";

/** The outcome of a call for which no statement was accepted. */
export const NOT_ESTABLISHED = "not_established";

/**
 * Fetch a server's JWK Set from the `keys` URL it advertised, over HTTPS only, and read it into a key set indexed by
 * `kid` (see keySetFromJwks). Only keys with the `observer` role are kept, and only that role.
 */
export async function fetchKeySet(url, { fetch = globalThis.fetch } = {}) {
  if (!/^https:\/\//.test(url ?? "")) throw new Error(`key set URL must be HTTPS: ${url}`);
  const res = await fetch(url, { headers: { accept: "application/jwk-set+json, application/json" }, redirect: "error" });
  if (!res.ok) throw new Error(`key set fetch failed: HTTP ${res.status}`);
  const out = {};
  for (const [kid, k] of Object.entries(keySetFromJwks(parseStrict(await res.text()))))
    if (k.roles.includes("observer")) out[kid] = { ...k, roles: ["observer"] };
  return out;
}

const fail = (step, reason) => ({ evidence: false, step, reason });

/**
 * Check a call statement in the proposal's four steps. Returns `{ evidence: true, disposition, effectCount,
 * argumentsBound }`, or `{ evidence: false, step, reason }` saying why it is not evidence.
 *
 * `argumentsBound` is false when the statement carries `args_unbound: "non_ijson_number"` instead of `args_digest`
 * and the arguments this client sent do hold such a number: the binding to the arguments is not established, which
 * is never a mismatch. If the arguments sent hold no such number, the server received other arguments than were sent,
 * so it fails step 2 like a digest that differs.
 *
 * @param {object} statement  the statement as received
 * @param {object} o
 * @param {string} o.invocationId  the identifier this client sent
 * @param {object} [o.args]        the arguments this client sent
 * @param {string} [o.argsDigest]  or their digest, already computed
 * @param {object} o.keys          the server's key set (from fetchKeySet), indexed by kid
 */
export function checkStatement(statement, { invocationId, args, argsDigest, keys }) {
  const s = statement;
  if (!s || typeof s !== "object" || Array.isArray(s) || s.kind !== "call_statement" || !s.proof || typeof s.proof !== "object")
    return fail(0, "malformed statement");
  if ("args_unbound" in s && (s.args_unbound !== NON_IJSON_NUMBER || "args_digest" in s)) return fail(0, "malformed statement");
  // 1. It is for this call.
  if (s.invocation !== invocationId) return fail(1, "bound to another invocation");
  // 2. It is for these arguments.
  const sentUnbound = argsDigest === undefined && hasNonIJsonNumber(args ?? {});
  let argumentsBound = true;
  if ("args_unbound" in s) {
    if (argsDigest !== undefined || !sentUnbound) return fail(2, "arguments differ from those sent (args_unbound)");
    argumentsBound = false;
  } else if (sentUnbound || s.args_digest !== (argsDigest ?? digestOf(args ?? {}))) {
    return fail(2, "arguments differ from those sent (args_digest)");
  }
  // 3. It is signed by a usable observer key of the server, with the algorithm that key declares.
  const key = keys?.[s.proof.kid];
  const alg = s.proof.alg;
  if (key && key.alg !== alg) return fail(3, `algorithm ${alg} does not match the key's ${key.alg}`);
  if (!SUPPORTED_ALGS.includes(alg)) return fail(3, `unsupported algorithm: ${alg}`);
  if (!key) return fail(3, `unknown key ${s.proof.kid}`);
  if (!key.roles?.includes("observer")) return fail(3, "key lacks the observer role");
  if ("revoked" in key && key.revoked !== false) return fail(3, "key is revoked");
  if (!Number.isSafeInteger(s.t)) return fail(3, "statement time t is not an integer");
  if ((key.nbf !== undefined && s.t < key.nbf) || (key.exp !== undefined && s.t >= key.exp))
    return fail(3, "statement time is outside the key's nbf-exp window");
  if (!(alg === ED25519 && verifySignature(s, key))) return fail(3, "signature does not verify");
  // 4. What it says.
  if (!DISPOSITIONS.includes(s.disposition)) return fail(4, `unknown disposition ${s.disposition}`);
  if (!Number.isSafeInteger(s.effect_count) || s.effect_count < 0) return fail(4, "effect_count is not a non-negative integer");
  if (s.disposition === "not_executed" && s.effect_count !== 0) return fail(4, "not_executed with a non-zero effect_count");
  return { evidence: true, disposition: s.disposition, effectCount: s.effect_count, argumentsBound };
}

/**
 * A connected MCP client, plus what the extension asks of a client: a fresh invocation id per call, the four checks,
 * recovery of a lost response, and a record of each call's outcome.
 */
export class StatementClient {
  /**
   * @param {import("@modelcontextprotocol/client").Client} client  a connected MCP client
   * @param {object} serverKeys  the server's observer keys (from fetchKeySet, or pinned), indexed by kid
   */
  constructor(client, serverKeys) {
    this.client = client;
    this.serverKeys = serverKeys;
    this.args = new Map();       // invocation id -> the arguments sent
    this.statements = [];        // statements accepted as evidence
    this.rejected = [];          // { statement, reason, step }: kept for the record, never used as evidence
    this.outcomes = new Map();   // invocation id -> { established, disposition?, effectCount?, reason? }
  }

  /** Connect-time helper: fetch the key set the connected server advertised. */
  static async discoverKeys(client, opts) {
    const s = statementSettings(client);
    if (!s?.keys) throw new Error("server does not advertise call statements");
    return fetchKeySet(s.keys, opts);
  }

  /** The outcome of a call: `{ established: true, disposition, effectCount }` or `{ established: false, reason }`. */
  outcome(invocationId) {
    return this.outcomes.get(invocationId) ?? { established: false, reason: "unknown invocation" };
  }

  /**
   * Call a tool with a fresh invocation id. Returns the tool result unchanged. If the response is lost (the call
   * throws), tries to recover the call's statement, then rethrows. `lastInvocationId` names the call.
   */
  async callTool(name, args = {}) {
    const id = newInvocationId();
    this.args.set(id, args);
    this.lastInvocationId = id;
    let result;
    try {
      result = await this.client.callTool({ name, arguments: args, _meta: { [INVOCATION_ID_KEY]: id } });
    } catch (e) {
      await this.recover(id);
      throw e;
    }
    const statement = result?._meta?.[CALL_STATEMENT_KEY];
    if (statement === undefined) this.outcomes.set(id, { established: false, reason: "no statement returned" });
    else this.#accept(statement, id);
    return result;
  }

  /**
   * Fetch a call's statement with resources/read at the server's `receiptRecovery` URI. Returns true if a statement
   * was found and accepted as evidence. When it can't be recovered (no `receiptRecovery` advertised, the read fails,
   * or the resource is not found) the outcome is not established: never evidence that the call did not run, nor
   * that it did.
   */
  async recover(invocationId) {
    if (!this.args.has(invocationId)) throw new Error(`unknown invocation ${invocationId}`);
    const template = statementSettings(this.client)?.receiptRecovery;
    if (typeof template !== "string" || !template.includes("{invocation}")) {
      this.outcomes.set(invocationId, { established: false, reason: "statement not recoverable: receiptRecovery not advertised" });
      return false;
    }
    let text;
    try {
      const r = await this.client.readResource({ uri: template.replace("{invocation}", encodeURIComponent(invocationId)) });
      text = r?.contents?.[0]?.text;
    } catch {
      this.outcomes.set(invocationId, { established: false, reason: "statement not recoverable: read failed or not found" });
      return false;
    }
    let body;
    try { body = typeof text === "string" ? parseStrict(text) : undefined; } catch { body = undefined; }
    if (!body?.call_statement) {
      this.outcomes.set(invocationId, { established: false, reason: "statement not recoverable: no call_statement in the resource" });
      return false;
    }
    return this.#accept(body.call_statement, invocationId);
  }

  #accept(statement, invocationId) {
    const check = checkStatement(statement, { invocationId, args: this.args.get(invocationId), keys: this.serverKeys });
    if (check.evidence) {
      if (!this.statements.some(s => s.id === statement.id)) this.statements.push(statement);
      this.outcomes.set(invocationId, { established: true, disposition: check.disposition, effectCount: check.effectCount,
        ...(check.argumentsBound ? {} : { argumentsBound: false }) });
      return true;
    }
    // A statement that fails only step 2 is genuine and for this call, but covers other arguments: not evidence of
    // the call's outcome, but evidence that something between client and server changed the call. Kept in
    // `rejected` with its step, so the caller can report it.
    this.rejected.push({ statement, reason: check.reason, step: check.step });
    this.outcomes.set(invocationId, { established: false, reason: check.reason });
    return false;
  }
}
