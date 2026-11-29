import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { readOnlyServer } from "@/lib/mcp/readServer";
import { clientIp, limited } from "@/lib/server/store";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Remote, read-only Autorail MCP server (Streamable HTTP, stateless: a fresh server + transport per request).
 * Add it to an MCP client as `https://<app>/api/mcp`. Write tools live only in the local stdio server (mcp/).
 */
async function handle(req: Request) {
  if (await limited(`mcp:${clientIp(req)}`, 120, 60)) {
    return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Rate limited: slow down." }, id: null }), { status: 429, headers: { "content-type": "application/json" } });
  }
  const server = readOnlyServer();
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    // stateless: nothing to keep between requests
    void server.close().catch(() => undefined);
  }
}

export const POST = handle;
/** stateless: no server-initiated SSE stream and no sessions, so GET/DELETE are 405 (clients then stop polling) */
const notAllowed = () =>
  new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: this server is stateless; use POST." }, id: null }), {
    status: 405,
    headers: { "content-type": "application/json", allow: "POST" },
  });
export const GET = notAllowed;
export const DELETE = notAllowed;
