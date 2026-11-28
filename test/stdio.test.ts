import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { VERSION } from "../src/version.js";
import { PNG } from "./images.js";
import { KEYS, startStandIn, type StandIn } from "./stand-in.js";

/**
 * The built program, started the way an MCP client starts it: `node
 * dist/index.js` with the key in the environment, spoken to over stdio.
 */

const root = fileURLToPath(new URL("..", import.meta.url));
const bin = path.join(root, "dist", "index.js");

let api: StandIn;
let scratch: string;

beforeAll(async () => {
  execFileSync(process.execPath, [path.join(root, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json"], {
    cwd: root,
    stdio: "pipe",
  });
  api = await startStandIn();
  scratch = mkdtempSync(path.join(tmpdir(), "kunavo-stdio-"));
  writeFileSync(path.join(scratch, "cat.png"), PNG);
});
afterAll(async () => {
  await api.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** The child's environment: nothing of this process but PATH. */
const env = (extra: Record<string, string> = {}): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  ...extra,
});

async function start(extra: Record<string, string>) {
  const stderr: string[] = [];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin],
    env: env(extra),
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString("utf8")));
  const mcp = new Client({ name: "stdio-test", version: "0.0.0" });
  await mcp.connect(transport);
  return { mcp, stderr: () => stderr.join("") };
}

type ToolResult = {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, any>;
};

describe("the built program", () => {
  it("was built with a shebang, so `npx kunavo-mcp` can run it", () => {
    expect(existsSync(bin)).toBe(true);
    expect(readFileSync(bin, "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true);
  });

  it("prints its version and its help", () => {
    const version = spawnSync(process.execPath, [bin, "--version"], { env: env(), encoding: "utf8" });
    expect(version.status).toBe(0);
    expect(version.stdout).toBe(`${VERSION}\n`);

    const help = spawnSync(process.execPath, [bin, "--help"], { env: env(), encoding: "utf8" });
    expect(help.status).toBe(0);
    for (const word of ["KUNAVO_API_KEY", "--http", "list_models", "generate_video", "get_usage"]) {
      expect(help.stdout).toContain(word);
    }
  });

  it("refuses an argument it does not know, and a base URL that is not one", () => {
    const flag = spawnSync(process.execPath, [bin, "--sse"], { env: env(), encoding: "utf8" });
    expect(flag.status).toBe(1);
    expect(flag.stderr).toContain("Unknown argument: --sse");
    expect(flag.stdout).toBe("");

    const url = spawnSync(process.execPath, [bin], {
      env: env({ KUNAVO_API_KEY: KEYS.rich, KUNAVO_BASE_URL: "api.kunavo.com" }),
      encoding: "utf8",
    });
    expect(url.status).toBe(1);
    expect(url.stderr).toContain("KUNAVO_BASE_URL is not a URL");
  });
});

describe("over stdio", () => {
  it("serves the tools with the key from the environment", async () => {
    const { mcp, stderr } = await start({ KUNAVO_API_KEY: KEYS.rich, KUNAVO_BASE_URL: api.url });
    expect(mcp.getServerVersion()).toMatchObject({ name: "kunavo", version: VERSION });
    expect((await mcp.listTools()).tools).toHaveLength(9);

    const listed = (await mcp.callTool({ name: "list_models", arguments: {} })) as ToolResult;
    expect(listed.isError).toBeFalsy();
    expect(listed.structuredContent!.count).toBe(api.models.length);
    const sent = api.requests.find((r) => r.path === "/v1/models")!;
    expect(sent.headers.authorization).toBe(`Bearer ${KEYS.rich}`);
    expect(sent.headers["user-agent"]).toBe(`kunavo-mcp/${VERSION}`);

    await mcp.close();
    expect(stderr()).toContain(`${VERSION} ready on stdio (API: ${api.url})`);
    expect(stderr()).not.toContain("sk-kn-");
  });

  it("reads a local image for an edit, being on the user's machine", async () => {
    const { mcp } = await start({ KUNAVO_API_KEY: KEYS.rich, KUNAVO_BASE_URL: api.url });
    const model = api.models.find((m) => m.kunavo.endpoint === "image_edit")!.id;
    const res = (await mcp.callTool({
      name: "edit_image",
      arguments: { model, prompt: "add a hat", images: [path.join(scratch, "cat.png")], wait_seconds: 0 },
    })) as ToolResult;
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.id).toMatch(/^img_/);
    const body = api.requests.find((r) => r.path === "/v1/images/edits")!.body as { image: string };
    expect(body.image).toBe(`data:image/png;base64,${PNG.toString("base64")}`);
    await mcp.close();
  });

  it("refuses a key with a line break in it without repeating it", async () => {
    const before = api.requests.length;
    const { mcp, stderr } = await start({ KUNAVO_API_KEY: "sk-kn-PASTED\nWRONG0000000000", KUNAVO_BASE_URL: api.url });
    const res = (await mcp.callTool({ name: "list_models", arguments: {} })) as ToolResult;
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("has a character no key has");
    expect(JSON.stringify(res)).not.toContain("PASTED");
    expect(api.requests.length).toBe(before);
    await mcp.close();
    expect(stderr()).not.toContain("PASTED");
  });

  it("starts without a key, lists its tools, and says what is missing when one is called", async () => {
    const before = api.requests.length;
    const { mcp, stderr } = await start({ KUNAVO_BASE_URL: api.url });
    expect((await mcp.listTools()).tools).toHaveLength(9);
    const res = (await mcp.callTool({ name: "list_models", arguments: {} })) as ToolResult;
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("Set KUNAVO_API_KEY");
    expect(api.requests.length).toBe(before);
    await mcp.close();
    expect(stderr()).toContain("KUNAVO_API_KEY is not set");
  });
});

describe("a key the client did not fill in", () => {
  it("is treated as no key, not sent to the API as one", async () => {
    const before = api.requests.length;
    const { mcp, stderr } = await start({ KUNAVO_API_KEY: "${user_config.kunavo_api_key}", KUNAVO_BASE_URL: api.url });
    const res = (await mcp.callTool({ name: "list_models", arguments: {} })) as ToolResult;
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("Set KUNAVO_API_KEY");
    expect(api.requests.length).toBe(before);
    await mcp.close();
    expect(stderr()).toContain("KUNAVO_API_KEY is not set");
  });
});

describe("--http", () => {
  it("listens, answers a health check, spends no key of its own and stops on SIGTERM", async () => {
    // A key in the service's environment: the mistake this mode must not turn
    // into a port that spends it for whoever calls.
    const child = spawn(process.execPath, [bin, "--http", "--port", "0"], {
      env: env({ KUNAVO_BASE_URL: api.url, KUNAVO_API_KEY: KEYS.rich }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    let stdout = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no listening line: ${stderr}`)), 10_000);
      child.stderr.on("data", (c: Buffer) => {
        stderr += c.toString("utf8");
        const m = /listening on (http:\/\/127\.0\.0\.1:\d+)\/mcp/.exec(stderr);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]!);
        }
      });
    });

    const health = await fetch(`${url}/healthz`);
    expect(await health.json()).toMatchObject({ ok: true, version: VERSION });
    const before = api.requests.length;
    const call = (headers: Record<string, string>) =>
      fetch(`${url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_models", arguments: {} } }),
      });
    const noKey = await call({});
    expect(noKey.status).toBe(401);
    expect(await noKey.text()).not.toContain("claude-");
    // Nothing went to the API under the environment's key.
    expect(api.requests.length).toBe(before);

    // With a key of the caller's own it works, and that key is the one sent.
    const own = await call({ authorization: `Bearer ${KEYS.broke}` });
    expect(own.status).toBe(200);
    // The answer is a stream: it ends when the tool has run.
    expect(await own.text()).toContain("callable right now");
    expect(api.requests.slice(before).map((r) => r.headers.authorization)).toEqual([`Bearer ${KEYS.broke}`]);

    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    child.kill("SIGTERM");
    expect(await exited).toBe(0);
    expect(stdout).toBe("");
    expect(stderr).not.toContain("sk-kn-");
  });
});
