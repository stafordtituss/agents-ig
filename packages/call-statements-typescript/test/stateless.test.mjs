// Documents a limit stated in the README: a 2025-era client served statelessly over HTTP gets no statements,
// because no session holds its initialize-time capabilities. The 2026-07-28 era carries them on every request.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { INVOCATION_ID_KEY, CALL_STATEMENT_KEY, callStatementsClient, newInvocationId } from "../src/extension.mjs";
import { ticketServer } from "../src/tickets-server.mjs";

for (const [mode, expectStatement] of [["legacy", false], [{ pin: "2026-07-28" }, true]]) {
  test(`stateless HTTP, negotiation ${JSON.stringify(mode)}: statement ${expectStatement ? "sent" : "not sent"}`, async () => {
    const handler = createMcpHandler(ticketServer().factory);
    const client = new Client({ name: "c", version: "0" },
      { extensions: [callStatementsClient()], versionNegotiation: { mode } });
    await client.connect(new StreamableHTTPClientTransport(new URL("http://tickets.test/mcp"),
      { fetch: (url, init) => handler.fetch(new Request(url, init)) }));
    const r = await client.callTool({ name: "update_ticket", arguments: { ticket_id: "4821", status: "closed" },
      _meta: { [INVOCATION_ID_KEY]: newInvocationId() } });
    await client.close();
    assert.equal(r._meta?.[CALL_STATEMENT_KEY] !== undefined, expectStatement);
  });
}
