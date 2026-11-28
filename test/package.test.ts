import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MAX_BODY_BYTES, MAX_CONCURRENT, REQUEST_ARRIVAL_MS } from "../src/http.js";
import { MAX_IMAGE_BYTES } from "../src/local-image.js";
import { DEFAULT_BUDGET, MAX_WAIT_SECONDS, TOOL_BUDGET_MS } from "../src/server.js";
import { USER_AGENT, VERSION } from "../src/version.js";

const read = (file: string) => readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), "utf8");
const pkg = JSON.parse(read("package.json"));
const manifest = JSON.parse(read("server.json"));
const readme = read("README.md");
const server = read("src/server.ts");

/** The names registered in src/server.ts, read from the source. */
const registered = (kind: "Tool" | "Prompt") =>
  [...server.matchAll(new RegExp(`server\\.register${kind}\\(\\s*"([a-z_]+)"`, "g"))].map((m) => m[1]!);

describe("the package", () => {
  it("states one version everywhere", () => {
    expect(VERSION).toBe(pkg.version);
    expect(manifest.version).toBe(pkg.version);
    expect(manifest.packages[0].version).toBe(pkg.version);
    expect(USER_AGENT).toBe(`kunavo-mcp/${pkg.version}`);
  });

  it("is published as a program an MCP client can start with npx", () => {
    expect(pkg.name).toBe("kunavo-mcp");
    expect(pkg.bin).toEqual({ "kunavo-mcp": "dist/index.js" });
    expect(pkg.files).toEqual(expect.arrayContaining(["dist", "README.md", "LICENSE", "server.json"]));
    expect(pkg.license).toBe("MIT");
    expect(read("LICENSE")).toContain("MIT License");
    expect(new URL(pkg.homepage).hostname).toBe("kunavo.com");
  });

  it("names the registry entry the way the MCP registry ties it to the npm package", () => {
    // The registry checks that package.json's mcpName is the server's name.
    expect(pkg.mcpName).toBe(manifest.name);
    expect(manifest.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    expect(manifest.description.length).toBeLessThanOrEqual(100);
    expect(manifest.packages).toHaveLength(1);
    expect(manifest.packages[0]).toMatchObject({
      registryType: "npm",
      identifier: pkg.name,
      transport: { type: "stdio" },
    });
    const key = manifest.packages[0].environmentVariables.find((v: { name: string }) => v.name === "KUNAVO_API_KEY");
    expect(key).toMatchObject({ isRequired: true, isSecret: true });
    expect(manifest.repository.url).toBe(String(pkg.repository.url).replace(/^git\+/, "").replace(/\.git$/, ""));
  });
});

describe("the README", () => {
  it("lists every tool the server registers, and no other", () => {
    const tools = registered("Tool");
    expect(tools).toHaveLength(9);
    const table = readme.slice(readme.indexOf("## Tools"), readme.indexOf("### Models are read"));
    const listed = [...table.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]);
    expect(listed.sort()).toEqual([...tools].sort());
  });

  it("names the prompts and the resource the server has", () => {
    for (const prompt of registered("Prompt")) expect(readme).toContain(`\`${prompt}\``);
    expect(registered("Prompt")).toHaveLength(3);
    expect(readme).toContain("`kunavo://models`");
  });

  /** The default wait of each tool that has one, read from the source. */
  const defaultWaits = () => {
    const waits: Record<string, number> = {};
    const blocks = server.split(/server\.registerTool\(\s*"/).slice(1);
    for (const block of blocks) {
      const name = /^([a-z_]+)"/.exec(block)![1]!;
      const wait = /wait_seconds: waitSeconds\((\d+)\)/.exec(block);
      if (wait) waits[name] = Number(wait[1]);
    }
    return waits;
  };

  it("states the waits the code has", () => {
    const waits = defaultWaits();
    expect(waits).toEqual({
      generate_image: 40,
      edit_image: 40,
      generate_video: 0,
      generate_music: 0,
      get_task: 20,
    });
    expect(readme).toContain(
      `\`generate_image\` and \`edit_image\` wait ${waits.generate_image} seconds for the image\n  (\`wait_seconds\`, 0 to ${MAX_WAIT_SECONDS})`
    );
    expect(readme).toContain(`\`get_task\` reads it again, and waits ${waits.get_task} seconds`);
    expect(readme).toContain("`wait_seconds` is 0 unless you set it");
    expect(readme).toContain(`Every tool call is over within ${TOOL_BUDGET_MS / 1000} seconds`);
    expect(DEFAULT_BUDGET.toolMs).toBe(TOOL_BUDGET_MS);
    // What a proxy in front has to allow.
    expect(readme).toContain(`${TOOL_BUDGET_MS / 1000} seconds,\n  and \`timeout_seconds\` plus ${DEFAULT_BUDGET.chatOverheadMs / 1000} for \`chat\``);
    expect(readme).toContain(`The call is over\nat most ${DEFAULT_BUDGET.chatOverheadMs / 1000} seconds after that`);
    // The chat tool's own wait, and the most it takes.
    const chat = /timeout_seconds: z\s*\.number\(\)\s*\.int\(\)\s*\.min\(5\)\s*\.max\((\d+)\)\s*\.default\((\d+)\)/.exec(server)!;
    expect(readme).toContain(`\`chat\` waits ${chat[2]} seconds for the answer (\`timeout_seconds\`, up to ${chat[1]}`);
  });

  it("states the limits the code has", () => {
    expect(readme).toContain(`a regular file of at most ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
    expect(readme).toContain(
      `A request body over ${MAX_BODY_BYTES / 1024 / 1024} MB is refused, and ${MAX_CONCURRENT} requests are served at a time`
    );
    expect(REQUEST_ARRIVAL_MS).toBe(60_000);
    expect(readme).toContain("A request has a minute to\n  arrive whole");
  });

  it("promises no charge, and no retry of what cannot be repeated safely", () => {
    expect(readme).toContain("promise no charge: what a request was charged\n  is what `get_usage` reports");
    expect(readme).toContain("It says that it is not known whether");
    expect(readme).toContain("under a public address with a random name");
    // A lost submit is found again with its key. Usage does not tell whether
    // it went through, and the README does not say it does.
    const flat = readme.replace(/\s+/g, " ");
    expect(flat).toContain("names the `idempotency_key` that finds out");
    expect(flat).toContain("`get_usage` cannot tell which it was: it only counts an image once it is finished");
    expect(flat).not.toMatch(/get_usage`? shows (it|whether)/);
    expect(flat).not.toMatch(/image submit (is|are) sent once|no idempotency key from this server/);
    // Words that would promise what the code does not.
    expect(readme).not.toMatch(/usually return|always return the finished|never charged twice|guarantee/i);
  });

  it("gives the command and the config an MCP client needs", () => {
    expect(readme).toContain(`claude mcp add kunavo -e KUNAVO_API_KEY=sk-kn-your-key -- npx -y ${pkg.name}`);
    const block = /```json\n([\s\S]*?)\n```/.exec(readme)![1]!;
    expect(JSON.parse(block)).toEqual({
      mcpServers: {
        kunavo: { command: "npx", args: ["-y", pkg.name], env: { KUNAVO_API_KEY: "sk-kn-your-key" } },
      },
    });
  });

  it("holds no real key", () => {
    expect(readme).not.toMatch(/sk-kn-[A-Za-z0-9]{16,}/);
  });

  it("says what Node.js it needs, as the package does", () => {
    expect(pkg.engines.node).toBe(">=20.3.0");
    expect(readme).toContain("Node.js 20.3 or newer");
  });
});
