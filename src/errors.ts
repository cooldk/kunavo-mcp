/**
 * Errors the Kunavo API answers with, and how they are worded for an agent.
 *
 * Every non-2xx answer of the gateway is OpenAI-shaped:
 *   {"error":{"message":"...","type":"...","code":"...","param":null}}
 * A wallet refusal (402) carries more: code "insufficient_balance",
 * balance_usd, needed_usd, topup_url and auto_recharge_url, and a Retry-After
 * header while an auto-recharge is in flight.
 *
 * The wording matters because of what an agent does next. A request the API
 * refused (a 4xx) made nothing and cost nothing. A submit that got no answer,
 * or a 5xx, may have been received all the same: the route can fail after it
 * has made the task. Telling an agent "that failed, try again" there is how a
 * user pays for two. Two answers of the task submits are the exception both
 * ways (repeatUnderKey): a 503 that says nothing was sent, and a 409 that a
 * key is still in use, each to be sent again under its key; and so is the 504
 * that a gateway from before 2026-10-19 gives when nothing was made.
 */

export type KunavoErrorBody = {
  message?: unknown;
  type?: unknown;
  code?: unknown;
  param?: unknown;
  balance_usd?: unknown;
  needed_usd?: unknown;
  topup_url?: unknown;
  auto_recharge_url?: unknown;
};

export class KunavoApiError extends Error {
  override readonly name = "KunavoApiError";
  readonly status: number;
  readonly type: string | null;
  readonly code: string | null;
  readonly param: string | null;
  /** Wallet balance in USD, on a 402 with code insufficient_balance. */
  readonly balanceUsd: number | null;
  /** What the refused request would have reserved, in USD. */
  readonly neededUsd: number | null;
  readonly topupUrl: string | null;
  readonly autoRechargeUrl: string | null;
  /** Seconds from the Retry-After header, when the gateway sent one. */
  readonly retryAfterSeconds: number | null;
  /** "GET /models": the call that was refused. */
  readonly request: string;
  /**
   * Whether the answer was an error object of the Kunavo API itself. False
   * for anything else that came back in its place: a proxy's error page, a
   * body that is not JSON.
   */
  readonly fromApi: boolean;
  /**
   * Set when this answer came to a second try of a request whose first try
   * got no answer, or a server error. The refusal is then of the second try
   * only: what the first one did is as unknown as it was.
   */
  earlierTryUnanswered = false;

  constructor(opts: {
    status: number;
    request: string;
    body?: KunavoErrorBody | null;
    fallbackMessage?: string;
    retryAfterSeconds?: number | null;
  }) {
    const b = opts.body ?? {};
    const message =
      typeof b.message === "string" && b.message.length > 0
        ? b.message
        : (opts.fallbackMessage ?? `HTTP ${opts.status}`);
    super(message);
    this.status = opts.status;
    this.request = opts.request;
    this.fromApi = opts.body != null;
    this.type = typeof b.type === "string" ? b.type : null;
    this.code = typeof b.code === "string" ? b.code : null;
    this.param = typeof b.param === "string" ? b.param : null;
    this.balanceUsd = typeof b.balance_usd === "number" ? b.balance_usd : null;
    this.neededUsd = typeof b.needed_usd === "number" ? b.needed_usd : null;
    this.topupUrl = typeof b.topup_url === "string" ? b.topup_url : null;
    this.autoRechargeUrl =
      typeof b.auto_recharge_url === "string" ? b.auto_recharge_url : null;
    this.retryAfterSeconds = opts.retryAfterSeconds ?? null;
  }

  /** A status the same request may succeed on later: 408, 429 and 5xx. */
  get retryable(): boolean {
    return this.status === 408 || this.status === 429 || this.status >= 500;
  }

  /**
   * An answer of the API's task submits that made nothing and asks for the
   * same request again, under the same Idempotency-Key, in a minute: 503
   * upstream_unavailable (the provider has not been confirming tasks, and the
   * submit was not sent to it) and 409 idempotency_key_in_use (another
   * request under the key is still being submitted, and its task answers the
   * repeat). And 504 upstream_timeout, which a gateway from before
   * 2026-10-19 gives for a submit the provider did not confirm within 120 s
   * (none was recorded or charged). The gateway now answers such a submit
   * with its task, which completes if the provider made it and otherwise
   * fails at no charge (upstream_unconfirmed).
   */
  get repeatUnderKey(): boolean {
    if (!this.fromApi) return false;
    return (
      (this.status === 504 && this.code === "upstream_timeout") ||
      (this.status === 503 && this.code === "upstream_unavailable") ||
      (this.status === 409 && this.code === "idempotency_key_in_use")
    );
  }

  /**
   * A refusal the API makes before it does anything: a 4xx. Nothing was made
   * and nothing was charged. A 5xx is not one: a route can fail after it has
   * created the task. (Of a request that was sent twice it speaks for the
   * second try only: see `earlierTryUnanswered`.)
   */
  get refusedBeforeActing(): boolean {
    return this.status >= 400 && this.status < 500;
  }
}

/** The request never got an HTTP answer: DNS, connection, TLS or a timeout. */
export class KunavoNetworkError extends Error {
  override readonly name = "KunavoNetworkError";
  readonly request: string;
  readonly timedOut: boolean;
  /** True when the request was not made at all, the caller's time being up. */
  readonly notSent: boolean;

  constructor(opts: {
    request: string;
    cause: unknown;
    timedOut: boolean;
    secret?: string;
    notSent?: boolean;
  }) {
    const said = opts.cause instanceof Error ? opts.cause.message : String(opts.cause);
    // A runtime's error can quote the header it refused. The key must not
    // travel in an error text, whatever produced it.
    const reason = opts.secret ? said.split(opts.secret).join("[API key]") : said;
    super(
      opts.notSent
        ? `Not sent, the time for this call being up (${opts.request})`
        : opts.timedOut
          ? `No answer from the Kunavo API within the time limit (${opts.request})`
          : `Could not reach the Kunavo API (${opts.request}): ${reason}`
    );
    this.request = opts.request;
    this.timedOut = opts.timedOut;
    this.notSent = opts.notSent === true;
    // The original error is not kept: it is where the key could be.
  }
}

/** A request the server refuses before calling the API. */
export class KunavoInputError extends Error {
  override readonly name = "KunavoInputError";
}

const usd = (n: number): string => {
  // A refused call's hold is often a fraction of a cent: keep six decimals
  // and drop the zeros a dollar amount does not need.
  const s = n.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
  const [whole, frac = ""] = s.split(".");
  return `$${whole}.${frac.padEnd(2, "0")}`;
};

/** What a refusal (4xx) means and what to do about it. */
function describeRefusal(err: KunavoApiError): string {
  const where = `${err.request} answered ${err.status}`;
  switch (err.status) {
    case 401:
      return `${where}: the Kunavo API key is missing or not valid. Set KUNAVO_API_KEY to a key from https://kunavo.com/app/keys (keys start with sk-kn-). Do not retry with the same key.`;
    case 402: {
      if (err.code === "insufficient_balance") {
        const gap =
          err.balanceUsd != null && err.neededUsd != null
            ? ` The wallet holds ${usd(err.balanceUsd)} and this request reserves ${usd(err.neededUsd)}.`
            : "";
        const wait =
          err.retryAfterSeconds != null
            ? ` An auto-recharge is in progress: retry in ${err.retryAfterSeconds} s.`
            : " Do not retry until the balance is topped up.";
        const link = err.topupUrl ? ` Top up: ${err.topupUrl}` : "";
        return `${where}: ${err.message}${gap}${wait}${link}`;
      }
      // A monthly cap on the key or the account, or a wallet refusal that
      // carried no figures. The message says which and where to change it;
      // get_balance says how much is left under each.
      return `${where}: ${err.message} get_balance shows what is left under each monthly limit. Do not retry until that is resolved.`;
    }
    case 429:
      return `${where}: rate limited. ${err.message} Nothing was made or charged. Retry after a short wait${
        err.retryAfterSeconds != null ? ` (${err.retryAfterSeconds} s)` : ""
      }.`;
    case 403:
    case 404:
      return `${where}: ${err.message}`;
    default:
      if (err.param === "Idempotency-Key") {
        // The tools take it as idempotency_key.
        return `${where}: ${err.message} Nothing was made or charged. Call the tool again with a new idempotency_key, or with none.`;
      }
      return `${where}: ${err.message}${err.param ? ` (parameter: ${err.param})` : ""} Fix the request before sending it again.`;
  }
}

/**
 * An error from a call that reads and changes nothing (the model list, a
 * task's state, usage): one paragraph an agent can act on. Never contains
 * the API key.
 */
export function describeError(err: unknown): string {
  if (err instanceof KunavoInputError) return err.message;
  if (err instanceof KunavoNetworkError) return `${err.message}. This call only reads; it can be tried again.`;
  if (err instanceof KunavoApiError) {
    if (err.refusedBeforeActing) return describeRefusal(err);
    return `${err.request} answered ${err.status}: ${err.message} This call only reads; it can be tried again after a short wait.`;
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * An error from what a tool does before it sends its paid request: reading
 * the model list, reading a source image. Whatever went wrong there, the
 * request itself did not go out, and the text says so.
 */
export function describePrepareError(err: unknown): string {
  if (err instanceof KunavoInputError) return err.message;
  return `${describeError(err)} The request itself was not sent: nothing was made or charged.`;
}

/** What a paid call was for, and what makes repeating it safe if anything does. */
export type SpendContext =
  | { kind: "chat" }
  | { kind: "image" | "video" | "music"; idempotencyKey: string; tool: string };

/**
 * An error from a call that spends the balance. A refusal is worded as one.
 * Anything else leaves it unknown whether the request was received, and the
 * text says what follows from that, instead of saying "retry".
 */
export function describeSpendError(err: unknown, ctx: SpendContext): string {
  if (err instanceof KunavoInputError) return err.message;
  if (err instanceof KunavoNetworkError && err.notSent) return `${err.message}. Nothing was made or charged.`;
  // Made nothing, and asks for the request again under its key.
  if (err instanceof KunavoApiError && err.repeatUnderKey && ctx.kind !== "chat") {
    const thing = ctx.kind === "music" ? "song" : ctx.kind;
    const said = err.message.replace(/[.\s]+$/, "");
    const earlier = err.earlierTryUnanswered
      ? ` That was the second try: the first ended without an answer, and may have started the ${thing}.`
      : "";
    return (
      `${err.request} answered ${err.status}: ${said}. This answer made nothing and charged nothing.${earlier} ` +
      `In a minute, call ${ctx.tool} again with the same arguments and idempotency_key "${ctx.idempotencyKey}": ` +
      "the API answers it with the task the key has, and starts one only if there is none."
    );
  }
  // A refusal settles it, unless an earlier try of the same request went
  // unanswered: that one may have been received, whatever this one was told.
  if (err instanceof KunavoApiError && err.refusedBeforeActing && !err.earlierTryUnanswered) {
    return describeRefusal(err);
  }

  const said =
    err instanceof KunavoApiError
      ? err.earlierTryUnanswered
        ? `${err.request} was sent twice. The first try ended without an answer, or with a server error, and the second was answered ${err.status}: ${err.message}`
        : `${err.request} answered ${err.status}: ${err.message}`
      : err instanceof Error
        ? err.message
        : String(err);
  // One full stop, whether or not the message brought its own.
  const what = said.replace(/[.\s]+$/, "");

  if (ctx.kind !== "chat") {
    const thing = ctx.kind === "music" ? "song" : ctx.kind;
    return (
      `${what}. It is not known whether the ${thing} was started. ` +
      `To find out without starting a second one, call ${ctx.tool} again with the same arguments and ` +
      `idempotency_key "${ctx.idempotencyKey}": the API answers a key it has seen on this account with the task ` +
      "it made for it, and starts one only if there is none."
    );
  }
  // Chat. An error object of the API itself is a call that failed, and a
  // failed call is not billed. Anything else leaves the outcome open: no
  // answer, or an answer from something in front of the API, which can come
  // while the API is still at work on the call.
  if (err instanceof KunavoApiError && err.fromApi) {
    return `${what}. Kunavo or the model's provider failed, and a call that fails is not billed. It can be sent again after a short wait.`;
  }
  return (
    `${what}. It is not known whether the request was answered. If it was, its tokens are charged, ` +
    "and get_usage counts the call. Sending it again is a new call."
  );
}
