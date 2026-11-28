import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_BASE_URL, isTerminal, KunavoClient, normalizeBaseUrl, taskKindOf } from "../src/client.js";
import {
  describeError,
  describeSpendError,
  KunavoApiError,
  KunavoInputError,
  KunavoNetworkError,
} from "../src/errors.js";
import { USER_AGENT } from "../src/version.js";
import { KEYED_ANSWERS, KEYS, OLD_GATEWAY_ANSWERS, startStandIn, type StandIn } from "./stand-in.js";

let api: StandIn;

beforeAll(async () => {
  api = await startStandIn();
});
afterAll(async () => {
  await api.close();
});
afterEach(() => {
  api.reset();
});

/** A key for each submit that needs one, as the tools make it. */
let keys = 0;
const key = () => `test-key-${Date.now()}-${++keys}`;

/** A client that does not really sleep between polls or retries. */
const clientFor = (key: string = KEYS.rich, extra: Partial<ConstructorParameters<typeof KunavoClient>[0]> = {}) => {
  const slept: number[] = [];
  const client = new KunavoClient({
    apiKey: key,
    baseUrl: api.url,
    sleep: async (ms) => {
      slept.push(ms);
    },
    ...extra,
  });
  return { client, slept };
};

const bad = { status: 502, body: { error: { message: "Upstream provider error", type: "upstream_error" } } };

const rejection = async (p: Promise<unknown>): Promise<unknown> => p.then(
  () => {
    throw new Error("expected a rejection");
  },
  (err) => err
);

describe("a deadline", () => {
  /** A client on a clock of the test's own, where a request to `slow` costs `ms`. */
  const timed = (slow: (url: string, method: string) => number) => {
    let now = 1_000_000;
    const client = new KunavoClient({
      apiKey: KEYS.rich,
      baseUrl: api.url,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      fetch: async (input, init) => {
        now += slow(String(input), init?.method ?? "GET");
        return fetch(input, init);
      },
    });
    return { client, now: () => now };
  };

  it("lets a keyed submit be tried again while there is time for an answer", async () => {
    const { client, now } = timed((url, method) => (method === "POST" ? 20_000 : 0));
    api.force("POST /videos", bad);
    const video = api.models.find((m) => m.kunavo.endpoint === "video")!;
    const task = await client.submitVideo(
      { model: video.id, prompt: "a wave" },
      { idempotencyKey: key(), deadline: now() + 53_000, retryNeedsMs: 8_000 }
    );
    expect(task.id).toMatch(/^vid_/);
    expect(api.requests.filter((r) => r.path === "/v1/videos")).toHaveLength(2);
  });

  it("makes no second try that the caller would not be there for", async () => {
    // The first try took twenty seconds to fail and five are left: a second
    // one could still be on its way when the caller has gone.
    const { client, now } = timed((url, method) => (method === "POST" ? 20_000 : 0));
    const before = api.tasks.size;
    api.force("POST /videos", bad, bad);
    const video = api.models.find((m) => m.kunavo.endpoint === "video")!;
    const err = (await rejection(
      client.submitVideo(
        { model: video.id, prompt: "a wave" },
        { idempotencyKey: key(), deadline: now() + 25_000, retryNeedsMs: 8_000 }
      )
    )) as KunavoApiError;
    expect(err.status).toBe(502);
    expect(api.requests.filter((r) => r.path === "/v1/videos")).toHaveLength(1);
    expect(api.tasks.size).toBe(before);
  });

  it("counts the wait the API asks for against the time that is left", async () => {
    const { client, now } = timed(() => 0);
    const limited = {
      status: 429,
      headers: { "retry-after": "9" },
      body: { error: { message: "Too many requests", type: "rate_limit_error" } },
    };
    api.force("POST /audio/music/jobs", limited, limited);
    const music = api.models.find((m) => m.kunavo.endpoint === "audio_music")!;
    // Sixteen seconds left, nine of them to be waited, eight needed after.
    const err = (await rejection(
      client.submitMusic(
        { model: music.id, prompt: "rain" },
        { idempotencyKey: key(), deadline: now() + 16_000, retryNeedsMs: 8_000 }
      )
    )) as KunavoApiError;
    expect(err.status).toBe(429);
    expect(api.requests.filter((r) => r.path === "/v1/audio/music/jobs")).toHaveLength(1);
  });

  it("holds a read to it as well: no try is begun without the time for it", async () => {
    const { client, now } = timed((url) => (url.includes("/usage") ? 10_000 : 0));
    api.force("GET /usage", bad, bad, bad);
    const err = (await rejection(
      client.getUsage({ start_date: "2026-10-10", end_date: "2026-10-11" }, { deadline: now() + 12_000 })
    )) as KunavoApiError;
    expect(err.status).toBe(502);
    // Twelve seconds: a first try of ten, a second begun with a second and a
    // half left, and no third.
    expect(api.requests.filter((r) => r.path === "/v1/usage")).toHaveLength(2);
  });

  it("sends nothing when the time is up already, and says that it did not", async () => {
    const { client, now } = timed(() => 0);
    const video = api.models.find((m) => m.kunavo.endpoint === "video")!;
    await client.listModels();
    api.requests.length = 0;
    const err = (await rejection(
      client.submitVideo({ model: video.id, prompt: "a wave" }, { idempotencyKey: key(), deadline: now() - 1 })
    )) as KunavoNetworkError;
    expect(err).toBeInstanceOf(KunavoNetworkError);
    expect(err.notSent).toBe(true);
    expect(api.requests).toHaveLength(0);
    expect(describeSpendError(err, { kind: "video", idempotencyKey: "k", tool: "generate_video" })).toBe(
      "Not sent, the time for this call being up (POST /videos). Nothing was made or charged."
    );
  });

  it("ends one try at the deadline, whatever its own time limit is", async () => {
    const client = new KunavoClient({ apiKey: KEYS.rich, baseUrl: api.url });
    api.force("POST /images/generations", { hang: true });
    const image = api.models.find((m) => m.kunavo.endpoint === "image")!;
    await client.listModels();
    const started = Date.now();
    const err = (await rejection(
      client.submitImage(
        { model: image.id, prompt: "a fox" },
        { timeoutMs: 20_000, deadline: Date.now() + 400, idempotencyKey: key() }
      )
    )) as KunavoNetworkError;
    expect(err).toBeInstanceOf(KunavoNetworkError);
    expect(err.timedOut).toBe(true);
    expect(err.notSent).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("stops waiting for the model list at the deadline, and leaves the list to be read", async () => {
    const client = new KunavoClient({ apiKey: KEYS.rich, baseUrl: api.url, retryDelayMs: 10 });
    // The first read answers late; the caller does not wait for it.
    api.force("GET /models", { delayMs: 700 });
    const image = api.models.find((m) => m.kunavo.endpoint === "image")!;
    const started = Date.now();
    const err = (await rejection(
      client.requireModel(image.id, "image", { deadline: Date.now() + 250 })
    )) as KunavoNetworkError;
    expect(err).toBeInstanceOf(KunavoNetworkError);
    expect(err.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(600);
    expect(describeError(err)).toContain("No answer from the Kunavo API within the time limit (GET /models)");
    // The read went on by itself, and its answer serves the next caller.
    await new Promise((r) => setTimeout(r, 650));
    expect((await client.requireModel(image.id, "image", { deadline: Date.now() + 250 })).id).toBe(image.id);
    expect(api.requests.filter((r) => r.path === "/v1/models")).toHaveLength(1);
  });
});

describe("an answer that is not the API's", () => {
  it("is told from one that is", async () => {
    const { client } = clientFor();
    await client.listModels();
    const model = api.models.find((m) => m.kunavo.endpoint === "chat")!.id;
    const body = { model, messages: [{ role: "user" as const, content: "hi" }] };

    api.force("POST /chat/completions", bad);
    const own = (await rejection(client.chat(body))) as KunavoApiError;
    expect(own.fromApi).toBe(true);
    expect(describeSpendError(own, { kind: "chat" })).toContain("a call that fails is not billed");

    // What a proxy in front of the API says when the API is slow to answer:
    // a page, or JSON of its own that also has an "error" in it.
    for (const page of ["<html>Gateway Timeout</html>", { error: "Gateway Timeout" }, { error: { code: 504 } }]) {
      api.force("POST /chat/completions", { status: 504, body: page });
      const proxy = (await rejection(client.chat(body))) as KunavoApiError;
      expect(proxy.status).toBe(504);
      expect(proxy.fromApi, JSON.stringify(page)).toBe(false);
      const said = describeSpendError(proxy, { kind: "chat" });
      expect(said).toContain("It is not known whether the request was answered");
      expect(said).not.toContain("not billed");
    }
  });

  it("a refusal of a second try is marked when the first went unanswered, and only then", async () => {
    const { client } = clientFor();
    const video = api.models.find((m) => m.kunavo.endpoint === "video")!;
    const limited = { status: 429, body: { error: { message: "Too many requests", type: "rate_limit_error" } } };
    api.force("POST /videos", { after: { drop: true } }, limited);
    const open = (await rejection(
      client.submitVideo({ model: video.id, prompt: "a wave" }, { idempotencyKey: key() })
    )) as KunavoApiError;
    expect(open.status).toBe(429);
    expect(open.earlierTryUnanswered).toBe(true);

    api.force("POST /videos", limited, limited);
    const refused = (await rejection(
      client.submitVideo({ model: video.id, prompt: "a wave" }, { idempotencyKey: key() })
    )) as KunavoApiError;
    expect(refused.earlierTryUnanswered).toBe(false);
  });
});

describe("normalizeBaseUrl", () => {
  it("defaults to the production API", () => {
    expect(normalizeBaseUrl(undefined)).toBe(DEFAULT_BASE_URL);
    expect(normalizeBaseUrl("  ")).toBe("https://api.kunavo.com/v1");
  });

  it("adds /v1 to a bare host, which the API host answers with a web page", () => {
    expect(normalizeBaseUrl("https://api.kunavo.com")).toBe("https://api.kunavo.com/v1");
    expect(normalizeBaseUrl("https://api.kunavo.com/")).toBe("https://api.kunavo.com/v1");
  });

  it("keeps a URL that already has a path, without a trailing slash", () => {
    expect(normalizeBaseUrl("https://api.kunavo.com/v1/")).toBe("https://api.kunavo.com/v1");
    expect(normalizeBaseUrl("http://127.0.0.1:3000/api/v1")).toBe("http://127.0.0.1:3000/api/v1");
  });

  it("refuses what is not an http(s) URL", () => {
    expect(() => normalizeBaseUrl("api.kunavo.com")).toThrow(KunavoInputError);
    expect(() => normalizeBaseUrl("ftp://api.kunavo.com/v1")).toThrow(/http\(s\)/);
  });
});

describe("the key", () => {
  it("is required, and the error says where to get one", () => {
    expect(() => new KunavoClient({ apiKey: "  " })).toThrow(/KUNAVO_API_KEY.*kunavo\.com\/app\/keys/);
  });

  it("is sent as a bearer token with this client's User-Agent, and nowhere else", async () => {
    const { client } = clientFor();
    await client.listModels();
    const sent = api.requests[0]!;
    expect(sent.headers.authorization).toBe(`Bearer ${KEYS.rich}`);
    expect(sent.headers["user-agent"]).toBe(USER_AGENT);
    expect(sent.path + JSON.stringify(sent.query)).not.toContain("sk-kn-");
  });

  it("never appears in an error", async () => {
    const { client } = clientFor("sk-kn-not-a-real-key-123456");
    const err = await rejection(client.listModels());
    expect(err).toBeInstanceOf(KunavoApiError);
    expect(describeError(err)).not.toContain("sk-kn-not-a-real-key-123456");
    expect(String((err as Error).stack)).not.toContain("sk-kn-not-a-real-key-123456");
  });

  it("with a line break or a blank in it is refused at once, without being quoted", () => {
    // `fetch` would refuse the header and quote it, key and all, in its error.
    for (const bad of ["sk-kn-SECRET\nSECRET0000", "sk-kn-SECRET SECRET", "sk-kn-SECRET\u0000X", "sk-kn-“quoted”"]) {
      let message = "";
      try {
        new KunavoClient({ apiKey: bad, baseUrl: api.url });
      } catch (err) {
        expect(err).toBeInstanceOf(KunavoInputError);
        message = (err as Error).message;
      }
      expect(message).toContain("has a character no key has");
      expect(message).not.toContain("SECRET");
    }
    expect(api.requests).toHaveLength(0);
  });

  it("is cut out of whatever a failed connection says", async () => {
    const secret = "sk-kn-EchoedByTheRuntime000000";
    const client = new KunavoClient({
      apiKey: secret,
      baseUrl: api.url,
      sleep: async () => {},
      fetch: async () => {
        throw new TypeError(`Headers.append: "Bearer ${secret}" is an invalid header value.`);
      },
    });
    const err = (await rejection(client.listModels())) as Error;
    expect(err).toBeInstanceOf(KunavoNetworkError);
    expect(err.message).toContain("[API key]");
    expect(err.message + String(err.stack) + JSON.stringify(err, Object.getOwnPropertyNames(err))).not.toContain(secret);
    expect(describeError(err)).not.toContain(secret);
  });
});

describe("listModels", () => {
  it("returns the API's list with prices in dollars", async () => {
    const { client } = clientFor();
    const models = await client.listModels();
    expect(models.length).toBe(api.models.length);
    const sonnet = models.find((m) => m.id === "claude-sonnet-5");
    expect(sonnet?.price.display).toMatch(/^\$\d+\.\d\d in \/ \$\d+\.\d\d out per 1M tokens/);
    expect(sonnet?.endpoint).toBe("chat");
  });

  it("is fetched once for a minute, and again on refresh", async () => {
    let now = 1_000_000;
    const { client } = clientFor(KEYS.rich, { now: () => now });
    await client.listModels();
    await client.listModels();
    expect(api.requests.filter((r) => r.path === "/v1/models")).toHaveLength(1);
    now += 61_000;
    await client.listModels();
    expect(api.requests.filter((r) => r.path === "/v1/models")).toHaveLength(2);
    await client.listModels({ refresh: true });
    expect(api.requests.filter((r) => r.path === "/v1/models")).toHaveLength(3);
  });

  it("makes one request for callers that ask at the same moment", async () => {
    const { client } = clientFor();
    const [a, b, c] = await Promise.all([client.listModels(), client.listModels(), client.listModels()]);
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(api.requests.filter((r) => r.path === "/v1/models")).toHaveLength(1);
  });

  it("is tried again after a 5xx and after a dropped connection", async () => {
    const { client, slept } = clientFor();
    api.force("GET /models", { status: 502, body: { error: { message: "bad gateway", type: "upstream_error" } } }, { drop: true });
    const models = await client.listModels();
    expect(models.length).toBeGreaterThan(0);
    expect(api.requests.filter((r) => r.path === "/v1/models")).toHaveLength(3);
    expect(slept).toEqual([500, 1000]);
  });

  it("gives up after three tries", async () => {
    const { client } = clientFor();
    const down = { status: 503, body: { error: { message: "down", type: "upstream_error" } } };
    api.force("GET /models", down, down, down);
    const err = await rejection(client.listModels());
    expect(err).toBeInstanceOf(KunavoApiError);
    expect((err as KunavoApiError).status).toBe(503);
    expect(api.requests.filter((r) => r.path === "/v1/models")).toHaveLength(3);
  });

  it("does not try a refused key again", async () => {
    const { client } = clientFor("sk-kn-unknown-000000000000");
    const err = (await rejection(client.listModels())) as KunavoApiError;
    expect(err.status).toBe(401);
    expect(api.requests).toHaveLength(1);
    expect(describeError(err)).toMatch(/KUNAVO_API_KEY/);
  });
});

describe("requireModel", () => {
  it("returns a model that is on the endpoint", async () => {
    const { client } = clientFor();
    const image = api.models.find((m) => m.kunavo.endpoint === "image")!;
    expect((await client.requireModel(image.id, "image")).id).toBe(image.id);
  });

  it("names the endpoint's models when the id is unknown, after one fresh look", async () => {
    const { client } = clientFor();
    await client.listModels();
    const err = (await rejection(client.requireModel("dall-e-9", "image"))) as Error;
    expect(err).toBeInstanceOf(KunavoInputError);
    expect(err.message).toContain('"dall-e-9" is not in Kunavo\'s live model list');
    for (const m of api.models.filter((x) => x.kunavo.endpoint === "image")) {
      expect(err.message).toContain(m.id);
    }
    // The cached list did not have it, so the list was read once more.
    expect(api.requests.filter((r) => r.path === "/v1/models")).toHaveLength(2);
  });

  it("does not read twice a list it has only just read", async () => {
    const { client } = clientFor();
    const err = (await rejection(client.requireModel("dall-e-9", "image"))) as Error;
    expect(err.message).toContain("not in Kunavo's live model list");
    expect(api.requests.filter((r) => r.path === "/v1/models")).toHaveLength(1);
  });

  it("refuses a model of another endpoint and says what it is", async () => {
    const { client } = clientFor();
    const chat = api.models.find((m) => m.kunavo.endpoint === "chat")!;
    const err = (await rejection(client.requireModel(chat.id, "video"))) as Error;
    expect(err.message).toContain(`"${chat.id}" is a chat model`);
    expect(err.message).toContain(api.models.find((m) => m.kunavo.endpoint === "video")!.id);
  });

  it("finds a model that was switched on after the list was cached", async () => {
    const { client } = clientFor();
    const hidden = api.models.pop()!;
    try {
      await client.listModels();
    } finally {
      api.models.push(hidden);
    }
    const found = await client.requireModel(hidden.id, hidden.kunavo.endpoint as "audio_music");
    expect(found.id).toBe(hidden.id);
  });

  it("stops offering a model the API no longer lists", async () => {
    const { client } = clientFor();
    const gone = api.models.find((m) => m.kunavo.endpoint === "audio_music")!;
    const kept = [...api.models];
    api.models.splice(api.models.indexOf(gone), 1);
    try {
      const err = (await rejection(client.requireModel(gone.id, "audio_music"))) as Error;
      expect(err.message).toContain("not in Kunavo's live model list");
      const offered = /right now: ([^.]*)\./.exec(err.message)?.[1]?.split(", ") ?? [];
      expect(offered).not.toContain(gone.id);
      expect(offered.length).toBeGreaterThan(0);
    } finally {
      api.models.length = 0;
      api.models.push(...kept);
    }
  });
});

describe("errors", () => {
  it("a wallet refusal carries the balance, the hold and the top-up link", async () => {
    const { client } = clientFor(KEYS.broke);
    const model = api.models.find((m) => m.kunavo.endpoint === "video")!;
    const err = (await rejection(client.submitVideo({ model: model.id, prompt: "a wave" }, { idempotencyKey: key() }))) as KunavoApiError;
    expect(err.status).toBe(402);
    expect(err.code).toBe("insufficient_balance");
    expect(err.balanceUsd).toBe(0.0012);
    expect(err.neededUsd).toBeGreaterThan(0);
    expect(err.topupUrl).toBe("https://kunavo.com/app/billing?topup=20");
    const text = describeError(err);
    expect(text).toContain("The wallet holds $0.0012");
    expect(text).toContain("Do not retry until the balance is topped up");
    expect(text).toContain("https://kunavo.com/app/billing?topup=20");
    // A refusal for money is final: one request, no second try.
    expect(api.requests.filter((r) => r.method === "POST")).toHaveLength(1);
  });

  it("says to retry when an auto-recharge is under way", () => {
    const err = new KunavoApiError({
      status: 402,
      request: "POST /videos",
      body: {
        message: "Wallet balance is too low for this request; an auto-recharge is in progress. Retry in a few seconds.",
        type: "insufficient_quota",
        code: "insufficient_balance",
        balance_usd: 0.01,
        needed_usd: 0.36,
      },
      retryAfterSeconds: 3,
    });
    expect(describeError(err)).toContain("retry in 3 s");
    expect(describeError(err)).not.toContain("Do not retry");
  });

  it("a spend cap is not worded as an empty wallet", () => {
    const err = new KunavoApiError({
      status: 402,
      request: "POST /chat/completions",
      body: {
        message:
          "This request would exceed the monthly spend limit set on this API key. Raise or remove the limit at https://kunavo.com/app/keys, or use a different key. The limit resets at the start of next month.",
        type: "insufficient_quota",
        code: "insufficient_quota",
      },
    });
    const text = describeError(err);
    expect(text).toContain("monthly spend limit set on this API key");
    expect(text).not.toContain("wallet holds");
    expect(text).not.toContain("Top up:");
  });

  it("an allowlist refusal is passed on as the API worded it", async () => {
    const { client } = clientFor(KEYS.ipLocked);
    const err = (await rejection(client.listModels())) as KunavoApiError;
    expect(err.status).toBe(403);
    expect(describeError(err)).toContain("IP allowlist that does not include 127.0.0.1");
  });

  it("a bad parameter names the parameter", async () => {
    const { client } = clientFor();
    const model = api.models.find((m) => m.kunavo.billing?.unit === "per_second")!;
    const err = (await rejection(client.submitVideo({ model: model.id, prompt: "x", duration: 99 }, { idempotencyKey: key() }))) as KunavoApiError;
    expect(err.status).toBe(400);
    expect(err.param).toBe("duration");
    expect(describeError(err)).toContain("'duration' must be a whole number of seconds");
    expect(describeError(err)).toContain("Fix the request");
  });

  it("an answer that is not the API's says to check the base URL", async () => {
    const client = new KunavoClient({ apiKey: KEYS.rich, baseUrl: `${api.origin}/not-the-api` });
    const err = (await rejection(client.listModels())) as KunavoApiError;
    expect(err.status).toBe(404);
    expect(err.message).toContain("Check that the base URL is https://api.kunavo.com/v1");
  });

  it("a connection that cannot be made is a network error, not a crash", async () => {
    const client = new KunavoClient({
      apiKey: KEYS.rich,
      baseUrl: "http://127.0.0.1:9/v1",
      sleep: async () => {},
    });
    const err = await rejection(client.listModels());
    expect(err).toBeInstanceOf(KunavoNetworkError);
    expect(describeError(err)).toContain("Could not reach the Kunavo API (GET /models)");
    expect(describeError(err)).toContain("This call only reads; it can be tried again.");
  });

  it("a request that gets no answer ends at its time limit", async () => {
    const { client } = clientFor();
    api.force("POST /chat/completions", { hang: true });
    const chat = api.models.find((m) => m.kunavo.endpoint === "chat")!;
    const err = await rejection(
      client.chat({ model: chat.id, messages: [{ role: "user", content: "hi" }] }, { timeoutMs: 150 })
    );
    expect(err).toBeInstanceOf(KunavoNetworkError);
    expect((err as KunavoNetworkError).timedOut).toBe(true);
    expect(describeError(err)).toContain("No answer from the Kunavo API within the time limit");
  });

  it("the caller's cancellation is passed on as it is", async () => {
    const { client } = clientFor();
    api.force("POST /chat/completions", { hang: true });
    const chat = api.models.find((m) => m.kunavo.endpoint === "chat")!;
    const controller = new AbortController();
    const pending = rejection(
      client.chat({ model: chat.id, messages: [{ role: "user", content: "hi" }] }, { signal: controller.signal })
    );
    setTimeout(() => controller.abort(new Error("cancelled by the client")), 50);
    const err = (await pending) as Error;
    expect(err).not.toBeInstanceOf(KunavoNetworkError);
    expect(err.message).toBe("cancelled by the client");
  });
});

describe("what is sent twice and what is not", () => {

  it("a chat call is sent once, whatever comes back", async () => {
    const { client } = clientFor();
    api.force("POST /chat/completions", bad);
    const chat = api.models.find((m) => m.kunavo.endpoint === "chat")!;
    const err = (await rejection(
      client.chat({ model: chat.id, messages: [{ role: "user", content: "hi" }] })
    )) as KunavoApiError;
    expect(err.status).toBe(502);
    expect(api.requests.filter((r) => r.path === "/v1/chat/completions")).toHaveLength(1);
    expect(describeSpendError(err, { kind: "chat" })).toContain("a call that fails is not billed");
  });

  it("an image submit is sent again under the same Idempotency-Key, with async", async () => {
    const { client } = clientFor();
    api.force("POST /images/generations", { drop: true });
    const image = api.models.find((m) => m.kunavo.endpoint === "image")!;
    const mine = key();
    const task = await client.submitImage({ model: image.id, prompt: "a fox" }, { idempotencyKey: mine });
    expect(task.id).toMatch(/^img_/);
    const sent = api.requests.filter((r) => r.path === "/v1/images/generations");
    expect(sent).toHaveLength(2);
    for (const r of sent) {
      expect(r.headers["idempotency-key"]).toBe(mine);
      // The image routes read a key only on a request that hands back a task.
      expect(r.body).toMatchObject({ async: true });
    }
  });

  it("an image submit that failed after the task was made comes back as the same task", async () => {
    const { client } = clientFor();
    const before = api.tasks.size;
    api.force("POST /images/generations", { after: bad });
    const image = api.models.find((m) => m.kunavo.endpoint === "image")!;
    const task = await client.submitImage({ model: image.id, prompt: "a fox" }, { idempotencyKey: key() });
    expect(api.requests.filter((r) => r.path === "/v1/images/generations")).toHaveLength(2);
    // Two requests, one image.
    expect(api.tasks.size).toBe(before + 1);
    expect(api.tasks.has(task.id)).toBe(true);
  });

  it("so does an edit whose answer was lost", async () => {
    const { client } = clientFor();
    const before = api.tasks.size;
    api.force("POST /images/edits", { after: { drop: true } });
    const edit = api.models.find((m) => m.kunavo.endpoint === "image_edit")!;
    const mine = key();
    const task = await client.submitImageEdit(
      { model: edit.id, prompt: "x", image: "https://example.com/a.png" },
      { idempotencyKey: mine }
    );
    const sent = api.requests.filter((r) => r.path === "/v1/images/edits");
    expect(sent.map((r) => r.headers["idempotency-key"])).toEqual([mine, mine]);
    expect(sent[0]!.body).toMatchObject({ async: true });
    expect(api.tasks.size).toBe(before + 1);
    expect(api.tasks.has(task.id)).toBe(true);
  });

  it("an image submit whose two tries go unanswered names its key", async () => {
    const { client } = clientFor();
    api.force("POST /images/generations", { after: bad }, { after: bad });
    const image = api.models.find((m) => m.kunavo.endpoint === "image")!;
    const err = (await rejection(
      client.submitImage({ model: image.id, prompt: "a fox" }, { idempotencyKey: "abc-img" })
    )) as KunavoApiError;
    expect(err.status).toBe(502);
    expect(err.refusedBeforeActing).toBe(false);
    expect(api.requests.filter((r) => r.path === "/v1/images/generations")).toHaveLength(2);
    // The task is there, and will be charged: the wording must not say "retry",
    // and it gives the key that finds the task.
    const said = describeSpendError(err, { kind: "image", idempotencyKey: "abc-img", tool: "generate_image" });
    expect(said).toContain("It is not known whether the image was started");
    expect(said).toContain('call generate_image again with the same arguments and idempotency_key "abc-img"');
    expect(said).not.toMatch(/not billed|try again|second image/i);
  });

  it("an answer that is no task is an error, not a crash", async () => {
    const { client } = clientFor();
    api.force("POST /images/generations", { status: 200, body: { created: 1, data: [{ url: "https://x/y.png" }] } });
    const image = api.models.find((m) => m.kunavo.endpoint === "image")!;
    const err = (await rejection(
      client.submitImage({ model: image.id, prompt: "a fox" }, { idempotencyKey: key() })
    )) as KunavoApiError;
    expect(err).toBeInstanceOf(KunavoApiError);
    expect(err.message).toContain("The answer was not a task");
  });

  it("a video submit is sent again under the same Idempotency-Key", async () => {
    const { client } = clientFor();
    api.force("POST /videos", { drop: true });
    const video = api.models.find((m) => m.kunavo.endpoint === "video")!;
    const mine = key();
    const task = await client.submitVideo({ model: video.id, prompt: "a wave" }, { idempotencyKey: mine });
    expect(task.id).toMatch(/^vid_/);
    const sent = api.requests.filter((r) => r.path === "/v1/videos");
    expect(sent).toHaveLength(2);
    expect(sent[0]!.headers["idempotency-key"]).toBe(mine);
    expect(sent[1]!.headers["idempotency-key"]).toBe(mine);
  });

  it("a video submit that arrived and whose answer was lost comes back as the same task", async () => {
    const { client } = clientFor();
    const before = api.tasks.size;
    api.force("POST /videos", { after: { drop: true } });
    const video = api.models.find((m) => m.kunavo.endpoint === "video")!;
    const task = await client.submitVideo({ model: video.id, prompt: "a wave" }, { idempotencyKey: key() });
    expect(api.requests.filter((r) => r.path === "/v1/videos")).toHaveLength(2);
    // Two requests, one video.
    expect(api.tasks.size).toBe(before + 1);
    expect(api.tasks.has(task.id)).toBe(true);
  });

  it("so does a music submit the API failed after making the task", async () => {
    const { client } = clientFor();
    const before = api.tasks.size;
    api.force("POST /audio/music/jobs", { after: bad });
    const music = api.models.find((m) => m.kunavo.endpoint === "audio_music")!;
    const task = await client.submitMusic({ model: music.id, prompt: "rain" }, { idempotencyKey: key() });
    expect(task.id).toMatch(/^msc_/);
    expect(api.tasks.size).toBe(before + 1);
  });

  it("a submit that is rate limited is sent once more, and no more than that", async () => {
    const { client } = clientFor();
    const limited = { status: 429, body: { error: { message: "Too many requests", type: "rate_limit_error", code: "rate_limit_error", param: null } } };
    api.force("POST /videos", limited, limited);
    const video = api.models.find((m) => m.kunavo.endpoint === "video")!;
    const err = (await rejection(
      client.submitVideo({ model: video.id, prompt: "a wave" }, { idempotencyKey: key() })
    )) as KunavoApiError;
    expect(err.status).toBe(429);
    expect(api.requests.filter((r) => r.path === "/v1/videos")).toHaveLength(2);
    expect(describeSpendError(err, { kind: "video", idempotencyKey: "k", tool: "generate_video" })).toContain(
      "Nothing was made or charged"
    );
  });

  it("a keyed submit answered 503 or 409, or an old gateway's 504 or 503, is sent again under the same key, after the wait the API asks for", async () => {
    const video = api.models.find((m) => m.kunavo.endpoint === "video")!;
    for (const answer of [
      KEYED_ANSWERS.providerStalled,
      KEYED_ANSWERS.keyInUse,
      OLD_GATEWAY_ANSWERS.upstreamTimeout,
      OLD_GATEWAY_ANSWERS.noSlot,
    ]) {
      api.reset();
      const { client, slept } = clientFor();
      api.force("POST /videos", answer);
      const mine = key();
      const task = await client.submitVideo({ model: video.id, prompt: "a wave" }, { idempotencyKey: mine });
      expect(task.id, String(answer.status)).toMatch(/^vid_/);
      const sent = api.requests.filter((r) => r.path === "/v1/videos");
      expect(sent.map((r) => r.headers["idempotency-key"]), String(answer.status)).toEqual([mine, mine]);
      // Retry-After: 60, waited for as far as 10 s; the 504 asks for no wait.
      expect(slept, String(answer.status)).toEqual([answer.status === 504 ? 500 : 10_000]);
    }
  });

  it("one answered so on both tries says that nothing was made, and to call again under the key", async () => {
    const { client } = clientFor();
    api.force("POST /images/generations", KEYED_ANSWERS.providerStalled, KEYED_ANSWERS.providerStalled);
    const image = api.models.find((m) => m.kunavo.endpoint === "image")!;
    const err = (await rejection(
      client.submitImage({ model: image.id, prompt: "a fox" }, { idempotencyKey: "kept-key" })
    )) as KunavoApiError;
    expect(err.status).toBe(503);
    expect(err.repeatUnderKey).toBe(true);
    expect(err.earlierTryUnanswered).toBe(false);
    expect(api.requests.filter((r) => r.path === "/v1/images/generations")).toHaveLength(2);
    const said = describeSpendError(err, { kind: "image", idempotencyKey: "kept-key", tool: "generate_image" });
    expect(said).toContain("POST /images/generations answered 503: The provider has not been confirming tasks in time");
    expect(said).toContain("This answer made nothing and charged nothing.");
    expect(said).toContain('In a minute, call generate_image again with the same arguments and idempotency_key "kept-key"');
    expect(said).not.toContain("It is not known");
  });

  it("after a first try that went unanswered, it still says that the first may have started one", async () => {
    const { client } = clientFor();
    api.force("POST /videos", { drop: true }, KEYED_ANSWERS.providerStalled);
    const video = api.models.find((m) => m.kunavo.endpoint === "video")!;
    const err = (await rejection(
      client.submitVideo({ model: video.id, prompt: "a wave" }, { idempotencyKey: "kept-key" })
    )) as KunavoApiError;
    expect(err.status).toBe(503);
    expect(err.earlierTryUnanswered).toBe(true);
    const said = describeSpendError(err, { kind: "video", idempotencyKey: "kept-key", tool: "generate_video" });
    expect(said).toContain("That was the second try: the first ended without an answer, and may have started the video.");
    expect(said).toContain('idempotency_key "kept-key"');
  });

  it("a 503 or 409 that is not the API's own is not taken for one", async () => {
    const { client } = clientFor();
    const proxy = { status: 409, body: { error: "Conflict" } };
    api.force("POST /videos", proxy);
    const video = api.models.find((m) => m.kunavo.endpoint === "video")!;
    const err = (await rejection(
      client.submitVideo({ model: video.id, prompt: "a wave" }, { idempotencyKey: key() })
    )) as KunavoApiError;
    expect(err.status).toBe(409);
    expect(err.repeatUnderKey).toBe(false);
    expect(api.requests.filter((r) => r.path === "/v1/videos")).toHaveLength(1);
  });

  it("a repeated submit under one key is one task", async () => {
    const { client } = clientFor();
    const music = api.models.find((m) => m.kunavo.endpoint === "audio_music")!;
    const first = await client.submitMusic({ model: music.id, prompt: "rain" }, { idempotencyKey: "abc-123" });
    const second = await client.submitMusic({ model: music.id, prompt: "rain" }, { idempotencyKey: "abc-123" });
    expect(second.id).toBe(first.id);
    expect(first.id).toMatch(/^msc_/);
  });

  it("a video submit is not sent again after a timeout", async () => {
    const { client } = clientFor();
    api.force("POST /videos", { hang: true });
    const video = api.models.find((m) => m.kunavo.endpoint === "video")!;
    const err = await rejection(
      client.submitVideo({ model: video.id, prompt: "a wave" }, { timeoutMs: 150, idempotencyKey: key() })
    );
    expect(err).toBeInstanceOf(KunavoNetworkError);
    expect((err as KunavoNetworkError).timedOut).toBe(true);
    expect(api.requests.filter((r) => r.path === "/v1/videos")).toHaveLength(1);
  });
});

describe("tasks", () => {
  it("tells the three kinds apart by the id", () => {
    expect(taskKindOf("img_0123456789")).toBe("image");
    expect(taskKindOf("vid_0123456789")).toBe("video");
    expect(taskKindOf("msc_0123456789")).toBe("music");
    expect(taskKindOf("task_1")).toBeNull();
  });

  it("refuses an id that is no task id without calling the API", async () => {
    const { client } = clientFor();
    const err = (await rejection(client.getTask("chatcmpl-123"))) as Error;
    expect(err).toBeInstanceOf(KunavoInputError);
    expect(err.message).toContain("img_ (image), vid_ (video) or msc_ (music)");
    expect(api.requests).toHaveLength(0);
  });

  it("an image is submitted as a task and read on its own route", async () => {
    const { client } = clientFor();
    const image = api.models.find((m) => m.kunavo.endpoint === "image")!;
    const task = await client.submitImage({ model: image.id, prompt: "a fox", size: "16:9" }, { idempotencyKey: key() });
    expect(task).toMatchObject({ object: "image", status: "queued", output: null, error: null });
    expect(api.requests.at(-1)!.body).toEqual({ model: image.id, prompt: "a fox", size: "16:9", async: true });
    await client.getTask(task.id);
    expect(api.requests.at(-1)!.path).toBe(`/v1/images/${task.id}`);
  });

  it("is polled until it finishes, a little longer between polls each time", async () => {
    api.pollsBeforeDone = 3;
    const { client, slept } = clientFor();
    const video = api.models.find((m) => m.kunavo.endpoint === "video")!;
    const task = await client.submitVideo({ model: video.id, prompt: "a wave" }, { idempotencyKey: key() });
    const seen: string[] = [];
    const { task: done, unread } = await client.waitForTask(task, {
      waitMs: 600_000,
      firstDelayMs: 5_000,
      onPoll: (t) => void seen.push(t.status),
    });
    expect(unread).toBeNull();
    expect(done.status).toBe("completed");
    expect(isTerminal(done)).toBe(true);
    expect(seen).toEqual(["in_progress", "in_progress", "in_progress", "completed"]);
    expect(slept).toEqual([5000, 7500, 11250, 15000]);
    expect(done.output?.url).toMatch(/^https:\/\/files\.kunavo\.com\/.+\.mp4$/);
  });

  it("is returned unfinished when the wait runs out", async () => {
    api.pollsBeforeDone = 99;
    let now = 0;
    const client = new KunavoClient({
      apiKey: KEYS.rich,
      baseUrl: api.url,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    const music = api.models.find((m) => m.kunavo.endpoint === "audio_music")!;
    const task = await client.submitMusic({ model: music.id, prompt: "rain" }, { idempotencyKey: key() });
    const { task: later } = await client.waitForTask(task, { waitMs: 12_000, firstDelayMs: 5_000 });
    expect(later.status).toBe("in_progress");
    // 5 s, then the 7 s that were left of the 12: never past the limit.
    expect(now).toBe(12_000);
  });

  it("is not polled at all with no time to wait", async () => {
    const { client } = clientFor();
    const video = api.models.find((m) => m.kunavo.endpoint === "video")!;
    const task = await client.submitVideo({ model: video.id, prompt: "a wave" }, { idempotencyKey: key() });
    const before = api.requests.length;
    const same = await client.waitForTask(task, { waitMs: 0 });
    expect(same.task).toBe(task);
    expect(same.unread).toBeNull();
    expect(api.requests.length).toBe(before);
  });

  it("is not lost when a poll fails: the next one is waited for", async () => {
    api.pollsBeforeDone = 0;
    const { client } = clientFor();
    const image = api.models.find((m) => m.kunavo.endpoint === "image")!;
    const task = await client.submitImage({ model: image.id, prompt: "a fox" }, { idempotencyKey: key() });
    api.force("GET /images/*", bad, { drop: true }, { status: 429, body: { error: { message: "slow down", type: "rate_limit_error" } } });
    const { task: done, unread } = await client.waitForTask(task, { waitMs: 600_000, firstDelayMs: 3_000 });
    expect(done.status).toBe("completed");
    expect(unread).toBeNull();
    // One read for each poll, none of them repeated behind the caller's back.
    expect(api.requests.filter((r) => r.path === `/v1/images/${task.id}`)).toHaveLength(4);
    expect(api.requests.filter((r) => r.method === "POST")).toHaveLength(1);
  });

  it("comes back as it was last seen, with the reason, when its polls never answer", async () => {
    let now = 0;
    const client = new KunavoClient({
      apiKey: KEYS.rich,
      baseUrl: api.url,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    const video = api.models.find((m) => m.kunavo.endpoint === "video")!;
    const task = await client.submitVideo({ model: video.id, prompt: "a wave" }, { idempotencyKey: key() });
    api.force("GET /videos/*", ...Array.from({ length: 20 }, () => bad));
    const { task: last, unread } = await client.waitForTask(task, { waitMs: 30_000, firstDelayMs: 5_000 });
    expect(last.id).toBe(task.id);
    expect(last.status).toBe("queued");
    expect(unread).toBeInstanceOf(KunavoApiError);
    expect((unread as KunavoApiError).status).toBe(502);
    expect(now).toBe(30_000);
  });

  it("stops waiting when the API refuses the poll, and still returns the task", async () => {
    const { client } = clientFor();
    const video = api.models.find((m) => m.kunavo.endpoint === "video")!;
    const task = await client.submitVideo({ model: video.id, prompt: "a wave" }, { idempotencyKey: key() });
    api.force("GET /videos/*", { status: 401, body: { error: { message: "Missing or invalid API key", type: "authentication_error" } } });
    const { task: last, unread } = await client.waitForTask(task, { waitMs: 600_000, firstDelayMs: 5_000 });
    expect(last.id).toBe(task.id);
    expect((unread as KunavoApiError).status).toBe(401);
    expect(api.requests.filter((r) => r.path === `/v1/videos/${task.id}`)).toHaveLength(1);
  });

  it("a status this code does not know is a task that is not finished", async () => {
    const { client } = clientFor();
    const image = api.models.find((m) => m.kunavo.endpoint === "image")!;
    const task = await client.submitImage({ model: image.id, prompt: "a fox" }, { idempotencyKey: key() });
    api.force("GET /images/*", { status: 200, body: { id: task.id, object: "image", status: "moderating", model: image.id } });
    const read = await client.getTask(task.id);
    expect(read.status).toBe("moderating");
    expect(isTerminal(read)).toBe(false);
  });

  it("another account's task is not found", async () => {
    const { client } = clientFor();
    const err = (await rejection(client.getTask("vid_0000000000000000"))) as KunavoApiError;
    expect(err.status).toBe(404);
    expect(err.message).toBe("Video 'vid_0000000000000000' not found");
  });
});

describe("getUsage", () => {
  it("passes the range and grouping, and returns the rows", async () => {
    const { client } = clientFor();
    const usage = await client.getUsage({
      start_date: "2026-10-10",
      end_date: "2026-10-11",
      bucket: "day",
      group_by: "model",
    });
    expect(api.requests.at(-1)!.query).toEqual({
      start_date: "2026-10-10",
      end_date: "2026-10-11",
      bucket: "day",
      group_by: "model",
    });
    expect(usage.data).toHaveLength(3);
    expect(usage.data[0]).toMatchObject({ model: "claude-sonnet-5", cost_usd: "3.452100" });
    expect(usage.api_key.name).toBe("stand-in");
  });

  it("passes on the API's refusal of a range that is too wide", async () => {
    const { client } = clientFor();
    const err = (await rejection(
      client.getUsage({ start_date: "2026-01-01", end_date: "2026-10-01" })
    )) as KunavoApiError;
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/Date range too wide: \d+ days requested, 90 max for bucket=day\./);
  });
});
