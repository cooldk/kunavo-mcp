import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KEYS, startStandIn, type StandIn } from "./stand-in.js";

/**
 * The stand-in against a real gateway: the same requests are sent to both
 * and the answers compared, so that the stand-in the other tests run on is
 * known to answer like the routes it stands for.
 *
 * It needs a Kunavo gateway running locally (never production: it submits
 * paid requests), so it is skipped unless these are set:
 *
 *   KUNAVO_LOCAL_GATEWAY   its API base, e.g. http://127.0.0.1:3000/api/v1
 *   KUNAVO_LOCAL_KEY       a key of an account with a balance
 *   KUNAVO_LOCAL_KEY_EMPTY a key of an account with next to nothing
 *   KUNAVO_LOCAL_KEY_LIMITED optional: a key with a monthly spend limit
 *   KUNAVO_LOCAL_CRON      optional "<url> <bearer>" of its poll cron, called
 *                          while a task is awaited
 *   KUNAVO_LOCAL_SLOW      optional: also the case that waits out the
 *                          gateway's 120 s for a provider to answer a submit
 *
 * The gateway has to run the same catalog the fixture was written from (a
 * fresh database gives it: GET /models is then the fixture byte for byte).
 * Its media submits go to kie.ai, so a local one needs kie's three task APIs
 * answered by something local that finishes a task whose prompt says
 * "[fail]" as failed, and holds a submit whose prompt says "[unconfirmed]"
 * for longer than two minutes, then answers it (the gateway listens for five).
 * The poll cron reads kie's key from upstream_keys, not from KIE_API_KEY:
 * without a row there no task settles.
 */
const GATEWAY = process.env.KUNAVO_LOCAL_GATEWAY;
const live = GATEWAY
  ? {
      url: GATEWAY.replace(/\/+$/, ""),
      rich: process.env.KUNAVO_LOCAL_KEY ?? "",
      broke: process.env.KUNAVO_LOCAL_KEY_EMPTY ?? "",
      limited: process.env.KUNAVO_LOCAL_KEY_LIMITED ?? "",
    }
  : null;

type Answer = { status: number; body: any };

let standIn: StandIn;

beforeAll(async () => {
  standIn = await startStandIn();
  standIn.pollsBeforeDone = 0;
});
afterAll(async () => {
  await standIn.close();
});

async function send(
  target: "stand-in" | "gateway",
  method: string,
  path: string,
  opts: { key?: "rich" | "broke" | "limited" | "none" | "unknown"; body?: unknown; raw?: string; headers?: Record<string, string> } = {}
): Promise<Answer> {
  const base = target === "stand-in" ? standIn.url : live!.url;
  const key =
    opts.key === "none"
      ? null
      : opts.key === "unknown"
        ? "sk-kn-not-a-key-000000000000"
        : target === "stand-in"
          ? KEYS[opts.key ?? "rich"]
          : live![opts.key ?? "rich"];
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(opts.body !== undefined || opts.raw !== undefined ? { "content-type": "application/json" } : {}),
      ...opts.headers,
    },
    body: opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* kept as text */
  }
  return { status: res.status, body };
}

/** Both answers to one request. */
async function both(method: string, path: string, opts: Parameters<typeof send>[3] = {}) {
  const [a, b] = await Promise.all([send("stand-in", method, path, opts), send("gateway", method, path, opts)]);
  return { standIn: a, gateway: b };
}

/** The shape of a value: its keys and the type of each leaf, values left out. */
function shape(v: unknown): unknown {
  if (v === null) return "null";
  if (Array.isArray(v)) return v.length === 0 ? [] : [shape(v[0])];
  if (typeof v === "object") {
    return Object.fromEntries(
      Object.keys(v as object)
        .sort()
        .map((k) => [k, shape((v as Record<string, unknown>)[k])])
    );
  }
  return typeof v;
}

async function tick(): Promise<void> {
  const cron = process.env.KUNAVO_LOCAL_CRON;
  if (!cron) return;
  const [url, bearer] = cron.split(" ");
  await fetch(url!, { method: "POST", headers: { authorization: `Bearer ${bearer}` } }).catch(() => {});
}

/** Poll one target's task until it is terminal. */
async function settled(target: "stand-in" | "gateway", path: string): Promise<Answer> {
  for (let i = 0; i < 40; i++) {
    if (target === "gateway") await tick();
    const answer = await send(target, "GET", path);
    if (answer.body?.status === "completed" || answer.body?.status === "failed") return answer;
    await new Promise((r) => setTimeout(r, target === "gateway" ? 1500 : 5));
  }
  throw new Error(`${target} ${path} did not settle`);
}

describe.skipIf(!live)("the stand-in answers like the gateway", () => {
  const same = async (method: string, path: string, opts: Parameters<typeof send>[3] = {}) => {
    const r = await both(method, path, opts);
    expect(r.standIn, `${method} ${path}`).toEqual(r.gateway);
    return r.gateway;
  };

  it("GET /models: the same list, entry for entry", async () => {
    const r = await both("GET", "/models");
    expect(r.gateway.status).toBe(200);
    expect(r.standIn.body).toEqual(r.gateway.body);
  });

  it("a missing key and an unknown key: the same 401", async () => {
    expect((await same("GET", "/models", { key: "none" })).status).toBe(401);
    await same("GET", "/models", { key: "unknown" });
    await same("POST", "/videos", { key: "none", body: { model: "x", prompt: "y" } });
  });

  it("GET /usage: the same refusals, and the same shape when it answers", async () => {
    await same("GET", "/usage?start_date=2026-01-01&end_date=2026-10-01");
    await same("GET", "/usage?start_date=nope&end_date=2026-10-01");
    await same("GET", "/usage?start_date=2026-10-01");
    await same("GET", "/usage?start_date=2026-10-02&end_date=2026-10-01");
    await same("GET", "/usage?start_date=2026-10-01&end_date=2026-10-02&bucket=week");
    await same("GET", "/usage?start_date=2026-10-01&end_date=2026-10-02&group_by=user");
    const r = await both("GET", "/usage?start_date=2026-09-01&end_date=2026-09-02&group_by=model");
    expect(r.gateway.status).toBe(200);
    const top = (a: Answer) => shape({ ...a.body, data: [], api_key: a.body.api_key });
    expect(top(r.standIn)).toEqual(top(r.gateway));
  });

  it("the chat endpoint: the same refusals", async () => {
    await same("POST", "/chat/completions", { raw: "{not json" });
    await same("POST", "/chat/completions", { body: { messages: [] } });
    await same("POST", "/chat/completions", { body: { model: "gpt-99", messages: [] } });
    for (const endpoint of ["image", "image_edit", "video", "audio_music"]) {
      const other = standIn.models.find((m) => m.kunavo.endpoint === endpoint)!.id;
      await same("POST", "/chat/completions", { body: { model: other, messages: [{ role: "user", content: "hi" }] } });
    }
  });

  it("the image endpoints: the same refusals", async () => {
    const image = standIn.models.find((m) => m.kunavo.endpoint === "image")!.id;
    const edit = standIn.models.find((m) => m.kunavo.endpoint === "image_edit")!.id;
    const chat = standIn.models.find((m) => m.kunavo.endpoint === "chat" && m.id.startsWith("claude-"))!.id;
    const gpt = standIn.models.find((m) => m.kunavo.endpoint === "chat" && !m.id.startsWith("claude-"))!.id;
    await same("POST", "/images/generations", { raw: "nope" });
    await same("POST", "/images/generations", { body: { prompt: "a fox" } });
    await same("POST", "/images/generations", { body: { model: image } });
    await same("POST", "/images/generations", { body: { model: "dall-e-9", prompt: "a fox" } });
    await same("POST", "/images/generations", { body: { model: chat, prompt: "a fox" } });
    await same("POST", "/images/generations", { body: { model: gpt, prompt: "a fox" } });
    await same("POST", "/images/generations", { body: { model: edit, prompt: "a fox" } });
    await same("POST", "/images/edits", { body: { model: edit, prompt: "x" } });
    await same("POST", "/images/edits", { body: { model: image, prompt: "x", image: "https://example.com/a.png" } });
    await same("POST", "/images/edits", { body: { model: edit, prompt: "x", image: "not a url" } });
    await same("POST", "/images/edits", { raw: "x", headers: { "content-type": "text/plain" } });
  });

  it("the video and music endpoints: the same refusals", async () => {
    const video = standIn.models.find((m) => m.kunavo.endpoint === "video")!.id;
    const music = standIn.models.find((m) => m.kunavo.endpoint === "audio_music")!.id;
    const image = standIn.models.find((m) => m.kunavo.endpoint === "image")!.id;
    await same("POST", "/videos", { body: { prompt: "a wave" } });
    await same("POST", "/videos", { body: { model: video } });
    await same("POST", "/videos", { body: { model: image, prompt: "a wave" } });
    await same("POST", "/videos", { body: { model: video, prompt: "a wave", image_mode: "collage" } });
    await same("POST", "/audio/music/jobs", { body: { model: music } });
    await same("POST", "/audio/music/jobs", { body: { model: video, prompt: "rain" } });
    await same("POST", "/audio/music/jobs", { body: { prompt: "rain" } });
  });

  it("a clip length out of range: the same 400 on every model priced per second, each with its own range", async () => {
    // The stand-in reads each model's range from the list, as GET /v1/models gives it.
    const perSecond = standIn.models.filter((m) => m.kunavo.duration_seconds);
    expect(perSecond.length).toBeGreaterThan(0);
    for (const m of perSecond) {
      const { min, max } = m.kunavo.duration_seconds!;
      const body = { model: m.id, prompt: "a kite" };
      await same("POST", "/videos", { body: { ...body, duration: max + 1 } });
      await same("POST", "/videos", { body: { ...body, duration: min - 1 } });
      await same("POST", "/videos", { body: { ...body, duration: min + 0.5 } });
      await same("POST", "/videos", { body: { ...body, duration: String(min) } });
    }
  });

  it("what a request holds: the same needed_usd at a tier, for a length, and for several images", async () => {
    const clip = standIn.models.find((m) => m.kunavo.duration_seconds && m.kunavo.tiers)!;
    const dearest = clip.kunavo.tiers!.options.at(-1)!.id;
    const image = standIn.models.find((m) => m.kunavo.endpoint === "image" && m.kunavo.tiers && new Set(m.kunavo.tiers.options.map((t) => t.price_usd)).size > 1)!;
    for (const [path, body] of [
      ["/videos", { model: clip.id, prompt: "a wave", resolution: dearest, duration: clip.kunavo.duration_seconds!.min }],
      ["/videos", { model: clip.id, prompt: "a wave", resolution: dearest.toUpperCase() }],
      ["/images/generations", { model: image.id, prompt: "a fox", resolution: image.kunavo.tiers!.options.at(-1)!.id, n: 3, async: true }],
    ] as const) {
      const r = await both("POST", path, { key: "broke", body });
      expect(r.gateway.status, JSON.stringify(body)).toBe(402);
      expect(r.standIn.body.error.needed_usd, JSON.stringify(body)).toBe(r.gateway.body.error.needed_usd);
    }
  });

  it("GET /balance: the same 401, 405 and shape, with and without a monthly limit", async () => {
    expect((await same("GET", "/balance", { key: "none" })).status).toBe(401);
    await same("GET", "/balance", { key: "unknown" });
    expect((await same("POST", "/balance")).status).toBe(405);
    const r = await both("GET", "/balance");
    expect(r.gateway.status).toBe(200);
    expect(r.standIn.status).toBe(200);
    expect(shape(r.standIn.body)).toEqual(shape(r.gateway.body));
    expect(r.gateway.body.object).toBe("balance");
    if (live!.limited) {
      const l = await both("GET", "/balance", { key: "limited" });
      expect(l.gateway.body.api_key.monthly_limit).not.toBeNull();
      expect(shape(l.standIn.body)).toEqual(shape(l.gateway.body));
    }
  });

  it("an empty wallet: the same 402, field for field", async () => {
    const video = standIn.models.find((m) => m.kunavo.endpoint === "video")!.id;
    const r = await both("POST", "/videos", { key: "broke", body: { model: video, prompt: "a wave" } });
    expect(r.gateway.status).toBe(402);
    expect(r.standIn.status).toBe(402);
    expect(shape(r.standIn.body)).toEqual(shape(r.gateway.body));
    for (const field of ["type", "code", "param", "topup_url", "auto_recharge_url", "needed_usd"]) {
      expect(r.standIn.body.error[field], field).toEqual(r.gateway.body.error[field]);
    }
    // A text request is held for its input and its output cap, or 32,000 tokens.
    const chat = standIn.models.find((m) => m.id.startsWith("claude-haiku"))?.id;
    if (!chat) return;
    for (const body of [
      { model: chat, messages: [{ role: "user", content: "hi" }] },
      { model: chat, messages: [{ role: "user", content: "hi" }], max_tokens: 50_000 },
      { model: chat, messages: [{ role: "user", content: "hi" }], max_tokens: 50_000, max_completion_tokens: 60_000 },
    ]) {
      const c = await both("POST", "/chat/completions", { key: "broke", body });
      expect(c.gateway.status, JSON.stringify(body)).toBe(402);
      expect(c.standIn.body.error.needed_usd, JSON.stringify(body)).toBe(c.gateway.body.error.needed_usd);
    }
  });

  it("a task that does not exist, and a path that does not: the same 404", async () => {
    await same("GET", "/images/img_0000000000000000");
    await same("GET", "/videos/vid_0000000000000000");
    await same("GET", "/audio/music/jobs/msc_0000000000000000");
    await same("GET", "/videos/img_0000000000000000");
    await same("GET", "/images/x");
    await same("GET", "/balances");
    await same("GET", "/credits");
    await same("GET", "/dashboard/billing/subscription");
    await same("POST", "/chat");
  });

  it("an image task: the same answer when it is submitted and when it is done", async () => {
    const image = standIn.models.find((m) => m.kunavo.endpoint === "image")!.id;
    const r = await both("POST", "/images/generations", { body: { model: image, prompt: "a fox", async: true } });
    expect(r.gateway.status).toBe(200);
    expect(r.standIn.status).toBe(200);
    expect(shape(r.standIn.body)).toEqual(shape(r.gateway.body));
    expect(r.gateway.body.id).toMatch(/^img_/);
    const [a, b] = await Promise.all([
      settled("stand-in", `/images/${r.standIn.body.id}`),
      settled("gateway", `/images/${r.gateway.body.id}`),
    ]);
    expect(b.body.status).toBe("completed");
    expect(shape(a.body)).toEqual(shape(b.body));
  });

  it("a video task: 202, the same shape, and one task for a repeated Idempotency-Key", async () => {
    const video = "seedance-2-mini";
    const key = `contract-${Date.now()}`;
    const body = { model: video, prompt: "a kite", duration: 5 };
    const r = await both("POST", "/videos", { body, headers: { "idempotency-key": key } });
    expect(r.gateway.status).toBe(202);
    expect(r.standIn.status).toBe(202);
    expect(shape(r.standIn.body)).toEqual(shape(r.gateway.body));
    const again = await both("POST", "/videos", { body, headers: { "idempotency-key": key } });
    expect(again.gateway.status).toBe(200);
    expect(again.standIn.status).toBe(200);
    expect(again.gateway.body.id).toBe(r.gateway.body.id);
    expect(again.standIn.body.id).toBe(r.standIn.body.id);
    const [a, b] = await Promise.all([
      settled("stand-in", `/videos/${r.standIn.body.id}`),
      settled("gateway", `/videos/${r.gateway.body.id}`),
    ]);
    expect(b.body.status).toBe("completed");
    expect(shape(a.body)).toEqual(shape(b.body));
    expect(b.body.output.duration_seconds).toBe(5);
  });

  /** A refusal of a key, whose message names a task id of each target's own: the rest compared as it is. */
  const sameRefusal = (r: { standIn: Answer; gateway: Answer }, label: string) => {
    expect(r.gateway.status, label).toBe(400);
    expect(r.standIn.status, label).toBe(400);
    const withoutId = (a: Answer) => ({
      ...a.body,
      error: { ...a.body.error, message: String(a.body.error.message).replace(/\((img|vid|msc)_[0-9A-Za-z_-]+\)/, "(<id>)") },
    });
    expect(withoutId(r.standIn), label).toEqual(withoutId(r.gateway));
  };

  it("an Idempotency-Key stands for one request: another endpoint, model or body is the same 400", async () => {
    // A key that started a video is refused on a music start, on an image
    // submit, for another video model and for another prompt, and starts
    // nothing there.
    const music = standIn.models.find((m) => m.kunavo.endpoint === "audio_music")!.id;
    const image = standIn.models.find((m) => m.kunavo.endpoint === "image")!.id;
    const other = standIn.models.find(
      (m) =>
        m.kunavo.endpoint === "video" &&
        m.id !== "seedance-2-mini" &&
        ((m.kunavo as { capabilities?: string[] }).capabilities ?? []).includes("text-to-video")
    )!.id;
    const key = `contract-kind-${Date.now()}`;
    const headers = { "idempotency-key": key };
    const video = await both("POST", "/videos", { body: { model: "seedance-2-mini", prompt: "a kite", duration: 5 }, headers });
    expect(video.gateway.status).toBe(202);
    sameRefusal(await both("POST", "/audio/music/jobs", { body: { model: music, prompt: "rain" }, headers }), "music");
    sameRefusal(
      await both("POST", "/images/generations", { body: { model: image, prompt: "a kite", async: true }, headers }),
      "image"
    );
    sameRefusal(await both("POST", "/videos", { body: { model: other, prompt: "a kite" }, headers }), "model");
    sameRefusal(
      await both("POST", "/videos", { body: { model: "seedance-2-mini", prompt: "a hawk", duration: 5 }, headers }),
      "prompt"
    );
    // The same request under it is answered with its task.
    const again = await both("POST", "/videos", { body: { model: "seedance-2-mini", prompt: "a kite", duration: 5 }, headers });
    expect(again.gateway.status).toBe(200);
    expect(again.standIn.status).toBe(200);
    expect(again.gateway.body.id).toBe(video.gateway.body.id);
    expect(again.standIn.body.id).toBe(video.standIn.body.id);
  });

  it("an Idempotency-Key longer than 128 characters is the same 400, and one of 128 is read", async () => {
    const key = `contract-long-${Date.now()}-`.padEnd(129, "k");
    const body = { model: "seedance-2-mini", prompt: "a kite", duration: 4 };
    await same("POST", "/videos", { body, headers: { "idempotency-key": key } });
    const image = standIn.models.find((m) => m.kunavo.endpoint === "image")!.id;
    await same("POST", "/images/generations", { body: { model: image, prompt: "a fox", async: true }, headers: { "idempotency-key": key } });
    // One character less, and it is read.
    const read = key.slice(0, 128);
    const third = await both("POST", "/videos", { body, headers: { "idempotency-key": read } });
    const fourth = await both("POST", "/videos", { body, headers: { "idempotency-key": read } });
    for (const target of ["gateway", "standIn"] as const) {
      expect(third[target].status, target).toBe(202);
      expect(fourth[target].status, target).toBe(200);
      expect(fourth[target].body.id, target).toBe(third[target].body.id);
    }
  });

  it("an image submit under an Idempotency-Key: one task for its repeats, on both image routes", async () => {
    const image = standIn.models.find((m) => m.kunavo.endpoint === "image")!.id;
    const edit = standIn.models.find((m) => m.kunavo.endpoint === "image_edit")!.id;
    for (const [path, body] of [
      ["/images/generations", { model: image, prompt: "a fox", async: true }],
      ["/images/edits", { model: edit, prompt: "add a hat", image: "https://example.com/a.png", async: true }],
    ] as const) {
      const headers = { "idempotency-key": `contract-image-${path.split("/").at(-1)}-${Date.now()}` };
      const first = await both("POST", path, { body, headers });
      const second = await both("POST", path, { body, headers });
      for (const target of ["gateway", "standIn"] as const) {
        expect(first[target].status, `${path} ${target}`).toBe(200);
        expect(second[target].status, `${path} ${target}`).toBe(200);
        expect(second[target].body.id, `${path} ${target}`).toBe(first[target].body.id);
      }
      expect(shape(second.standIn.body)).toEqual(shape(second.gateway.body));
    }
  });

  it("an Idempotency-Key on an image request that holds the connection: the same 400", async () => {
    const image = standIn.models.find((m) => m.kunavo.endpoint === "image")!.id;
    const edit = standIn.models.find((m) => m.kunavo.endpoint === "image_edit")!.id;
    const headers = { "idempotency-key": `contract-sync-${Date.now()}` };
    await same("POST", "/images/generations", { body: { model: image, prompt: "a fox" }, headers });
    await same("POST", "/images/edits", { body: { model: edit, prompt: "x", image: "https://example.com/a.png" }, headers });
  });

  it("a webhook_url that is not an https URL: the same 400 on the four submits, before the key is read", async () => {
    // Until 2026-10-17 the gateway dropped such a webhook, and an image
    // request with one was held for its result, so a key sent with it was
    // the refusal. Now the webhook is.
    const image = standIn.models.find((m) => m.kunavo.endpoint === "image")!.id;
    const edit = standIn.models.find((m) => m.kunavo.endpoint === "image_edit")!.id;
    const music = standIn.models.find((m) => m.kunavo.endpoint === "audio_music")!.id;
    const headers = { "idempotency-key": `contract-hook-${Date.now()}` };
    for (const [path, body] of [
      ["/images/generations", { model: image, prompt: "a fox" }],
      ["/images/edits", { model: edit, prompt: "x", image: "https://example.com/a.png" }],
      ["/videos", { model: "seedance-2-mini", prompt: "a kite", duration: 4 }],
      ["/audio/music/jobs", { model: music, prompt: "rain" }],
    ] as const) {
      for (const webhook_url of [
        "http://example.com/hook",
        "https://exa mple.com/hook",
        "https://user:secret@example.com/hook",
        `https://example.com/${"h".repeat(2048)}`,
        42,
        ["https://example.com/hook"],
      ]) {
        const answer = await same("POST", path, { body: { ...body, webhook_url }, headers });
        expect(answer.body.error.param, `${path} ${JSON.stringify(webhook_url).slice(0, 40)}`).toBe("webhook_url");
      }
    }
    // An https URL as the URL parser reads it is one, in capitals too: the
    // image request is then a task, and its key is read.
    const kept = await both("POST", "/images/generations", {
      body: { model: image, prompt: "a fox", webhook_url: "HTTPS://Example.com/hook" },
      headers: { "idempotency-key": `contract-hook-kept-${Date.now()}` },
    });
    expect(kept.gateway.status).toBe(200);
    expect(kept.standIn.status).toBe(200);
    expect(shape(kept.standIn.body)).toEqual(shape(kept.gateway.body));
  });

  it("an image edit under a key: its image URLs are not compared, their number is", async () => {
    const edit = standIn.models.find(
      (m) => m.kunavo.endpoint === "image_edit" && (m.kunavo.capabilities ?? []).includes("multi-image-input")
    )!.id;
    const headers = { "idempotency-key": `contract-edit-${Date.now()}` };
    const send = (body: Record<string, unknown>) =>
      both("POST", "/images/edits", { body: { model: edit, prompt: "add a hat", ...body }, headers });
    const first = await send({ image: "https://example.com/a.png", async: true });
    expect(first.gateway.status).toBe(200);
    // Signed afresh, and delivered to a webhook instead of polled: the same request.
    for (const again of [
      { image: "https://example.com/a.png?signature=2", async: true },
      { image: "https://example.com/a.png", webhook_url: "https://example.com/hook" },
    ]) {
      const r = await send(again);
      for (const target of ["gateway", "standIn"] as const) {
        expect(r[target].status, `${JSON.stringify(again)} ${target}`).toBe(200);
        expect(r[target].body.id, `${JSON.stringify(again)} ${target}`).toBe(first[target].body.id);
      }
    }
    sameRefusal(await send({ image_urls: ["https://example.com/a.png", "https://example.com/b.png"], async: true }), "two images");
  });

  it("a failed task stays its key's answer", async () => {
    const image = standIn.models.find((m) => m.kunavo.endpoint === "image")!.id;
    const headers = { "idempotency-key": `contract-failed-${Date.now()}` };
    const body = { model: image, prompt: "a fox [fail]", async: true };
    const r = await both("POST", "/images/generations", { body, headers });
    await Promise.all([
      settled("stand-in", `/images/${r.standIn.body.id}`),
      settled("gateway", `/images/${r.gateway.body.id}`),
    ]);
    const again = await both("POST", "/images/generations", { body, headers });
    for (const target of ["gateway", "standIn"] as const) {
      expect(again[target].status, target).toBe(200);
      expect(again[target].body.id, target).toBe(r[target].body.id);
      expect(again[target].body.status, target).toBe("failed");
    }
  });

  it("a media request that brings what its model does not take: the same 400, naming the field", async () => {
    type Entry = (typeof standIn.models)[number];
    const caps = (m: Entry) => m.kunavo.capabilities ?? [];
    const on = (endpoint: string, pick: (m: Entry) => boolean): Entry => {
      const found = standIn.models.find((m) => m.kunavo.endpoint === endpoint && pick(m));
      expect(found, `a ${endpoint} model for this case`).toBeDefined();
      return found!;
    };
    const many = (n: number) => Array.from({ length: n }, (_, i) => `https://example.com/${i}.png`);
    const [a, b] = many(2);
    const textOnly = on("video", (m) => !caps(m).includes("image-to-video") && !caps(m).includes("reference-image"));
    const noReferences = on("video", (m) => caps(m).includes("image-to-video") && !caps(m).includes("reference-image"));
    const references = on("video", (m) => caps(m).includes("reference-image") && m.kunavo.max_reference_images != null);
    const frames = on("video", (m) => caps(m).includes("first-last-frame") && m.kunavo.max_reference_images != null);
    const oneImage = on("image_edit", (m) => !caps(m).includes("multi-image-input"));
    const several = on("image_edit", (m) => caps(m).includes("multi-image-input") && m.kunavo.max_input_images != null);
    const noMask = on("image_edit", (m) => !caps(m).includes("inpainting"));
    const image = on("image", () => true);
    for (const [path, body] of [
      ["/videos", { model: textOnly.id, prompt: "a kite", image_urls: [a] }],
      ["/videos", { model: textOnly.id, prompt: "a kite", image_url: a }],
      ["/videos", { model: noReferences.id, prompt: "a kite", image_mode: "reference", image_urls: [a] }],
      ["/videos", { model: references.id, prompt: "a kite", image_mode: "reference", image_urls: many(references.kunavo.max_reference_images! + 1) }],
      ["/videos", { model: frames.id, prompt: "a kite", image_urls: [a, b, a] }],
      ["/videos", { model: frames.id, prompt: "a kite", image: a }],
      ["/videos", { model: frames.id, prompt: "a kite", image_urls: a }],
      ["/images/edits", { model: oneImage.id, prompt: "x", image_urls: [a, b], async: true }],
      ["/images/edits", { model: several.id, prompt: "x", image_urls: many(several.kunavo.max_input_images! + 1), async: true }],
      ["/images/edits", { model: noMask.id, prompt: "x", image: a, mask: b, async: true }],
      ["/images/edits", { model: oneImage.id, prompt: "x", image_url: a, async: true }],
      ["/images/generations", { model: image.id, prompt: "a fox", image: a, async: true }],
      ["/images/generations", { model: image.id, prompt: "a fox", image_urls: [a] }],
    ] as const) {
      const answer = await same("POST", path, { body });
      expect(answer.status, JSON.stringify(body)).toBe(400);
      expect(answer.body.error.param, JSON.stringify(body)).toEqual(expect.any(String));
    }
  });

  it("a tier the model does not have: the same 400, before anything is held", async () => {
    const tiered = (endpoint: string, parameter: string) =>
      standIn.models.find((m) => m.kunavo.endpoint === endpoint && m.kunavo.tiers?.parameter === parameter)!;
    const clip = tiered("video", "resolution");
    const speed = tiered("image", "rendering_speed");
    const plain = standIn.models.find((m) => m.kunavo.endpoint === "image" && !m.kunavo.tiers)!;
    for (const [path, body] of [
      ["/videos", { model: clip.id, prompt: "a wave", resolution: "no-such-tier" }],
      ["/videos", { model: clip.id, prompt: "a wave", resolution: 720 }],
      ["/images/generations", { model: speed.id, prompt: "a fox", resolution: "2K", async: true }],
      ["/images/generations", { model: plain.id, prompt: "a fox", resolution: "2K", async: true }],
      ["/images/generations", { model: plain.id, prompt: "a fox", rendering_speed: "TURBO", async: true }],
    ] as const) {
      // With an empty wallet too: the refusal comes before the hold.
      for (const key of ["rich", "broke"] as const) {
        const answer = await same("POST", path, { key, body });
        expect(answer.status, JSON.stringify(body)).toBe(400);
      }
    }
  });

  it("a tier an edit model does not have: the same 400, and before the key is read", async () => {
    const tiered = (parameter: string) =>
      standIn.models.find((m) => m.kunavo.endpoint === "image_edit" && m.kunavo.tiers?.parameter === parameter)!;
    const image = "https://example.com/a.png";
    const headers = { "idempotency-key": `contract-edit-tier-${Date.now()}` };
    for (const body of [
      { model: tiered("resolution").id, prompt: "x", image, resolution: "8K", async: true },
      { model: tiered("rendering_speed").id, prompt: "x", image, resolution: "2K", async: true },
    ]) {
      expect((await same("POST", "/images/edits", { body })).status, JSON.stringify(body)).toBe(400);
      // Sent to hold the connection, with a key: the tier is refused first, not the key.
      const held = await same("POST", "/images/edits", { body: { ...body, async: false }, headers });
      expect(held.body.error.param, JSON.stringify(body)).toBe("resolution");
    }
  });

  // Over two minutes: the gateway waits 120 s for the provider's answer to a
  // submit (SUBMIT_ANSWER_WAIT_MS), and then answers with the task. Before
  // 2026-10-19 it answered 504 upstream_timeout there, with no task.
  it.skipIf(!process.env.KUNAVO_LOCAL_SLOW)(
    "a keyed submit the provider does not answer in time: 202 with its task, queued, which completes once the provider answers",
    async () => {
      const headers = { "idempotency-key": `contract-unconfirmed-${Date.now()}` };
      const body = { model: "seedance-2-mini", prompt: "a kite [unconfirmed]", duration: 4 };
      const r = await both("POST", "/videos", { body, headers });
      expect(r.gateway.status).toBe(202);
      expect(r.gateway.body.status).toBe("queued");
      expect(r.standIn.status).toBe(202);
      expect(shape(r.standIn.body)).toEqual(shape(r.gateway.body));
      // The key has its task: the same request is answered with it, and
      // another request under the key is refused.
      const again = await both("POST", "/videos", { body, headers });
      expect(again.gateway.status).toBe(200);
      expect(again.gateway.body.id).toBe(r.gateway.body.id);
      expect(again.standIn.status).toBe(200);
      sameRefusal(await both("POST", "/videos", { body: { ...body, prompt: "a hawk" }, headers }), "prompt");
      // The provider answers at 130 s, while the gateway still listens: the
      // task is the one the provider made, and completes.
      const done = await settled("gateway", `/videos/${r.gateway.body.id}`);
      expect(done.body.status).toBe("completed");
    },
    240_000
  );

  it("a music task: 202, the same shape, two tracks when it is done", async () => {
    const music = standIn.models.find((m) => m.kunavo.endpoint === "audio_music")!.id;
    const r = await both("POST", "/audio/music/jobs", { body: { model: music, prompt: "rain" } });
    expect(r.gateway.status).toBe(202);
    expect(shape(r.standIn.body)).toEqual(shape(r.gateway.body));
    const [a, b] = await Promise.all([
      settled("stand-in", `/audio/music/jobs/${r.standIn.body.id}`),
      settled("gateway", `/audio/music/jobs/${r.gateway.body.id}`),
    ]);
    expect(b.body.status).toBe("completed");
    expect(shape(a.body)).toEqual(shape(b.body));
    expect(b.body.output.tracks).toHaveLength(2);
  });

  it("a failed task: the same shape, an error with a code and a message", async () => {
    const image = standIn.models.find((m) => m.kunavo.endpoint === "image")!.id;
    const r = await both("POST", "/images/generations", { body: { model: image, prompt: "a fox [fail]", async: true } });
    const [a, b] = await Promise.all([
      settled("stand-in", `/images/${r.standIn.body.id}`),
      settled("gateway", `/images/${r.gateway.body.id}`),
    ]);
    expect(b.body.status).toBe("failed");
    expect(shape(a.body)).toEqual(shape(b.body));
  });

  it("a chat completion: the same shape, streamed and not", async () => {
    const chat = standIn.models.find((m) => m.id.startsWith("claude-haiku"))?.id;
    if (!chat) return;
    const body = { model: chat, messages: [{ role: "user", content: "hi" }] };
    const r = await both("POST", "/chat/completions", { body });
    expect(r.gateway.status).toBe(200);
    const core = (a: Answer) =>
      shape({
        object: a.body.object,
        model: a.body.model,
        choice: {
          index: a.body.choices[0].index,
          finish_reason: a.body.choices[0].finish_reason,
          role: a.body.choices[0].message.role,
          content: a.body.choices[0].message.content,
        },
        usage: {
          prompt_tokens: a.body.usage.prompt_tokens,
          completion_tokens: a.body.usage.completion_tokens,
          total_tokens: a.body.usage.total_tokens,
        },
      });
    expect(core(r.standIn)).toEqual(core(r.gateway));
    expect(r.gateway.body.object).toBe("chat.completion");

    const streamed = await both("POST", "/chat/completions", {
      body: { ...body, stream: true, stream_options: { include_usage: true } },
    });
    const events = (a: Answer) =>
      String(a.body)
        .split("\n\n")
        .map((e) => e.replace(/^data: /, "").trim())
        .filter(Boolean);
    for (const a of [streamed.standIn, streamed.gateway]) {
      const list = events(a);
      expect(list.at(-1)).toBe("[DONE]");
      const chunks = list.slice(0, -1).map((e) => JSON.parse(e));
      expect(chunks.every((c) => c.object === "chat.completion.chunk")).toBe(true);
      expect(chunks.some((c) => typeof c.choices?.[0]?.delta?.content === "string" && c.choices[0].delta.content)).toBe(true);
      expect(chunks.some((c) => c.choices?.[0]?.finish_reason === "stop")).toBe(true);
      expect(chunks.some((c) => c.usage && c.usage.prompt_tokens > 0)).toBe(true);
    }
  });
});
