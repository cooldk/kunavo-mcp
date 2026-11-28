/**
 * A small client for the Kunavo API (https://api.kunavo.com/v1): the calls the
 * MCP tools make, with the gateway's errors turned into typed ones.
 *
 * What it will and will not send twice:
 *  - A read (the model list, the balance, usage, the first look at a task) is
 *    repeated on a connection failure, a timeout, 408, 429 and 5xx (twice
 *    more).
 *  - The four submits carry an Idempotency-Key, which the gateway answers
 *    with the task it already made: POST /videos, POST /audio/music/jobs, and
 *    POST /images/generations and /images/edits, which are always sent with
 *    `async: true` (the gateway reads a key on an image submit only then). So
 *    they are repeated once on a connection failure, 408, 429 and 5xx, and on
 *    the 409 a key still in use is answered with. Not after a timeout: the
 *    caller is an agent's tool call, and its time is nearly up. Two of
 *    those answers say that the try made nothing and ask for the request
 *    again under its key (KunavoApiError.repeatUnderKey): a 503 for a submit
 *    that was not sent to the provider, and that 409; so does the 504 that a
 *    gateway from before 2026-10-19 gives for a provider that did not
 *    confirm the task in time.
 *  - Chat is never repeated. It has no idempotency key: a call that was
 *    received and whose answer was lost would be made, and charged, a second
 *    time.
 *
 * Every call can be given a `deadline`, the moment by which its caller has to
 * have an answer (an MCP client gives a tool call a minute). No try outlives
 * it, and no further try is begun that could not be answered within it: a
 * paid request still on its way after the caller has gone would make a task
 * nobody holds the id of.
 *
 * And once a task exists it is not lost: `waitForTask` returns the task it
 * was given, as far as it could follow it, whatever happens to a poll.
 */

import { randomUUID } from "node:crypto";
import {
  KunavoApiError,
  KunavoInputError,
  KunavoNetworkError,
  type KunavoErrorBody,
} from "./errors.js";
import { type ApiModel, type CatalogModel, type Endpoint, toCatalogModel } from "./catalog.js";
import { USER_AGENT } from "./version.js";

export const DEFAULT_BASE_URL = "https://api.kunavo.com/v1";

export type KunavoClientOptions = {
  /** A Kunavo API key (sk-kn-…). */
  apiKey: string;
  /** Defaults to https://api.kunavo.com/v1. */
  baseUrl?: string;
  fetch?: typeof fetch;
  userAgent?: string;
  /** How long a fetched model list is reused. Default 60 s. */
  catalogTtlMs?: number;
  /** Wait between the tries of a repeated request. Default 500 ms, doubling. */
  retryDelayMs?: number;
  /** Injectable clock and sleep, for tests. */
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

/** The three kinds of asynchronous task, told apart by the id's prefix. */
export type TaskKind = "image" | "video" | "music";

const TASK_ROUTES: ReadonlyArray<{ prefix: string; kind: TaskKind; path: string }> = [
  { prefix: "img_", kind: "image", path: "/images/" },
  { prefix: "vid_", kind: "video", path: "/videos/" },
  { prefix: "msc_", kind: "music", path: "/audio/music/jobs/" },
];

/**
 * An image, video or music task as the three poll endpoints return it.
 * `status` is queued, in_progress, completed or failed today; it is read as
 * any string, and one this code does not know is a task that is not finished.
 */
export type MediaTask = {
  id: string;
  object?: string;
  status: string;
  model: string;
  created_at?: number | null;
  completed_at?: number | null;
  expires_at?: number | null;
  progress?: number;
  output?: {
    url?: string;
    urls?: string[];
    duration_seconds?: number | null;
    resolution?: string | null;
    tracks?: Array<{ url?: string; stream_url?: string; image_url?: string }>;
    archived?: boolean;
  } | null;
  error?: { code?: string; message?: string } | null;
  stalled?: boolean;
};

export type UsageRow = {
  bucket_start: string;
  model?: string;
  requests: number;
  errors: number;
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number;
  web_search_requests: number;
  cost_usd: string;
};

export type UsageResponse = {
  object: string;
  api_key: { id: string; name: string; prefix: string };
  start_date: string;
  end_date: string;
  bucket: "day" | "hour";
  data: UsageRow[];
};

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export type ChatResponse = {
  id?: string;
  model?: string;
  choices?: Array<{
    index?: number;
    finish_reason?: string | null;
    message?: { role?: string; content?: string | null; refusal?: string | null };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
    prompt_tokens_details?: { cached_tokens?: number };
  };
};

/** What bounds a call in time: the caller's own cancellation, and its clock. */
export type TimeBounds = {
  signal?: AbortSignal;
  /** The moment, on the client's clock (`now()`), by which the caller has to have its answer. */
  deadline?: number;
};

type RequestOptions = TimeBounds & {
  query?: Record<string, string | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** "get": two more tries. "idempotent-post": one more, not after a timeout. */
  retry?: "never" | "get" | "idempotent-post";
  /** What a further try needs to have left before the deadline to be made. Default 1 s. */
  retryNeedsMs?: number;
};

/** What a caller of a submit can bound. */
export type SubmitOptions = TimeBounds & {
  /** The longest one try may take. */
  timeoutMs?: number;
  /** What a second try of a keyed submit needs to have left before the deadline. */
  retryNeedsMs?: number;
};

/** Whether a failed fetch ran out of time, by our limit or by one inside `fetch`. */
const isTimeout = (err: unknown, limit: AbortSignal): boolean =>
  limit.aborted || (err instanceof Error && err.name === "TimeoutError");

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/**
 * `https://api.kunavo.com` and `https://api.kunavo.com/` become
 * `https://api.kunavo.com/v1`; a URL that already has a path is kept as
 * written, without a trailing slash.
 */
export function normalizeBaseUrl(raw: string | undefined): string {
  const value = (raw ?? "").trim();
  if (!value) return DEFAULT_BASE_URL;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new KunavoInputError(
      `KUNAVO_BASE_URL is not a URL: ${JSON.stringify(value)}. Leave it unset to use ${DEFAULT_BASE_URL}.`
    );
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new KunavoInputError(`KUNAVO_BASE_URL must be an http(s) URL, got ${url.protocol}`);
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path === "" ? "/v1" : path}`;
}

export function taskKindOf(id: string): TaskKind | null {
  return TASK_ROUTES.find((r) => id.startsWith(r.prefix))?.kind ?? null;
}

/**
 * A value that can stand in an HTTP header as it is: visible ASCII, nothing
 * else. A key with a line break or a blank in it is a key pasted wrong, and
 * `fetch` refuses the header by quoting it, key and all, in its error.
 */
export const isHeaderSafe = (value: string): boolean => /^[\x21-\x7e]+$/.test(value);

/** A new Idempotency-Key. */
export const newIdempotencyKey = (): string => randomUUID();

/** A failed poll that says nothing about the task: no answer, a timeout, 408, 429, 5xx. */
const saidNothing = (err: unknown): boolean =>
  err instanceof KunavoNetworkError || (err instanceof KunavoApiError && err.retryable);

export class KunavoClient {
  readonly baseUrl: string;
  readonly #apiKey: string;
  readonly #fetch: typeof fetch;
  readonly #userAgent: string;
  readonly #catalogTtlMs: number;
  readonly #retryDelayMs: number;
  readonly #now: () => number;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  #catalog: { at: number; models: CatalogModel[] } | null = null;
  #catalogInFlight: Promise<CatalogModel[]> | null = null;

  constructor(opts: KunavoClientOptions) {
    const apiKey = (opts.apiKey ?? "").trim();
    if (!apiKey) {
      throw new KunavoInputError(
        "No Kunavo API key. Set KUNAVO_API_KEY to a key from https://kunavo.com/app/keys (keys start with sk-kn-)."
      );
    }
    if (!isHeaderSafe(apiKey)) {
      // Said without the key: this text reaches an agent's transcript.
      throw new KunavoInputError(
        "The Kunavo API key has a character no key has (a blank, a line break, a quote). Set KUNAVO_API_KEY to the key exactly as https://kunavo.com/app/keys shows it."
      );
    }
    this.#apiKey = apiKey;
    this.baseUrl = normalizeBaseUrl(opts.baseUrl);
    this.#fetch = opts.fetch ?? globalThis.fetch;
    this.#userAgent = opts.userAgent ?? USER_AGENT;
    this.#catalogTtlMs = opts.catalogTtlMs ?? 60_000;
    this.#retryDelayMs = opts.retryDelayMs ?? 500;
    this.#now = opts.now ?? Date.now;
    this.#sleep = opts.sleep ?? defaultSleep;
  }

  /** The client's clock, so that a caller's time limit is counted on the same one. */
  now(): number {
    return this.#now();
  }

  // ---------------------------------------------------------------- HTTP

  async #request<T>(method: "GET" | "POST", path: string, opts: RequestOptions = {}): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, v);
    }
    const label = `${method} ${path}`;
    const tries = opts.retry === "get" ? 3 : opts.retry === "idempotent-post" ? 2 : 1;

    let lastError: unknown;
    // Whether a try of this request ended without the API's word on it: no
    // answer, or a server error. It may have been received all the same.
    let unanswered = false;
    for (let attempt = 1; attempt <= tries; attempt++) {
      if (attempt > 1) {
        const wait =
          lastError instanceof KunavoApiError && lastError.retryAfterSeconds != null
            ? Math.min(lastError.retryAfterSeconds * 1000, 10_000)
            : this.#retryDelayMs * 2 ** (attempt - 2);
        // No further try that the caller would no longer be there for.
        if (
          opts.deadline != null &&
          opts.deadline - this.#now() - wait < (opts.retryNeedsMs ?? 1_000)
        ) {
          throw lastError;
        }
        await this.#sleep(wait, opts.signal);
      }
      let timeoutMs = opts.timeoutMs ?? 60_000;
      if (opts.deadline != null) {
        const left = opts.deadline - this.#now();
        if (left <= 0) throw lastError ?? this.#notSent(label);
        timeoutMs = Math.min(timeoutMs, left);
      }
      try {
        return await this.#once<T>(method, url, label, opts, timeoutMs);
      } catch (err) {
        // A refusal of this try says nothing of an earlier one that went
        // unanswered: the error is marked, and is worded as the open
        // question it is, not as "nothing was made".
        if (unanswered && err instanceof KunavoApiError) err.earlierTryUnanswered = true;
        lastError = err;
        if (opts.signal?.aborted) throw err;
        const again =
          err instanceof KunavoNetworkError
            ? opts.retry === "get" || !err.timedOut
            : err instanceof KunavoApiError &&
              (err.retryable || (opts.retry === "idempotent-post" && err.repeatUnderKey));
        if (!again) throw err;
        // A try the API answered with "nothing was made, send it again under
        // the key" leaves no question behind it.
        if (
          err instanceof KunavoNetworkError
            ? !err.notSent
            : err instanceof KunavoApiError && err.status >= 500 && !err.repeatUnderKey
        ) {
          unanswered = true;
        }
      }
    }
    throw lastError;
  }

  async #once<T>(
    method: "GET" | "POST",
    url: URL,
    label: string,
    opts: RequestOptions,
    timeoutMs: number
  ): Promise<T> {
    const timeout = AbortSignal.timeout(Math.max(1, Math.round(timeoutMs)));
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;

    let res: Response;
    try {
      res = await this.#fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${this.#apiKey}`,
          accept: "application/json",
          "user-agent": this.#userAgent,
          ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
          ...opts.headers,
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal,
      });
    } catch (err) {
      // The caller's own cancellation is passed on as it is.
      if (opts.signal?.aborted) throw opts.signal.reason ?? err;
      throw this.#unreached(label, err, timeout);
    }

    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      if (opts.signal?.aborted) throw opts.signal.reason ?? err;
      throw this.#unreached(label, err, timeout);
    }

    let json: unknown = undefined;
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }

    if (!res.ok) {
      // The API's own error is an object with a message. A proxy's
      // {"error":"Gateway Timeout"} is not one.
      const given = json && typeof json === "object" ? (json as { error?: unknown }).error : null;
      const body =
        given && typeof given === "object" && typeof (given as KunavoErrorBody).message === "string"
          ? (given as KunavoErrorBody)
          : null;
      const retryAfter = Number(res.headers.get("retry-after"));
      throw new KunavoApiError({
        status: res.status,
        request: label,
        body,
        // An HTML page here means the base URL points somewhere that is not
        // the API (a missing /v1 on another host, a proxy's error page).
        fallbackMessage:
          body == null
            ? `The answer was not a Kunavo API error (HTTP ${res.status}). Check that the base URL is ${DEFAULT_BASE_URL}.`
            : undefined,
        retryAfterSeconds: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null,
      });
    }

    if (json === undefined) {
      throw new KunavoApiError({
        status: res.status,
        request: label,
        fallbackMessage: `The answer was not JSON. Check that the base URL is ${DEFAULT_BASE_URL}.`,
      });
    }
    return json as T;
  }

  /** A request that got no answer, as an error that cannot carry the key. */
  #unreached(label: string, cause: unknown, timeout: AbortSignal): KunavoNetworkError {
    return new KunavoNetworkError({
      request: label,
      cause,
      timedOut: isTimeout(cause, timeout),
      secret: this.#apiKey,
    });
  }

  /** A request that was not made, its caller's time being up already. */
  #notSent(label: string): KunavoNetworkError {
    return new KunavoNetworkError({ request: label, cause: null, timedOut: true, notSent: true });
  }

  /** `work`, for as long as the deadline allows; `work` itself goes on. */
  async #within<T>(deadline: number | undefined, work: Promise<T>, label: string): Promise<T> {
    if (deadline == null) return work;
    const left = deadline - this.#now();
    if (left <= 0) throw this.#notSent(label);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new KunavoNetworkError({ request: label, cause: null, timedOut: true })),
        left
      );
    });
    try {
      return await Promise.race([work, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** An answer that should be a task, or an error that says it was not. */
  #asTask(value: unknown, label: string): MediaTask {
    const t = value as Partial<MediaTask> | null;
    if (!t || typeof t !== "object" || typeof t.id !== "string" || typeof t.status !== "string") {
      throw new KunavoApiError({
        status: 200,
        request: label,
        fallbackMessage: `The answer was not a task. Check that the base URL is ${DEFAULT_BASE_URL}.`,
      });
    }
    return { ...t, id: t.id, status: t.status, model: typeof t.model === "string" ? t.model : "" };
  }

  // ------------------------------------------------------------- catalog

  /** The models the key can call right now, from GET /models. */
  async listModels(opts: TimeBounds & { refresh?: boolean } = {}): Promise<CatalogModel[]> {
    const cached = this.#catalog;
    if (!opts.refresh && cached && this.#now() - cached.at < this.#catalogTtlMs) {
      return cached.models;
    }
    // One fetch serves every caller that asks while it is under way, so it is
    // not tied to any one caller's cancellation or deadline; it has its own
    // time limit. A caller waits for it no longer than its own deadline.
    if (this.#catalogInFlight == null) {
      const fetching = this.#request<{ data?: ApiModel[] }>("GET", "/models", {
        retry: "get",
        timeoutMs: 15_000,
      })
        .then((body) => {
          const models = (Array.isArray(body.data) ? body.data : [])
            .filter((m): m is ApiModel => !!m && typeof m.id === "string")
            .map(toCatalogModel);
          this.#catalog = { at: this.#now(), models };
          return models;
        })
        .finally(() => {
          this.#catalogInFlight = null;
        });
      // A caller that stopped waiting leaves nobody to hear of a failure.
      fetching.catch(() => {});
      this.#catalogInFlight = fetching;
    }
    return this.#within(opts.deadline, this.#catalogInFlight, "GET /models");
  }

  /**
   * The model with this id on this endpoint, or a KunavoInputError that names
   * the models the endpoint does have. An id the cached list lacks is looked
   * up once more in a fresh list before it is refused: a model can be enabled
   * between two calls.
   */
  async requireModel(id: string, endpoint: Endpoint, bounds: TimeBounds = {}): Promise<CatalogModel> {
    const wanted = id.trim();
    const held = this.#catalog;
    let models = await this.listModels(bounds);
    let found = models.find((m) => m.id === wanted);
    // Only a list that was held from before is worth reading again.
    if (!found && held !== null && this.#catalog === held) {
      models = await this.listModels({ ...bounds, refresh: true });
      found = models.find((m) => m.id === wanted);
    }
    const onEndpoint = models.filter((m) => m.endpoint === endpoint).map((m) => m.id);
    const available =
      onEndpoint.length > 0
        ? `Models available for this right now: ${onEndpoint.join(", ")}.`
        : "No model is enabled for this right now.";
    if (!found) {
      throw new KunavoInputError(
        `Model "${wanted}" is not in Kunavo's live model list (it is unknown, disabled or paused). ${available}`
      );
    }
    if (found.endpoint !== endpoint) {
      throw new KunavoInputError(
        `Model "${wanted}" is a ${found.endpoint} model and cannot be used here. ${available}`
      );
    }
    return found;
  }

  // ----------------------------------------------------------------- chat

  /** POST /chat/completions, not streamed. Never repeated. */
  async chat(
    body: { model: string; messages: ChatMessage[]; max_tokens?: number },
    opts: SubmitOptions = {}
  ): Promise<ChatResponse> {
    return this.#request<ChatResponse>("POST", "/chat/completions", {
      body: { ...body, stream: false },
      signal: opts.signal,
      deadline: opts.deadline,
      timeoutMs: opts.timeoutMs ?? 290_000,
      retry: "never",
    });
  }

  // ---------------------------------------------------------------- media

  /**
   * POST /images/generations with async: true. Returns an img_ task. Sent
   * with the Idempotency-Key given, and so repeated like submitVideo: the
   * gateway reads the key on an image submit that hands back a task, and
   * answers a repeat with the task it already made.
   */
  async submitImage(
    body: Record<string, unknown>,
    opts: SubmitOptions & { idempotencyKey: string }
  ): Promise<MediaTask> {
    const label = "POST /images/generations";
    return this.#asTask(
      await this.#request<unknown>("POST", "/images/generations", {
        body: { ...body, async: true },
        headers: { "idempotency-key": opts.idempotencyKey },
        signal: opts.signal,
        deadline: opts.deadline,
        timeoutMs: opts.timeoutMs,
        retry: "idempotent-post",
        retryNeedsMs: opts.retryNeedsMs,
      }),
      label
    );
  }

  /** POST /images/edits with async: true. Returns an img_ task. Idempotent like submitImage. */
  async submitImageEdit(
    body: Record<string, unknown>,
    opts: SubmitOptions & { idempotencyKey: string }
  ): Promise<MediaTask> {
    const label = "POST /images/edits";
    return this.#asTask(
      await this.#request<unknown>("POST", "/images/edits", {
        body: { ...body, async: true },
        headers: { "idempotency-key": opts.idempotencyKey },
        signal: opts.signal,
        deadline: opts.deadline,
        timeoutMs: opts.timeoutMs,
        retry: "idempotent-post",
        retryNeedsMs: opts.retryNeedsMs,
      }),
      label
    );
  }

  /**
   * POST /videos. Returns a vid_ task. Sent with the Idempotency-Key given,
   * under which the gateway answers a repeat with the task it already made.
   */
  async submitVideo(
    body: Record<string, unknown>,
    opts: SubmitOptions & { idempotencyKey: string }
  ): Promise<MediaTask> {
    const label = "POST /videos";
    return this.#asTask(
      await this.#request<unknown>("POST", "/videos", {
        body,
        headers: { "idempotency-key": opts.idempotencyKey },
        signal: opts.signal,
        deadline: opts.deadline,
        timeoutMs: opts.timeoutMs,
        retry: "idempotent-post",
        retryNeedsMs: opts.retryNeedsMs,
      }),
      label
    );
  }

  /** POST /audio/music/jobs. Returns a msc_ task. Idempotent like submitVideo. */
  async submitMusic(
    body: Record<string, unknown>,
    opts: SubmitOptions & { idempotencyKey: string }
  ): Promise<MediaTask> {
    const label = "POST /audio/music/jobs";
    return this.#asTask(
      await this.#request<unknown>("POST", "/audio/music/jobs", {
        body,
        headers: { "idempotency-key": opts.idempotencyKey },
        signal: opts.signal,
        deadline: opts.deadline,
        timeoutMs: opts.timeoutMs,
        retry: "idempotent-post",
        retryNeedsMs: opts.retryNeedsMs,
      }),
      label
    );
  }

  /** The route of a task id, or a KunavoInputError for an id that is none. */
  #taskPath(id: string): string {
    const taskId = id.trim();
    const route = TASK_ROUTES.find((r) => taskId.startsWith(r.prefix));
    if (!route) {
      throw new KunavoInputError(
        `"${taskId}" is not a Kunavo task id. Task ids start with img_ (image), vid_ (video) or msc_ (music).`
      );
    }
    return route.path + encodeURIComponent(taskId);
  }

  /** The current state of an img_, vid_ or msc_ task. */
  async getTask(
    id: string,
    opts: TimeBounds & { timeoutMs?: number; once?: boolean } = {}
  ): Promise<MediaTask> {
    const path = this.#taskPath(id);
    return this.#asTask(
      await this.#request<unknown>("GET", path, {
        signal: opts.signal,
        deadline: opts.deadline,
        timeoutMs: opts.timeoutMs ?? 15_000,
        retry: opts.once ? "never" : "get",
      }),
      `GET ${path}`
    );
  }

  /**
   * Poll a task until it is completed or failed, or until `waitMs` has
   * passed, and return its last known state either way. The first poll comes
   * after `firstDelayMs`; the wait then grows by half each time, up to 15 s.
   *
   * It never throws the task away. A poll that gets no answer, or a 5xx, says
   * nothing about the task and the next one is waited for; a poll the API
   * refuses ends the wait. In both cases `unread` is the last such error and
   * `task` is the task as it was last seen. Only the caller's own
   * cancellation is thrown.
   */
  async waitForTask(
    task: MediaTask,
    opts: {
      waitMs: number;
      firstDelayMs?: number;
      signal?: AbortSignal;
      onPoll?: (task: MediaTask, elapsedMs: number) => void | Promise<void>;
    }
  ): Promise<{ task: MediaTask; unread: unknown | null }> {
    const started = this.#now();
    let current = task;
    let unread: unknown | null = null;
    let delay = opts.firstDelayMs ?? 5_000;
    while (!isTerminal(current)) {
      const remaining = opts.waitMs - (this.#now() - started);
      if (remaining <= 0) break;
      await this.#sleep(Math.min(delay, remaining), opts.signal);
      const left = opts.waitMs - (this.#now() - started);
      try {
        current = await this.getTask(current.id, {
          signal: opts.signal,
          // One try, and no longer than the wait has left (a second at least).
          timeoutMs: Math.max(1_000, Math.min(10_000, left)),
          once: true,
        });
        unread = null;
        await opts.onPoll?.(current, this.#now() - started);
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        unread = err;
        if (!saidNothing(err)) break;
      }
      delay = Math.min(Math.round(delay * 1.5), 15_000);
    }
    return { task: current, unread };
  }

  // -------------------------------------------------------------- balance

  /**
   * GET /balance: the account's wallet, what its running tasks hold, and the
   * monthly limits that bind the key. The answer as it came; toBalance
   * (balance.ts) reads it.
   */
  async getBalance(opts: TimeBounds = {}): Promise<unknown> {
    return this.#request<unknown>("GET", "/balance", {
      signal: opts.signal,
      deadline: opts.deadline,
      timeoutMs: 15_000,
      retry: "get",
    });
  }

  // ---------------------------------------------------------------- usage

  /** GET /usage: this key's own requests, tokens and cost. */
  async getUsage(
    query: { start_date: string; end_date: string; bucket?: "day" | "hour"; group_by?: "model" },
    opts: TimeBounds = {}
  ): Promise<UsageResponse> {
    return this.#request<UsageResponse>("GET", "/usage", {
      query,
      signal: opts.signal,
      deadline: opts.deadline,
      timeoutMs: 15_000,
      retry: "get",
    });
  }
}

export function isTerminal(task: Pick<MediaTask, "status">): boolean {
  return task.status === "completed" || task.status === "failed";
}
