import { request as httpRequest, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { listen, MAX_BODY_BYTES, MAX_CONCURRENT, REQUEST_ARRIVAL_MS } from "../src/http.js";
import { VERSION } from "../src/version.js";
import { KEYS, startStandIn, type StandIn } from "./stand-in.js";

let api: StandIn;
let http: HttpServer;
let base: string;
const logged: string[] = [];

beforeAll(async () => {
  api = await startStandIn();
  http = await listen({ port: 0, host: "127.0.0.1", baseUrl: api.url, log: (line) => logged.push(line) });
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await stop(http);
  await api.close();
});
afterEach(() => {
  api.reset();
});

const stop = async (server: HttpServer) => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
};

/** A POST written by hand, for what `fetch` will not send: a length that is not the body's. */
const rawPost = (
  origin: string,
  headers: Record<string, string>,
  write: (req: ReturnType<typeof httpRequest>) => void
): Promise<{ status: number | null; headers: Record<string, unknown>; body: string; error: string | null }> =>
  new Promise((resolve) => {
    const url = new URL(`${origin}/mcp`);
    let status: number | null = null;
    let seen: Record<string, unknown> = {};
    let body = "";
    const req = httpRequest(
      { host: url.hostname, port: url.port, path: url.pathname, method: "POST", headers },
      (res) => {
        status = res.statusCode ?? null;
        seen = res.headers;
        res.on("data", (c: Buffer) => (body += c.toString("utf8")));
        res.on("end", () => resolve({ status, headers: seen, body, error: null }));
        res.on("error", () => resolve({ status, headers: seen, body, error: null }));
      }
    );
    req.on("error", (err: NodeJS.ErrnoException) =>
      resolve({ status, headers: seen, body, error: err.code ?? err.message })
    );
    write(req);
  });

const rpc = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "raw", version: "0" },
  },
};

async function connect(headers: Record<string, string>): Promise<Client> {
  const mcp = new Client({ name: "http-test", version: "0.0.0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } }));
  return mcp;
}

type ToolResult = {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, any>;
};

describe("the HTTP endpoint", () => {
  it("answers a health check without a key", async () => {
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, name: "kunavo-mcp", version: VERSION });
  });

  it("refuses a request that brings no key, and says how to send one", async () => {
    const res = await rpc(INITIALIZE);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("Bearer");
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain("Authorization: Bearer sk-kn-");
    expect(api.requests).toHaveLength(0);
  });

  it("answers nothing to a string that is not shaped like a Kunavo key", async () => {
    for (const headers of [
      { authorization: "Bearer sk-live-some-other-service-000000" },
      { authorization: "Bearer hello" },
      { authorization: `Basic ${Buffer.from(`user:${KEYS.rich}`).toString("base64")}` },
      { authorization: "Bearer sk-kn-with a blank" },
      { "x-api-key": "not-a-key" },
      { "x-api-key": "" },
    ] as Array<Record<string, string>>) {
      for (const body of [INITIALIZE, { jsonrpc: "2.0", id: 2, method: "tools/list" }]) {
        const res = await rpc(body, headers);
        expect(res.status, JSON.stringify(headers)).toBe(401);
        const text = await res.text();
        // Not even the list of tools.
        expect(text, JSON.stringify(headers)).not.toContain("list_models");
      }
    }
    expect(api.requests).toHaveLength(0);
  });

  it("refuses a body by the length it states, before reading it", async () => {
    const res = await rawPost(
      base,
      {
        authorization: `Bearer ${KEYS.rich}`,
        "content-type": "application/json",
        "content-length": String(MAX_BODY_BYTES + 1),
      },
      (req) => {
        // A few bytes of it, and no more: the answer must come all the same.
        req.write('{"jsonrpc":"2.0",');
      }
    );
    expect(res.status).toBe(413);
    expect(res.headers.connection).toBe("close");
    expect(JSON.parse(res.body).error.message).toContain("larger than 40 MB");
    expect(MAX_BODY_BYTES).toBe(40 * 1024 * 1024);
  });

  it("checks the key before the size: an oversized body without one gets 401", async () => {
    const res = await rawPost(
      base,
      { "content-type": "application/json", "content-length": String(MAX_BODY_BYTES + 1) },
      (req) => void req.write("{")
    );
    expect(res.status).toBe(401);
  });

  it("stops reading a body that turns out too large without having stated it", async () => {
    // Sent in chunks, with no length. The server answers 413 and ends the
    // connection; a client still writing may see the reset before the answer,
    // so either is accepted here. What is held to: it does not take the body
    // in, and it goes on serving.
    const chunk = Buffer.alloc(1024 * 1024, 0x20);
    const res = await rawPost(
      base,
      { authorization: `Bearer ${KEYS.rich}`, "content-type": "application/json", "transfer-encoding": "chunked" },
      (req) => {
        let sent = 0;
        const more = () => {
          while (sent < 48) {
            sent += 1;
            if (!req.write(chunk)) return void req.once("drain", more);
          }
          req.end();
        };
        req.on("error", () => {});
        more();
      }
    );
    if (res.status !== null) expect(res.status).toBe(413);
    else expect(["ECONNRESET", "EPIPE"]).toContain(res.error);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
  });

  it("gives a request a minute to arrive whole, not the five of the platform's default", () => {
    expect(REQUEST_ARRIVAL_MS).toBe(60_000);
    expect(http.requestTimeout).toBe(REQUEST_ARRIVAL_MS);
    expect(http.headersTimeout).toBeLessThanOrEqual(15_000);
  });

  it("serves a bounded number of requests at a time, and says when to come back", async () => {
    expect(MAX_CONCURRENT).toBe(64);
    // Two at a time here, and an API that answers when the test lets it.
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    let waiting = 0;
    const small = await listen({
      port: 0,
      host: "127.0.0.1",
      baseUrl: api.url,
      maxConcurrent: 2,
      fetch: async (input, init) => {
        waiting += 1;
        await gate;
        return fetch(input, init);
      },
    });
    const origin = `http://127.0.0.1:${(small.address() as AddressInfo).port}`;
    const callTool = (id: number) =>
      fetch(`${origin}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          // A key of its own each, so that each asks the API for itself.
          authorization: `Bearer ${id === 1 ? KEYS.rich : KEYS.broke}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "list_models", arguments: {} } }),
      });
    try {
      const held = [callTool(1), callTool(2)];
      // Both are inside the server, waiting for the API.
      for (let i = 0; i < 200 && waiting < 2; i++) await new Promise((r) => setTimeout(r, 10));
      expect(waiting).toBe(2);

      const third = await callTool(1);
      expect(third.status).toBe(503);
      expect(third.headers.get("retry-after")).toBe("1");
      expect(((await third.json()) as { error: { message: string } }).error.message).toContain("Too many requests at once");
      // The health check is answered all the same: a server restarted for
      // failing it would drop the paid requests it is busy with.
      expect((await fetch(`${origin}/healthz`)).status).toBe(200);

      open();
      const done = await Promise.all(held);
      expect(done.map((r) => r.status)).toEqual([200, 200]);
      await Promise.all(done.map((r) => r.text()));
      // And the places are free again.
      let after = 503;
      for (let i = 0; i < 200 && after === 503; i++) {
        const res = await callTool(1);
        after = res.status;
        await res.text();
        if (after === 503) await new Promise((r) => setTimeout(r, 10));
      }
      expect(after).toBe(200);
    } finally {
      open();
      await stop(small);
    }
  });

  it("is POST only: there is no session to open or to end", async () => {
    for (const method of ["GET", "DELETE", "PUT"]) {
      const res = await fetch(`${base}/mcp`, { method, headers: { authorization: `Bearer ${KEYS.rich}` } });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("allow")).toBe("POST, OPTIONS");
    }
  });

  it("answers a browser's preflight", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "OPTIONS",
      headers: {
        origin: "https://example.com",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization, content-type, mcp-protocol-version",
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-headers")).toContain("authorization");
    expect(res.headers.get("access-control-allow-headers")).toContain("mcp-protocol-version");
  });

  it("answers anything else with where the endpoint is", async () => {
    const res = await fetch(`${base}/`, { headers: { authorization: `Bearer ${KEYS.rich}` } });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain("POST /mcp");
  });

  it("answers a body that is not JSON with a parse error", async () => {
    const res = await rpc("{not json", { authorization: `Bearer ${KEYS.rich}` });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32700);
  });

  it("speaks MCP to a client that sends its key as a bearer token", async () => {
    const mcp = await connect({ authorization: `Bearer ${KEYS.rich}` });
    expect(mcp.getServerVersion()).toMatchObject({ name: "kunavo", version: VERSION });
    const { tools } = await mcp.listTools();
    expect(tools).toHaveLength(9);
    const res = (await mcp.callTool({ name: "list_models", arguments: { endpoint: "video" } })) as ToolResult;
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.count).toBe(api.models.filter((m) => m.kunavo.endpoint === "video").length);
    expect(api.requests[0]!.headers.authorization).toBe(`Bearer ${KEYS.rich}`);
    await mcp.close();
  });

  it("takes the key as x-api-key too", async () => {
    const mcp = await connect({ "x-api-key": KEYS.rich });
    const res = (await mcp.callTool({ name: "get_usage", arguments: { start_date: "2026-10-10", end_date: "2026-10-11" } })) as ToolResult;
    expect(res.structuredContent!.totals.requests).toBe(204);
    await mcp.close();
  });

  it("serves each caller with the caller's own key", async () => {
    const rich = await connect({ authorization: `Bearer ${KEYS.rich}` });
    const broke = await connect({ authorization: `Bearer ${KEYS.broke}` });
    const model = api.models.find((m) => m.kunavo.endpoint === "image")!.id;
    const args = { model, prompt: "a fox", wait_seconds: 0 };
    const [paid, refused] = (await Promise.all([
      rich.callTool({ name: "generate_image", arguments: args }),
      broke.callTool({ name: "generate_image", arguments: args }),
    ])) as [ToolResult, ToolResult];
    expect(paid.isError).toBeFalsy();
    expect(paid.structuredContent!.id).toMatch(/^img_/);
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("answered 402");
    const submits = api.requests.filter((r) => r.path === "/v1/images/generations");
    expect(submits.map((r) => r.headers.authorization).sort()).toEqual(
      [`Bearer ${KEYS.broke}`, `Bearer ${KEYS.rich}`].sort()
    );
    await Promise.all([rich.close(), broke.close()]);
  });

  it("carries a task from one request to the next with nothing kept in between", async () => {
    api.pollsBeforeDone = 0;
    const mcp = await connect({ authorization: `Bearer ${KEYS.rich}` });
    const model = api.models.find((m) => m.kunavo.endpoint === "audio_music")!.id;
    const started = (await mcp.callTool({ name: "generate_music", arguments: { model, prompt: "rain" } })) as ToolResult;
    const id = started.structuredContent!.id as string;
    const done = (await mcp.callTool({ name: "get_task", arguments: { id, wait_seconds: 0 } })) as ToolResult;
    expect(done.structuredContent).toMatchObject({ status: "completed", kind: "music" });
    expect(done.structuredContent!.tracks).toHaveLength(2);
    await mcp.close();
  });

  it("never reads a file of the machine it runs on", async () => {
    const mcp = await connect({ authorization: `Bearer ${KEYS.rich}` });
    const model = api.models.find((m) => m.kunavo.endpoint === "image_edit")!.id;
    const res = (await mcp.callTool({
      name: "edit_image",
      arguments: { model, prompt: "x", images: ["/etc/hosts"] },
    })) as ToolResult;
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("cannot read a local file");
    expect(api.requests.filter((r) => r.method === "POST")).toHaveLength(0);
    await mcp.close();
  });

  it("logs requests without the key", () => {
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join("\n")).not.toContain("sk-kn-");
    expect(logged.some((l) => l.startsWith("POST /mcp 200"))).toBe(true);
  });
});
