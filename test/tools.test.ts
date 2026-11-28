import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { KunavoClient } from "../src/client.js";
import { KunavoInputError } from "../src/errors.js";
import { createKunavoServer, MAX_WAIT_SECONDS, TOOL_BUDGET_MS, type ToolBudget } from "../src/server.js";
import { VERSION } from "../src/version.js";
import { JPEG, PNG } from "./images.js";
import { KEYED_ANSWERS, KEYS, OLD_GATEWAY_ANSWERS, startStandIn, type StandIn } from "./stand-in.js";

let api: StandIn;
let scratch: string;

beforeAll(async () => {
  api = await startStandIn();
  scratch = mkdtempSync(path.join(tmpdir(), "kunavo-mcp-"));
  writeFileSync(path.join(scratch, "cat.png"), PNG);
  writeFileSync(path.join(scratch, "dog.jpg"), JPEG);
  writeFileSync(path.join(scratch, "id_rsa"), "-----BEGIN OPENSSH PRIVATE KEY-----\nnot an image\n");
  // An image by name only, and one by its first bytes only.
  writeFileSync(path.join(scratch, "notes.png"), "these are notes, not pixels");
  writeFileSync(path.join(scratch, "dump.gif"), "GIF89a\n-----BEGIN OPENSSH PRIVATE KEY-----\nstill not an image\n");
});
afterAll(async () => {
  await api.close();
  rmSync(scratch, { recursive: true, force: true });
});
afterEach(() => {
  api.reset();
});

type Connected = {
  mcp: Client;
  close: () => Promise<void>;
  /** Milliseconds gone by on the clock the server counts its time on. */
  elapsed: () => number;
};

/** An MCP client connected in memory to a server over the stand-in. */
async function connect(
  opts: {
    key?: string;
    allowLocalFiles?: boolean;
    client?: () => KunavoClient;
    /** What reading the model list costs on the test's clock. */
    modelsTakeMs?: number;
    /** Real timers instead of the test's clock. */
    realTime?: boolean;
    /** The times a tool call keeps to, made short for a test in real time. */
    budget?: Partial<ToolBudget>;
    /** What reads a source image, in place of the real reader. */
    readImage?: (ref: string) => Promise<string>;
  } = {}
): Promise<Connected> {
  // Polls and retries do not really wait in these tests: sleeping moves a
  // clock of the test's own, so a wait of 45 s is over in as many steps as it
  // has polls.
  const started = Date.now();
  let clock = started;
  const kunavo =
    opts.client ??
    (() =>
      new KunavoClient({
        apiKey: opts.key ?? KEYS.rich,
        baseUrl: api.url,
        ...(opts.realTime
          ? { retryDelayMs: 20 }
          : {
              now: () => clock,
              sleep: async (ms: number) => {
                clock += ms;
              },
            }),
        fetch: async (input, init) => {
          if (opts.modelsTakeMs && String(input).endsWith("/models")) clock += opts.modelsTakeMs;
          return fetch(input, init);
        },
      }));
  let made: KunavoClient | null = null;
  const server = createKunavoServer({
    client: () => (made ??= kunavo()),
    allowLocalFiles: opts.allowLocalFiles ?? true,
    budget: opts.budget,
    ...(opts.readImage ? { readImage: opts.readImage } : {}),
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  return { mcp, close: () => mcp.close(), elapsed: () => clock - started };
}

type ToolResult = {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
};

const call = async (mcp: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> =>
  (await mcp.callTool({ name, arguments: args })) as ToolResult;

const textOf = (r: ToolResult): string => r.content.map((c) => c.text ?? "").join("\n");

const modelOn = (endpoint: string) => api.models.find((m) => m.kunavo.endpoint === endpoint)!;
const capsOf = (m: StandIn["models"][number]): string[] =>
  (m.kunavo as { capabilities?: string[] }).capabilities ?? [];
/** A model on the endpoint the list gives every one of these capabilities, and none of those. */
const modelWith = (endpoint: string, has: string[], lacks: string[] = []) => {
  const found = api.models.find(
    (m) =>
      m.kunavo.endpoint === endpoint &&
      has.every((c) => capsOf(m).includes(c)) &&
      lacks.every((c) => !capsOf(m).includes(c))
  );
  if (!found) throw new Error(`the fixture has no ${endpoint} model with ${has.join("+")} and without ${lacks.join("+")}`);
  return found;
};
/**
 * A video model listed with image-to-video and not first-last-frame. The
 * catalog has none since it lists first-last-frame wherever the supplier
 * takes a last frame (2026-10-16), so one is made here, for the test that
 * calls this: a model that takes both has first-last-frame taken off its
 * entry, as the list would give a model that takes one frame, and put back
 * when the test ends.
 */
const oneFrameOnly = () => {
  const model = api.models.find(
    (m) => m.kunavo.endpoint === "video" && capsOf(m).includes("image-to-video") && capsOf(m).includes("first-last-frame")
  );
  if (!model) throw new Error("the fixture has no video model with image-to-video+first-last-frame");
  const entry = model.kunavo as { capabilities?: string[] };
  const listed = entry.capabilities;
  entry.capabilities = listed!.filter((c) => c !== "first-last-frame");
  onTestFinished(() => {
    entry.capabilities = listed;
  });
  return model;
};
/** A model on the endpoint whose tiers are set by this field, as the list gives them. */
const tieredBy = (endpoint: string, parameter: string) => {
  const found = api.models.find((m) => m.kunavo.endpoint === endpoint && m.kunavo.tiers?.parameter === parameter);
  if (!found) throw new Error(`the fixture has no ${endpoint} model priced by ${parameter}`);
  return found as typeof found & { kunavo: { tiers: NonNullable<(typeof found)["kunavo"]["tiers"]> } };
};
const bad = { status: 502, body: { error: { message: "Upstream provider error", type: "upstream_error" } } };
const lastTask = () => [...api.tasks.values()].at(-1)!;
const posts = (route: string) => api.requests.filter((r) => r.method === "POST" && r.path === `/v1${route}`);
const gets = (prefix: string) => api.requests.filter((r) => r.method === "GET" && r.path.startsWith(`/v1${prefix}`));

describe("the server", () => {
  it("introduces itself and says how to use it", async () => {
    const { mcp, close } = await connect();
    expect(mcp.getServerVersion()).toMatchObject({ name: "kunavo", version: VERSION });
    const instructions = mcp.getInstructions() ?? "";
    expect(instructions).toContain("Call list_models first");
    expect(instructions).toContain("get_task");
    expect(instructions).toContain("get_balance says what this key can spend right now");
    // A refill only under the owner's threshold, and a limit on the API's own count.
    expect(instructions).toContain(
      "with auto-recharge on, the wallet may first be refilled from the saved payment method, but only when its balance is under the threshold the account's owner set."
    );
    expect(instructions).toContain(
      "as the API counts it: near a limit a request under what is left can be refused, or one over it admitted by as much as was charged in the last minute."
    );
    expect(instructions).not.toMatch(/a refill from the saved payment method covers it first/);
    expect(instructions).toContain("Every tool except list_models, get_balance, get_task and get_usage spends");
    expect(instructions).toContain("send one of those ids in the field `tiers.parameter` names");
    // A listed price is not a promise of the charge.
    expect(instructions).toContain("at the listed price");
    expect(instructions).toContain("The amount actually charged is what get_usage reports");
    expect(instructions).toContain("idempotency_key");
    await close();
  });

  it("promises no tool call longer than a client waits for one", () => {
    expect(TOOL_BUDGET_MS).toBeLessThan(60_000);
    expect(MAX_WAIT_SECONDS * 1000).toBeLessThan(TOOL_BUDGET_MS);
  });

  it("offers nine tools, each described, with the four free ones marked read-only", async () => {
    const { mcp, close } = await connect();
    const { tools } = await mcp.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "chat",
        "edit_image",
        "generate_image",
        "generate_music",
        "generate_video",
        "get_balance",
        "get_task",
        "get_usage",
        "list_models",
      ].sort()
    );
    for (const tool of tools) {
      expect(tool.description?.length ?? 0, tool.name).toBeGreaterThan(60);
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.inputSchema.type, tool.name).toBe("object");
      expect(tool.outputSchema, tool.name).toBeTruthy();
      const free = ["list_models", "get_balance", "get_task", "get_usage"].includes(tool.name);
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(free);
      // Every tool that is not free says that it costs money.
      if (!free) expect(tool.description, tool.name).toContain("Spends the balance");
      else expect(tool.description, tool.name).toContain("Free to call");
      // No tool says what a call will cost as a fact: it gives the listed price.
      expect(tool.description, tool.name).not.toMatch(/costs? \$|is charged \$/);
    }
    // get_balance's schema says what its figures do not promise: remaining_usd
    // is not what a request is decided on to the cent, and null can be unread.
    const balanceSchema = JSON.stringify(tools.find((t) => t.name === "get_balance")!.outputSchema);
    expect(balanceSchema).toContain(
      "limit_usd less spent_usd, rounded down. The API judges a request on a count of its own, up to a minute old, so near the limit a request under this can be refused, or one over it admitted by as much as was charged in the last minute."
    );
    expect(balanceSchema).not.toContain("The most a request may reserve and still be admitted under it");
    for (const ceiling of [
      "The monthly spend limit set on this key; null when it has none, or when the API's answer did not give it in a form that could be read (then `unread` names it).",
      "A monthly cap on the whole account; null when it has none (the usual case), or when the API's answer did not give it in a form that could be read (then `unread` names it).",
    ]) {
      expect(balanceSchema).toContain(ceiling);
    }
    // And its description says when auto-recharge refills first, in the same
    // sentence as the refusal it is an exception to.
    const balanceTool = tools.find((t) => t.name === "get_balance")!;
    expect(balanceTool.description).toContain(
      "A request is refused (402) when its estimate is more than what is available (auto-recharge refills the wallet first only when its balance is under the owner's threshold) or more than what is left under a monthly limit (near the limit, on the API's own count)"
    );
    // The four tools that submit a task offer an Idempotency-Key, as their
    // endpoints read one; chat does not.
    const keyed = tools
      .filter((t) => "idempotency_key" in ((t.inputSchema.properties ?? {}) as Record<string, unknown>))
      .map((t) => t.name)
      .sort();
    expect(keyed).toEqual(["edit_image", "generate_image", "generate_music", "generate_video"]);
    await close();
  });

  it("names no model anywhere in what it tells a client", async () => {
    const { mcp, close } = await connect();
    const { tools } = await mcp.listTools();
    const said = JSON.stringify(tools) + (mcp.getInstructions() ?? "");
    for (const m of api.models) {
      expect(said, m.id).not.toContain(m.id);
      expect(said, String(m.name)).not.toContain(String(m.name));
    }
    // Nor a tool call before any tool has run.
    expect(api.requests).toHaveLength(0);
    await close();
  });

  it("still lists its tools without an API key, and each call says what is missing", async () => {
    const { mcp, close } = await connect({
      client: () => new KunavoClient({ apiKey: "", baseUrl: api.url }),
    });
    expect((await mcp.listTools()).tools).toHaveLength(9);
    for (const [name, args] of [
      ["list_models", {}],
      ["get_balance", {}],
      ["get_usage", {}],
      ["generate_image", { model: "x", prompt: "y" }],
      ["get_task", { id: "img_0123456789abcdef" }],
    ] as const) {
      const res = await call(mcp, name, args);
      expect(res.isError, name).toBe(true);
      expect(textOf(res), name).toContain("Set KUNAVO_API_KEY");
    }
    expect(api.requests).toHaveLength(0);
    await close();
  });

  it("refuses arguments outside a tool's schema before anything is sent", async () => {
    const { mcp, close } = await connect();
    const image = modelOn("image");
    for (const args of [
      { model: image.id, prompt: "a fox", wait_seconds: MAX_WAIT_SECONDS + 1 },
      { model: image.id },
      { model: image.id, prompt: "" },
    ]) {
      const res = await call(mcp, "generate_image", args).catch((err: Error) => ({
        isError: true,
        content: [{ type: "text", text: err.message }],
      }));
      expect(res.isError).toBe(true);
    }
    expect(posts("/images/generations")).toHaveLength(0);
    await close();
  });
});

describe("list_models", () => {
  it("lists what the API lists, with prices in dollars", async () => {
    const { mcp, close } = await connect();
    const res = await call(mcp, "list_models");
    expect(res.isError).toBeFalsy();
    const out = res.structuredContent as { count: number; models: Array<Record<string, any>> };
    expect(out.count).toBe(api.models.length);
    expect(out.models.map((m) => m.id)).toEqual(api.models.map((m) => m.id));
    const text = textOf(res);
    expect(text).toContain(`${api.models.length} models callable right now`);
    for (const m of api.models) expect(text).toContain(`- ${m.id} [${m.kunavo.endpoint}]`);
    // The gateway's internal unit and markup do not leak through.
    expect(JSON.stringify(res)).not.toMatch(/MicroCents|markupFactor/);
    const chat = out.models.find((m) => m.endpoint === "chat")!;
    expect(chat.price.unit).toBe("per_1m_tokens");
    expect(chat.price.input_usd).toBeGreaterThan(0);
    expect(chat.page).toBe(`https://kunavo.com/models/${chat.id}`);
    await close();
  });

  it("filters by kind and by text", async () => {
    const { mcp, close } = await connect();
    const video = (await call(mcp, "list_models", { endpoint: "video" })).structuredContent as {
      count: number;
      models: Array<{ endpoint: string }>;
    };
    expect(video.count).toBe(api.models.filter((m) => m.kunavo.endpoint === "video").length);
    expect(video.models.every((m) => m.endpoint === "video")).toBe(true);

    const provider = String(modelOn("audio_music").owned_by);
    const found = (await call(mcp, "list_models", { search: provider.toUpperCase() })).structuredContent as {
      models: Array<{ provider: string }>;
    };
    expect(found.models.length).toBeGreaterThan(0);
    expect(found.models.every((m) => m.provider === provider)).toBe(true);

    const none = await call(mcp, "list_models", { search: "no-such-model-anywhere" });
    expect((none.structuredContent as { count: number }).count).toBe(0);
    expect(textOf(none)).toContain("No model matches");
    await close();
  });

  it("gives every tier's price of a model priced by tier, and the clip lengths of one priced per second", async () => {
    const { mcp, close } = await connect();
    const res = await call(mcp, "list_models");
    const out = res.structuredContent as { models: Array<Record<string, any>> };
    for (const m of api.models) {
      const listed = out.models.find((x) => x.id === m.id)!;
      expect(listed.tiers, m.id).toEqual(m.kunavo.tiers ?? null);
      expect(listed.duration_seconds, m.id).toEqual(m.kunavo.duration_seconds ?? null);
    }
    const clip = api.models.find((m) => m.kunavo.tiers && m.kunavo.duration_seconds)!;
    const { min, max, default: fallback } = clip.kunavo.duration_seconds!;
    const line = textOf(res).split("\n").find((l) => l.startsWith(`- ${clip.id} [`))!;
    for (const t of clip.kunavo.tiers!.options) expect(line, t.id).toContain(` at ${t.id}`);
    expect(line).toContain(`at ${clip.kunavo.tiers!.default} (default)`);
    expect(line).toContain(`tier set by ${clip.kunavo.tiers!.parameter}`);
    expect(line).toContain(`${min}-${max} s, ${fallback} s when not set`);
    await close();
  });

  it("lists a model as before when the API's list gives no tiers or clip lengths", async () => {
    // A gateway from before the two fields.
    const kept = api.models.map((m) => ({ ...m.kunavo }));
    for (const m of api.models) {
      delete m.kunavo.tiers;
      delete m.kunavo.duration_seconds;
    }
    try {
      const { mcp, close } = await connect();
      const res = await call(mcp, "list_models");
      expect(res.isError).toBeFalsy();
      const out = res.structuredContent as { models: Array<Record<string, any>> };
      for (const m of out.models) {
        expect(m.tiers, m.id).toBeNull();
        expect(m.duration_seconds, m.id).toBeNull();
        expect(m.price.display, m.id).not.toContain("(default)");
      }
      expect(textOf(res)).not.toContain("tier set by");
      await close();
    } finally {
      api.models.forEach((m, i) => {
        m.kunavo = kept[i]!;
      });
    }
  });

  it("drops a model the moment the API stops listing it", async () => {
    const { mcp, close } = await connect();
    const gone = api.models.pop()!;
    try {
      const out = (await call(mcp, "list_models")).structuredContent as { models: Array<{ id: string }> };
      expect(out.models.some((m) => m.id === gone.id)).toBe(false);
    } finally {
      api.models.push(gone);
    }
    await close();
  });

  it("is also readable as the resource kunavo://models", async () => {
    const { mcp, close } = await connect();
    const { resources } = await mcp.listResources();
    expect(resources.map((r) => r.uri)).toEqual(["kunavo://models"]);
    const read = await mcp.readResource({ uri: "kunavo://models" });
    const doc = JSON.parse(String((read.contents[0] as { text: string }).text));
    expect(doc.count).toBe(api.models.length);
    expect(doc.models[0].price.display).toMatch(/^\$/);
    await close();
  });

  it("reports a refused key as an error the agent can act on", async () => {
    const { mcp, close } = await connect({ key: "sk-kn-revoked-0000000000000000" });
    const res = await call(mcp, "list_models");
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("GET /models answered 401");
    expect(textOf(res)).toContain("https://kunavo.com/app/keys");
    expect(JSON.stringify(res)).not.toContain("sk-kn-revoked");
    await close();
  });
});

describe("chat", () => {
  it("sends the prompt and returns the answer with its token counts", async () => {
    const { mcp, close } = await connect();
    const model = modelOn("chat");
    const res = await call(mcp, "chat", { model: model.id, prompt: "Say hi", system: "Be brief" });
    expect(res.isError).toBeFalsy();
    const sent = posts("/chat/completions")[0]!.body as Record<string, unknown>;
    expect(sent).toEqual({
      model: model.id,
      messages: [
        { role: "system", content: "Be brief" },
        { role: "user", content: "Say hi" },
      ],
      stream: false,
    });
    const out = res.structuredContent as Record<string, any>;
    expect(out.text).toBe("echo: Say hi (system: Be brief)");
    expect(out.finish_reason).toBe("stop");
    expect(out.usage.input_tokens).toBeGreaterThan(0);
    expect(out.usage.output_tokens).toBeGreaterThan(0);
    expect(out.price).toMatch(/per 1M tokens/);
    expect(textOf(res)).toContain("echo: Say hi");
    expect(textOf(res)).toMatch(/\d+ input \+ \d+ output tokens; listed at \$/);
    await close();
  });

  it("says a failed call is not billed, and that silence settles nothing", async () => {
    const { mcp, close } = await connect();
    const model = modelOn("chat").id;
    api.force("POST /chat/completions", bad);
    const failed = await call(mcp, "chat", { model, prompt: "hi" });
    expect(failed.isError).toBe(true);
    expect(textOf(failed)).toContain("POST /chat/completions answered 502");
    expect(textOf(failed)).toContain("a call that fails is not billed");

    api.force("POST /chat/completions", { after: { drop: true } });
    const silent = await call(mcp, "chat", { model, prompt: "hi" });
    expect(silent.isError).toBe(true);
    expect(textOf(silent)).toContain("It is not known whether the request was answered");
    expect(textOf(silent)).toContain("Sending it again is a new call");
    expect(textOf(silent)).not.toContain("not billed");

    // An error page of something in front of the API is no word of the API's:
    // the call may be answered, and charged, behind it.
    api.force("POST /chat/completions", { after: { status: 504, body: "<html>Gateway Timeout</html>" } });
    const proxied = await call(mcp, "chat", { model, prompt: "hi" });
    expect(proxied.isError).toBe(true);
    expect(textOf(proxied)).toContain("answered 504");
    expect(textOf(proxied)).toContain("It is not known whether the request was answered");
    expect(textOf(proxied)).not.toContain("not billed");
    // None of them was sent a second time.
    expect(posts("/chat/completions")).toHaveLength(3);
    await close();
  });

  it("does not send a prompt it has no time left to wait for", async () => {
    // Reading the model list took all but seven seconds of the call.
    const { mcp, close, elapsed } = await connect({ modelsTakeMs: 48_000 });
    const res = await call(mcp, "chat", { model: modelOn("chat").id, prompt: "hi" });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("Nothing was sent or charged");
    expect(posts("/chat/completions")).toHaveLength(0);
    expect(elapsed()).toBeLessThan(TOOL_BUDGET_MS);
    await close();
  });

  it("takes a longer wait only when asked for one", async () => {
    const { mcp, close } = await connect({ modelsTakeMs: 48_000 });
    const res = await call(mcp, "chat", { model: modelOn("chat").id, prompt: "hi", timeout_seconds: 120 });
    expect(res.isError).toBeFalsy();
    expect(posts("/chat/completions")).toHaveLength(1);
    const { tools } = await mcp.listTools();
    const schema = tools.find((t) => t.name === "chat")!.inputSchema.properties as Record<string, { default?: number }>;
    expect(schema.timeout_seconds!.default).toBe(50);
    await close();
  });

  it("passes max_tokens only when asked, and says when the answer was cut", async () => {
    const { mcp, close } = await connect();
    const model = modelOn("chat");
    const res = await call(mcp, "chat", { model: model.id, prompt: "Tell me a long story", max_tokens: 2 });
    expect((posts("/chat/completions")[0]!.body as Record<string, unknown>).max_tokens).toBe(2);
    expect((res.structuredContent as { finish_reason: string }).finish_reason).toBe("length");
    expect(textOf(res)).toContain("(Cut off at max_tokens.)");
    await close();
  });

  it("does not send a model that is not a text model, and says which are", async () => {
    const { mcp, close } = await connect();
    const video = modelOn("video");
    const res = await call(mcp, "chat", { model: video.id, prompt: "hi" });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain(`"${video.id}" is a video model`);
    expect(textOf(res)).toContain(modelOn("chat").id);
    expect(posts("/chat/completions")).toHaveLength(0);
    await close();
  });

  it("reports an empty wallet with the two amounts and the link", async () => {
    const { mcp, close } = await connect({ key: KEYS.broke });
    const res = await call(mcp, "chat", { model: modelOn("chat").id, prompt: "hi" });
    expect(res.isError).toBe(true);
    const text = textOf(res);
    expect(text).toContain("POST /chat/completions answered 402");
    expect(text).toContain("The wallet holds $0.0012 and this request reserves $");
    expect(text).toContain("https://kunavo.com/app/billing?topup=20");
    await close();
  });
});

describe("generate_image", () => {
  it("submits a task, waits for it and returns the image", async () => {
    const { mcp, close } = await connect();
    const model = tieredBy("image", "resolution");
    const res = await call(mcp, "generate_image", {
      model: model.id,
      prompt: "a red bicycle",
      size: "16:9",
      resolution: "2K",
    });
    expect(res.isError).toBeFalsy();
    const sent = posts("/images/generations")[0]!;
    expect(sent.body).toEqual({
      model: model.id,
      prompt: "a red bicycle",
      size: "16:9",
      resolution: "2K",
      async: true,
    });
    expect(sent.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
    const out = res.structuredContent as Record<string, any>;
    expect(out).toMatchObject({ kind: "image", status: "completed", model: model.id, archived: true, error: null });
    expect(out.id).toMatch(/^img_/);
    // The key it was made under comes back with the task.
    expect(out.idempotency_key).toBe(sent.headers["idempotency-key"]);
    expect(out.urls).toHaveLength(1);
    expect(out.urls[0]).toMatch(/^https:\/\/files\.kunavo\.com\/.+\.png$/);
    expect(out.completed_at).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(textOf(res)).toContain(out.urls[0]);
    expect(textOf(res)).toContain("do not expire");
    // Polled on the image route, twice: in_progress, then completed.
    expect(gets(`/images/${out.id}`)).toHaveLength(2);
    await close();
  });

  it("returns the task unfinished when told not to wait", async () => {
    const { mcp, close } = await connect();
    const res = await call(mcp, "generate_image", { model: modelOn("image").id, prompt: "a fox", wait_seconds: 0 });
    expect(res.isError).toBeFalsy();
    const out = res.structuredContent as Record<string, any>;
    expect(out).toMatchObject({ status: "queued", urls: [], archived: null });
    expect(out.next_step).toContain("Call get_task with this id");
    expect(out.next_step).toContain("do not submit the request again");
    expect(gets("/images/")).toHaveLength(0);
    await close();
  });

  it("sends the render-speed tier under its own name", async () => {
    const { mcp, close } = await connect();
    const model = tieredBy("image", "rendering_speed");
    expect(model.kunavo.tiers.options.map((t) => t.id)).toContain("TURBO");
    await call(mcp, "generate_image", {
      model: model.id,
      prompt: "a poster",
      rendering_speed: "TURBO",
      wait_seconds: 0,
    });
    expect(posts("/images/generations")[0]!.body).toMatchObject({ rendering_speed: "TURBO" });
    expect(posts("/images/generations")[0]!.body).not.toHaveProperty("resolution");
    await close();
  });

  it("a failed task is a failed call, with the reason", async () => {
    const { mcp, close } = await connect();
    const res = await call(mcp, "generate_image", { model: modelOn("image").id, prompt: "a fox [fail]" });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      status: "failed",
      urls: [],
      error: { code: "task_failed", message: "Image generation failed" },
    });
    expect(textOf(res)).toContain("task_failed: Image generation failed");
    expect(textOf(res)).toContain("was not charged");
    await close();
  });

  it("says when a result is the provider's temporary file", async () => {
    const { mcp, close } = await connect();
    const res = await call(mcp, "generate_image", { model: modelOn("image").id, prompt: "a fox [unarchived]" });
    const out = res.structuredContent as Record<string, any>;
    expect(out.archived).toBe(false);
    expect(out.urls[0]).not.toContain("files.kunavo.com");
    expect(textOf(res)).toContain("download it now");
    expect(textOf(res)).not.toContain("do not expire");
    await close();
  });

  it("does not spend anything on a model that is not in the list", async () => {
    const { mcp, close } = await connect();
    const res = await call(mcp, "generate_image", { model: "midjourney-9", prompt: "a fox" });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('"midjourney-9" is not in Kunavo\'s live model list');
    for (const m of api.models.filter((x) => x.kunavo.endpoint === "image")) {
      expect(textOf(res)).toContain(m.id);
    }
    expect(posts("/images/generations")).toHaveLength(0);
    await close();
  });

  it("does not offer a model the API has stopped listing", async () => {
    const { mcp, close } = await connect();
    const gone = modelOn("image");
    const kept = [...api.models];
    api.models.splice(api.models.indexOf(gone), 1);
    try {
      const res = await call(mcp, "generate_image", { model: gone.id, prompt: "a fox" });
      expect(res.isError).toBe(true);
      expect(posts("/images/generations")).toHaveLength(0);
    } finally {
      api.models.length = 0;
      api.models.push(...kept);
    }
    await close();
  });

  it("keeps the task when its polls fail: the id is in the answer", async () => {
    const { mcp, close } = await connect();
    api.force("GET /images/*", ...Array.from({ length: 30 }, () => bad));
    const res = await call(mcp, "generate_image", { model: modelOn("image").id, prompt: "a fox" });
    // The image is being made and will be charged: this is not a failed call.
    expect(res.isError).toBeFalsy();
    const out = res.structuredContent as Record<string, any>;
    expect(out.id).toMatch(/^img_/);
    expect(api.tasks.has(out.id)).toBe(true);
    expect(out.status).toBe("queued");
    expect(out.next_step).toContain("The task exists, but its status could not be read just now");
    expect(out.next_step).toContain("answered 502");
    expect(out.next_step).toContain("do not submit the request again");
    expect(textOf(res)).toContain(out.id);
    expect(posts("/images/generations")).toHaveLength(1);
    expect(gets(`/images/${out.id}`).length).toBeGreaterThan(2);
    await close();
  });

  it("sends a submit that failed after the task was made again under its key, and it is one image", async () => {
    const { mcp, close } = await connect();
    const before = api.tasks.size;
    // The first try makes the task and is answered 502; the second, under
    // the same key, is answered with that task.
    api.force("POST /images/generations", { after: bad });
    const res = await call(mcp, "generate_image", { model: modelOn("image").id, prompt: "a fox" });
    expect(res.isError).toBeFalsy();
    const sent = posts("/images/generations").map((r) => r.headers["idempotency-key"]);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);
    expect(api.tasks.size).toBe(before + 1);
    expect((res.structuredContent as { id: string }).id).toBe(lastTask().id);
    await close();
  });

  it("so does a submit whose answer was lost", async () => {
    const { mcp, close } = await connect();
    const before = api.tasks.size;
    api.force("POST /images/generations", { after: { drop: true } });
    const res = await call(mcp, "generate_image", { model: modelOn("image").id, prompt: "a fox" });
    expect(res.isError).toBeFalsy();
    expect(posts("/images/generations")).toHaveLength(2);
    expect(api.tasks.size).toBe(before + 1);
    await close();
  });

  it("answers a submit whose outcome is unknown with the key that finds it out", async () => {
    const { mcp, close } = await connect();
    const before = api.tasks.size;
    const args = { model: modelOn("image").id, prompt: "a fox", idempotency_key: "image-lost-answer" };
    // The task is made; the answer is a 502, to the first try and to the one repeat.
    api.force("POST /images/generations", { after: bad }, { after: bad });
    const res = await call(mcp, "generate_image", args);
    expect(res.isError).toBe(true);
    const text = textOf(res);
    expect(text).toContain("POST /images/generations was sent twice.");
    expect(text).toContain("the second was answered 502");
    expect(text).toContain("It is not known whether the image was started");
    expect(text).toContain('call generate_image again with the same arguments and idempotency_key "image-lost-answer"');
    expect(text).not.toMatch(/not billed|not charged|second image/);
    expect(posts("/images/generations")).toHaveLength(2);
    expect(api.tasks.size).toBe(before + 1);

    // Doing what it says finds the image, and makes no second one.
    const again = await call(mcp, "generate_image", args);
    expect(again.isError).toBeFalsy();
    expect((again.structuredContent as { id: string }).id).toBe(lastTask().id);
    expect(api.tasks.size).toBe(before + 1);
    await close();
  });

  it("makes up a key, and gives it, when a submit that named none fails", async () => {
    const { mcp, close } = await connect();
    api.force("POST /images/generations", { after: { drop: true } }, { after: { drop: true } });
    const res = await call(mcp, "generate_image", { model: modelOn("image").id, prompt: "a fox" });
    expect(res.isError).toBe(true);
    const sent = posts("/images/generations").map((r) => r.headers["idempotency-key"]);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(sent[1]).toBe(sent[0]);
    expect(textOf(res)).toContain("Could not reach the Kunavo API (POST /images/generations)");
    expect(textOf(res)).toContain(`idempotency_key "${sent[0]}"`);
    await close();
  });

  it("says a refusal made nothing and cost nothing", async () => {
    const { mcp, close } = await connect({ key: KEYS.broke });
    const model = api.models
      .filter((m) => m.kunavo.endpoint === "image")
      .sort((a, b) => (b.kunavo.billing?.perCallMicroCents ?? 0) - (a.kunavo.billing?.perCallMicroCents ?? 0))[0]!;
    const res = await call(mcp, "generate_image", { model: model.id, prompt: "a fox" });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("POST /images/generations answered 402");
    expect(textOf(res)).toContain("Do not retry until the balance is topped up");
    expect(textOf(res)).not.toContain("It is not known");
    await close();
  });

  it("reads a task the API calls completed without a file as one to look at again", async () => {
    const { mcp, close } = await connect();
    const model = modelOn("image").id;
    const started = await call(mcp, "generate_image", { model, prompt: "a fox", wait_seconds: 0 });
    const id = (started.structuredContent as { id: string }).id;
    api.force("GET /images/*", {
      status: 200,
      body: { id, object: "image", status: "completed", model, output: { archived: true } },
    });
    const res = await call(mcp, "get_task", { id, wait_seconds: 0 });
    const out = res.structuredContent as Record<string, any>;
    expect(out).toMatchObject({ status: "completed", urls: [] });
    expect(out.next_step).toContain("gave no file URL");
    expect(out.next_step).not.toContain("Done.");
    await close();
  });

  it("reads a status it does not know as a task that is not finished", async () => {
    const { mcp, close } = await connect();
    const model = modelOn("image").id;
    const started = await call(mcp, "generate_image", { model, prompt: "a fox", wait_seconds: 0 });
    const id = (started.structuredContent as { id: string }).id;
    api.force("GET /images/*", { status: 200, body: { id, object: "image", status: "moderating", model } });
    const res = await call(mcp, "get_task", { id, wait_seconds: 0 });
    expect(res.isError).toBeFalsy();
    const out = res.structuredContent as Record<string, any>;
    expect(out).toMatchObject({ id, status: "moderating", urls: [], archived: null, error: null });
    expect(out.next_step).toContain("Still moderating");
    await close();
  });

  it("is over within the tool's time however long the task takes", async () => {
    api.pollsBeforeDone = 10_000;
    const { mcp, close, elapsed } = await connect({ modelsTakeMs: 30_000 });
    const res = await call(mcp, "generate_image", {
      model: modelOn("image").id,
      prompt: "a fox",
      wait_seconds: MAX_WAIT_SECONDS,
    });
    expect(res.isError).toBeFalsy();
    const out = res.structuredContent as Record<string, any>;
    expect(out.id).toMatch(/^img_/);
    expect(out.status).toBe("in_progress");
    // Thirty seconds went on the model list; the wait took what was left, not its 45.
    expect(elapsed()).toBeGreaterThan(45_000);
    expect(elapsed()).toBeLessThanOrEqual(TOOL_BUDGET_MS);
    await close();
  });

  it("submits nothing when getting ready has used the tool's time up", async () => {
    const { mcp, close, elapsed } = await connect({ modelsTakeMs: 50_000 });
    const res = await call(mcp, "generate_image", { model: modelOn("image").id, prompt: "a fox" });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("Getting ready took too long");
    expect(textOf(res)).toContain("Nothing was sent or charged");
    expect(posts("/images/generations")).toHaveLength(0);
    expect(elapsed()).toBeLessThanOrEqual(TOOL_BUDGET_MS);
    await close();
  });

  it("leaves one task and a working server behind a call the client gave up on", async () => {
    api.pollsBeforeDone = 10_000;
    const { mcp, close } = await connect({ realTime: true });
    const before = api.tasks.size;
    const gaveUp = new AbortController();
    const pending = mcp.callTool(
      { name: "generate_image", arguments: { model: modelOn("image").id, prompt: "a fox" } },
      undefined,
      { signal: gaveUp.signal }
    );
    // Long enough for the submit, far short of the first poll (3 s).
    await new Promise((r) => setTimeout(r, 400));
    gaveUp.abort();
    await expect(pending).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 100));
    expect(posts("/images/generations")).toHaveLength(1);
    expect(api.tasks.size).toBe(before + 1);
    const still = await call(mcp, "get_task", { id: lastTask().id, wait_seconds: 0 });
    expect(still.isError).toBeFalsy();
    await close();
  });

  it("makes one image for one key, however often it is called with it", async () => {
    const { mcp, close } = await connect();
    const before = api.tasks.size;
    const args = { model: modelOn("image").id, prompt: "a fox", idempotency_key: "image-2026-10-17-a", wait_seconds: 0 };
    const first = (await call(mcp, "generate_image", args)).structuredContent as Record<string, any>;
    const second = (await call(mcp, "generate_image", args)).structuredContent as Record<string, any>;
    expect(posts("/images/generations").map((r) => r.headers["idempotency-key"])).toEqual([
      "image-2026-10-17-a",
      "image-2026-10-17-a",
    ]);
    expect(second.id).toBe(first.id);
    expect(second.idempotency_key).toBe("image-2026-10-17-a");
    expect(api.tasks.size).toBe(before + 1);
    // A new key is a new image.
    const other = (await call(mcp, "generate_image", { ...args, idempotency_key: "image-2026-10-17-b" }))
      .structuredContent as Record<string, any>;
    expect(other.id).not.toBe(first.id);
    await close();
  });

  it("passes on the API's refusal of a key that stands for another request: nothing was made", async () => {
    const { mcp, close } = await connect();
    const model = modelOn("image").id;
    const first = await call(mcp, "generate_image", { model, prompt: "a fox", idempotency_key: "image-one-request", wait_seconds: 0 });
    const id = (first.structuredContent as { id: string }).id;
    const before = api.tasks.size;
    const res = await call(mcp, "generate_image", { model, prompt: "a hare", idempotency_key: "image-one-request" });
    expect(res.isError).toBe(true);
    const text = textOf(res);
    expect(text).toContain("POST /images/generations answered 400");
    expect(text).toContain(`This Idempotency-Key has already started an image on ${model} (${id}) for a request with another prompt or other options.`);
    expect(text).toContain("Call the tool again with a new idempotency_key, or with none.");
    expect(text).not.toContain("It is not known");
    expect(api.tasks.size).toBe(before);
    await close();
  });

  it("tells the client while it waits, when the client asks to be told", async () => {
    api.pollsBeforeDone = 3;
    const { mcp, close } = await connect();
    const notes: string[] = [];
    const res = (await mcp.callTool(
      { name: "generate_image", arguments: { model: modelOn("image").id, prompt: "a fox" } },
      undefined,
      { onprogress: (p) => void notes.push(String(p.message)) }
    )) as ToolResult;
    expect((res.structuredContent as { status: string }).status).toBe("completed");
    expect(notes.length).toBeGreaterThanOrEqual(3);
    expect(notes.at(-1)).toMatch(/^img_.+: completed$/);
    await close();
  });
});

describe("edit_image", () => {
  it("passes a URL on as it is", async () => {
    const { mcp, close } = await connect();
    const model = modelOn("image_edit");
    const res = await call(mcp, "edit_image", {
      model: model.id,
      prompt: "make the sky overcast",
      images: ["https://example.com/street.png"],
    });
    expect(res.isError).toBeFalsy();
    expect(posts("/images/edits")[0]!.body).toEqual({
      model: model.id,
      prompt: "make the sky overcast",
      image: "https://example.com/street.png",
      async: true,
    });
    expect(posts("/images/edits")[0]!.headers["content-type"]).toContain("application/json");
    expect((res.structuredContent as { status: string }).status).toBe("completed");
    const key = posts("/images/edits")[0]!.headers["idempotency-key"];
    expect(key).toMatch(/^[0-9a-f-]{36}$/);
    expect((res.structuredContent as { idempotency_key: string }).idempotency_key).toBe(key);
    await close();
  });

  it("is one image under one key, a local source read and sent again included", async () => {
    const { mcp, close } = await connect();
    const before = api.tasks.size;
    const args = {
      model: modelOn("image_edit").id,
      prompt: "add a hat",
      images: [path.join(scratch, "cat.png")],
      idempotency_key: "edit-2026-10-17-a",
      wait_seconds: 0,
    };
    // The first answer is lost after the task was made, and the second try is
    // answered with it; then the call is made again by hand.
    api.force("POST /images/edits", { after: { drop: true } });
    const first = await call(mcp, "edit_image", args);
    const again = await call(mcp, "edit_image", args);
    expect(first.isError).toBeFalsy();
    expect(again.isError).toBeFalsy();
    expect(posts("/images/edits")).toHaveLength(3);
    expect(posts("/images/edits").every((r) => r.headers["idempotency-key"] === "edit-2026-10-17-a")).toBe(true);
    expect((again.structuredContent as { id: string }).id).toBe((first.structuredContent as { id: string }).id);
    expect(api.tasks.size).toBe(before + 1);
    await close();
  });

  it("reads a local image and sends it inline", async () => {
    const { mcp, close } = await connect();
    await call(mcp, "edit_image", {
      model: modelOn("image_edit").id,
      prompt: "add a hat",
      images: [path.join(scratch, "cat.png")],
      wait_seconds: 0,
    });
    const body = posts("/images/edits")[0]!.body as { image: string };
    expect(body.image).toBe(`data:image/png;base64,${PNG.toString("base64")}`);
    await close();
  });

  it("sends several images in order, each of them once", async () => {
    const { mcp, close } = await connect();
    const res = await call(mcp, "edit_image", {
      model: modelWith("image_edit", ["multi-image-input"]).id,
      prompt: "put the dog next to the cat",
      images: [path.join(scratch, "cat.png"), `file://${path.join(scratch, "dog.jpg")}`, "https://example.com/yard.png"],
      wait_seconds: 0,
    });
    expect(res.isError).toBeFalsy();
    const body = posts("/images/edits")[0]!.body as { image?: string; image_urls: string[] };
    // Under one name only: the API hosts each inline image it is sent, so the
    // first one sent as `image` as well would reach the model twice.
    expect(body).not.toHaveProperty("image");
    expect(body.image_urls).toHaveLength(3);
    expect(body.image_urls[0]).toBe(`data:image/png;base64,${PNG.toString("base64")}`);
    expect(body.image_urls[1]).toBe(`data:image/jpeg;base64,${JPEG.toString("base64")}`);
    expect(body.image_urls[2]).toBe("https://example.com/yard.png");
    // What the model is given: three pictures, no two the same.
    const given = lastTask().sources;
    expect(given).toHaveLength(3);
    expect(new Set(given).size).toBe(3);
    await close();
  });

  it("sends a mask to a model listed as taking one", async () => {
    const { mcp, close } = await connect();
    const model = modelWith("image_edit", ["inpainting"]);
    const res = await call(mcp, "edit_image", {
      model: model.id,
      prompt: "replace the sign",
      images: ["https://example.com/street.png"],
      mask: "https://example.com/mask.png",
      wait_seconds: 0,
    });
    expect(res.isError).toBeFalsy();
    expect(posts("/images/edits")[0]!.body).toEqual({
      model: model.id,
      prompt: "replace the sign",
      image: "https://example.com/street.png",
      mask: "https://example.com/mask.png",
      async: true,
    });
    await close();
  });

  it("sends nothing a model is not listed as taking: the API would refuse it", async () => {
    const { mcp, close } = await connect();
    const single = modelWith("image_edit", [], ["multi-image-input"]);
    const several = await call(mcp, "edit_image", {
      model: single.id,
      prompt: "x",
      images: ["https://example.com/a.png", "https://example.com/b.png"],
    });
    expect(several.isError).toBe(true);
    expect(textOf(several)).toContain(
      `Model "${single.id}" is not listed with the "multi-image-input" capability, which taking more than one image requires.`
    );
    expect(textOf(several)).toContain("The API refuses such a request with a 400, so it was not sent");
    expect(textOf(several)).toContain(modelWith("image_edit", ["multi-image-input"]).id);

    const unmasked = modelWith("image_edit", [], ["inpainting"]);
    const masked = await call(mcp, "edit_image", {
      model: unmasked.id,
      prompt: "x",
      images: ["https://example.com/a.png"],
      mask: "https://example.com/mask.png",
    });
    expect(masked.isError).toBe(true);
    expect(textOf(masked)).toContain('"inpainting" capability, which taking a mask requires');
    expect(textOf(masked)).toContain(modelWith("image_edit", ["inpainting"]).id);
    expect(textOf(masked)).not.toContain(`Models listed with it: ${unmasked.id}`);
    expect(posts("/images/edits")).toHaveLength(0);
    await close();
  });

  it("reads nothing from disk that is not an image, whatever it is called", async () => {
    const { mcp, close } = await connect();
    const model = modelOn("image_edit").id;
    for (const file of ["id_rsa", "notes.png", "dump.gif"]) {
      const res = await call(mcp, "edit_image", {
        model,
        prompt: "x",
        images: [path.join(scratch, file)],
      });
      expect(res.isError, file).toBe(true);
      expect(textOf(res), file).toContain("is not a PNG, JPEG, WebP or GIF image");
      expect(JSON.stringify(res), file).not.toContain("OPENSSH");
    }
    const missing = await call(mcp, "edit_image", { model, prompt: "x", images: [path.join(scratch, "nope.png")] });
    expect(textOf(missing)).toContain("No image that can be read at");
    const folder = await call(mcp, "edit_image", { model, prompt: "x", images: [scratch] });
    expect(folder.isError).toBe(true);
    expect(textOf(folder)).toMatch(/is not a file|No image that can be read at/);
    // A mask is read under the same rule as a source.
    const mask = await call(mcp, "edit_image", {
      model: modelWith("image_edit", ["inpainting"]).id,
      prompt: "x",
      images: ["https://example.com/a.png"],
      mask: path.join(scratch, "id_rsa"),
    });
    expect(mask.isError).toBe(true);
    expect(JSON.stringify(mask)).not.toContain("OPENSSH");
    expect(posts("/images/edits")).toHaveLength(0);
    await close();
  });

  it("reads no file at all when it is not on the user's machine", async () => {
    const { mcp, close } = await connect({ allowLocalFiles: false });
    const { tools } = await mcp.listTools();
    const described = JSON.stringify(tools.find((t) => t.name === "edit_image"));
    expect(described).not.toContain("local");
    const res = await call(mcp, "edit_image", {
      model: modelOn("image_edit").id,
      prompt: "x",
      images: [path.join(scratch, "cat.png")],
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("cannot read a local file");
    expect(posts("/images/edits")).toHaveLength(0);
    await close();
  });
});

describe("generate_video", () => {
  it("starts a task and returns its id without waiting", async () => {
    const { mcp, close } = await connect();
    const model = api.models.find(
      (m) => m.kunavo.billing?.unit === "per_second" && capsOf(m).includes("first-last-frame")
    )!;
    const res = await call(mcp, "generate_video", {
      model: model.id,
      prompt: "a drone shot over a coastline",
      images: ["https://example.com/first.png", "https://example.com/last.png"],
      image_mode: "frame",
      duration: 8,
      aspect_ratio: "16:9",
      resolution: "1080p",
    });
    expect(res.isError).toBeFalsy();
    const sent = posts("/videos")[0]!;
    expect(sent.body).toEqual({
      model: model.id,
      prompt: "a drone shot over a coastline",
      image_urls: ["https://example.com/first.png", "https://example.com/last.png"],
      image_mode: "frame",
      duration: 8,
      aspect_ratio: "16:9",
      resolution: "1080p",
    });
    expect(sent.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
    const out = res.structuredContent as Record<string, any>;
    expect(out).toMatchObject({ kind: "video", status: "queued", urls: [] });
    expect(out.id).toMatch(/^vid_/);
    expect(out.pollable_until).toMatch(/^\d{4}-/);
    // The key it was started under comes back with the task.
    expect(out.idempotency_key).toBe(sent.headers["idempotency-key"]);
    expect(gets("/videos/")).toHaveLength(0);
    await close();
  });

  it("starts one video for one key, however often it is called with it", async () => {
    const { mcp, close } = await connect();
    const before = api.tasks.size;
    const args = { model: modelOn("video").id, prompt: "a wave", idempotency_key: "clip-2026-10-13-a" };
    const first = (await call(mcp, "generate_video", args)).structuredContent as Record<string, any>;
    const second = (await call(mcp, "generate_video", args)).structuredContent as Record<string, any>;
    expect(posts("/videos").map((r) => r.headers["idempotency-key"])).toEqual(["clip-2026-10-13-a", "clip-2026-10-13-a"]);
    expect(second.id).toBe(first.id);
    expect(second.idempotency_key).toBe("clip-2026-10-13-a");
    expect(api.tasks.size).toBe(before + 1);
    // A new key is a new video.
    const other = (await call(mcp, "generate_video", { ...args, idempotency_key: "clip-2026-10-13-b" }))
      .structuredContent as Record<string, any>;
    expect(other.id).not.toBe(first.id);
    await close();
  });

  it("answers a start whose outcome is unknown with the key that finds it out", async () => {
    const { mcp, close } = await connect();
    const before = api.tasks.size;
    const args = { model: modelOn("video").id, prompt: "a wave", idempotency_key: "clip-lost-answer" };
    // The task is made; the answer is a 502, to the first try and to the one repeat.
    api.force("POST /videos", { after: bad }, { after: bad });
    const res = await call(mcp, "generate_video", args);
    expect(res.isError).toBe(true);
    const text = textOf(res);
    expect(text).toContain("POST /videos was sent twice.");
    expect(text).toContain("the second was answered 502");
    expect(text).toContain("It is not known whether the video was started");
    expect(text).toContain('call generate_video again with the same arguments and idempotency_key "clip-lost-answer"');
    expect(text).not.toMatch(/not billed|not charged/);
    expect(posts("/videos")).toHaveLength(2);
    expect(api.tasks.size).toBe(before + 1);

    // Doing what it says finds the task, and starts no second one.
    const again = await call(mcp, "generate_video", args);
    expect(again.isError).toBeFalsy();
    expect((again.structuredContent as { id: string }).id).toBe(lastTask().id);
    expect(api.tasks.size).toBe(before + 1);
    await close();
  });

  it("makes up a key, and gives it, when a start that named none fails", async () => {
    const { mcp, close } = await connect();
    api.force("POST /videos", { after: { drop: true } }, { after: { drop: true } });
    const res = await call(mcp, "generate_video", { model: modelOn("video").id, prompt: "a wave" });
    expect(res.isError).toBe(true);
    const sent = posts("/videos").map((r) => r.headers["idempotency-key"]);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(sent[1]).toBe(sent[0]);
    expect(textOf(res)).toContain(`idempotency_key "${sent[0]}"`);
    await close();
  });

  it("refuses a key that could not stand in a header, before anything is sent", async () => {
    const { mcp, close } = await connect();
    for (const key of ["two words", "line\nbreak", "", "k".repeat(129)]) {
      const res = await call(mcp, "generate_video", {
        model: modelOn("video").id,
        prompt: "a wave",
        idempotency_key: key,
      }).catch((err: Error) => ({ isError: true, content: [{ type: "text", text: err.message }] }));
      expect(res.isError, JSON.stringify(key)).toBe(true);
    }
    expect(posts("/videos")).toHaveLength(0);
    await close();
  });

  it("keeps the task and its key when the polls of a waited start fail", async () => {
    const { mcp, close } = await connect();
    api.force("GET /videos/*", ...Array.from({ length: 30 }, () => bad));
    const res = await call(mcp, "generate_video", { model: modelOn("video").id, prompt: "a wave", wait_seconds: 30 });
    expect(res.isError).toBeFalsy();
    const out = res.structuredContent as Record<string, any>;
    expect(out.id).toMatch(/^vid_/);
    expect(out.idempotency_key).toMatch(/^[0-9a-f-]{36}$/);
    expect(out.next_step).toContain("could not be read just now");
    expect(posts("/videos")).toHaveLength(1);
    await close();
  });

  it("sends no image a model is not listed as taking: the API would refuse it", async () => {
    const oneFrame = oneFrameOnly();
    const { mcp, close } = await connect();
    const url = (n: number) => `https://example.com/${n}.png`;

    const textOnly = modelWith("video", [], ["image-to-video"]);
    const one = await call(mcp, "generate_video", { model: textOnly.id, prompt: "x", images: [url(1)] });
    expect(one.isError).toBe(true);
    expect(textOf(one)).toContain(
      `Model "${textOnly.id}" is not listed with the "image-to-video" capability, which taking a source image requires.`
    );
    expect(textOf(one)).toContain("The API refuses such a request with a 400, so it was not sent: nothing was made or charged.");
    expect(textOf(one)).toContain(modelWith("video", ["image-to-video"]).id);

    const two = await call(mcp, "generate_video", { model: oneFrame.id, prompt: "x", images: [url(1), url(2)] });
    expect(two.isError).toBe(true);
    expect(textOf(two)).toContain('"first-last-frame" capability, which taking a first and a last frame requires');

    const noRefs = modelWith("video", [], ["reference-image"]);
    const refs = await call(mcp, "generate_video", {
      model: noRefs.id,
      prompt: "x",
      images: [url(1)],
      image_mode: "reference",
    });
    expect(refs.isError).toBe(true);
    expect(textOf(refs)).toContain('"reference-image" capability, which taking reference images requires');

    // Three frames are no request any model takes.
    const three = await call(mcp, "generate_video", {
      model: modelWith("video", ["first-last-frame"]).id,
      prompt: "x",
      images: [url(1), url(2), url(3)],
    });
    expect(three.isError).toBe(true);
    expect(textOf(three)).toContain("3 cannot be frames");
    expect(posts("/videos")).toHaveLength(0);

    // The same three as references, on a model listed for them, go out.
    const asRefs = await call(mcp, "generate_video", {
      model: modelWith("video", ["reference-image"]).id,
      prompt: "x",
      images: [url(1), url(2), url(3)],
      image_mode: "reference",
    });
    expect(asRefs.isError).toBeFalsy();
    expect(posts("/videos")[0]!.body).toMatchObject({ image_urls: [url(1), url(2), url(3)], image_mode: "reference" });
    await close();
  });

  it("starts nothing when getting ready has used the tool's time up", async () => {
    const { mcp, close } = await connect({ modelsTakeMs: 50_000 });
    const res = await call(mcp, "generate_video", { model: modelOn("video").id, prompt: "a wave" });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("Nothing was sent or charged");
    expect(posts("/videos")).toHaveLength(0);
    await close();
  });

  it("sends only what was asked for", async () => {
    const { mcp, close } = await connect();
    const model = modelOn("video");
    await call(mcp, "generate_video", { model: model.id, prompt: "a wave" });
    expect(posts("/videos")[0]!.body).toEqual({ model: model.id, prompt: "a wave" });
    await close();
  });

  it("passes on the API's refusal of a clip length the model does not take", async () => {
    const { mcp, close } = await connect();
    const model = api.models.find((m) => m.kunavo.billing?.unit === "per_second")!;
    const res = await call(mcp, "generate_video", { model: model.id, prompt: "a wave", duration: 60 });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("POST /videos answered 400");
    expect(textOf(res)).toContain(`'duration' must be a whole number of seconds from 4 to 15 on ${model.id}`);
    expect(textOf(res)).toContain("(parameter: duration)");
    await close();
  });

  it("returns the clip when asked to wait and it is ready in time", async () => {
    const { mcp, close } = await connect();
    const model = api.models.find((m) => m.kunavo.billing?.unit === "per_second")!;
    const res = await call(mcp, "generate_video", { model: model.id, prompt: "a wave", duration: 6, wait_seconds: 40 });
    const out = res.structuredContent as Record<string, any>;
    expect(out).toMatchObject({ status: "completed", duration_seconds: 6, resolution: "720p", archived: true });
    expect(out.urls[0]).toMatch(/\.mp4$/);
    expect(textOf(res)).toContain("6 s, 720p");
    await close();
  });
});

describe("generate_music", () => {
  it("starts a task with the API's field names", async () => {
    const { mcp, close } = await connect();
    const model = modelOn("audio_music");
    const res = await call(mcp, "generate_music", {
      model: model.id,
      prompt: "[Verse]\nCity lights are calling",
      custom_mode: true,
      instrumental: false,
      style: "synthwave, female vocals",
      title: "Midnight Drive",
    });
    expect(posts("/audio/music/jobs")[0]!.body).toEqual({
      model: model.id,
      prompt: "[Verse]\nCity lights are calling",
      customMode: true,
      instrumental: false,
      style: "synthwave, female vocals",
      title: "Midnight Drive",
    });
    expect(res.structuredContent).toMatchObject({ kind: "music", status: "queued" });
    const key = (res.structuredContent as { idempotency_key?: string }).idempotency_key;
    expect(key).toMatch(/^[0-9a-f-]{36}$/);
    expect(posts("/audio/music/jobs")[0]!.headers["idempotency-key"]).toBe(key);
    await close();
  });

  it("starts one song for one key, and says how to find a start that went unanswered", async () => {
    const { mcp, close } = await connect();
    const before = api.tasks.size;
    const args = { model: modelOn("audio_music").id, prompt: "rain on a tin roof", idempotency_key: "song-0001" };
    api.force("POST /audio/music/jobs", { after: bad }, { after: bad });
    const res = await call(mcp, "generate_music", args);
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("It is not known whether the song was started");
    expect(textOf(res)).toContain('call generate_music again with the same arguments and idempotency_key "song-0001"');
    const again = await call(mcp, "generate_music", args);
    expect(again.isError).toBeFalsy();
    expect((again.structuredContent as { id: string }).id).toMatch(/^msc_/);
    expect(api.tasks.size).toBe(before + 1);
    await close();
  });

  it("returns both tracks once the task is done", async () => {
    const { mcp, close } = await connect();
    const started = await call(mcp, "generate_music", { model: modelOn("audio_music").id, prompt: "rain on a tin roof" });
    const id = (started.structuredContent as { id: string }).id;
    expect(id).toMatch(/^msc_/);
    const res = await call(mcp, "get_task", { id });
    const out = res.structuredContent as Record<string, any>;
    expect(out.status).toBe("completed");
    expect(out.tracks).toHaveLength(2);
    expect(out.urls).toEqual(out.tracks.map((t: { url: string }) => t.url));
    expect(out.tracks[0].image_url).toMatch(/\.jpeg$/);
    expect(textOf(res)).toContain("Track 1: https://files.kunavo.com/");
    expect(textOf(res)).toContain("Track 2: https://files.kunavo.com/");
    // What is kept is each track's audio; the streaming address is the provider's.
    expect(out.next_step).toBe("Done. Each track's audio URL is Kunavo's own copy and does not expire.");
    expect(out.tracks[0].stream_url).not.toContain("files.kunavo.com");
    await close();
  });
});

describe("get_task", () => {
  it("reads a failed task as an answer, not as an error of its own", async () => {
    const { mcp, close } = await connect();
    const started = await call(mcp, "generate_video", { model: modelOn("video").id, prompt: "a wave [fail]" });
    const id = (started.structuredContent as { id: string }).id;
    const res = await call(mcp, "get_task", { id });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      status: "failed",
      error: { code: "task_failed", message: "Video generation failed" },
    });
    await close();
  });

  it("says so when a task has gone too long without finishing", async () => {
    const { mcp, close } = await connect();
    const started = await call(mcp, "generate_video", { model: modelOn("video").id, prompt: "a wave [stall]" });
    const id = (started.structuredContent as { id: string }).id;
    const res = await call(mcp, "get_task", { id, wait_seconds: 5 });
    const out = res.structuredContent as Record<string, any>;
    expect(out.status).toBe("in_progress");
    expect(out.stalled).toBe(true);
    expect(out.next_step).toContain("for longer than expected");
    expect(out.next_step).toContain("do not submit the request again");
    await close();
  });

  it("refuses an id that is no task id, and reports one that does not exist", async () => {
    const { mcp, close } = await connect();
    const bad = await call(mcp, "get_task", { id: "task-42" });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toContain("is not a Kunavo task id");
    expect(api.requests).toHaveLength(0);

    const missing = await call(mcp, "get_task", { id: "msc_ffffffffffffffffffffffff" });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain("GET /audio/music/jobs/msc_ffffffffffffffffffffffff answered 404");
    expect(textOf(missing)).toContain("Music task 'msc_ffffffffffffffffffffffff' not found");
    await close();
  });

  it("says a read that failed can be tried again, and that it only reads", async () => {
    const { mcp, close } = await connect();
    const started = await call(mcp, "generate_video", { model: modelOn("video").id, prompt: "a wave" });
    const id = (started.structuredContent as { id: string }).id;
    api.force("GET /videos/*", bad, bad, bad);
    const res = await call(mcp, "get_task", { id });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain(`GET /videos/${id} answered 502`);
    expect(textOf(res)).toContain("This call only reads; it can be tried again");
    expect(posts("/videos")).toHaveLength(1);
    await close();
  });

  it("keeps the task it has read when the polls after it fail", async () => {
    api.pollsBeforeDone = 10_000;
    const { mcp, close } = await connect();
    const started = await call(mcp, "generate_video", { model: modelOn("video").id, prompt: "a wave" });
    const id = (started.structuredContent as { id: string }).id;
    // The first read answers; every poll after it is refused for the rate.
    api.force(
      "GET /videos/*",
      { status: 200, body: { id, object: "video", status: "in_progress", model: modelOn("video").id } },
      ...Array.from({ length: 30 }, () => ({
        status: 429,
        body: { error: { message: "Too many requests", type: "rate_limit_error" } },
      }))
    );
    const res = await call(mcp, "get_task", { id, wait_seconds: 30 });
    expect(res.isError).toBeFalsy();
    const out = res.structuredContent as Record<string, any>;
    expect(out).toMatchObject({ id, status: "in_progress" });
    expect(out.next_step).toContain("could not be read just now");
    expect(out.next_step).toContain("answered 429");
    await close();
  });

  it("does not wait when told not to", async () => {
    api.pollsBeforeDone = 5;
    const { mcp, close } = await connect();
    const started = await call(mcp, "generate_image", { model: modelOn("image").id, prompt: "a fox", wait_seconds: 0 });
    const id = (started.structuredContent as { id: string }).id;
    api.requests.length = 0;
    const res = await call(mcp, "get_task", { id, wait_seconds: 0 });
    expect((res.structuredContent as { status: string }).status).toBe("in_progress");
    expect(gets(`/images/${id}`)).toHaveLength(1);
    await close();
  });
});

describe("get_balance", () => {
  // Tasks the other tests left running would hold part of the wallet.
  beforeEach(() => {
    api.tasks.clear();
  });

  it("reads the wallet, what is held and what is available, for a key without a limit", async () => {
    const { mcp, close } = await connect();
    const res = await call(mcp, "get_balance");
    expect(res.isError).toBeFalsy();
    expect(gets("/balance")).toHaveLength(1);
    expect(api.requests.filter((r) => r.method !== "GET")).toHaveLength(0);
    const out = res.structuredContent as Record<string, any>;
    expect(out).toMatchObject({
      balance_usd: 50,
      reserved_usd: 0,
      available_usd: 50,
      api_key: { name: "stand-in", prefix: KEYS.rich.slice(0, 11), monthly_limit: null },
      account: { monthly_cap: null },
      auto_recharge: { status: "off" },
    });
    // The key's id is not passed on, and the guidance is beside the figures.
    expect(out.api_key).not.toHaveProperty("id");
    expect(out.how_to_read).toContain("refused with a 402");
    const text = textOf(res);
    expect(text).toContain("Wallet: $50.00. Held for running tasks: $0.00. Available: $50.00.");
    expect(text).toContain(`Key "stand-in" (${KEYS.rich.slice(0, 11)}…): no monthly limit of its own.`);
    expect(text).toContain("Auto-recharge: off.");
    expect(text).toContain("The estimate is not the charge");
    await close();
  });

  it("shows a key's monthly limit, what it has spent and what is left", async () => {
    const { mcp, close } = await connect({ key: KEYS.limited });
    const res = await call(mcp, "get_balance");
    const limit = (res.structuredContent as { api_key: { monthly_limit: Record<string, unknown> } }).api_key.monthly_limit;
    expect(limit).toMatchObject({ limit_usd: 5, spent_usd: 1.25, remaining_usd: 3.75 });
    expect(limit.resets_at).toMatch(/^\d{4}-\d{2}-01T00:00:00\.000Z$/);
    expect(textOf(res)).toContain("monthly limit: $5.00 a month, $1.25 spent, $3.75 left; the count starts again on");
    await close();
  });

  it("counts what a running task holds until it is done", async () => {
    const { mcp, close } = await connect();
    const video = api.models.find(
      (m) => m.kunavo.endpoint === "video" && m.kunavo.tiers && capsOf(m).includes("text-to-video")
    )!;
    const tiers = video.kunavo.tiers!;
    const unit = tiers.options.find((t) => t.id === tiers.default)!.price_usd;
    const held = unit * (video.kunavo.duration_seconds?.default ?? 1);
    const started = await call(mcp, "generate_video", { model: video.id, prompt: "a kite", wait_seconds: 0 });
    const id = (started.structuredContent as { id: string }).id;

    const during = (await call(mcp, "get_balance")).structuredContent as Record<string, number>;
    expect(during.reserved_usd).toBe(Number(held.toFixed(6)));
    expect(during.available_usd).toBe(Number((50 - held).toFixed(6)));

    await call(mcp, "get_task", { id, wait_seconds: 20 });
    const after = (await call(mcp, "get_balance")).structuredContent as Record<string, number>;
    expect(after).toMatchObject({ reserved_usd: 0, available_usd: 50 });
    await close();
  });

  it("is what a request is admitted on: the wallet less what is held, not the wallet", async () => {
    const { mcp, close } = await connect();
    const video = api.models.find(
      (m) => m.kunavo.endpoint === "video" && m.kunavo.tiers && capsOf(m).includes("text-to-video")
    )!;
    // A running task of the account holds all but ten cents of the $50.
    api.tasks.set("vid_heldheldheldheld", {
      id: "vid_heldheldheldheld",
      object: "video",
      endpoint: "video_generations",
      model: video.id,
      createdAt: Math.floor(Date.now() / 1000),
      polls: 0,
      outcome: "stall",
      archived: true,
      body: {},
      idempotencyKey: null,
      requestDigest: null,
      key: KEYS.rich,
      hold: 4_990_000_000,
      sources: [],
    });
    const balance = (await call(mcp, "get_balance")).structuredContent as Record<string, number>;
    expect(balance).toMatchObject({ balance_usd: 50, reserved_usd: 49.9, available_usd: 0.1 });
    const res = await call(mcp, "generate_video", { model: video.id, prompt: "a kite" });
    expect(res.isError).toBe(true);
    // Refused though the wallet holds more than the request reserves: the difference is held.
    expect(textOf(res)).toMatch(/The wallet holds \$50\.00 and this request reserves \$\d/);
    expect(posts("/videos")).toHaveLength(1);
    expect([...api.tasks.values()].filter((t) => t.key === KEYS.rich && t.id !== "vid_heldheldheldheld")).toHaveLength(0);
    await close();
  });

  it("starts each test with nothing held: the stand-in's reset releases what earlier tasks hold", async () => {
    const { mcp, close } = await connect();
    api.tasks.set("vid_leftleftleftleft", {
      id: "vid_leftleftleftleft",
      object: "video",
      endpoint: "video_generations",
      model: api.models.find((m) => m.kunavo.endpoint === "video")!.id,
      createdAt: Math.floor(Date.now() / 1000),
      polls: 0,
      outcome: "stall",
      archived: true,
      body: {},
      idempotencyKey: null,
      requestDigest: null,
      key: KEYS.rich,
      hold: 1_000_000_000,
      sources: [],
    });
    const before = (await call(mcp, "get_balance")).structuredContent as Record<string, number>;
    expect(before.reserved_usd).toBe(10);
    api.reset();
    const after = (await call(mcp, "get_balance")).structuredContent as Record<string, number>;
    expect(after).toMatchObject({ reserved_usd: 0, available_usd: 50 });
    await close();
  });

  it("says so when the API does not serve the endpoint yet, and points at the billing page", async () => {
    const { mcp, close } = await connect();
    api.force("GET /balance", {
      status: 404,
      body: {
        error: {
          message: "No such endpoint: GET /v1/balance. Endpoints are listed at https://kunavo.com/docs",
          type: "invalid_request_error",
          code: "unknown_url",
          param: null,
        },
      },
    });
    const res = await call(mcp, "get_balance");
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("does not serve GET /v1/balance yet");
    expect(textOf(res)).toContain("https://kunavo.com/app/billing");
    await close();
  });

  it("does not read an answer without the wallet's figures as an empty wallet", async () => {
    const { mcp, close } = await connect();
    api.force("GET /balance", { status: 200, body: { object: "list", data: [] } });
    const res = await call(mcp, "get_balance");
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("was not a balance");
    expect(textOf(res)).not.toContain("$0.00");
    await close();
  });

  it("is tried again after a server error, as every read is", async () => {
    const { mcp, close } = await connect();
    api.force("GET /balance", bad);
    const res = await call(mcp, "get_balance");
    expect(res.isError).toBeFalsy();
    expect(gets("/balance")).toHaveLength(2);
    await close();
  });

  it("reports a refused key as an error the agent can act on", async () => {
    const { mcp, close } = await connect({ key: "sk-kn-revoked-0000000000000000" });
    const res = await call(mcp, "get_balance");
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("Set KUNAVO_API_KEY");
    await close();
  });

  it("is what a refusal under a monthly limit points to", async () => {
    const { mcp, close } = await connect({ key: KEYS.limited });
    const video = api.models.find(
      (m) => m.kunavo.endpoint === "video" && m.kunavo.duration_seconds && capsOf(m).includes("text-to-video")
    )!;
    // The longest clip at the dearest tier is more than the $3.75 left.
    const tiers = video.kunavo.tiers!;
    const dearest = tiers.options.at(-1)!;
    const res = await call(mcp, "generate_video", {
      model: video.id,
      prompt: "a kite",
      resolution: dearest.id,
      duration: video.kunavo.duration_seconds!.max,
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("monthly spend limit set on this API key");
    expect(textOf(res)).toContain("get_balance shows what is left under each monthly limit");
    expect(api.tasks.size === 0 || [...api.tasks.values()].every((t) => t.key !== KEYS.limited)).toBe(true);
    await close();
  });
});

describe("a keyed submit the API asks to have again", () => {
  it("is sent again under its key after a 409, and said so when a 503 comes twice", async () => {
    const { mcp, close } = await connect();
    const model = modelWith("video", ["text-to-video"]).id;
    api.force("POST /videos", KEYED_ANSWERS.keyInUse);
    const once = await call(mcp, "generate_video", { model, prompt: "a wave", idempotency_key: "kept-once" });
    expect(once.isError).toBeFalsy();
    expect(posts("/videos").map((r) => r.headers["idempotency-key"])).toEqual(["kept-once", "kept-once"]);

    api.force("POST /images/generations", KEYED_ANSWERS.providerStalled, KEYED_ANSWERS.providerStalled);
    const twice = await call(mcp, "generate_image", { model: modelOn("image").id, prompt: "a fox", idempotency_key: "kept-twice" });
    expect(twice.isError).toBe(true);
    const text = textOf(twice);
    expect(text).toContain("POST /images/generations answered 503: The provider has not been confirming tasks in time");
    expect(text).toContain("This answer made nothing and charged nothing.");
    expect(text).toContain('In a minute, call generate_image again with the same arguments and idempotency_key "kept-twice"');
    expect(posts("/images/generations")).toHaveLength(2);
    await close();
  });

  it("and so is an old gateway's 504, which the API answers with the task now", async () => {
    const { mcp, close } = await connect();
    api.force("POST /images/generations", OLD_GATEWAY_ANSWERS.upstreamTimeout, OLD_GATEWAY_ANSWERS.upstreamTimeout);
    const twice = await call(mcp, "generate_image", { model: modelOn("image").id, prompt: "a fox", idempotency_key: "kept-504" });
    expect(twice.isError).toBe(true);
    const text = textOf(twice);
    expect(text).toContain("POST /images/generations answered 504: The provider did not confirm the task within 120 seconds");
    expect(text).toContain("This answer made nothing and charged nothing.");
    expect(text).toContain('idempotency_key "kept-504"');
    expect(posts("/images/generations")).toHaveLength(2);
    await close();
  });
});

describe("a tier the model does not have", () => {
  it("is the API's to refuse: a value none of the model's tiers is sent, and the 400 passed on with its message", async () => {
    const { mcp, close } = await connect();
    const image = tieredBy("image", "resolution");
    const before = api.tasks.size;
    const res = await call(mcp, "generate_image", { model: image.id, prompt: "a fox", resolution: "8K" });
    expect(res.isError).toBe(true);
    const text = textOf(res);
    const ids = image.kunavo.tiers.options.map((t) => t.id);
    expect(text).toContain("POST /images/generations answered 400");
    expect(text).toContain(`${image.id} takes 'resolution' ${ids.slice(0, -1).join(", ")} or ${ids.at(-1)}, and "8K" is none of them.`);
    expect(text).toContain("(parameter: resolution)");
    expect(text).not.toContain("It is not known");
    expect(posts("/images/generations")).toHaveLength(1);
    expect(api.tasks.size).toBe(before);
    await close();
  });

  it("is the API's to refuse on the edit and the video tools as well", async () => {
    const { mcp, close } = await connect();
    const edit = tieredBy("image_edit", "resolution");
    const edited = await call(mcp, "edit_image", {
      model: edit.id,
      prompt: "make it blue",
      images: ["https://example.com/a.png"],
      resolution: "8K",
    });
    expect(edited.isError).toBe(true);
    expect(textOf(edited)).toContain("POST /images/edits answered 400");
    expect(textOf(edited)).toContain(`"8K" is none of them`);
    expect(posts("/images/edits")).toHaveLength(1);

    const video = api.models.find(
      (m) => m.kunavo.endpoint === "video" && m.kunavo.tiers?.parameter === "resolution" && capsOf(m).includes("text-to-video")
    )!;
    const clip = await call(mcp, "generate_video", { model: video.id, prompt: "a kite", resolution: "8K" });
    expect(clip.isError).toBe(true);
    expect(textOf(clip)).toContain("POST /videos answered 400");
    expect(textOf(clip)).toContain(`"8K" is none of them`);
    expect(posts("/videos")).toHaveLength(1);
    await close();
  });

  it("refuses a tier field the model is not priced by, either way round", async () => {
    const { mcp, close } = await connect();
    const bySpeed = tieredBy("image", "rendering_speed");
    const a = await call(mcp, "generate_image", { model: bySpeed.id, prompt: "a fox", resolution: "2K" });
    expect(textOf(a)).toContain(`Model "${bySpeed.id}" is priced by rendering_speed, and does not read resolution`);
    const byResolution = tieredBy("image", "resolution");
    const b = await call(mcp, "generate_image", { model: byResolution.id, prompt: "a fox", rendering_speed: "TURBO" });
    expect(textOf(b)).toContain(`Model "${byResolution.id}" is priced by resolution, and does not read rendering_speed`);
    for (const r of [a, b]) {
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("with a 400, so nothing was sent.");
    }
    expect(posts("/images/generations")).toHaveLength(0);
    await close();
  });

  it("lets a tier through whatever its case, as the API reads it", async () => {
    const { mcp, close } = await connect();
    const image = tieredBy("image", "resolution");
    const tier = image.kunavo.tiers.options.at(-1)!.id;
    const res = await call(mcp, "generate_image", {
      model: image.id,
      prompt: "a fox",
      resolution: tier.toLowerCase(),
      wait_seconds: 0,
    });
    expect(res.isError).toBeFalsy();
    expect(posts("/images/generations")[0]!.body).toMatchObject({ resolution: tier.toLowerCase() });
    await close();
  });

  it("refuses nothing itself on a list that does not give the model's tiers: the request goes, and the API answers it", async () => {
    const image = tieredBy("image", "resolution");
    const tiers = image.kunavo.tiers;
    delete (image.kunavo as { tiers?: unknown }).tiers;
    try {
      const { mcp, close } = await connect();
      const res = await call(mcp, "generate_image", { model: image.id, prompt: "a fox", resolution: "8K", wait_seconds: 0 });
      expect(posts("/images/generations")[0]!.body).toMatchObject({ resolution: "8K" });
      // The stand-in, like the gateway, goes by the same list: a model it gives
      // no tiers is one with one price.
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain(`${image.id} has one price and no 'resolution' to choose.`);
      await close();
    } finally {
      image.kunavo.tiers = tiers;
    }
  });
});

describe("get_usage", () => {
  const today = () => new Date().toISOString().slice(0, 10);
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

  it("asks for the last thirty days by default", async () => {
    const { mcp, close } = await connect();
    await call(mcp, "get_usage");
    const q = gets("/usage")[0]!.query;
    expect(q.end_date).toBe(today());
    expect(q.start_date).toBe(daysAgo(29));
    expect(q.bucket).toBe("day");
    expect(q).not.toHaveProperty("group_by");
    await close();
  });

  it("asks for two days when counting by the hour", async () => {
    const { mcp, close } = await connect();
    await call(mcp, "get_usage", { bucket: "hour" });
    const q = gets("/usage")[0]!.query;
    expect(q).toMatchObject({ bucket: "hour", end_date: today(), start_date: daysAgo(1) });
    await close();
  });

  it("adds the rows up, to the millionth of a dollar", async () => {
    const { mcp, close } = await connect();
    const res = await call(mcp, "get_usage", { start_date: "2026-10-10", end_date: "2026-10-11", by_model: true });
    expect(gets("/usage")[0]!.query.group_by).toBe("model");
    const out = res.structuredContent as Record<string, any>;
    expect(out.totals).toEqual({
      requests: 204,
      errors: 4,
      input_tokens: 2_400_000,
      output_tokens: 390_000,
      cached_input_tokens: 1_400_000,
      cache_write_tokens: 12_000,
      cost_usd: 5.5717,
    });
    expect(out.by_model).toEqual([
      expect.objectContaining({ model: "claude-sonnet-5", requests: 200, cost_usd: 5.4625 }),
      expect.objectContaining({ model: "nano-banana", requests: 4, cost_usd: 0.1092 }),
    ]);
    expect(out.rows).toHaveLength(3);
    expect(out.api_key).toEqual({ name: "stand-in", prefix: "sk-kn-stand" });
    const text = textOf(res);
    expect(text).toContain('Usage of key "stand-in"');
    expect(text).toContain("204 successful requests, 4 errors, $5.5717 charged.");
    expect(text).toContain("- claude-sonnet-5: 200 requests, $5.4625");
    // The key is known by its prefix only.
    expect(JSON.stringify(res)).not.toContain(KEYS.rich);
    await close();
  });

  it("says when there was nothing", async () => {
    const { mcp, close } = await connect();
    const res = await call(mcp, "get_usage", { start_date: "2026-01-01", end_date: "2026-01-02" });
    expect((res.structuredContent as { totals: { requests: number } }).totals.requests).toBe(0);
    expect(textOf(res)).toContain("No calls in this range.");
    await close();
  });

  it("passes on the API's refusal of a range it does not take", async () => {
    const { mcp, close } = await connect();
    const res = await call(mcp, "get_usage", { start_date: "2026-01-01", end_date: "2026-09-30" });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/Date range too wide: \d+ days requested, 90 max/);
    await close();
  });

  it("is not the balance, and names the tool that is", async () => {
    const { mcp, close } = await connect();
    const { tools } = await mcp.listTools();
    expect(tools.find((t) => t.name === "get_usage")!.description).toContain("it is not the balance: get_balance is");
    expect(tools.map((t) => t.name)).toContain("get_balance");
    expect(JSON.stringify(tools)).not.toMatch(/no balance endpoint|no balance tool/);
    await close();
  });
});

describe("what fails before the paid request is sent", () => {
  const paid: Array<[string, () => Record<string, unknown>, string]> = [
    ["chat", () => ({ model: modelOn("chat").id, prompt: "hi" }), "/chat/completions"],
    ["generate_image", () => ({ model: modelOn("image").id, prompt: "a fox" }), "/images/generations"],
    [
      "edit_image",
      () => ({ model: modelOn("image_edit").id, prompt: "x", images: ["https://example.com/a.png"] }),
      "/images/edits",
    ],
    ["generate_video", () => ({ model: modelOn("video").id, prompt: "a wave" }), "/videos"],
    ["generate_music", () => ({ model: modelOn("audio_music").id, prompt: "rain" }), "/audio/music/jobs"],
  ];

  it("is said to have sent nothing: no word of a charge, of a task or of a key to retry with", async () => {
    for (const [tool, args, route] of paid) {
      const { mcp, close } = await connect();
      // The model list cannot be read; the tool never gets as far as its request.
      api.force("GET /models", bad, bad, bad);
      const res = await call(mcp, tool, args());
      expect(res.isError, tool).toBe(true);
      const text = textOf(res);
      expect(text, tool).toContain("GET /models answered 502");
      expect(text, tool).toContain("The request itself was not sent: nothing was made or charged.");
      expect(text, tool).not.toMatch(/will be charged|is being made|are charged|idempotency_key|not known/);
      expect(posts(route), tool).toHaveLength(0);
      api.reset();
      await close();
    }
  });

  it("and so is a source image that cannot be read", async () => {
    const { mcp, close } = await connect();
    const res = await call(mcp, "generate_video", {
      model: modelWith("video", ["image-to-video"]).id,
      prompt: "x",
      images: [path.join(scratch, "id_rsa")],
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("is not a PNG, JPEG, WebP or GIF image");
    expect(textOf(res)).not.toMatch(/idempotency_key|not known/);
    expect(posts("/videos")).toHaveLength(0);
    await close();
  });
});

describe("a tool call's time, on a real clock", () => {
  // The times of a tool call, a twentieth of what they are, so that a call
  // can be watched to its end: three seconds for the call, 1.4 for a submit.
  const budget: ToolBudget = { toolMs: 3_000, submitMs: 1_400, answerMarginMs: 100, minToSubmitMs: 400, chatOverheadMs: 300 };
  /** What a late answer of the clock may add to a measured time. */
  const SLACK_MS = 150;

  it("a second try of a start does not outlive the call", async () => {
    const { mcp, close } = await connect({ realTime: true, budget });
    // The model list takes 0.7 s. The first try answers 502 after 1.3 s; a
    // second one given the same 1.4 s as the first would be answered at
    // 3.3 s, after the call's three, with nobody left to read which task it
    // made. It is given what is left, and ends there.
    api.force("GET /models", { delayMs: 700 });
    api.force("POST /videos", { delayMs: 1_300, then: bad }, { delayMs: 1_300 });
    const started = Date.now();
    const res = await call(mcp, "generate_video", {
      model: modelOn("video").id,
      prompt: "a wave",
      idempotency_key: "late-answer",
    });
    const took = Date.now() - started;
    expect(took).toBeLessThanOrEqual(budget.toolMs + SLACK_MS);
    // Both tries went out, under the one key, and the answer says how to find the task.
    expect(posts("/videos").map((r) => r.headers["idempotency-key"])).toEqual(["late-answer", "late-answer"]);
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("It is not known whether the video was started");
    expect(textOf(res)).toContain('idempotency_key "late-answer"');
    await close();
  }, 15_000);

  it("a second try is not made at all when the first has left it no time", async () => {
    const { mcp, close } = await connect({ realTime: true, budget });
    api.force("GET /models", { delayMs: 1_400 });
    api.force("POST /videos", { delayMs: 1_250, then: bad }, { delayMs: 1_250 });
    const started = Date.now();
    const res = await call(mcp, "generate_video", { model: modelOn("video").id, prompt: "a wave" });
    expect(Date.now() - started).toBeLessThanOrEqual(budget.toolMs + SLACK_MS);
    expect(posts("/videos")).toHaveLength(1);
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("POST /videos answered 502");
    await close();
  }, 15_000);

  it("a submit that gets no answer is given what is left of the call, not its usual time", async () => {
    const { mcp, close } = await connect({ realTime: true, budget });
    api.force("GET /models", { delayMs: 2_000 });
    api.force("POST /images/generations", { hang: true });
    const started = Date.now();
    const res = await call(mcp, "generate_image", { model: modelOn("image").id, prompt: "a fox" });
    expect(Date.now() - started).toBeLessThanOrEqual(budget.toolMs + SLACK_MS);
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("No answer from the Kunavo API within the time limit (POST /images/generations)");
    expect(textOf(res)).toContain("It is not known whether the image was started");
    // Not sent again after a time limit: the call's time is up.
    expect(posts("/images/generations")).toHaveLength(1);
    const key = posts("/images/generations")[0]!.headers["idempotency-key"];
    expect(textOf(res)).toContain(`idempotency_key "${key}"`);
    await close();
  }, 15_000);

  it("the tools that only read end with the call too", async () => {
    for (const [tool, args, route] of [
      ["list_models", {}, "GET /models"],
      ["get_balance", {}, "GET /balance"],
      ["get_usage", {}, "GET /usage"],
      ["get_task", { id: "vid_0123456789abcdef" }, "GET /videos/*"],
    ] as const) {
      const { mcp, close } = await connect({ realTime: true, budget });
      api.force(route, { hang: true }, { hang: true }, { hang: true });
      const started = Date.now();
      const res = await call(mcp, tool, args);
      expect(Date.now() - started, tool).toBeLessThanOrEqual(budget.toolMs + SLACK_MS);
      expect(res.isError, tool).toBe(true);
      expect(textOf(res), tool).toContain("within the time limit");
      api.reset();
      await close();
    }
  }, 30_000);

  it("chat ends a little after its timeout, the reading of the model list included", async () => {
    // Five seconds is the least a caller can ask for; with them the call may
    // take 5.3 here, and the model list never comes.
    const { mcp, close } = await connect({ realTime: true, budget });
    api.force("GET /models", { hang: true }, { hang: true }, { hang: true });
    const started = Date.now();
    const res = await call(mcp, "chat", { model: modelOn("chat").id, prompt: "hi", timeout_seconds: 5 });
    expect(Date.now() - started).toBeLessThanOrEqual(5_000 + budget.chatOverheadMs + SLACK_MS);
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("The request itself was not sent");
    expect(posts("/chat/completions")).toHaveLength(0);
    await close();
  }, 15_000);
});

describe("a start that was sent twice", () => {
  const limited = {
    status: 429,
    body: { error: { message: "Too many requests", type: "rate_limit_error", code: "rate_limit_error", param: null } },
  };

  it("is not called refused because its second try was: the first may have been received", async () => {
    for (const [tool, route, args, thing] of [
      ["generate_image", "/images/generations", () => ({ model: modelOn("image").id, prompt: "x" }), "image"],
      [
        "edit_image",
        "/images/edits",
        () => ({ model: modelOn("image_edit").id, prompt: "x", images: ["https://example.com/a.png"] }),
        "image",
      ],
      ["generate_video", "/videos", () => ({ model: modelOn("video").id, prompt: "x" }), "video"],
      ["generate_music", "/audio/music/jobs", () => ({ model: modelOn("audio_music").id, prompt: "x" }), "song"],
    ] as const) {
      const { mcp, close } = await connect();
      const before = api.tasks.size;
      // The first try makes the task and loses its answer. The second is
      // turned away for the rate: that says nothing of the first.
      api.force(`POST ${route}`, { after: { drop: true } }, limited);
      const sent = { ...args(), idempotency_key: `twice-${tool}`, wait_seconds: 0 };
      const res = await call(mcp, tool, sent);
      expect(res.isError, tool).toBe(true);
      const text = textOf(res);
      expect(text, tool).toContain("was sent twice");
      expect(text, tool).toContain("the second was answered 429");
      expect(text, tool).toContain(`It is not known whether the ${thing} was started`);
      expect(text, tool).toContain(`idempotency_key "twice-${tool}"`);
      expect(text, tool).not.toMatch(/Nothing was made or charged|Retry after a short wait/);
      expect(api.tasks.size, tool).toBe(before + 1);
      // Doing what it says finds the task.
      const again = await call(mcp, tool, sent);
      expect(again.isError, tool).toBeFalsy();
      expect(api.tasks.size, tool).toBe(before + 1);
      api.reset();
      await close();
    }
  });

  it("is called refused when both tries were, since nothing was made by either", async () => {
    const { mcp, close } = await connect();
    api.force("POST /videos", limited, limited);
    const res = await call(mcp, "generate_video", { model: modelOn("video").id, prompt: "x" });
    expect(textOf(res)).toContain("POST /videos answered 429: rate limited");
    expect(textOf(res)).toContain("Nothing was made or charged");
    await close();
  });

  it("a read that failed and was then refused is still told as the refusal it is", async () => {
    const { mcp, close } = await connect();
    api.force("GET /models", bad, {
      status: 401,
      body: { error: { message: "Missing or invalid API key", type: "authentication_error" } },
    });
    const res = await call(mcp, "list_models");
    expect(textOf(res)).toContain("GET /models answered 401");
    expect(textOf(res)).toContain("https://kunavo.com/app/keys");
    await close();
  });
});

describe("a model the list says nothing of", () => {
  it("is refused nothing on that account: no word of what it takes is not a word that it takes nothing", async () => {
    const { mcp, close } = await connect();
    const model = modelOn("video");
    const kunavo = model.kunavo as unknown as { capabilities?: string[] };
    const listed = kunavo.capabilities;
    delete kunavo.capabilities;
    try {
      const plain = await call(mcp, "generate_video", { model: model.id, prompt: "a wave" });
      expect(plain.isError).toBeFalsy();
      const framed = await call(mcp, "generate_video", {
        model: model.id,
        prompt: "a wave",
        images: ["https://example.com/a.png", "https://example.com/b.png"],
      });
      // Sent, and answered by the API, which goes by the list too.
      expect(posts("/videos")).toHaveLength(2);
      expect(framed.isError).toBe(true);
      expect(textOf(framed)).toContain("POST /videos answered 400");
      expect(textOf(framed)).toContain("(parameter: image_urls)");
    } finally {
      kunavo.capabilities = listed;
    }
    await close();
  });
});

describe("a source image that will not be read", () => {
  it("does not hold the call past its time, and nothing is sent", async () => {
    const budget: ToolBudget = { toolMs: 1_500, submitMs: 700, answerMarginMs: 100, minToSubmitMs: 200, chatOverheadMs: 200 };
    // A disk that never answers.
    const { mcp, close } = await connect({ realTime: true, budget, readImage: () => new Promise<string>(() => {}) });
    for (const [tool, args] of [
      ["edit_image", { model: modelOn("image_edit").id, prompt: "x", images: ["./cat.png"] }],
      ["generate_video", { model: modelWith("video", ["image-to-video"]).id, prompt: "x", images: ["./cat.png"] }],
    ] as const) {
      const started = Date.now();
      const res = await call(mcp, tool, args);
      expect(Date.now() - started, tool).toBeLessThanOrEqual(budget.toolMs + 150);
      expect(res.isError, tool).toBe(true);
      expect(textOf(res), tool).toContain("Reading the source image took longer than this tool call has");
      expect(textOf(res), tool).toContain("Nothing was sent or charged");
    }
    expect(api.requests.filter((r) => r.method === "POST")).toHaveLength(0);
    await close();
  }, 15_000);
});

describe("a task the API answers a start with", () => {
  it("is refused by the API when the key started something else, and nothing is made", async () => {
    const { mcp, close } = await connect();
    const video = await call(mcp, "generate_video", {
      model: modelOn("video").id,
      prompt: "a wave",
      idempotency_key: "shared-key",
    });
    const videoId = (video.structuredContent as { id: string }).id;
    const before = api.tasks.size;
    for (const [tool, args] of [
      ["generate_music", { model: modelOn("audio_music").id, prompt: "rain" }],
      ["generate_image", { model: modelOn("image").id, prompt: "a wave" }],
    ] as const) {
      const res = await call(mcp, tool, { ...args, idempotency_key: "shared-key" });
      expect(res.isError, tool).toBe(true);
      expect(textOf(res), tool).toContain("answered 400");
      expect(textOf(res), tool).toContain(
        `This Idempotency-Key has already started a video on ${modelOn("video").id} (${videoId}). A key stands for one request: send this one with a new key.`
      );
      expect(textOf(res), tool).not.toContain("It is not known");
    }
    expect(api.tasks.size).toBe(before);
    await close();
  });

  it("is refused when it is of another kind, as an older gateway answered with the task the key started", async () => {
    const { mcp, close } = await connect();
    const model = modelOn("video").id;
    const video = await call(mcp, "generate_video", { model, prompt: "a wave", idempotency_key: "older-key" });
    const videoId = (video.structuredContent as { id: string }).id;
    const before = api.tasks.size;
    // A gateway that knew a key by the account alone answered a song or an
    // image under a video's key with that video.
    const asVideo = { status: 200, body: { id: videoId, object: "video", status: "queued", model } };
    for (const [tool, route, args] of [
      ["generate_music", "/audio/music/jobs", { model: modelOn("audio_music").id, prompt: "rain" }],
      ["generate_image", "/images/generations", { model: modelOn("image").id, prompt: "a fox" }],
      ["edit_image", "/images/edits", { model: modelOn("image_edit").id, prompt: "x", images: ["https://example.com/a.png"] }],
    ] as const) {
      api.force(`POST ${route}`, asVideo);
      const res = await call(mcp, tool, { ...args, idempotency_key: "older-key" });
      expect(res.isError, tool).toBe(true);
      expect(textOf(res), tool).toContain(`The API answered with video task ${videoId}`);
      expect(textOf(res), tool).toContain('the idempotency_key "older-key" was used before');
      expect(textOf(res), tool).toContain("Nothing new was started or charged");
    }
    expect(api.tasks.size).toBe(before);
    await close();
  });

  it("says, when it has failed, that the key it was started under is used up", async () => {
    const { mcp, close } = await connect();
    api.pollsBeforeDone = 0;
    const res = await call(mcp, "generate_video", {
      model: modelOn("video").id,
      prompt: "a wave [fail]",
      idempotency_key: "failing-clip",
      wait_seconds: 20,
    });
    expect(res.isError).toBe(true);
    const out = res.structuredContent as Record<string, any>;
    expect(out.status).toBe("failed");
    expect(out.next_step).toContain("was not charged");
    expect(out.next_step).toContain('Use a new idempotency_key with it: "failing-clip" now answers with this failed task.');
    // Read by its id, where the key is not known, it still says so.
    const read = await call(mcp, "get_task", { id: out.id, wait_seconds: 0 });
    expect((read.structuredContent as { next_step: string }).next_step).toContain(
      "If it was started under an idempotency_key, use a new one"
    );
    // So does an image's.
    const image = await call(mcp, "generate_image", {
      model: modelOn("image").id,
      prompt: "a fox [fail]",
      idempotency_key: "failing-image",
    });
    expect(image.isError).toBe(true);
    expect((image.structuredContent as { next_step: string }).next_step).toContain(
      'Use a new idempotency_key with it: "failing-image" now answers with this failed task.'
    );
    await close();
  });

  it("says, when the provider never confirmed it, that the same request may be sent again under a new key", async () => {
    // The API answers a submit whose answer from the provider it did not hear
    // with the task, and fails it at no charge, upstream_unconfirmed, if
    // nothing ties a task of the provider's to it.
    const { mcp, close } = await connect();
    api.pollsBeforeDone = 0;
    const res = await call(mcp, "generate_video", {
      model: modelOn("video").id,
      prompt: "a wave [unheard]",
      idempotency_key: "unheard-clip",
      wait_seconds: 20,
    });
    expect(res.isError).toBe(true);
    const out = res.structuredContent as Record<string, any>;
    expect(out.error.code).toBe("upstream_unconfirmed");
    expect(out.next_step).toContain("The task failed and was not charged: the model's provider never confirmed it.");
    expect(out.next_step).toContain("The same request may be sent again.");
    expect(out.next_step).toContain('Use a new idempotency_key with it: "unheard-clip" now answers with this failed task.');
    expect(out.next_step).not.toContain("Change the request");
    expect(textOf(res)).toContain("upstream_unconfirmed: The provider did not confirm this task when it was submitted");
    await close();
  });

  it("keeps its id when the API fills a field with something the output has no place for", async () => {
    const { mcp, close } = await connect();
    const model = modelOn("video").id;
    const started = await call(mcp, "generate_video", { model, prompt: "a wave" });
    const id = (started.structuredContent as { id: string }).id;
    api.force("GET /videos/*", {
      status: 200,
      body: {
        id,
        object: "video",
        status: "completed",
        model,
        output: { url: "https://files.kunavo.com/x.mp4", duration_seconds: "8", resolution: 720, archived: "yes" },
        error: "none",
        created_at: "today",
      },
    });
    const res = await call(mcp, "get_task", { id, wait_seconds: 0 });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      id,
      status: "completed",
      urls: ["https://files.kunavo.com/x.mp4"],
      duration_seconds: null,
      resolution: null,
      created_at: null,
      error: null,
    });
    await close();
  });
});

describe("what a video request asks of a model, with no image", () => {
  it("is that it makes a video from text", async () => {
    const { mcp, close } = await connect();
    const model = modelOn("video");
    const kunavo = model.kunavo as unknown as { capabilities: string[] };
    const listed = [...kunavo.capabilities];
    kunavo.capabilities = listed.filter((c) => c !== "text-to-video");
    try {
      const res = await call(mcp, "generate_video", { model: model.id, prompt: "a wave" });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain(
        `Model "${model.id}" is not listed with the "text-to-video" capability, which taking a prompt without a source image requires.`
      );
      expect(textOf(res)).toContain("It makes its video from an image, so nothing was sent.");
      expect(posts("/videos")).toHaveLength(0);
    } finally {
      kunavo.capabilities = listed;
    }
    await close();
  });

  it("takes as many references as the model takes, and leaves one more to the API to refuse", async () => {
    const { mcp, close } = await connect();
    // The model that takes the most, so that the call's own ceiling is not what stops it.
    const model = api.models
      .filter((m) => m.kunavo.endpoint === "video" && capsOf(m).includes("reference-image") && m.kunavo.max_reference_images)
      .sort((a, b) => b.kunavo.max_reference_images! - a.kunavo.max_reference_images!)[0]!;
    const most = model.kunavo.max_reference_images!;
    expect(most).toBeGreaterThan(9);
    const refs = (n: number) => Array.from({ length: n }, (_, i) => `https://example.com/${i}.png`);
    const all = await call(mcp, "generate_video", { model: model.id, prompt: "x", images: refs(most), image_mode: "reference" });
    expect(all.isError).toBeFalsy();
    expect((posts("/videos")[0]!.body as { image_urls: string[] }).image_urls).toHaveLength(most);
    const over = await call(mcp, "generate_video", { model: model.id, prompt: "x", images: refs(most + 1), image_mode: "reference" });
    expect(over.isError).toBe(true);
    expect(textOf(over)).toContain(`${model.id} takes at most ${most} reference images, and this request has ${most + 1}.`);
    expect(posts("/videos")).toHaveLength(2);
    // list_models says how many each model takes.
    const listed = await call(mcp, "list_models", { endpoint: "video" });
    const entry = (listed.structuredContent as { models: Array<{ id: string; max_reference_images: number | null }> }).models.find((m) => m.id === model.id)!;
    expect(entry.max_reference_images).toBe(most);
    expect(textOf(listed)).toContain(`up to ${most} reference images`);
    await close();
  });
});

describe("prompts", () => {
  it("offers three, each with its arguments described", async () => {
    const { mcp, close } = await connect();
    const { prompts } = await mcp.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual(["choose_model", "create_video", "spend_report"]);
    for (const p of prompts) {
      expect(p.description?.length ?? 0, p.name).toBeGreaterThan(30);
      expect(p.arguments?.length, p.name).toBe(1);
      expect(p.arguments![0]!.description, p.name).toBeTruthy();
    }
    expect(prompts.find((p) => p.name === "spend_report")!.arguments![0]!.required).toBeFalsy();
    expect(prompts.find((p) => p.name === "create_video")!.arguments![0]!.required).toBe(true);
    // Listing them calls nothing.
    expect(api.requests).toHaveLength(0);
    await close();
  });

  it("choose_model asks for a recommendation from the live list only", async () => {
    const { mcp, close } = await connect();
    const res = await mcp.getPrompt({ name: "choose_model", arguments: { task: "summarise long PDFs cheaply" } });
    const text = (res.messages[0]!.content as { text: string }).text;
    expect(res.messages[0]!.role).toBe("user");
    expect(text).toContain("summarise long PDFs cheaply");
    expect(text).toContain("Call list_models");
    expect(text).toContain("Recommend only models that are in the list.");
    for (const m of api.models) expect(text).not.toContain(m.id);
    await close();
  });

  it("create_video states the cost before it spends, and starts the clip once", async () => {
    const { mcp, close } = await connect();
    const res = await mcp.getPrompt({ name: "create_video", arguments: { idea: "a paper boat in the rain" } });
    const text = (res.messages[0]!.content as { text: string }).text;
    expect(text).toContain("a paper boat in the rain");
    expect(text).toContain("wait for my go-ahead");
    expect(text).toContain("Call generate_video once");
    expect(text.indexOf("go-ahead")).toBeLessThan(text.indexOf("generate_video once"));
    // The price before is the listed one; what was charged is read afterwards.
    expect(text).toContain("its listed price for this clip");
    expect(text).toContain("call get_usage and tell me what was charged");
    await close();
  });

  it("spend_report gives get_usage a range that ends today", async () => {
    const { mcp, close } = await connect();
    const today = new Date().toISOString().slice(0, 10);
    const ago = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    const dflt = (await mcp.getPrompt({ name: "spend_report", arguments: {} })).messages[0]!.content as { text: string };
    expect(dflt.text).toContain(`start_date ${ago(29)}, end_date ${today}`);
    const week = (await mcp.getPrompt({ name: "spend_report", arguments: { days: "7" } })).messages[0]!.content as { text: string };
    expect(week.text).toContain(`start_date ${ago(6)}, end_date ${today}`);
    expect(week.text).toContain("not the account's balance");
    // No more days than the API takes in one range.
    const most = (await mcp.getPrompt({ name: "spend_report", arguments: { days: "99" } })).messages[0]!.content as { text: string };
    expect(most.text).toContain(`start_date ${ago(89)}, end_date ${today}`);
    await expect(mcp.getPrompt({ name: "spend_report", arguments: { days: "a lot" } })).rejects.toThrow();
    await close();
  });
});

describe("a server that has no key and is then given none", () => {
  it("keeps answering with what is missing instead of dying", async () => {
    const { mcp, close } = await connect({
      client: () => {
        throw new KunavoInputError("No Kunavo API key. Set KUNAVO_API_KEY to a key from https://kunavo.com/app/keys (keys start with sk-kn-).");
      },
    });
    const first = await call(mcp, "list_models");
    const second = await call(mcp, "list_models");
    expect(first.isError && second.isError).toBe(true);
    expect(textOf(second)).toContain("Set KUNAVO_API_KEY");
    await close();
  });
});
