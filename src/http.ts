/**
 * The same server over Streamable HTTP, for running it as a service.
 *
 * Stateless: every POST /mcp is answered by a server and transport made for
 * that one request, so any number of instances can sit behind a load
 * balancer with nothing to share.
 *
 * Each request brings its own Kunavo API key, as `Authorization: Bearer
 * sk-kn-…` (or `x-api-key`), and is served with that key and no other. The
 * KUNAVO_API_KEY of the environment is deliberately not used here: a service
 * that spent its own key for whoever reached the port would hand the balance
 * to any web page that can make a browser call 127.0.0.1. With the key in a
 * header the caller has to know it, which is also why any origin may call.
 *
 * A server reached over HTTP is not on the caller's machine, so it never
 * reads a local file: a source image has to be a URL.
 *
 * It is meant to sit behind something that terminates TLS. What it does for
 * itself: it answers nothing to a request without a string shaped like a
 * Kunavo key, refuses a body by its stated length before reading it, gives a
 * request a minute to arrive whole, and serves a bounded number of requests
 * at a time. The health check is answered outside that bound: whatever
 * restarts a server that fails its check would cut off the paid requests the
 * server is busy with.
 */

import { createHash } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isHeaderSafe, KunavoClient } from "./client.js";
import { createKunavoServer } from "./server.js";
import { VERSION } from "./version.js";

export type HttpOptions = {
  port: number;
  host: string;
  baseUrl?: string;
  /** One line per request, never with a key in it. */
  log?: (line: string) => void;
  /** Passed to every KunavoClient, for tests. */
  fetch?: typeof fetch;
  /** Requests served at once. Default MAX_CONCURRENT. */
  maxConcurrent?: number;
};

/** A 25 MB image is about 34 MB as base64 inside the JSON-RPC body. */
export const MAX_BODY_BYTES = 40 * 1024 * 1024;

const CLIENT_TTL_MS = 5 * 60_000;
const CLIENT_CACHE_MAX = 500;

/** Requests served at once. One more is told to come back in a second. */
export const MAX_CONCURRENT = 64;

/** How long a request has to arrive whole, headers and body. */
export const REQUEST_ARRIVAL_MS = 60_000;

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers":
    "authorization, x-api-key, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id",
  "access-control-expose-headers": "mcp-session-id",
  "access-control-max-age": "86400",
};

/**
 * The key a request presents, when it is shaped like one. Whether it is a
 * key the API knows is the API's to say, on the first call a tool makes; a
 * string that is not even shaped like one gets nothing here, not even the
 * list of tools.
 */
function presentedKey(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  const bearer = typeof auth === "string" ? /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim() : undefined;
  const header = req.headers["x-api-key"];
  const value = bearer ?? (Array.isArray(header) ? header[0] : header)?.trim();
  return value && value.startsWith("sk-kn-") && isHeaderSafe(value) ? value : null;
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    ...CORS_HEADERS,
    ...headers,
  });
  res.end(text);
}

const rpcError = (code: number, message: string) => ({
  jsonrpc: "2.0",
  error: { code, message },
  id: null,
});

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Leaving the loop early must not tear the connection down: the refusal
  // still has to be written to it.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLarge();
    chunks.push(buf);
  }
  if (size === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** Refuse a body for its size, and end the connection the rest of it is on. */
function refuseTooLarge(req: IncomingMessage, res: ServerResponse): void {
  res.once("finish", () => req.destroy());
  sendJson(res, 413, rpcError(-32600, "Request body is larger than 40 MB."), { connection: "close" });
}

class BodyTooLarge extends Error {}

export function createHttpServer(opts: HttpOptions): HttpServer {
  const log = opts.log ?? (() => {});

  // One client per key, kept for a few minutes so a caller's model list is
  // not fetched again on every tool call. Keyed by a hash: the key itself is
  // held only inside its client.
  const clients = new Map<string, { client: KunavoClient; at: number }>();
  const clientFor = (apiKey: string): KunavoClient => {
    const id = createHash("sha256").update(apiKey).digest("hex");
    const now = Date.now();
    const hit = clients.get(id);
    if (hit && now - hit.at < CLIENT_TTL_MS) return hit.client;
    if (clients.size >= CLIENT_CACHE_MAX) {
      for (const [k, v] of clients) {
        if (now - v.at >= CLIENT_TTL_MS) clients.delete(k);
      }
      if (clients.size >= CLIENT_CACHE_MAX) clients.clear();
    }
    const client = new KunavoClient({ apiKey, baseUrl: opts.baseUrl, fetch: opts.fetch });
    clients.set(id, { client, at: now });
    return client;
  };

  let serving = 0;
  const most = opts.maxConcurrent ?? MAX_CONCURRENT;

  const server = createServer((req, res) => {
    // Answered before the count: see the note at the top.
    if (req.method === "GET" && (req.url ?? "/").split("?")[0] === "/healthz") {
      return sendJson(res, 200, { ok: true, name: "kunavo-mcp", version: VERSION });
    }
    if (serving >= most) {
      sendJson(res, 503, rpcError(-32000, "Too many requests at once. Try again in a moment."), {
        "retry-after": "1",
      });
      return;
    }
    serving += 1;
    res.once("close", () => {
      serving -= 1;
    });
    void handle(req, res).catch((err) => {
      log(`error ${req.method} ${req.url}: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) sendJson(res, 500, rpcError(-32603, "Internal server error"));
      else res.end();
    });
  });
  // A request that trickles in holds one of the places for as long as it is
  // let: a minute, not Node's five.
  server.requestTimeout = REQUEST_ARRIVAL_MS;
  server.headersTimeout = Math.min(server.headersTimeout, 15_000);
  return server;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "/").split("?")[0];

    if (path !== "/mcp") {
      return sendJson(res, 404, rpcError(-32601, "Not found. The MCP endpoint is POST /mcp."));
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    // Stateless: there is no stream to open with GET and no session to end
    // with DELETE.
    if (req.method !== "POST") {
      return sendJson(res, 405, rpcError(-32000, "Method not allowed. Use POST."), {
        allow: "POST, OPTIONS",
      });
    }

    const apiKey = presentedKey(req);
    if (!apiKey) {
      return sendJson(
        res,
        401,
        rpcError(
          -32001,
          "Send your Kunavo API key as 'Authorization: Bearer sk-kn-…'. Keys: https://kunavo.com/app/keys"
        ),
        { "www-authenticate": 'Bearer realm="kunavo-mcp"' }
      );
    }

    // A body that says it is too large is refused unread.
    const stated = Number(req.headers["content-length"]);
    if (Number.isFinite(stated) && stated > MAX_BODY_BYTES) return refuseTooLarge(req, res);

    let body: unknown;
    try {
      body = await readBody(req);
    } catch (err) {
      if (err instanceof BodyTooLarge) return refuseTooLarge(req, res);
      return sendJson(res, 400, rpcError(-32700, "Parse error: the body is not JSON."));
    }

    const client = clientFor(apiKey);
    const server = createKunavoServer({ client, allowLocalFiles: false });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });

    for (const [k, v] of Object.entries(CORS_HEADERS)) res.setHeader(k, v);
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
    log(`${req.method} ${path} ${res.statusCode}`);
  }
}

/** Start listening; resolves with the server once the port is bound. */
export function listen(opts: HttpOptions): Promise<HttpServer> {
  const server = createHttpServer(opts);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}
