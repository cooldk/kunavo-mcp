/**
 * The catalog as GET /v1/models returns it, and its prices in dollars.
 *
 * Nothing here names a model. Which models exist, which endpoint serves each
 * and what each costs is read from the API at run time: the gateway leaves a
 * disabled or paused model out of the list, so a model that is not in it is
 * not offered.
 */

import { toDurationRange, toTiers, type DurationRange, type Tiers } from "./tiers.js";

/** `kunavo.endpoint`: which HTTP endpoint a model is called on. */
export const ENDPOINTS = [
  "chat",
  "image",
  "image_edit",
  "video",
  "audio_music",
  "tts",
  "stt",
  "embedding",
] as const;

export type Endpoint = (typeof ENDPOINTS)[number];

/** `kunavo.billing` of a model. Amounts are in units of 1e-8 US dollars. */
export type Billing = {
  unit?: string;
  inputPer1MMicroCents?: number;
  outputPer1MMicroCents?: number;
  cachedInputPer1MMicroCents?: number;
  cacheWritePer1MMicroCents?: number;
  longContext?: {
    aboveInputTokens?: number;
    inputMultiplier?: number;
    outputMultiplier?: number;
  };
  perCallMicroCents?: number;
  perSecondMicroCents?: number;
  perMinuteMicroCents?: number;
  perCharacterMicroCents?: number;
};

/** One entry of GET /v1/models. */
export type ApiModel = {
  id: string;
  object?: string;
  created?: number;
  owned_by?: string;
  name?: string;
  description?: string;
  context_length?: number;
  kunavo?: {
    category?: string;
    endpoint?: string;
    capabilities?: string[];
    released_at?: string | null;
    context_window?: number | null;
    max_output_tokens?: number | null;
    max_reference_images?: number | null;
    max_input_images?: number | null;
    billing?: Billing;
    /** The price tiers of a model that has them (read by toTiers, tiers.ts). */
    tiers?: unknown;
    /** The clip lengths of a video model billed per second (toDurationRange). */
    duration_seconds?: unknown;
  };
};

/** A price as this server reports it. */
export type Price = {
  /** What the amounts are charged for. */
  unit:
    | "per_1m_tokens"
    | "per_image"
    | "per_video"
    | "per_song"
    | "per_call"
    | "per_second"
    | "per_minute"
    | "per_character"
    | "unknown";
  /** USD per 1M input tokens (text models). */
  input_usd?: number;
  /** USD per 1M output tokens (text models). */
  output_usd?: number;
  /** USD per image, video, song, call, second, minute or character. */
  amount_usd?: number;
  /**
   * Text models with a long-context tier: above this many input tokens the
   * whole request is billed at the multipliers.
   */
  long_context?: {
    above_input_tokens: number;
    input_multiplier: number;
    output_multiplier: number;
  };
  /**
   * The price in words, e.g. "$1.40 in / $7.00 out per 1M tokens", or for a
   * model priced by tier every tier's, "$0.114 at 480p, $0.246 at 720p
   * (default), $0.612 at 1080p per second of video". `amount_usd` is then
   * the default tier's.
   */
  display: string;
};

/** A model as this server reports it. */
export type CatalogModel = {
  id: string;
  name: string;
  provider: string;
  endpoint: string;
  capabilities: string[];
  description: string;
  released_at: string | null;
  context_window: number | null;
  max_output_tokens: number | null;
  /** The most reference images a video model takes, or null where the list gives none. */
  max_reference_images: number | null;
  /** The most images an image-edit model takes, or null where the list gives none. */
  max_input_images: number | null;
  price: Price;
  /** Every tier and its listed price, or null: a model without tiers, or a list that does not say. */
  tiers: Tiers | null;
  /** The clip lengths a model billed per second takes, or null. */
  duration_seconds: DurationRange | null;
};

/** The gateway's price unit: 1e-8 US dollars. */
const UNITS_PER_DOLLAR = 100_000_000;

const toUsd = (amount: number): number => amount / UNITS_PER_DOLLAR;

const isAmount = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * A dollar amount with the decimals the price has, between two and six:
 * $7.00, $0.36, $0.0273, and $0.02625 rather than $0.0262. A figure a call is
 * charged to the last digit is not printed as a rounder one.
 */
export function formatUsd(usd: number): string {
  const units = Math.round(usd * UNITS_PER_DOLLAR);
  let exact = 8;
  for (let n = Math.abs(units); exact > 0 && n % 10 === 0 && n !== 0; n /= 10) {
    exact--;
  }
  if (units === 0) exact = 0;
  const places = Math.min(6, Math.max(usd >= 1 ? 2 : 4, exact));
  const fixed = usd.toFixed(places);
  // Trailing zeros go, down to the two decimals a dollar amount is written with.
  const [whole, frac = ""] = fixed.split(".");
  const trimmed = frac.replace(/0+$/, "").padEnd(2, "0");
  return `$${whole}.${trimmed}`;
}

/**
 * A media price per unit, or, on a model whose tiers cost different amounts,
 * every tier's with the default marked: the words the package READMEs print
 * (lib/published-packages.ts, mediaPrice), so a price reads the same in both.
 */
function mediaDisplay(amount: number, unit: string, tiers: Tiers | null): string {
  if (!tiers || tiers.options.length < 2) return `${formatUsd(amount)} ${unit}`;
  if (new Set(tiers.options.map((t) => t.price_usd)).size > 1) {
    const each = tiers.options.map(
      (t) => `${formatUsd(t.price_usd)} at ${t.id}${t.id === tiers.default ? " (default)" : ""}`
    );
    return `${each.join(", ")} ${unit}`;
  }
  return `${formatUsd(amount)} at ${tiers.options.map((t) => t.id).join(", ")} ${unit}`;
}

/** The price of a model from its `kunavo.billing` and the endpoint it is on. */
export function priceOf(model: ApiModel): Price {
  const b = model.kunavo?.billing ?? {};
  const endpoint = model.kunavo?.endpoint;
  const tiers = toTiers(model.kunavo?.tiers);

  if (
    b.unit === "per_1m_tokens" &&
    isAmount(b.inputPer1MMicroCents) &&
    isAmount(b.outputPer1MMicroCents)
  ) {
    const input = toUsd(b.inputPer1MMicroCents);
    const output = toUsd(b.outputPer1MMicroCents);
    const price: Price = {
      unit: "per_1m_tokens",
      input_usd: input,
      output_usd: output,
      display: `${formatUsd(input)} in / ${formatUsd(output)} out per 1M tokens`,
    };
    const lc = b.longContext;
    if (
      lc &&
      isAmount(lc.aboveInputTokens) &&
      isAmount(lc.inputMultiplier) &&
      isAmount(lc.outputMultiplier)
    ) {
      price.long_context = {
        above_input_tokens: lc.aboveInputTokens,
        input_multiplier: lc.inputMultiplier,
        output_multiplier: lc.outputMultiplier,
      };
      price.display += `; above ${lc.aboveInputTokens.toLocaleString("en-US")} input tokens the whole request is billed at ${lc.inputMultiplier}x input and ${lc.outputMultiplier}x output`;
    }
    return price;
  }

  if (b.unit === "per_second" && isAmount(b.perSecondMicroCents)) {
    const amount = toUsd(b.perSecondMicroCents);
    return {
      unit: "per_second",
      amount_usd: amount,
      display: mediaDisplay(amount, `per second${endpoint === "video" ? " of video" : ""}`, tiers),
    };
  }

  if (b.unit === "per_minute" && isAmount(b.perMinuteMicroCents)) {
    const amount = toUsd(b.perMinuteMicroCents);
    return { unit: "per_minute", amount_usd: amount, display: `${formatUsd(amount)} per minute` };
  }

  if (b.unit === "per_character" && isAmount(b.perCharacterMicroCents)) {
    const amount = toUsd(b.perCharacterMicroCents);
    return {
      unit: "per_character",
      amount_usd: amount,
      display: `${formatUsd(amount)} per character`,
    };
  }

  if ((b.unit === "per_image" || b.unit === "per_call") && isAmount(b.perCallMicroCents)) {
    const amount = toUsd(b.perCallMicroCents);
    if (b.unit === "per_image") {
      return { unit: "per_image", amount_usd: amount, display: mediaDisplay(amount, "per image", tiers) };
    }
    if (endpoint === "video") {
      return { unit: "per_video", amount_usd: amount, display: mediaDisplay(amount, "per video", tiers) };
    }
    if (endpoint === "audio_music") {
      return { unit: "per_song", amount_usd: amount, display: mediaDisplay(amount, "per song", tiers) };
    }
    return { unit: "per_call", amount_usd: amount, display: mediaDisplay(amount, "per call", tiers) };
  }

  return { unit: "unknown", display: "price not published by the API; see https://kunavo.com/pricing" };
}

/** The models whose entry in the list said what they take. */
const CAPABILITIES_LISTED = new WeakSet<CatalogModel>();

/**
 * Whether the list said what this model takes. An entry without the field
 * says nothing: it is not the same as a model that takes nothing, and no
 * request is refused on its account.
 */
export const capabilitiesListed = (model: CatalogModel): boolean => CAPABILITIES_LISTED.has(model);

export function toCatalogModel(model: ApiModel): CatalogModel {
  const k = model.kunavo ?? {};
  const made = toCatalogFields(model);
  if (Array.isArray(k.capabilities)) CAPABILITIES_LISTED.add(made);
  return made;
}

function toCatalogFields(model: ApiModel): CatalogModel {
  const k = model.kunavo ?? {};
  return {
    id: model.id,
    name: model.name ?? model.id,
    provider: model.owned_by ?? "",
    endpoint: k.endpoint ?? "",
    capabilities: Array.isArray(k.capabilities) ? k.capabilities : [],
    description: model.description ?? "",
    released_at: k.released_at ?? null,
    context_window: k.context_window ?? model.context_length ?? null,
    max_output_tokens: k.max_output_tokens ?? null,
    max_reference_images: count(k.max_reference_images),
    max_input_images: count(k.max_input_images),
    price: priceOf(model),
    tiers: toTiers(k.tiers),
    duration_seconds: toDurationRange(k.duration_seconds),
  };
}

/** A count the list gives, or null for one it does not give or gives as something else. */
const count = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null);

/** The models of one endpoint, in the order the API lists them. */
export function modelsOn(models: CatalogModel[], endpoint: Endpoint): CatalogModel[] {
  return models.filter((m) => m.endpoint === endpoint);
}

/** Where a model's own page is. Every listed model has one. */
export function modelPageUrl(id: string): string {
  return `https://kunavo.com/models/${encodeURIComponent(id)}`;
}
