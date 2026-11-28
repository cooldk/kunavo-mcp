/**
 * A model's price tiers and clip lengths, as GET /v1/models lists them under
 * `kunavo.tiers` and `kunavo.duration_seconds`.
 *
 *   "tiers": { "parameter": "resolution", "default": "720p",
 *              "options": [ { "id": "480p", "price_usd": 0.114 }, … ] }
 *   "duration_seconds": { "min": 4, "max": 15, "default": 5 }
 *
 * `parameter` is the request field that picks the tier, `default` the tier of
 * a request that names none, and an option's `price_usd` the listed price of
 * one unit at that tier (an image, a video, a second of video). Both fields
 * are null on a model they do not apply to.
 *
 * What the tools do with them: the list prices a request before it is sent,
 * and a tier field the model is not priced by (a resolution sent to a model
 * priced by render speed) is refused here, with the tiers and their prices,
 * as the API would refuse it. A value in the right field is sent as given.
 * The API refuses one that is none of the model's tiers with a 400 that
 * names them, and reads some that the list does not give as a tier (another
 * case, a second name of a tier, a Veo model's "1920x1080" as 1080p): a
 * check here could only refuse those wrongly. Until 2026-10-17 the API made
 * and charged such a value at a tier of its own reading, and every value
 * that was none of the listed ids was refused here.
 *
 * Read defensively. A list that has no such field for a model (an older
 * gateway), or has it in a shape this code does not know, says nothing: the
 * model is then treated as it was before the field existed, and no request is
 * refused on its account.
 */

/** One tier: the value to send, and its listed price in USD per unit. */
export type Tier = { id: string; price_usd: number };

export type Tiers = {
  /** The request field that picks the tier: "resolution", "rendering_speed" or "quality". */
  parameter: string;
  /** The id of the tier a request gets when it names none. */
  default: string;
  /** Every tier, in the order the API lists them (cheapest first). */
  options: Tier[];
};

/** The clip lengths a video model billed per second takes, in whole seconds. */
export type DurationRange = { min: number; max: number; default: number };

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const isPrice = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isSeconds = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

/**
 * `kunavo.tiers` of a list entry, or null when the entry has none or has one
 * this code cannot read whole. A tier list that is partly unreadable is not
 * used in part: refusing a value on half a list would be refusing on a guess.
 */
export function toTiers(raw: unknown): Tiers | null {
  if (!isObject(raw)) return null;
  const { parameter, default: fallback, options } = raw;
  if (typeof parameter !== "string" || parameter.length === 0) return null;
  if (typeof fallback !== "string" || fallback.length === 0) return null;
  if (!Array.isArray(options) || options.length === 0) return null;
  const tiers: Tier[] = [];
  for (const o of options) {
    if (!isObject(o) || typeof o.id !== "string" || o.id.length === 0 || !isPrice(o.price_usd)) return null;
    tiers.push({ id: o.id, price_usd: o.price_usd });
  }
  // The default has to be one of them, or the list does not say what a
  // request without a tier costs.
  if (!tiers.some((t) => t.id === fallback)) return null;
  return { parameter, default: fallback, options: tiers };
}

/** `kunavo.duration_seconds` of a list entry, or null. */
export function toDurationRange(raw: unknown): DurationRange | null {
  if (!isObject(raw)) return null;
  const { min, max, default: fallback } = raw;
  if (!isSeconds(min) || !isSeconds(max) || !isSeconds(fallback)) return null;
  if (min > max || fallback < min || fallback > max) return null;
  return { min, max, default: fallback };
}

/** The tier of a request that names none. */
export function defaultTier(tiers: Tiers): Tier {
  return tiers.options.find((t) => t.id === tiers.default)!;
}

/** The request fields that can pick a tier, as the tools take them. */
export type TierArguments = { resolution?: string; rendering_speed?: string };

const FIELDS = ["resolution", "rendering_speed"] as const;

/**
 * Why a request's tier arguments cannot be sent to this model as they are,
 * or null when they can. `price` words a tier's price ("$0.612 per second of
 * video"); the caller has the model's unit.
 *
 * Refused: a value in the other tier field, which the model is not priced by
 * and the API refuses. A value in the model's own field is the API's to read
 * or refuse (see the top of this file). A model without tiers in the list is
 * not judged at all, and neither is one priced by a field the tools do not
 * take (`quality`): its tier cannot be chosen here.
 */
export function tierFault(
  model: { id: string; tiers: Tiers | null },
  given: TierArguments,
  price: (usd: number) => string
): string | null {
  const tiers = model.tiers;
  if (!tiers || !(FIELDS as readonly string[]).includes(tiers.parameter)) return null;
  const listed = tiers.options
    .map((t) => `${t.id} (${price(t.price_usd)}${t.id === tiers.default ? ", the default" : ""})`)
    .join(", ");

  for (const field of FIELDS) {
    const value = given[field];
    if (value === undefined || value === "") continue;
    if (field !== tiers.parameter) {
      return (
        `Model "${model.id}" is priced by ${tiers.parameter}, and does not read ${field}: ` +
        `the API refuses "${value}" there with a 400, so nothing was sent. ` +
        `Leave ${field} out, and choose a tier with ${tiers.parameter}: ${listed}.`
      );
    }
  }
  return null;
}
