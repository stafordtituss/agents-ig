# AMEP Evidence Extension: Signed Call Statements for Tool Calls

- **Status**: Draft
- **Type**: Extensions Track
- **Created**: 2026-11-21
- **Revised**: 2026-12-06 (revision 0.4: narrowed to call statements)
- **Author(s)**: Staford Titus Selvaraj ([@stafordtituss](https://github.com/stafordtituss))
- **Sponsor**: Luca Chang ([@LucaButBoring](https://github.com/LucaButBoring))
- **Associated Working Group**: MCP Agents Working Group
- **Proposed Extension Identifier**: `io.github.stafordtituss/amep-evidence`
- **PR**: [#31](https://github.com/modelcontextprotocol/agents-ig/pull/31)

## Abstract

This proposal defines an optional MCP extension in which a tool server returns, for each `tools/call`, one **signed call statement**: whether the call ran (`completed`, `not_executed` or `failed_after_effects`), how many effects it had, and the SHA-256 digest of the arguments exactly as the server received them. The statement is signed with a key the server publishes, and it is also kept by the server so a client whose response was lost can fetch it.

Anyone holding the statement can check it with standard tools and no other software: recompute the digest of the arguments that were sent, and verify one Ed25519 signature. The extension adds no methods, changes no result content, and uses only capability negotiation and `_meta`. Peers that don't advertise it behave exactly as today.

This is the first piece of a larger design. Signed receipts of each effect, references to the authority a call is made under, and amounts for payments build on it and are left to later proposals ([Later Pieces](#later-pieces)).

## Motivation

When an agent calls a tool, three questions come up afterwards, and MCP has no record that answers them from the server's side:

1. **Did it run?** A timeout, a lost response or an error result looks the same to the client whether the tool did nothing or did something and then failed. A retry can then repeat an effect that already happened, or a refusal can be reported upstream as a success.
2. **With which arguments?** Gateways, proxies and guardrails sit between the client and the server and may rewrite a call. Nothing lets the client show that the server acted on the arguments it sent.
3. **Who says so?** The only record is usually written by the agent's own runtime, which is the party whose behaviour is in question.

A signed statement from the server, bound to the exact arguments it received and stored before the result is returned, answers all three. It is small enough for a server to adopt without taking on anything else, and it is checkable by any implementer without trusting the author of this proposal or any particular verifier.

## Specification

The key words MUST, MUST NOT, SHOULD, SHOULD NOT and MAY are to be interpreted as described in RFC 2119 and RFC 8174.

### Extension Identifier

`io.github.stafordtituss/amep-evidence`

### Capability Negotiation

**Server settings.** A server advertises the extension under `capabilities.extensions`, in the `server/discover` result (protocol `2026-07-28` and later) or the `initialize` result (`2025-11-25` and earlier):

```json
"extensions": {
  "io.github.stafordtituss/amep-evidence": {
    "revision": "0.4",
    "callStatements": true,
    "receiptRecovery": "amep-receipt://{invocation}",
    "keys": "https://tools.example/.well-known/amep-keys.json"
  }
}
```

| Field | Type | Meaning |
|---|---|---|
| `revision` | string | This document defines `"0.4"`. A peer that receives a revision it does not know SHOULD NOT enable the extension. |
| `callStatements` | boolean | MUST be `true`: the server returns a call statement for every call it receives an invocation identifier for. |
| `receiptRecovery` | string | URI template under which the server serves each call's statement through `resources/read` ([Recovery](#recovery)). |
| `keys` | string (HTTPS URL) | Where the server publishes its key set ([Key Set](#key-set)). |

**Client settings.** A client advertises the extension in `_meta["io.modelcontextprotocol/clientCapabilities"].extensions` on each request (protocol `2026-07-28` and later) or in the `initialize` request (`2025-11-25` and earlier):

```json
"io.github.stafordtituss/amep-evidence": { "revision": "0.4", "wantsReceipts": true }
```

A server MUST NOT include statements unless the client advertised `wantsReceipts: true` for the request. On `2026-07-28` requests, the per-request capabilities are authoritative. (The member keeps its revision 0.3 name so that existing implementations stay compatible.)

**Discovery and filtering.** Because the server's settings appear in `server/discover`, and can be repeated in a Server Card or registry listing, a client can learn before calling any tool whether a server signs call statements, and MAY prefer or require such servers, for example only for tools whose effects it considers high-impact.

### Request Metadata

A client or gateway that has advertised the extension SHOULD include in a `tools/call` request's `params._meta`:

| Key | Value |
|---|---|
| `io.github.stafordtituss/amep-invocation-id` | string, at most 256 characters: a unique identifier for this call with at least 128 bits of randomness (for example `i-` followed by a UUIDv4) |

The identifier is deliberately not the JSON-RPC request `id`, which is chosen per session, reused across sessions, and rewritten by proxies, so it cannot bind a statement to one call. A server MUST treat the identifier as a correlation value only and MUST NOT use it for authorization.

### Result Metadata: the Call Statement

For every `tools/call` that carried an invocation identifier, from a client that set `wantsReceipts`, the server MUST return a call statement in the result's `_meta`:

```json
"_meta": {
  "io.github.stafordtituss/amep-call-statement": {
    "id": "server:tickets.example:c-78",
    "kind": "call_statement",
    "invocation": "i-6f1c2a4e-9b7d-4c1e-8a35-2d4f0b9e7c11",
    "args_digest": "a91c…",
    "observed_by": "server:tickets.example",
    "disposition": "completed",
    "effect_count": 1,
    "t": 1767225611,
    "proof": { "alg": "Ed25519", "kid": "tickets-observer-1", "v": 2, "sig": "…" }
  }
}
```

| Field | Meaning |
|---|---|
| `invocation` | MUST equal the request's `amep-invocation-id`. |
| `args_digest` | Lowercase hex SHA-256 of the RFC 8785 (JCS) form of the `arguments` object exactly as the server received it, before any defaults are applied (`{}` when the request had none). |
| `disposition` | `completed`; `not_executed`, when nothing was executed (for example after a validation error or a refusal); or `failed_after_effects`, when the call failed after executing the effects it counts. |
| `effect_count` | The number of effects the server executed for this call: `0` when `not_executed`. |
| `observed_by` | An identifier of the server. |
| `t` | The time of the statement, in seconds since the epoch. |
| `proof` | The signature ([Signing](#signing)). |

Requirements:

1. **Minting.** The statement MUST be produced on the execution path, by the code that performs the call, and stored before the result is returned. A statement reconstructed afterwards from logs attests to the logging pipeline, not to the call, and MUST NOT be returned under this key.
2. **Honest dispositions.** A server MUST NOT sign `not_executed` for a call that executed any effect. When it cannot tell whether an effect happened (for example after a crash in a downstream system), it MUST NOT return a statement for that call: no statement is reported as "not established", which is safe, while a wrong `not_executed` is not.
3. **Canonical data.** Numbers MUST be within the I-JSON safe range (RFC 7493), member names MUST be unique, and identifiers MUST be in Unicode NFC, so that every checker canonicalizes the statement identically.
4. The extension never changes a result's `content` or `structuredContent`.

### Signing

The statement is signed with Ed25519 by a key in the server's key set whose roles include `observer`. The signature covers the bytes `"AMEP-v0.3" 0x00 "call_statement" 0x00` followed by the JCS form of the statement without its `proof` member. The prefix means a signature the same key made for anything else can never be presented as a statement. `proof.v` is `2`, and `proof.sig` is the signature in lowercase hex.

### Checking a Statement

A client, gateway or auditor checks a statement in four steps, with standard tools:

1. **It is for this call:** `invocation` equals the identifier the client sent.
2. **It is for these arguments:** the SHA-256 of the JCS form of the arguments the client sent equals `args_digest`. A mismatch means something between the client and the server changed the call.
3. **It is signed:** the Ed25519 signature verifies under a key in the server's key set that has the `observer` role, is not revoked, and is inside its `nbf`–`exp` window at `t`. Acceptance follows AMEP's exact rule (canonical `R` and `S`, no small-order keys), so that every checker accepts the same signatures.
4. **What it says:** `completed` with a count, `not_executed`, or `failed_after_effects` with a count.

A statement that fails step 1, 2 or 3 is not evidence. A client MUST NOT treat it as one, and SHOULD record that the check failed. Statements are audit data: clients SHOULD NOT place them in the model's context.

A recipe for steps 2 and 3 with `jq`, `xxd`, `shasum` and OpenSSL alone is published with AMEP (`spec/verify-by-hand.md`). AMEP's conformance suite includes call-statement vectors: a statement bound to another invocation, one signed by a key without the `observer` role, an unknown disposition, a negative count, and `not_executed` with a non-zero count.

### Recovery

A server MUST persist each call's statement before returning the result, for a retention period it documents, and SHOULD serve it through `resources/read` at the URI it advertised in `receiptRecovery`, with `{invocation}` replaced by the URL-encoded invocation identifier. The resource body is `{"call_statement": {...}}` as JSON. A client whose response was lost after the tool ran reads it there. The server MUST NOT list these resources. Invocation identifiers are unguessable, and a statement carries a digest of the arguments, never the arguments themselves. No new method is needed.

### Key Set

The `keys` URL serves a JSON object mapping each key identifier to its public key:

```json
{
  "tickets-observer-1": {
    "kid": "tickets-observer-1",
    "alg": "Ed25519",
    "x": "<32-byte public key, hex>",
    "roles": ["observer"],
    "nbf": 1767225600,
    "exp": 1798761600,
    "revoked": false
  }
}
```

A client MUST fetch the key set over HTTPS. It MUST ignore keys that are revoked, outside their `nbf`–`exp` window, or without the `observer` role.

### Partial Adoption and Graceful Degradation

- If either peer does not advertise the extension, both behave as if it did not exist.
- A deployment does not need every server to support it. Calls to servers without it carry no server-signed statement, and an auditor reports what they did as not established. Missing evidence is never treated as permission.
- A malformed statement MUST NOT cause the tool call to fail. The client ignores it and SHOULD log the problem.

## Later Pieces

The full design, reviewed in this PR as revision 0.3, is kept unchanged at [revision 0.3 of this proposal](https://github.com/stafordtituss/agents-ig/blob/3da8d14/proposals/0000-amep-evidence-extension.md), so the review comments below stay in context. Each later piece builds on the call statement and would be its own proposal:

1. **Effect receipts:** one signed receipt per effect, saying what the server actually executed (action, resource, effect class, data released). The statement's `effect_count` already makes a missing or extra receipt detectable.
2. **Binding to a signed invocation and an authority:** `amep-invocation-digest` and `amep-mandate-ref` in the request, so a statement or receipt binds to one signed call and the authority it was made under.
3. **Amounts:** a defined `value` on financial effects, so a mandate can cap amounts per call and per period. This answers the payments review below; the semantics live in AMEP, and the extension stays a carrier.

## Rationale

**Why call statements first.** They answer the questions every deployment has (did it run, with which arguments) without taking a position on how authority is described. They are checkable by an implementer who was never on a call and trusts neither the author nor any verifier. And they are the piece the blind interoperability run below tested.

**Why an extension, not core.** Most deployments don't need signed statements, and requiring every server to manage signing keys would add cost for no benefit. The intended destination is Stable, not Core.

**Why `_meta`, not a new method.** A statement belongs to the call it describes. Returning it on that call's result needs no extra round trip, and recovery reuses `resources/read`.

**Why the server signs.** The server is the only party that knows whether it acted, and it is separate from the agent and its host. A record written by the agent's runtime is the account of the party whose behaviour is in question.

**Alternatives considered.**
- *OpenTelemetry spans:* good for correlation, but unsigned and mutable, so they can't be checked offline. Complementary: the invocation identifier can be carried as a span attribute.
- *SCITT transparency logs:* complementary. A statement can be registered as a SCITT signed statement, which also makes a dropped statement detectable.
- *A new `tools/statement` method:* adds a round trip and a race between a call and its statement.

## Backward Compatibility

No backward-compatibility concerns. The extension is opt-in on both sides, adds no methods, and changes no existing message. A revision 0.3 server that returns call statements is wire-compatible with revision 0.4 for statements; its effect receipts are ignored by a 0.4 client.

## Security Implications

- **Correlation identifiers are not credentials.** Servers must not grant or widen access based on `amep-invocation-id`.
- **Trust in the key set rests on HTTPS.** A statement shows what the server attests. It protects against a misbehaving agent, host or intermediary, not a dishonest server. Deployments needing more can anchor key sets or statements in a transparency log.
- **Key compromise.** A stolen `observer` key could forge statements for that server. Servers should keep observer keys separate from TLS and OAuth keys, rotate them, and mark revoked keys in the key set.
- **Tampering in transit.** `args_digest` exposes any hop that changes a call's arguments. A gateway that rewrites requests deliberately (for example, a guardrail) should keep its own signed record of the rewrite.
- **Privacy.** A statement carries a digest of the arguments, never the arguments. Guessable arguments (an id from a small set) could be found by hashing candidates; servers with such tools should document it.

## Reference Implementation

- **TypeScript:** on the SDK's extension API from typescript-sdk#2820 (`{ id, setup(ctx) }`, `ctx.capability(...)`, `ctx.use("tools/call", ...)`), in `packages/mcp-evidence` of https://github.com/stafordtituss/amep. The middleware sees the raw request, so `args_digest` covers the arguments exactly as sent. A thrown tool error with nothing recorded signs no statement. 40 tests pass against the SDK's `main`, over in-memory, HTTP and stdio transports and both protocol eras, including recovery of a lost response through `resources/read`. It currently advertises revision 0.3, which adds effect receipts to the statements defined here; a 0.4 setting follows with this revision.
- **Interoperability, run blind:** with AER-1 (Brennan Zambo), expected results were committed before either side ran anything (stafordtituss/amep@5f59f88). A completed call bound to its signed invocation by digest alone, and a refusal was not taken as an effect. The run found and fixed a bug in which a refusal had been imported as an effect (stafordtituss/amep#11).
- **Evidence format and verifiers:** https://github.com/stafordtituss/amep, published as `amep-protocol` (PyPI) and `@stafordtituss/amep` (npm), with an IETF Internet-Draft (draft-stafordtituss-agentic-mandate-evidence).

## Discussion

- Presented at the MCP Agents Working Group call on 2026-11-20. Feedback: take it forward as an extension, on the TypeScript SDK's extension points; support discovery and filtering of servers that sign; clarify partial adoption; consider regulated industries as early adopters.
- Review on this PR, incorporated in revision 0.3:
  - @vendrell46 (payments) showed that, without an approval, nothing in the evidence bounded an amount. AMEP now defines exact-decimal `value` and per-call and per-period `limits` ([Later Pieces](#later-pieces), item 3).
  - @zambodotdev asked for outcome states around the receipt, binding to the call and its arguments, and minting on the execution path. These led to the call statement, `args_digest`, recovery and the minting rule.
- Revision 0.4 narrows the proposal to call statements, as @zambodotdev suggested on 26 November ("checkable beats presented") and as proposed to the sponsor the same day. The full design is kept at revision 0.3 and linked above.

## Open Questions

1. Should Server Cards or the registry `server.json` carry the extension settings, so clients can filter servers before connecting?
2. Should `wantsReceipts` be renamed `wantsStatements` in this revision, at the cost of compatibility with existing implementations?
3. Review from the Security Interest Group, whose charter includes "tamper-evident records of what a tool call did and under what authority", would be welcome before this moves beyond Draft.
