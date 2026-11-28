/**
 * The Kunavo MCP server: nine tools over the Kunavo API, one resource and
 * three prompts.
 *
 * Nothing here knows a model's name. The catalog, with prices, is read from
 * GET /v1/models, which lists only what the key can call at that moment. A
 * tool that takes a `model` checks it against that list before it spends
 * anything: that the model is there, that it is on the tool's endpoint, that
 * it has the capability the request needs, and that a tier field it is sent
 * is the one it is priced by. The API refuses each of these with a 400 that
 * names the field, so the checks save the round trip and nothing else, and
 * they go by the same list the API does. Everything else the API refuses
 * (more images than a model takes, a tier value it does not read, a shape the
 * model does not offer) is left to it, and its 400 is passed on with its
 * message.
 *
 * Image, video and music generation is submitted as a task and polled, never
 * held on one long request. An MCP client gives a tool call about a minute,
 * so every tool here is over within TOOL_BUDGET_MS whatever the API does: a
 * call the client has given up on can still have submitted something, and
 * then nobody holds the task's id. Each tool hands its deadline to every
 * request it makes, the tries of a repeated request included.
 *
 * A tool that spends keeps apart what it does before its paid request (the
 * model list, a source image) and the request itself. What fails before is
 * said to have sent nothing; what fails after is said to leave the outcome
 * open, unless the API refused.
 *
 * Once a task exists its id is always in the answer, finished or not, and
 * whatever happened to the polls; `get_task` picks it up again.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type {
  CallToolResult,
  ServerNotification,
  ServerRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { balanceText, HOW_TO_READ, toBalance } from "./balance.js";
import { capabilitiesListed, ENDPOINTS, formatUsd, modelPageUrl, type CatalogModel, type Price } from "./catalog.js";
import {
  DEFAULT_BASE_URL,
  isHeaderSafe,
  isTerminal,
  newIdempotencyKey,
  taskKindOf,
  type KunavoClient,
  type MediaTask,
  type TaskKind,
  type TimeBounds,
  type UsageRow,
} from "./client.js";
import {
  describeError,
  describePrepareError,
  describeSpendError,
  KunavoApiError,
  KunavoInputError,
  type SpendContext,
} from "./errors.js";
import { resolveImageInput } from "./local-image.js";
import { tierFault, type TierArguments } from "./tiers.js";
import { SERVER_NAME, VERSION } from "./version.js";

export type KunavoServerOptions = {
  /**
   * The API client, or a function that returns it. A function may throw a
   * KunavoInputError (no API key configured): the server still starts and
   * lists its tools, and each call answers with that message.
   */
  client: KunavoClient | (() => KunavoClient);
  /**
   * Whether a tool may read an image from a local path. True for a server on
   * the user's own machine (stdio), false for one reached over HTTP.
   */
  allowLocalFiles: boolean;
  /** The times a tool call keeps to. Left out everywhere but in tests. */
  budget?: Partial<ToolBudget>;
  /** What reads a source image. Left out everywhere but in tests. */
  readImage?: typeof resolveImageInput;
};

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

/** The longest a tool waits for a task before returning it unfinished. */
export const MAX_WAIT_SECONDS = 45;

/**
 * A tool call is over within this long, whatever the API does. MCP clients
 * give a tool call 60 seconds by default.
 */
export const TOOL_BUDGET_MS = 55_000;

/** The times a tool call keeps to, in milliseconds. */
export type ToolBudget = {
  /** The whole call. */
  toolMs: number;
  /** The longest a submit is given to be answered. */
  submitMs: number;
  /** Left of the call's time for writing the answer. */
  answerMarginMs: number;
  /** With less than this left, nothing paid is sent any more, a second try included. */
  minToSubmitMs: number;
  /** What the chat tool may take on top of its timeout_seconds. */
  chatOverheadMs: number;
};

export const DEFAULT_BUDGET: ToolBudget = {
  toolMs: TOOL_BUDGET_MS,
  submitMs: 25_000,
  answerMarginMs: 2_000,
  minToSubmitMs: 8_000,
  chatOverheadMs: 5_000,
};

const INSTRUCTIONS = [
  "Kunavo is an AI API gateway: text models and image, video and music models from several providers, billed per use from one prepaid balance.",
  "Call list_models first. It is the live catalog with listed prices in USD; pass a model's `id` as `model`, to the tool its `endpoint` names (chat → chat, image → generate_image, image_edit → edit_image, video → generate_video, audio_music → generate_music). Do not guess model ids. A model priced by tier lists every tier with its price under `tiers`: send one of those ids in the field `tiers.parameter` names. A video model priced per second lists the clip lengths it takes under `duration_seconds`.",
  "Every tool except list_models, get_balance, get_task and get_usage spends the user's balance. Say what a request costs at the listed price before you send an expensive one (video is the dearest), and call get_balance to see that it fits. The amount actually charged is what get_usage reports afterwards; it can differ from the listed price.",
  "Media is generated as a task. A tool returns either the finished result or a task id with a status; poll an unfinished task with get_task, a few seconds apart, until it is completed or failed. Do not submit the request again while its task is still running: a second submit is a second charge.",
  "If a tool that makes an image or starts a video or a song fails without a clear refusal, repeat it with the same arguments and the idempotency_key its answer gives: the API then returns the task it already made instead of making another.",
  "get_balance says what this key can spend right now: the account's wallet, what its running tasks hold, what is available, and what is left under a monthly limit. A request whose estimate is more than what is available is refused (402); with auto-recharge on, the wallet may first be refilled from the saved payment method, but only when its balance is under the threshold the account's owner set. One whose estimate is more than what is left under a monthly limit is refused too, as the API counts it: near a limit a request under what is left can be refused, or one over it admitted by as much as was charged in the last minute. A refusal for a monthly limit says in its message which limit it was; get_balance shows what is left under each. get_usage reports what this API key has spent.",
].join("\n");

// ------------------------------------------------------------ result helpers

function ok(text: string, structured: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text }], structuredContent: structured };
}

const failed = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });

/**
 * While `work` runs, tell the client it is still running, if the client asked
 * to be told (a progress token on the request). A client that resets its
 * timeout on progress then waits as long as the work takes.
 */
async function withProgress<T>(
  extra: Extra,
  message: string,
  work: (report: (note: string) => Promise<void>) => Promise<T>
): Promise<T> {
  const token = extra._meta?.progressToken;
  let tick = 0;
  const report = async (note: string): Promise<void> => {
    if (token === undefined) return;
    tick += 1;
    try {
      await extra.sendNotification({
        method: "notifications/progress",
        params: { progressToken: token, progress: tick, message: note },
      });
    } catch {
      // A client that has gone away is found out by the request's own signal.
    }
  };
  if (token === undefined) return work(report);
  const timer = setInterval(() => void report(message), 10_000);
  try {
    return await work(report);
  } finally {
    clearInterval(timer);
  }
}

const isoOrNull = (seconds: number | null | undefined): string | null =>
  typeof seconds === "number" && Number.isFinite(seconds)
    ? new Date(seconds * 1000).toISOString()
    : null;

// --------------------------------------------------------------- task output

const taskOutputShape = {
  id: z.string().describe("Task id: img_… (image), vid_… (video) or msc_… (music)."),
  kind: z.enum(["image", "video", "music"]),
  status: z
    .string()
    .describe("queued, in_progress, completed or failed. Anything else is a task that is not finished."),
  model: z.string(),
  urls: z
    .array(z.string())
    .describe("Result files once completed: the images, the video, or the audio of each track."),
  tracks: z
    .array(
      z.object({
        url: z.string().optional().describe("The track's audio."),
        stream_url: z
          .string()
          .optional()
          .describe("The model provider's own streaming address. It is temporary, whatever `archived` says."),
        image_url: z.string().optional().describe("The track's cover image."),
      })
    )
    .optional()
    .describe("Music only: one entry for each track."),
  duration_seconds: z.number().nullable().optional().describe("Video only."),
  resolution: z.string().nullable().optional().describe("Video only."),
  archived: z
    .boolean()
    .nullable()
    .describe(
      "true: every URL in `urls` is Kunavo's own copy and does not expire. false: a file could not be archived and its URL is the model provider's temporary one. null until completed."
    ),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  stalled: z
    .boolean()
    .describe("true when the task has gone longer than expected without finishing."),
  created_at: z.string().nullable(),
  completed_at: z.string().nullable(),
  pollable_until: z
    .string()
    .nullable()
    .describe("The task can be read with get_task at least until then."),
  idempotency_key: z
    .string()
    .optional()
    .describe(
      "The key this task was started under, in the answer of the tool that started it (get_task does not know it). Calling that tool again with it and the same arguments returns this task."
    ),
  next_step: z.string().describe("What to do with this result."),
};

type TaskOutput = {
  id: string;
  kind: TaskKind;
  status: string;
  model: string;
  urls: string[];
  tracks?: Array<{ url?: string; stream_url?: string; image_url?: string }>;
  duration_seconds?: number | null;
  resolution?: string | null;
  archived: boolean | null;
  error: { code: string; message: string } | null;
  stalled: boolean;
  created_at: string | null;
  completed_at: string | null;
  pollable_until: string | null;
  idempotency_key?: string;
  next_step: string;
};

const NOUN: Record<TaskKind, string> = { image: "Image", video: "Video", music: "Music" };

/**
 * A task as a tool reports it. `unread` is the error of the last poll when it
 * could not be read: the task is then reported as it was last seen, with that
 * said, and never dropped.
 */
function toTaskOutput(task: MediaTask, opts: { unread?: unknown; idempotencyKey?: string } = {}): TaskOutput {
  const kind = taskKindOf(task.id) ?? "image";
  const out = task.output ?? null;
  const tracks =
    kind === "music" && out && Array.isArray(out.tracks)
      ? out.tracks.map((t) => ({
          ...(typeof t.url === "string" ? { url: t.url } : {}),
          ...(typeof t.stream_url === "string" ? { stream_url: t.stream_url } : {}),
          ...(typeof t.image_url === "string" ? { image_url: t.image_url } : {}),
        }))
      : undefined;

  let urls: string[] = [];
  if (out) {
    if (kind === "music") {
      urls = (tracks ?? []).flatMap((t) => (t.url ? [t.url] : []));
    } else if (Array.isArray(out.urls) && out.urls.length > 0) {
      urls = out.urls.filter((u): u is string => typeof u === "string" && u.length > 0);
    } else if (typeof out.url === "string" && out.url.length > 0) {
      urls = [out.url];
    }
  }

  const completed = task.status === "completed";
  const archived = completed && out ? out.archived !== false : null;
  const again = "Call get_task with this id; do not submit the request again.";

  let next: string;
  if (task.status === "failed") {
    // A key that started a task goes on answering with that task, failed or
    // not: a changed request under the old key is refused, and the same
    // request gets this one back.
    const newKey = opts.idempotencyKey
      ? ` Use a new idempotency_key with it: "${opts.idempotencyKey}" now answers with this failed task.`
      : " If it was started under an idempotency_key, use a new one: the old one answers with this failed task.";
    // The provider never confirmed the task (the API heard no answer to its
    // submit, and nothing tied a task to it since): nothing in the request
    // was at fault.
    next =
      task.error?.code === "upstream_unconfirmed"
        ? `The task failed and was not charged: the model's provider never confirmed it. The same request may be sent again.${newKey}`
        : `The task failed and was not charged. Change the request before sending it again.${newKey}`;
  } else if (completed && urls.length === 0) {
    next = "The API reports the task completed but gave no file URL. Call get_task with this id once more; do not submit the request again.";
  } else if (completed) {
    next =
      archived === false
        ? "Done. At least one URL is the model provider's temporary copy: download it now if it has to be kept."
        : kind === "music"
          ? "Done. Each track's audio URL is Kunavo's own copy and does not expire."
          : "Done. The URLs are Kunavo's own copies and do not expire.";
  } else if (opts.unread != null) {
    next = `The task exists, but its status could not be read just now (${describeError(opts.unread)}). Wait a little, then: ${again}`;
  } else if (task.stalled) {
    next = `Still ${task.status}, and for longer than expected. In about a minute: ${again}`;
  } else {
    next = `Still ${task.status}. In a few seconds: ${again}`;
  }

  return {
    id: task.id,
    kind,
    status: task.status,
    model: task.model,
    urls,
    ...(tracks ? { tracks } : {}),
    ...(kind === "video"
      ? {
          // As the output schema has them, whatever the API sent: an answer
          // the schema refuses would cost the caller the task's id.
          duration_seconds: typeof out?.duration_seconds === "number" ? out.duration_seconds : null,
          resolution: typeof out?.resolution === "string" ? out.resolution : null,
        }
      : {}),
    archived,
    error:
      task.status === "failed"
        ? {
            code: typeof task.error?.code === "string" ? task.error.code : "task_failed",
            message: typeof task.error?.message === "string" ? task.error.message : "The task failed.",
          }
        : null,
    stalled: task.stalled === true,
    created_at: isoOrNull(task.created_at),
    completed_at: isoOrNull(task.completed_at),
    pollable_until: isoOrNull(task.expires_at),
    ...(opts.idempotencyKey ? { idempotency_key: opts.idempotencyKey } : {}),
    next_step: next,
  };
}

function taskText(t: TaskOutput): string {
  const head = `${NOUN[t.kind]} task ${t.id} (${t.model}): ${t.status}.`;
  if (t.status === "failed") {
    return `${head}\n${t.error?.code}: ${t.error?.message}\n${t.next_step}`;
  }
  if (t.status === "completed") {
    const lines = [head];
    if (t.kind === "music" && t.tracks) {
      t.tracks.forEach((track, i) => {
        lines.push(`Track ${i + 1}: ${track.url ?? "(no audio URL)"}`);
        if (track.image_url) lines.push(`  cover: ${track.image_url}`);
      });
    } else {
      lines.push(...t.urls);
      if (t.kind === "video") {
        const facts = [
          t.duration_seconds != null ? `${t.duration_seconds} s` : null,
          t.resolution,
        ].filter(Boolean);
        if (facts.length > 0) lines.push(facts.join(", "));
      }
    }
    lines.push(t.next_step);
    return lines.join("\n");
  }
  return `${head}\n${t.next_step}`;
}

/**
 * A task as a tool result. For the tool that asked for the image, clip or
 * song, a failed task is a failed call (`failedIsError`): the agent must not
 * read on as if it had a result. For get_task, which was asked for a state,
 * "failed" is the answer and not an error.
 */
function taskResult(
  task: MediaTask,
  opts: { failedIsError: boolean; unread?: unknown; idempotencyKey?: string }
): CallToolResult {
  const t = toTaskOutput(task, opts);
  const result = ok(taskText(t), t);
  if (opts.failedIsError && t.status === "failed") result.isError = true;
  return result;
}

const waitSeconds = (fallback: number) =>
  z
    .number()
    .int()
    .min(0)
    .max(MAX_WAIT_SECONDS)
    .default(fallback)
    .describe(
      `How long to wait for the result before returning, in seconds (0 to ${MAX_WAIT_SECONDS}, default ${fallback}). An unfinished task is returned with its id.`
    );

const idempotencyKey = z
  .string()
  .min(1)
  .max(128)
  .refine(isHeaderSafe, "letters, digits and punctuation only, no blanks")
  .optional()
  .describe(
    "Any string of your own, 128 characters at most. Calling again with the same one and the same arguments returns the task that call started instead of starting, and charging, another. A key stands for one request for as long as the API keeps its task: the API refuses it for a request on another tool, for another model or with other arguments, so use a new one for each new request. When left out, one is made and given back in the answer."
  );

/**
 * The most images one tool call carries. How many a model takes is its own
 * limit, max_input_images or max_reference_images in list_models, which the
 * API holds a request to; this is only a ceiling on the call.
 */
const MOST_IMAGES = 50;

/** A source image as a tool takes it. */
const imageRef = (allowLocalFiles: boolean) =>
  allowLocalFiles
    ? "An https:// URL, or the path of a local PNG, JPEG, WebP or GIF file (25 MB at most), which is uploaded for you."
    : "An https:// URL the model can fetch.";

/** What a request asks of a model, by the capability the catalog lists for it. */
type Need = { capability: string; forWhat: string; because?: string };

const REFUSED_BY_THE_API =
  "The API refuses such a request with a 400, so it was not sent: nothing was made or charged.";

const PAID = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const FREE = { readOnlyHint: true, idempotentHint: true, openWorldHint: true };

// -------------------------------------------------------------------- server

export function createKunavoServer(opts: KunavoServerOptions): McpServer {
  const { allowLocalFiles } = opts;
  const budget: ToolBudget = { ...DEFAULT_BUDGET, ...opts.budget };
  const kunavo = (): KunavoClient =>
    typeof opts.client === "function" ? opts.client() : opts.client;

  const server = new McpServer(
    { name: SERVER_NAME, title: "Kunavo", version: VERSION, websiteUrl: "https://kunavo.com" },
    { instructions: INSTRUCTIONS }
  );

  /**
   * The source images as the API takes them, read within the call's time: a
   * file on a disk that does not answer must not hold the call past its end.
   */
  const images = async (refs: string[], deadline: number): Promise<string[]> => {
    const read = opts.readImage ?? resolveImageInput;
    const reading = Promise.all(refs.map((r) => read(r, { allowLocalFiles })));
    // Nobody is left to hear of a read that fails after the call gave up on it.
    reading.catch(() => {});
    const left = answerBy(deadline) - clock();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new KunavoInputError(
              "Reading the source image took longer than this tool call has. Nothing was sent or charged. Pass the image as an https:// URL, or call the tool again."
            )
          ),
        Math.max(0, left)
      );
    });
    try {
      return await Promise.race([reading, late]);
    } finally {
      clearTimeout(timer);
    }
  };

  /**
   * The model, checked against the live list: there, on this endpoint, and
   * listed with every capability the request needs. The API holds a request
   * to the same list and refuses what it does not say a model takes; asking
   * the list first saves the round trip, and names the models that do take
   * it.
   */
  const modelFor = async (
    id: string,
    endpoint: (typeof ENDPOINTS)[number],
    needs: Need[],
    bounds: TimeBounds
  ): Promise<CatalogModel> => {
    const client = kunavo();
    const model = await client.requireModel(id, endpoint, bounds);
    // An entry that does not say what the model takes refuses nothing.
    if (!capabilitiesListed(model)) return model;
    for (const need of needs) {
      if (model.capabilities.includes(need.capability)) continue;
      const others = (await client.listModels(bounds))
        .filter((m) => m.endpoint === endpoint && m.capabilities.includes(need.capability))
        .map((m) => m.id);
      throw new KunavoInputError(
        `Model "${model.id}" is not listed with the "${need.capability}" capability, which taking ${need.forWhat} requires. ` +
          `${need.because ?? REFUSED_BY_THE_API} ` +
          (others.length > 0
            ? `Models listed with it: ${others.join(", ")}.`
            : "No model on this endpoint is listed with it right now.")
      );
    }
    return model;
  };

  /** What a tier's price is for, in words: "per image", "per second of video". */
  const perUnit = (price: Price): string =>
    price.unit === "per_second"
      ? "per second of video"
      : price.unit === "per_image"
        ? "per image"
        : price.unit === "per_video"
          ? "per video"
          : price.unit === "per_song"
            ? "per song"
            : "per call";

  /**
   * Refuse, before anything is sent, a tier field the model is not priced by
   * (tiers.ts), which the API refuses too. A value in the right field is
   * left to the API, which reads some that the list does not give (another
   * case, a second name of a tier) and refuses the rest with the tiers in its
   * message.
   */
  const checkTier = (model: CatalogModel, given: TierArguments): void => {
    const fault = tierFault(model, given, (usd) => `${formatUsd(usd)} ${perUnit(model.price)}`);
    if (fault) throw new KunavoInputError(fault);
  };

  /** The client's clock, or the system's while there is no client (no API key). */
  const clock = (): number => {
    try {
      return kunavo().now();
    } catch {
      return Date.now();
    }
  };

  /** When a tool call that starts now has to be over. */
  const budgetEnd = (): number => clock() + budget.toolMs;

  /**
   * What a request of this tool call is given as its deadline: the call's
   * end, less the time it takes to write the answer.
   */
  const answerBy = (deadline: number): number => deadline - budget.answerMarginMs;

  /**
   * How long a paid request may take, with what is left of the tool's time
   * and `most` at the outside. With too little left it is not sent at all: a
   * request that outlives its tool call can be answered, and charged, with
   * nobody there to read the answer.
   */
  const submitTime = (deadline: number, most: number = budget.submitMs): number => {
    const left = deadline - clock();
    if (left < budget.minToSubmitMs) {
      throw new KunavoInputError(
        "Getting ready took too long (the model list or the source image), and there is not enough of this tool call's time left to send the request safely. Nothing was sent or charged. Call the tool again."
      );
    }
    return Math.min(most, left - budget.answerMarginMs);
  };

  /**
   * A task the API answered a start with, when it is of the kind that was
   * asked for. The API refuses a key that started a task on another endpoint
   * (400), but a gateway older than its keyed submits (merged 2026-10-17)
   * knew a key by the account alone: a key that started a video answered a
   * music start with that video. Nothing new was started then, and nothing
   * charged.
   */
  const ofKind = (task: MediaTask, kind: TaskKind, key: string): MediaTask => {
    const got = taskKindOf(task.id);
    if (got === kind) return task;
    throw new KunavoInputError(
      `The API answered with ${got ?? "another kind of"} task ${task.id}: the idempotency_key "${key}" was used before, to start that one. ` +
        "Nothing new was started or charged. Use a new idempotency_key for this request."
    );
  };

  /**
   * Follow `task` for up to `seconds`, within what is left of the tool's
   * time, and report it as far as it got. It does not throw the task away:
   * a poll that could not be read is told in the answer, beside the id.
   */
  const settle = async (
    task: MediaTask,
    seconds: number,
    firstDelayMs: number,
    deadline: number,
    extra: Extra,
    result: { failedIsError: boolean; idempotencyKey?: string }
  ): Promise<CallToolResult> => {
    const client = kunavo();
    const waitMs = Math.max(0, Math.min(seconds * 1000, deadline - client.now() - budget.answerMarginMs));
    try {
      const { task: last, unread } = await withProgress(extra, `Waiting for ${task.id}`, (report) =>
        client.waitForTask(task, {
          waitMs,
          firstDelayMs,
          signal: extra.signal,
          onPoll: (t) => report(`${t.id}: ${t.status}`),
        })
      );
      return taskResult(last, { ...result, unread: isTerminal(last) ? undefined : (unread ?? undefined) });
    } catch (err) {
      // Only a cancelled call gets here. The task exists all the same.
      return taskResult(task, { ...result, unread: err });
    }
  };

  // ------------------------------------------------------------ list_models

  const modelShape = z.object({
    id: z.string().describe("Pass this as `model`."),
    name: z.string(),
    provider: z.string(),
    endpoint: z.string().describe("Which tool takes this model."),
    capabilities: z.array(z.string()),
    description: z.string(),
    released_at: z.string().nullable(),
    context_window: z.number().nullable().describe("Tokens. Text models only."),
    max_output_tokens: z.number().nullable().describe("Tokens. Text models only."),
    max_reference_images: z
      .number()
      .nullable()
      .describe("The most reference images a video model takes (image_mode reference); null where the list gives none."),
    max_input_images: z
      .number()
      .nullable()
      .describe("The most images an image-edit model takes; null where the list gives none."),
    price: z.object({
      unit: z.string(),
      input_usd: z.number().optional().describe("USD per 1M input tokens."),
      output_usd: z.number().optional().describe("USD per 1M output tokens."),
      amount_usd: z.number().optional().describe("USD per image, video, song or second."),
      long_context: z
        .object({
          above_input_tokens: z.number(),
          input_multiplier: z.number(),
          output_multiplier: z.number(),
        })
        .optional(),
      display: z.string(),
    }),
    tiers: z
      .object({
        parameter: z.string().describe("The request field that picks the tier: resolution or rendering_speed."),
        default: z.string().describe("The tier a request gets when it names none. Not always the cheapest."),
        options: z
          .array(z.object({ id: z.string().describe("The value to send."), price_usd: z.number() }))
          .describe("Every tier with its listed price in USD per image, video or second of video, cheapest first."),
      })
      .nullable()
      .describe("The price tiers of a model priced by resolution or render speed; null on a model without tiers."),
    duration_seconds: z
      .object({ min: z.number(), max: z.number(), default: z.number() })
      .nullable()
      .describe("A video model priced per second: the clip lengths `duration` may ask for, and the length made when it names none. Null otherwise."),
    page: z.string().describe("The model's page on kunavo.com."),
  });

  const withPage = (m: CatalogModel) => ({ ...m, page: modelPageUrl(m.id) });

  server.registerTool(
    "list_models",
    {
      title: "List models and prices",
      description:
        "List the models this Kunavo API key can call right now, with their listed prices in USD. Read from the API (reused for a minute), which leaves out any model that is disabled or paused. Each model's `endpoint` names the tool that takes it: chat → chat, image → generate_image, image_edit → edit_image, video → generate_video, audio_music → generate_music; its `capabilities` say what it takes (a source image, several images, a mask, first and last frames). A model priced by tier lists every tier and its price under `tiers`, with the request field that picks one (`resolution` or `rendering_speed`) and the tier a request gets when it names none, whose price `price` gives. A video model priced per second lists the clip lengths it takes under `duration_seconds`. Free to call.",
      inputSchema: {
        endpoint: z
          .enum(ENDPOINTS)
          .optional()
          .describe("Only models of this kind, e.g. image or video."),
        search: z
          .string()
          .trim()
          .max(100)
          .optional()
          .describe("Only models whose id, name or provider contains this text."),
      },
      outputSchema: {
        count: z.number(),
        models: z.array(modelShape),
      },
      annotations: FREE,
    },
    async ({ endpoint, search }, extra) => {
      try {
        let models = await kunavo().listModels({
          signal: extra.signal,
          deadline: answerBy(budgetEnd()),
        });
        if (endpoint) models = models.filter((m) => m.endpoint === endpoint);
        const needle = search?.toLowerCase();
        if (needle) {
          models = models.filter((m) =>
            [m.id, m.name, m.provider].some((v) => v.toLowerCase().includes(needle))
          );
        }
        const lines = models.map((m) => {
          const caps = m.capabilities.length > 0 ? ` · ${m.capabilities.join(", ")}` : "";
          const ctx = m.context_window
            ? ` · context ${m.context_window.toLocaleString("en-US")}`
            : "";
          const tier = m.tiers ? ` · tier set by ${m.tiers.parameter}` : "";
          const clip = m.duration_seconds
            ? ` · ${m.duration_seconds.min}-${m.duration_seconds.max} s, ${m.duration_seconds.default} s when not set`
            : "";
          const most =
            m.max_input_images != null
              ? ` · up to ${m.max_input_images} images`
              : m.max_reference_images != null
                ? ` · up to ${m.max_reference_images} reference images`
                : "";
          return `- ${m.id} [${m.endpoint}] ${m.name} (${m.provider}) — ${m.price.display}${tier}${clip}${most}${ctx}${caps}`;
        });
        const text =
          models.length === 0
            ? "No model matches. Call list_models without filters to see every model."
            : `${models.length} model${models.length === 1 ? "" : "s"} callable right now:\n${lines.join("\n")}`;
        return ok(text, { count: models.length, models: models.map(withPage) });
      } catch (err) {
        return failed(describeError(err));
      }
    }
  );

  // ------------------------------------------------------------------- chat

  server.registerTool(
    "chat",
    {
      title: "Ask a text model",
      description:
        "Send a prompt to a text model on Kunavo (the models whose endpoint is chat in list_models) and return its answer. Spends the balance: the call is charged per token (the model's listed rates are in list_models). The answer is returned whole, not streamed, so a long one takes a while.",
      inputSchema: {
        model: z.string().trim().min(1).describe("A model id from list_models with endpoint chat."),
        prompt: z.string().min(1).describe("The user message."),
        system: z.string().optional().describe("Optional system prompt."),
        max_tokens: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(
            "Optional cap on the answer's tokens. On a reasoning model the reasoning counts against it, so a low cap can leave no room for the answer."
          ),
        timeout_seconds: z
          .number()
          .int()
          .min(5)
          .max(280)
          .default(50)
          .describe(
            "How long to wait for the answer (default 50). The tool call is over at most 5 seconds after that, the reading of the model list included. MCP clients usually end a tool call after 60 seconds; raise this only when yours waits longer. A call cut off here may still be answered, and charged, upstream."
          ),
      },
      outputSchema: {
        model: z.string(),
        text: z.string(),
        finish_reason: z.string().nullable(),
        usage: z.object({
          input_tokens: z.number().nullable(),
          output_tokens: z.number().nullable(),
          reasoning_tokens: z.number().nullable(),
          cached_input_tokens: z.number().nullable(),
          total_tokens: z.number().nullable(),
        }),
        price: z.string().describe("The model's listed rate, from the live catalog."),
      },
      annotations: PAID,
    },
    async ({ model, prompt, system, max_tokens, timeout_seconds }, extra) => {
      // Over within timeout_seconds and a little, however long the model
      // list took to come.
      const deadline = clock() + timeout_seconds * 1000 + budget.chatOverheadMs;
      const bounds = { signal: extra.signal, deadline: answerBy(deadline) };
      let found: CatalogModel;
      let timeoutMs: number;
      try {
        found = await kunavo().requireModel(model, "chat", bounds);
        timeoutMs = submitTime(deadline, timeout_seconds * 1000);
      } catch (err) {
        return failed(describePrepareError(err));
      }
      try {
        const res = await withProgress(extra, `Waiting for ${found.id}`, () =>
          kunavo().chat(
            {
              model: found.id,
              messages: [
                ...(system ? [{ role: "system" as const, content: system }] : []),
                { role: "user" as const, content: prompt },
              ],
              ...(max_tokens !== undefined ? { max_tokens } : {}),
            },
            { ...bounds, timeoutMs }
          )
        );
        const choice = res.choices?.[0];
        const text = choice?.message?.content ?? "";
        const finish = choice?.finish_reason ?? null;
        const u = res.usage ?? {};
        const usage = {
          input_tokens: u.prompt_tokens ?? null,
          output_tokens: u.completion_tokens ?? null,
          reasoning_tokens: u.completion_tokens_details?.reasoning_tokens ?? null,
          cached_input_tokens: u.prompt_tokens_details?.cached_tokens ?? null,
          total_tokens: u.total_tokens ?? null,
        };
        const note =
          text.length === 0
            ? `\n\n(The model returned no text; finish_reason: ${finish ?? "unknown"}.${
                finish === "length" ? " Raise max_tokens." : ""
              })`
            : finish === "length"
              ? "\n\n(Cut off at max_tokens.)"
              : "";
        const tokens =
          usage.input_tokens != null && usage.output_tokens != null
            ? `\n\n[${found.id}: ${usage.input_tokens} input + ${usage.output_tokens} output tokens; listed at ${found.price.display}]`
            : "";
        return ok(`${text}${note}${tokens}`, {
          model: res.model ?? found.id,
          text,
          finish_reason: finish,
          usage,
          price: found.price.display,
        });
      } catch (err) {
        return failed(describeSpendError(err, { kind: "chat" }));
      }
    }
  );

  // --------------------------------------------------------- generate_image

  const shapeNote =
    'Shape of the image: a size such as "1536x1024" or a ratio such as "16:9", which the API turns into a shape the model takes; square when left out.';
  const tierNote =
    "Resolution tier on a model priced by resolution: one of the ids list_models gives under `tiers`, e.g. \"2K\". It sets the price. A resolution for a model priced by render speed is refused before anything is sent, and a value that is none of the model's tiers by the API, with a 400 that lists them; neither is charged.";
  const speedNote =
    'Render-speed tier on a model priced by it: one of the ids list_models gives under `tiers`, e.g. "TURBO". It sets the price, like resolution.';
  const charged = "What was charged is what get_usage reports.";

  server.registerTool(
    "generate_image",
    {
      title: "Generate an image",
      description:
        `Generate an image from a text prompt with a Kunavo image model (endpoint image in list_models). Spends the balance: one image is charged (the listed price is in list_models, and a higher resolution costs more). ${charged} Returns the image's URL when it is ready within wait_seconds, otherwise a task id to follow with get_task. Sending it twice makes and charges two images, unless the second call carries the first one's idempotency_key.`,
      inputSchema: {
        model: z.string().trim().min(1).describe("A model id from list_models with endpoint image."),
        prompt: z.string().min(1).describe("What the image should show."),
        size: z.string().trim().max(32).optional().describe(shapeNote),
        resolution: z.string().trim().max(32).optional().describe(tierNote),
        rendering_speed: z.string().trim().max(32).optional().describe(speedNote),
        idempotency_key: idempotencyKey,
        wait_seconds: waitSeconds(40),
      },
      outputSchema: taskOutputShape,
      annotations: PAID,
    },
    async ({ model, prompt, size, resolution, rendering_speed, idempotency_key, wait_seconds }, extra) => {
      const key = idempotency_key ?? newIdempotencyKey();
      const spend: SpendContext = { kind: "image", idempotencyKey: key, tool: "generate_image" };
      const deadline = budgetEnd();
      const bounds = { signal: extra.signal, deadline: answerBy(deadline) };
      let found: CatalogModel;
      let timeoutMs: number;
      try {
        found = await modelFor(model, "image", [], bounds);
        checkTier(found, { resolution, rendering_speed });
        timeoutMs = submitTime(deadline);
      } catch (err) {
        return failed(describePrepareError(err));
      }
      let task: MediaTask;
      try {
        task = ofKind(
          await kunavo().submitImage(
            {
              model: found.id,
              prompt,
              ...(size ? { size } : {}),
              ...(resolution ? { resolution } : {}),
              ...(rendering_speed ? { rendering_speed } : {}),
            },
            { ...bounds, timeoutMs, idempotencyKey: key, retryNeedsMs: budget.minToSubmitMs }
          ),
          "image",
          key
        );
      } catch (err) {
        return failed(describeSpendError(err, spend));
      }
      return settle(task, wait_seconds, 3_000, deadline, extra, { failedIsError: true, idempotencyKey: key });
    }
  );

  // ------------------------------------------------------------- edit_image

  server.registerTool(
    "edit_image",
    {
      title: "Edit an image",
      description:
        `Change an existing image, or make a new one from reference images, with a Kunavo image-edit model (endpoint image_edit in list_models). Spends the balance: one image is charged. ${charged} Returns the result's URL when it is ready within wait_seconds, otherwise a task id to follow with get_task. Sending it twice makes and charges two images, unless the second call carries the first one's idempotency_key.`,
      inputSchema: {
        model: z
          .string()
          .trim()
          .min(1)
          .describe("A model id from list_models with endpoint image_edit."),
        prompt: z.string().min(1).describe("What to change, or what to make from the images."),
        images: z
          .array(z.string().min(1))
          .min(1)
          .max(MOST_IMAGES)
          .describe(
            `The source image first, then any further reference images. More than one needs a model with the multi-image-input capability, and no more than its max_input_images in list_models. Each: ${imageRef(allowLocalFiles)}`
          ),
        mask: z
          .string()
          .min(1)
          .optional()
          .describe(
            `Optional mask: an image of the source's dimensions that marks the part to change. Needs a model with the inpainting capability, and such a model may refuse an edit that brings none. ${imageRef(allowLocalFiles)}`
          ),
        size: z
          .string()
          .trim()
          .max(32)
          .optional()
          .describe(`${shapeNote} An edit model that keeps its source's shape does not read it.`),
        resolution: z.string().trim().max(32).optional().describe(tierNote),
        rendering_speed: z.string().trim().max(32).optional().describe(speedNote),
        idempotency_key: idempotencyKey,
        wait_seconds: waitSeconds(40),
      },
      outputSchema: taskOutputShape,
      annotations: PAID,
    },
    async (
      { model, prompt, images: refs, mask, size, resolution, rendering_speed, idempotency_key, wait_seconds },
      extra
    ) => {
      const key = idempotency_key ?? newIdempotencyKey();
      const spend: SpendContext = { kind: "image", idempotencyKey: key, tool: "edit_image" };
      const deadline = budgetEnd();
      const bounds = { signal: extra.signal, deadline: answerBy(deadline) };
      let found: CatalogModel;
      let sources: string[];
      let maskRef: string | undefined;
      let timeoutMs: number;
      try {
        found = await modelFor(
          model,
          "image_edit",
          [
            ...(refs.length > 1 ? [{ capability: "multi-image-input", forWhat: "more than one image" }] : []),
            ...(mask ? [{ capability: "inpainting", forWhat: "a mask" }] : []),
          ],
          bounds
        );
        checkTier(found, { resolution, rendering_speed });
        sources = await images(refs, deadline);
        maskRef = mask ? (await images([mask], deadline))[0] : undefined;
        timeoutMs = submitTime(deadline);
      } catch (err) {
        return failed(describePrepareError(err));
      }
      let task: MediaTask;
      try {
        task = ofKind(
          await kunavo().submitImageEdit(
            {
              model: found.id,
              prompt,
              // One source goes as `image`, several as `image_urls` alone. The
              // API hosts each inline image it is sent under an address of its
              // own, so the first one sent under both names would reach the
              // model as two pictures.
              ...(sources.length === 1 ? { image: sources[0] } : { image_urls: sources }),
              ...(maskRef ? { mask: maskRef } : {}),
              ...(size ? { size } : {}),
              ...(resolution ? { resolution } : {}),
              ...(rendering_speed ? { rendering_speed } : {}),
            },
            { ...bounds, timeoutMs, idempotencyKey: key, retryNeedsMs: budget.minToSubmitMs }
          ),
          "image",
          key
        );
      } catch (err) {
        return failed(describeSpendError(err, spend));
      }
      return settle(task, wait_seconds, 3_000, deadline, extra, { failedIsError: true, idempotencyKey: key });
    }
  );

  // --------------------------------------------------------- generate_video

  server.registerTool(
    "generate_video",
    {
      title: "Start a video",
      description:
        `Start generating a video with a Kunavo video model (endpoint video in list_models), from a prompt and optionally from images. Spends the balance, and video is the dearest thing here: a model is priced per video or per second of video (its listed price is in list_models), and a higher resolution costs more. ${charged} A clip takes from half a minute to several minutes, so this returns a task id; follow it with get_task. Starting it twice makes and charges two videos, unless the second call carries the first one's idempotency_key.`,
      inputSchema: {
        model: z.string().trim().min(1).describe("A model id from list_models with endpoint video."),
        prompt: z.string().min(1).describe("Description of the shot."),
        images: z
          .array(z.string().min(1))
          .min(1)
          .max(MOST_IMAGES)
          .optional()
          .describe(
            `Optional source images. One image as the first frame needs a model with the image-to-video capability; two (first and last frame) need first-last-frame; references need reference-image, and no more than the model's max_reference_images in list_models. Without any, the model needs text-to-video. Each: ${imageRef(allowLocalFiles)}`
          ),
        image_mode: z
          .enum(["frame", "reference"])
          .optional()
          .describe(
            'How the images are used. "frame" (default): one image is the first frame, two are the first and last frame. "reference": style or subject references that are not shown as frames; how many a model takes is its max_reference_images in list_models.'
          ),
        duration: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(
            "Clip length in whole seconds, on a model priced per second: these are the seconds charged, and a length outside the model's range (`duration_seconds` in list_models) is refused. When left out, the model's default length is made and charged. A model priced per video does not read it."
          ),
        aspect_ratio: z
          .string()
          .trim()
          .max(16)
          .optional()
          .describe('Shape of the clip, e.g. "16:9" or "9:16".'),
        resolution: z
          .string()
          .trim()
          .max(16)
          .optional()
          .describe(
            'Resolution tier: one of the ids list_models gives under `tiers` for the model, e.g. "720p" or "1080p". It sets the price. A value that is none of the model\'s tiers is refused by the API with a 400 that lists them, and is not charged.'
          ),
        idempotency_key: idempotencyKey,
        wait_seconds: waitSeconds(0),
      },
      outputSchema: taskOutputShape,
      annotations: PAID,
    },
    async (
      { model, prompt, images: refs, image_mode, duration, aspect_ratio, resolution, idempotency_key, wait_seconds },
      extra
    ) => {
      const key = idempotency_key ?? newIdempotencyKey();
      const spend: SpendContext = { kind: "video", idempotencyKey: key, tool: "generate_video" };
      const deadline = budgetEnd();
      const bounds = { signal: extra.signal, deadline: answerBy(deadline) };
      let found: CatalogModel;
      let sources: string[];
      let timeoutMs: number;
      try {
        const count = refs?.length ?? 0;
        if (count > 2 && image_mode !== "reference") {
          throw new KunavoInputError(
            `As frames, one image is the first frame and two are the first and the last: ${count} cannot be frames. Pass image_mode "reference" to use them as references.`
          );
        }
        const needs: Need[] =
          count === 0
            ? [
                {
                  capability: "text-to-video",
                  forWhat: "a prompt without a source image",
                  because: "It makes its video from an image, so nothing was sent.",
                },
              ]
            : image_mode === "reference"
              ? [{ capability: "reference-image", forWhat: "reference images" }]
              : count === 2
                ? [{ capability: "first-last-frame", forWhat: "a first and a last frame" }]
                : [{ capability: "image-to-video", forWhat: "a source image" }];
        found = await modelFor(model, "video", needs, bounds);
        checkTier(found, { resolution });
        sources = refs ? await images(refs, deadline) : [];
        timeoutMs = submitTime(deadline);
      } catch (err) {
        return failed(describePrepareError(err));
      }
      let task: MediaTask;
      try {
        task = ofKind(
          await kunavo().submitVideo(
            {
              model: found.id,
              prompt,
              ...(sources.length > 0 ? { image_urls: sources } : {}),
              ...(image_mode ? { image_mode } : {}),
              ...(duration !== undefined ? { duration } : {}),
              ...(aspect_ratio ? { aspect_ratio } : {}),
              ...(resolution ? { resolution } : {}),
            },
            { ...bounds, timeoutMs, idempotencyKey: key, retryNeedsMs: budget.minToSubmitMs }
          ),
          "video",
          key
        );
      } catch (err) {
        return failed(describeSpendError(err, spend));
      }
      return settle(task, wait_seconds, 5_000, deadline, extra, { failedIsError: true, idempotencyKey: key });
    }
  );

  // --------------------------------------------------------- generate_music

  server.registerTool(
    "generate_music",
    {
      title: "Start a song",
      description:
        `Start generating music with a Kunavo music model (endpoint audio_music in list_models). Spends the balance: one request is charged (its listed price is in list_models) and makes two tracks. ${charged} A song takes one to three minutes, so this returns a task id; follow it with get_task. Starting it twice makes and charges two requests, unless the second call carries the first one's idempotency_key.`,
      inputSchema: {
        model: z
          .string()
          .trim()
          .min(1)
          .describe("A model id from list_models with endpoint audio_music."),
        prompt: z
          .string()
          .min(1)
          .describe(
            "A description of the track. With custom_mode it is the lyrics instead, and the arrangement comes from style."
          ),
        custom_mode: z
          .boolean()
          .optional()
          .describe("Treat prompt as lyrics and take the arrangement from style."),
        instrumental: z.boolean().optional().describe("No vocals."),
        style: z.string().optional().describe('Style or genre, e.g. "lofi, jazz, chill".'),
        title: z.string().optional().describe("Track title."),
        idempotency_key: idempotencyKey,
        wait_seconds: waitSeconds(0),
      },
      outputSchema: taskOutputShape,
      annotations: PAID,
    },
    async ({ model, prompt, custom_mode, instrumental, style, title, idempotency_key, wait_seconds }, extra) => {
      const key = idempotency_key ?? newIdempotencyKey();
      const spend: SpendContext = { kind: "music", idempotencyKey: key, tool: "generate_music" };
      const deadline = budgetEnd();
      const bounds = { signal: extra.signal, deadline: answerBy(deadline) };
      let found: CatalogModel;
      let timeoutMs: number;
      try {
        found = await modelFor(model, "audio_music", [], bounds);
        timeoutMs = submitTime(deadline);
      } catch (err) {
        return failed(describePrepareError(err));
      }
      let task: MediaTask;
      try {
        task = ofKind(
          await kunavo().submitMusic(
            {
              model: found.id,
              prompt,
              ...(custom_mode !== undefined ? { customMode: custom_mode } : {}),
              ...(instrumental !== undefined ? { instrumental } : {}),
              ...(style ? { style } : {}),
              ...(title ? { title } : {}),
            },
            { ...bounds, timeoutMs, idempotencyKey: key, retryNeedsMs: budget.minToSubmitMs }
          ),
          "music",
          key
        );
      } catch (err) {
        return failed(describeSpendError(err, spend));
      }
      return settle(task, wait_seconds, 5_000, deadline, extra, { failedIsError: true, idempotencyKey: key });
    }
  );

  // --------------------------------------------------------------- get_task

  server.registerTool(
    "get_task",
    {
      title: "Check a generation task",
      description:
        "Read the state of an image, video or music task by its id (img_…, vid_… or msc_…): queued, in_progress, completed with the result URLs, or failed with the reason. Waits up to wait_seconds for it to finish. Free to call. A task belongs to the account that started it and can be read for at least 30 days.",
      inputSchema: {
        id: z.string().trim().min(1).describe("The task id a generate tool returned."),
        wait_seconds: waitSeconds(20),
      },
      outputSchema: taskOutputShape,
      annotations: FREE,
    },
    async ({ id, wait_seconds }, extra) => {
      let task: MediaTask;
      const deadline = budgetEnd();
      try {
        task = await kunavo().getTask(id, {
          signal: extra.signal,
          deadline: answerBy(deadline),
          timeoutMs: 8_000,
        });
      } catch (err) {
        return failed(describeError(err));
      }
      return settle(task, wait_seconds, 5_000, deadline, extra, { failedIsError: false });
    }
  );

  // ------------------------------------------------------------ get_balance

  const ceilingShape = z
    .object({
      limit_usd: z.number(),
      spent_usd: z
        .number()
        .describe("Charged under it this calendar month (UTC), successful calls only. Up to a minute behind."),
      remaining_usd: z
        .number()
        .describe(
          "limit_usd less spent_usd, rounded down. The API judges a request on a count of its own, up to a minute old, so near the limit a request under this can be refused, or one over it admitted by as much as was charged in the last minute."
        ),
      resets_at: z.string().nullable().describe("When the month's count starts again from zero (ISO 8601, UTC)."),
    })
    .nullable();

  server.registerTool(
    "get_balance",
    {
      title: "Read the balance",
      description:
        "What this Kunavo API key can spend right now: the account's wallet, what its running image, video and music tasks hold, what is available for a new request, the monthly limit on this key and the monthly cap on the account when there is one (each with what is left), and whether auto-recharge is on. A request is refused (402) when its estimate is more than what is available (auto-recharge refills the wallet first only when its balance is under the owner's threshold) or more than what is left under a monthly limit (near the limit, on the API's own count): call this before an expensive request, and after a 402 for a monthly limit to see what is left under each. Free to call.",
      inputSchema: {},
      outputSchema: {
        balance_usd: z.number().describe("The account's wallet, in USD. Can be below zero."),
        reserved_usd: z.number().describe("Held for the account's running image, video and music tasks."),
        available_usd: z.number().describe("The wallet less what is held: what a new request's estimate is compared with."),
        api_key: z.object({
          name: z.string(),
          prefix: z.string(),
          monthly_limit: ceilingShape.describe(
            "The monthly spend limit set on this key; null when it has none, or when the API's answer did not give it in a form that could be read (then `unread` names it)."
          ),
        }),
        account: z.object({
          monthly_cap: ceilingShape.describe(
            "A monthly cap on the whole account; null when it has none (the usual case), or when the API's answer did not give it in a form that could be read (then `unread` names it)."
          ),
        }),
        auto_recharge: z.object({ status: z.string().describe("on, paused or off.") }),
        unread: z
          .array(z.string())
          .describe("Ceilings the API's answer left out or gave in a form that could not be read; each is null above. Normally empty."),
        how_to_read: z.string().describe("What a request is refused on, and what these figures leave out."),
      },
      annotations: FREE,
    },
    async (_args, extra) => {
      try {
        const balance = toBalance(
          await kunavo().getBalance({ signal: extra.signal, deadline: answerBy(budgetEnd()) })
        );
        if (!balance) {
          return failed(
            `The answer to GET /balance was not a balance. Check that the base URL is ${DEFAULT_BASE_URL}.`
          );
        }
        return ok(balanceText(balance), { ...balance, how_to_read: HOW_TO_READ });
      } catch (err) {
        // A gateway from before GET /v1/balance answers it as a path it does not serve.
        if (err instanceof KunavoApiError && err.status === 404 && err.code === "unknown_url") {
          return failed(
            "This Kunavo API does not serve GET /v1/balance yet. The balance is at https://kunavo.com/app/billing, and a request refused for it (402) says how much the wallet holds."
          );
        }
        return failed(describeError(err));
      }
    }
  );

  // -------------------------------------------------------------- get_usage

  const usageTotals = z.object({
    requests: z.number(),
    errors: z.number(),
    input_tokens: z.number(),
    output_tokens: z.number(),
    cached_input_tokens: z.number(),
    cache_write_tokens: z.number(),
    cost_usd: z.number(),
  });

  server.registerTool(
    "get_usage",
    {
      title: "Read usage and spend",
      description:
        "What this Kunavo API key has used and been charged: successful requests, errors, tokens and cost in USD, per UTC day or hour, optionally per model. It covers this key only, not the account's other keys, and it is not the balance: get_balance is. Free to call.",
      inputSchema: {
        start_date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD")
          .optional()
          .describe(
            "First UTC day, YYYY-MM-DD. Default: 29 days before end_date by day, or the day before end_date by hour."
          ),
        end_date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD")
          .optional()
          .describe("Last UTC day, YYYY-MM-DD. Default: today."),
        bucket: z
          .enum(["day", "hour"])
          .default("day")
          .describe("Row size. A range may span 90 days by day, 7 days by hour."),
        by_model: z.boolean().default(false).describe("One row per model in each day or hour."),
      },
      outputSchema: {
        api_key: z.object({ name: z.string(), prefix: z.string() }),
        start_date: z.string(),
        end_date: z.string(),
        bucket: z.string(),
        totals: usageTotals,
        by_model: z.array(usageTotals.extend({ model: z.string() })).optional(),
        rows: z.array(
          z.object({
            bucket_start: z.string(),
            model: z.string().optional(),
            requests: z.number(),
            errors: z.number(),
            input_tokens: z.number(),
            output_tokens: z.number(),
            cached_input_tokens: z.number(),
            cache_write_tokens: z.number(),
            cost_usd: z.number(),
          })
        ),
      },
      annotations: FREE,
    },
    async ({ start_date, end_date, bucket, by_model }, extra) => {
      try {
        const today = new Date().toISOString().slice(0, 10);
        const end = end_date ?? today;
        const start = start_date ?? daysBefore(end, bucket === "hour" ? 1 : 29);
        const usage = await kunavo().getUsage(
          { start_date: start, end_date: end, bucket, ...(by_model ? { group_by: "model" as const } : {}) },
          { signal: extra.signal, deadline: answerBy(budgetEnd()) }
        );

        const rows = usage.data.map((r) => ({
          bucket_start: r.bucket_start,
          ...(typeof r.model === "string" ? { model: r.model } : {}),
          requests: r.requests,
          errors: r.errors,
          input_tokens: r.input_tokens,
          output_tokens: r.output_tokens,
          cached_input_tokens: r.cached_input_tokens,
          cache_write_tokens: r.cache_write_tokens,
          cost_usd: Number(r.cost_usd),
        }));
        const totals = sumUsage(usage.data);
        const perModel = by_model ? sumUsageByModel(usage.data) : undefined;

        const lines = [
          `Usage of key "${usage.api_key.name}" (${usage.api_key.prefix}…), ${usage.start_date} to ${usage.end_date} UTC:`,
          `${totals.requests} successful request${totals.requests === 1 ? "" : "s"}, ${totals.errors} error${totals.errors === 1 ? "" : "s"}, $${totals.cost_usd.toFixed(4)} charged.`,
          `Tokens: ${totals.input_tokens.toLocaleString("en-US")} input (${totals.cached_input_tokens.toLocaleString("en-US")} read from cache), ${totals.output_tokens.toLocaleString("en-US")} output.`,
        ];
        if (perModel && perModel.length > 0) {
          lines.push("By model:");
          for (const m of perModel) {
            lines.push(
              `- ${m.model}: ${m.requests} request${m.requests === 1 ? "" : "s"}, $${m.cost_usd.toFixed(4)}`
            );
          }
        }
        if (rows.length === 0) lines.push("No calls in this range.");

        return ok(lines.join("\n"), {
          api_key: { name: usage.api_key.name, prefix: usage.api_key.prefix },
          start_date: usage.start_date,
          end_date: usage.end_date,
          bucket: usage.bucket,
          totals,
          ...(perModel ? { by_model: perModel } : {}),
          rows,
        });
      } catch (err) {
        return failed(describeError(err));
      }
    }
  );

  // ------------------------------------------------------------- resources

  server.registerResource(
    "models",
    "kunavo://models",
    {
      title: "Kunavo model catalog",
      description:
        "Every model the API key can call right now, with listed prices in USD (every tier's, on a model priced by tier) and the clip lengths of a video model priced per second, as JSON. The same data as the list_models tool.",
      mimeType: "application/json",
    },
    async (uri) => {
      const models = await kunavo().listModels({ deadline: answerBy(budgetEnd()) });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify({ count: models.length, models: models.map(withPage) }, null, 2),
          },
        ],
      };
    }
  );

  // ---------------------------------------------------------------- prompts
  //
  // Three requests a person starts by name (a slash command, in clients that
  // show prompts that way). Each is only a message: the tools do the work.

  const userMessage = (text: string) => ({
    messages: [{ role: "user" as const, content: { type: "text" as const, text } }],
  });

  server.registerPrompt(
    "choose_model",
    {
      title: "Choose a model",
      description: "Recommend the Kunavo model for a task, with prices from the live catalog.",
      argsSchema: { task: z.string().describe("What you want to do, in a sentence.") },
    },
    ({ task }) =>
      userMessage(
        `I want to do this with Kunavo: ${task}\n\n` +
          "Call list_models and recommend a model for it. Name the cheapest model that fits and one stronger alternative, " +
          "each with its price exactly as list_models gives it, and say in a sentence why. " +
          "Recommend only models that are in the list."
      )
  );

  server.registerPrompt(
    "create_video",
    {
      title: "Create a video",
      description: "Make a video on Kunavo: choose a model, state its listed price, start the task and wait for the clip.",
      argsSchema: { idea: z.string().describe("What the video should show.") },
    },
    ({ idea }) =>
      userMessage(
        `Make a video on Kunavo of: ${idea}\n\n` +
          "1. Call list_models with endpoint video and choose a model that fits.\n" +
          "2. Tell me which model you chose, the tier you will ask for, and its listed price for this clip " +
          "(per video, or per second times the seconds you will ask for, within the lengths list_models gives). " +
          "Call get_balance and tell me whether it fits what is available, then wait for my go-ahead.\n" +
          "3. Call generate_video once. Do not call it again for the same clip.\n" +
          "4. Call get_task with the task id every few seconds until the task is completed or failed.\n" +
          "5. Give me the video's URL, or the reason it failed. Then call get_usage and tell me what was charged."
      )
  );

  server.registerPrompt(
    "spend_report",
    {
      title: "Report spend",
      description: "Summarise what this Kunavo API key has used and been charged.",
      argsSchema: {
        days: z
          .string()
          .regex(/^\d{1,2}$/, "a number of days from 1 to 90")
          .optional()
          .describe("How many days back, 1 to 90. Default 30."),
      },
    },
    ({ days }) => {
      const span = Math.min(90, Math.max(1, Number(days ?? 30)));
      const end = new Date().toISOString().slice(0, 10);
      const start = daysBefore(end, span - 1);
      return userMessage(
        `Report what this Kunavo API key used from ${start} to ${end} (UTC).\n\n` +
          `Call get_usage with start_date ${start}, end_date ${end} and by_model true. ` +
          "Give the total charged, the number of requests and errors, and the three models that cost the most with their share of the total. " +
          "This is the key's own usage, not the account's balance (get_balance gives that)."
      );
    }
  );

  return server;
}

// ------------------------------------------------------------------- usage

type Totals = {
  requests: number;
  errors: number;
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
};

/** Cost is summed in millionths of a dollar, the precision the API reports. */
function sumUsage(rows: UsageRow[]): Totals {
  let micro = 0;
  const t: Totals = {
    requests: 0,
    errors: 0,
    input_tokens: 0,
    output_tokens: 0,
    cached_input_tokens: 0,
    cache_write_tokens: 0,
    cost_usd: 0,
  };
  for (const r of rows) {
    t.requests += r.requests;
    t.errors += r.errors;
    t.input_tokens += r.input_tokens;
    t.output_tokens += r.output_tokens;
    t.cached_input_tokens += r.cached_input_tokens;
    t.cache_write_tokens += r.cache_write_tokens;
    micro += Math.round(Number(r.cost_usd) * 1e6);
  }
  t.cost_usd = micro / 1e6;
  return t;
}

function sumUsageByModel(rows: UsageRow[]): Array<Totals & { model: string }> {
  const groups = new Map<string, UsageRow[]>();
  for (const r of rows) {
    const key = r.model ?? "(unknown)";
    const list = groups.get(key);
    if (list) list.push(r);
    else groups.set(key, [r]);
  }
  return [...groups.entries()]
    .map(([model, list]) => ({ model, ...sumUsage(list) }))
    .sort((a, b) => b.cost_usd - a.cost_usd || a.model.localeCompare(b.model));
}

/** The UTC calendar day `n` days before `day` (YYYY-MM-DD). */
function daysBefore(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) {
    throw new KunavoInputError(`end_date is not a calendar date: ${day}`);
  }
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}
