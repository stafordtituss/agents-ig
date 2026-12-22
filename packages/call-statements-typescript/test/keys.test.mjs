// The key set (a JWK Set with roles, nbf/exp and revoked), and steps 3 and 4 of checking a statement: the key, its
// algorithm, its window and the signature, then what the statement says. No MCP session is needed for these.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { jwkSet, keySetFromJwks, toJwk } from "../src/keys.mjs";
import { checkStatement, fetchKeySet, StatementClient } from "../src/client.mjs";
import { CALL_STATEMENT_KEY, callStatementsClient } from "../src/extension.mjs";
import { SigningKey, argsDigest, callStatementBody } from "../src/statement.mjs";
import { KEYS_URL, ticketServer } from "../src/tickets-server.mjs";
import { observerKeys } from "./helpers.mjs";

const T = 1_800_000_000;
const ARGS = { ticket_id: "4821", status: "closed" };
const ID = "i-RjQ2kcUM5rdq4lgZo4xZKw";
const observer = SigningKey.generate("tickets-observer-1");

const body = ({ t = T, disposition = "completed", count = 1, args = ARGS, id = ID } = {}) =>
  callStatementBody({ id: "server:tickets.example:c-1", invocation: id, observedBy: "server:tickets.example", disposition,
    effectCount: count, t, argsDigest: argsDigest(args) });
const statement = (key = observer, opts) => key.sign(body(opts));
const check = (st, keys) => checkStatement(st, { invocationId: ID, args: ARGS, keys });

describe("JWK Set (RFC 7517, RFC 8037)", () => {
  test("an Ed25519 key is published as an OKP JWK with base64url x, and reads back to the same key", () => {
    const jwk = toJwk(observer, { nbf: T - 10, exp: T + 10, revoked: false });
    const x = observer.publicEntry().x;
    assert.deepEqual(jwk, { kty: "OKP", crv: "Ed25519", x: Buffer.from(x, "hex").toString("base64url"), kid: observer.kid,
      alg: "Ed25519", use: "sig", roles: ["observer"], nbf: T - 10, exp: T + 10, revoked: false });
    assert.equal(jwk.x.length, 43);
    assert.deepEqual(keySetFromJwks(jwkSet(jwk))[observer.kid],
      { kid: observer.kid, alg: "Ed25519", roles: ["observer"], nbf: T - 10, exp: T + 10, revoked: false, x, supported: true });
  });

  test("malformed and ambiguous keys are dropped; a key of another algorithm is kept as unsupported", () => {
    const good = toJwk(observer);
    const set = keySetFromJwks(jwkSet(
      good,
      { ...good, kid: "wrong-curve", crv: "X25519" },
      { ...good, kid: "short-x", x: good.x.slice(0, 20) },
      { ...good, kid: "no-roles", roles: undefined },
      { ...good, kid: "bad-exp", exp: "soon" },
      { ...good, kid: "dup" }, { ...good, kid: "dup" },
      { kty: "AKP", pub: "AAAA", kid: "pq-1", alg: "ML-DSA-65", use: "sig", roles: ["observer"] },
    ));
    assert.deepEqual(Object.keys(set).sort(), [observer.kid, "pq-1"].sort());
    assert.deepEqual([set["pq-1"].supported, set["pq-1"].x], [false, undefined]);
  });

  test("not a JWK Set: refused", () => {
    assert.throws(() => keySetFromJwks({ [observer.kid]: observer.publicEntry() }), /JWK Set/);
  });

  test("fetchKeySet reads the advertised JWK Set over HTTPS and keeps observer keys only, with that role only", async () => {
    const issuer = SigningKey.generate("issuer-x", ["issuer"]);
    const both = SigningKey.generate("both-1", ["observer", "issuer"]);
    const text = JSON.stringify(jwkSet(toJwk(observer), toJwk(issuer), toJwk(both)));
    const keys = await fetchKeySet(KEYS_URL, { fetch: async url => {
      assert.equal(url, KEYS_URL);
      return new Response(text, { status: 200, headers: { "content-type": "application/jwk-set+json" } });
    } });
    assert.deepEqual(Object.keys(keys).sort(), [observer.kid, "both-1"].sort());
    assert.deepEqual(keys["both-1"].roles, ["observer"]);
  });

  test("a key set with a duplicate member name is refused (read one way, checked another)", async () => {
    const jwk = JSON.stringify(toJwk(observer));
    const text = `{"keys":[${jwk.slice(0, -1)},"roles":["observer"]}]}`;
    await assert.rejects(fetchKeySet(KEYS_URL, { fetch: async () => new Response(text) }), /duplicate member name/);
  });

  test("a key set is only fetched over HTTPS", async () => {
    await assert.rejects(fetchKeySet("http://tickets.example/.well-known/call-statement-keys.json"), /HTTPS/);
  });
});

describe("checking a statement, step 3: the key", () => {
  test("a statement signed by a usable observer key, inside its window, is evidence", () => {
    assert.deepEqual(check(statement(), observerKeys(observer, { nbf: T, exp: T + 1 })),
      { evidence: true, disposition: "completed", effectCount: 1, argumentsBound: true });
  });

  test("outside the key's nbf-exp window at the statement's t: not evidence (nbf inclusive, exp exclusive)", () => {
    assert.equal(check(statement(), observerKeys(observer, { nbf: T + 1 })).reason, "statement time is outside the key's nbf-exp window");
    assert.equal(check(statement(), observerKeys(observer, { exp: T })).reason, "statement time is outside the key's nbf-exp window");
  });

  test("a revoked key: revoked present and not false", () => {
    assert.equal(check(statement(), observerKeys(observer, { revoked: true })).reason, "key is revoked");
    assert.equal(check(statement(), { [observer.kid]: { ...observerKeys(observer)[observer.kid], revoked: "2026-12-01" } }).reason, "key is revoked");
    assert.equal(check(statement(), observerKeys(observer, { revoked: false })).evidence, true);
  });

  test("a key without the observer role cannot sign statements", () => {
    const keys = { [observer.kid]: { ...observerKeys(observer)[observer.kid], roles: ["host"] } };
    assert.equal(check(statement(), keys).reason, "key lacks the observer role");
    assert.throws(() => SigningKey.generate("h-1", ["host"]).sign(body()), /observer role/);
  });

  test("an unknown key", () => {
    assert.equal(check(statement(SigningKey.generate("other-1")), observerKeys(observer)).reason, "unknown key other-1");
  });

  test("proof.alg must equal the key's alg: an Ed25519 statement relabelled ML-DSA-65 is refused", () => {
    const st = statement();
    const relabelled = { ...st, proof: { ...st.proof, alg: "ML-DSA-65" } };
    assert.deepEqual(check(relabelled, observerKeys(observer)),
      { evidence: false, step: 3, reason: "algorithm ML-DSA-65 does not match the key's Ed25519" });
  });

  test("a signature made with another key of the same kid does not verify", () => {
    const impostor = SigningKey.generate(observer.kid);
    assert.equal(check(statement(impostor), observerKeys(observer)).reason, "signature does not verify");
  });

  test("a proof without v 2 (no domain separation) does not verify", () => {
    const st = statement();
    assert.equal(check({ ...st, proof: { ...st.proof, v: 1 } }, observerKeys(observer)).reason, "signature does not verify");
  });
});

describe("an unsupported algorithm (ML-DSA-65): not evidence, recorded as such", () => {
  const pqKeys = keySetFromJwks(jwkSet({ kty: "AKP", pub: "AAAA", kid: "tickets-observer-pq-1", alg: "ML-DSA-65", use: "sig",
    roles: ["observer"], nbf: T - 10, exp: T + 10, revoked: false }));
  const pqStatement = () => ({ ...body(), proof: { alg: "ML-DSA-65", kid: "tickets-observer-pq-1", v: 2, sig: "00".repeat(3309) } });

  test("checkStatement records 'unsupported algorithm', whether or not the key is known", () => {
    assert.deepEqual(check(pqStatement(), pqKeys), { evidence: false, step: 3, reason: "unsupported algorithm: ML-DSA-65" });
    assert.deepEqual(check(pqStatement(), {}), { evidence: false, step: 3, reason: "unsupported algorithm: ML-DSA-65" });
  });

  test("the client treats the call's outcome as not established", async () => {
    const { factory, observerKey } = ticketServer();
    const [a, b] = InMemoryTransport.createLinkedPair();
    await factory().connect(a);
    const client = new Client({ name: "c", version: "0" }, { extensions: [callStatementsClient()] });
    await client.connect(b);
    // The server's answer, as an ML-DSA-65 server would send it (the same statement, signed under its ML-DSA key).
    const call = client.callTool.bind(client);
    client.callTool = async (p, ...r) => {
      const res = await call(p, ...r);
      const st = res._meta[CALL_STATEMENT_KEY];
      return { ...res, _meta: { ...res._meta, [CALL_STATEMENT_KEY]:
        { ...st, proof: { alg: "ML-DSA-65", kid: "tickets-observer-pq-1", v: 2, sig: "00".repeat(3309) } } } };
    };
    const sc = new StatementClient(client, { ...observerKeys(observerKey), ...pqKeys });
    await sc.callTool("update_ticket", ARGS);
    await client.close();
    assert.deepEqual(sc.outcome(sc.lastInvocationId), { established: false, reason: "unsupported algorithm: ML-DSA-65" });
    assert.deepEqual([sc.statements.length, sc.rejected.length], [0, 1]);
  });
});

describe("checking a statement, steps 1, 2 and 4", () => {
  const keys = observerKeys(observer);
  test("1. bound to another invocation", () => {
    assert.equal(check(statement(observer, { id: "i-other" }), keys).reason, "bound to another invocation");
  });
  test("2. other arguments", () => {
    assert.equal(check(statement(observer, { args: { ticket_id: "4822", status: "closed" } }), keys).step, 2);
  });
  test("4. what it says: a signed statement with a disposition revision 0.6 doesn't define is not evidence", () => {
    const st = observer.sign({ ...body(), disposition: "outcome_unknown", effect_count: 0 });
    assert.equal(check(st, keys).reason, "unknown disposition outcome_unknown");
    const neg = observer.sign({ ...body(), effect_count: -1 });
    assert.equal(check(neg, keys).reason, "effect_count is not a non-negative integer");
    const ne = observer.sign({ ...body(), disposition: "not_executed", effect_count: 2 });
    assert.equal(check(ne, keys).reason, "not_executed with a non-zero effect_count");
  });
  test("the body builder refuses what a 0.6 server may not sign", () => {
    assert.throws(() => body({ disposition: "outcome_unknown" }), /disposition/);
    assert.throws(() => body({ disposition: "not_executed", count: 1 }), /no effects/);
    assert.throws(() => body({ count: -1 }), /non-negative/);
  });
});
