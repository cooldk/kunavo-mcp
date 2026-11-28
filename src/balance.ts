/**
 * GET /v1/balance as the tools report it: what the key can spend right now.
 *
 * The API answers with the account's wallet, what its running image, video
 * and music tasks hold, the difference, the monthly limit on the calling key
 * and the monthly cap on the account when there is one, and whether
 * auto-recharge is on:
 *
 *   {"object":"balance","balance_usd":12.5,"reserved_usd":3.06,
 *    "available_usd":9.44,
 *    "api_key":{"id":"…","name":"production","prefix":"sk-kn-aZ8x",
 *      "monthly_limit":{"limit_usd":50,"spent_usd":12.25,
 *        "remaining_usd":37.75,"resets_at":"2026-11-01T00:00:00.000Z"}},
 *    "account":{"monthly_cap":null},
 *    "auto_recharge":{"status":"off"}}
 *
 * Before a request runs the API reserves an estimate of its cost (for an
 * image or a video, the listed price of its tier, times the seconds on a
 * model priced per second and times the images asked for) and answers 402
 * when that is more than `available_usd`, or more than the `remaining_usd`
 * of a limit, which the API judges on a count of its own (HOW_TO_READ says
 * how the two can differ). So this is the call to make before an expensive
 * request, and after a 402 for a monthly limit, which carries no figures of
 * its own.
 *
 * It is read defensively, like the model list: a field the API did not send,
 * or sent in another type, is told as unknown and never guessed. A ceiling
 * the answer leaves out, or has in a form this code cannot read, is not
 * reported as "no limit": it is listed in `unread`, and the text says it
 * could not be read. Only an explicit null is "none".
 */

/** A monthly ceiling: the key's own limit, or the account's cap. */
export type MonthlyCeiling = {
  limit_usd: number;
  /** Charged under it this calendar month (UTC), successful calls only. */
  spent_usd: number;
  /** What is left of it, rounded down, never below zero. */
  remaining_usd: number;
  /** When the month's count starts again from zero (ISO 8601, UTC), or null when the API did not say. */
  resets_at: string | null;
};

/** The balance as this server reports it. */
export type Balance = {
  /** The account's wallet, in USD. The figure a wallet 402 reports. Can be below zero. */
  balance_usd: number;
  /** Held for the account's running image, video and music tasks. */
  reserved_usd: number;
  /** balance_usd less reserved_usd, rounded down, never below zero. */
  available_usd: number;
  api_key: {
    name: string;
    prefix: string;
    /** The monthly spend limit set on this key; null when it has none, or when the answer did not give it readably (then in `unread`). */
    monthly_limit: MonthlyCeiling | null;
  };
  account: {
    /** A monthly cap on the whole account; null when it has none, or when the answer did not give it readably (then in `unread`). */
    monthly_cap: MonthlyCeiling | null;
  };
  auto_recharge: {
    /** "on", "paused" or "off"; any other word the API may send later is passed on. */
    status: string;
  };
  /** Ceilings the answer left out or had in a form that could not be read ("api_key.monthly_limit"); each is null above. */
  unread: string[];
};

const isAmount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

function toCeiling(v: unknown): MonthlyCeiling | null {
  if (!isObject(v)) return null;
  if (!isAmount(v.limit_usd) || !isAmount(v.spent_usd) || !isAmount(v.remaining_usd)) return null;
  return {
    limit_usd: v.limit_usd,
    spent_usd: v.spent_usd,
    remaining_usd: v.remaining_usd,
    resets_at: typeof v.resets_at === "string" ? v.resets_at : null,
  };
}

/**
 * The API's answer as a Balance, or null when it is not one: the three wallet
 * figures are what make it a balance, and an answer without them (another
 * service behind the base URL, a page) is not read as an empty wallet.
 */
export function toBalance(raw: unknown): Balance | null {
  if (!isObject(raw)) return null;
  if (!isAmount(raw.balance_usd) || !isAmount(raw.reserved_usd) || !isAmount(raw.available_usd)) {
    return null;
  }
  const key = isObject(raw.api_key) ? raw.api_key : {};
  const account = isObject(raw.account) ? raw.account : {};
  const auto = isObject(raw.auto_recharge) ? raw.auto_recharge : {};
  const unread: string[] = [];
  /**
   * None only when the answer says so (null). The API always sends both
   * ceilings, so one it left out, or sent as something else, is unknown: it
   * may well be there, and "no limit" would invite a spend it refuses.
   */
  const ceiling = (v: unknown, where: string): MonthlyCeiling | null => {
    if (v === null) return null;
    const read = toCeiling(v);
    if (!read) unread.push(where);
    return read;
  };
  return {
    balance_usd: raw.balance_usd,
    reserved_usd: raw.reserved_usd,
    available_usd: raw.available_usd,
    api_key: {
      name: typeof key.name === "string" ? key.name : "",
      prefix: typeof key.prefix === "string" ? key.prefix : "",
      monthly_limit: ceiling(key.monthly_limit, "api_key.monthly_limit"),
    },
    account: { monthly_cap: ceiling(account.monthly_cap, "account.monthly_cap") },
    auto_recharge: { status: typeof auto.status === "string" ? auto.status : "unknown" },
    unread,
  };
}

/**
 * A dollar amount of a balance: two decimals, and more where the amount has
 * them (the API reports to the millionth of a dollar, and a refused call's
 * hold is often a fraction of a cent).
 */
export function balanceUsd(n: number): string {
  const fixed = n.toFixed(6);
  // Less than a millionth either way is nothing, not "-$0.00".
  if (Number(fixed) === 0) return "$0.00";
  const s = fixed.replace(/0+$/, "").replace(/\.$/, "");
  const [whole, frac = ""] = s.split(".");
  const sign = whole!.startsWith("-") ? "-" : "";
  return `${sign}$${whole!.replace("-", "")}.${frac.padEnd(2, "0")}`;
}

const day = (iso: string | null): string => (iso && /^\d{4}-\d{2}-\d{2}T/.test(iso) ? iso.slice(0, 10) : "");

function ceilingLine(what: string, c: MonthlyCeiling | null, none: string, unread: boolean): string {
  if (unread) return `${what}: could not be read from the API's answer.`;
  if (!c) return none;
  const resets = day(c.resets_at);
  return (
    `${what}: ${balanceUsd(c.limit_usd)} a month, ${balanceUsd(c.spent_usd)} spent, ` +
    `${balanceUsd(c.remaining_usd)} left${resets ? `; the count starts again on ${resets} (UTC)` : ""}.`
  );
}

/** What auto-recharge being in this state means for a low balance. */
export function autoRechargeLine(status: string): string {
  switch (status) {
    case "on":
      return "Auto-recharge: on. When balance_usd (what running tasks hold not taken off) is under the threshold the account's owner set, the wallet is refilled from the account's saved payment method (a charge to it), within the limits set for refills, and a request refused for the wallet is tried once more after the refill. At or over the threshold no refill is made, however little is available, and a refill those limits stop is not made: such a request is refused. The threshold is not in this answer.";
    case "paused":
      return "Auto-recharge: paused. It is switched on but stopped, and stays so until the account's owner acts at https://kunavo.com/app/billing.";
    case "off":
      return "Auto-recharge: off. The wallet is topped up by hand at https://kunavo.com/app/billing.";
    default:
      return `Auto-recharge: ${status}.`;
  }
}

/**
 * How to act on the figures. It goes into the tool's text and into its
 * structured result alike: a client may hand its model only one of the two.
 */
export const HOW_TO_READ =
  "Before a request runs, the API reserves an estimate of its cost: for an image or a video, the listed price of its tier, " +
  "times the seconds on a model priced per second and times the number of images asked for (list_models has the prices and the clip lengths); " +
  "for a text request its input plus its max_tokens of output, or 32,000 output tokens when it sets none. " +
  "The request is refused with a 402 when that is more than available_usd, or more than the remaining_usd of a monthly limit. " +
  "With auto-recharge on, a request over available_usd can first have the wallet refilled from the saved payment method (a charge to it) and be tried once more, " +
  "but only when balance_usd (holds not taken off) is under the threshold the account's owner set and the limits on refills allow it; " +
  "otherwise, or when the refill does not cover it, it is refused, and a 402 that comes while a refill is under way carries Retry-After. " +
  "A request that is being answered also holds its estimate until it finishes, and that is not in reserved_usd, " +
  "so several requests sent at once can be refused although each alone would fit. " +
  "The monthly limits count settled spend only, and the API judges each request on a count of its own that can be up to a minute old: " +
  "what running tasks and requests hold is not in spent_usd, so requests running at the same time can together take a key or the account past a limit, " +
  "and close to a limit a request under remaining_usd can be refused, or one over it admitted by as much as was charged in the last minute. " +
  "The estimate is not the charge: a request can be charged more than its listed price (the balance can then go below zero), " +
  "and get_usage reports what was charged.";

/** The balance in words. */
export function balanceText(b: Balance): string {
  const who = b.api_key.name
    ? `Key "${b.api_key.name}"${b.api_key.prefix ? ` (${b.api_key.prefix}…)` : ""}`
    : "This key";
  return [
    `Wallet: ${balanceUsd(b.balance_usd)}. Held for running tasks: ${balanceUsd(b.reserved_usd)}. Available: ${balanceUsd(b.available_usd)}.`,
    ceilingLine(
      `${who}, monthly limit`,
      b.api_key.monthly_limit,
      `${who}: no monthly limit of its own.`,
      b.unread.includes("api_key.monthly_limit")
    ),
    ceilingLine(
      "Account monthly cap",
      b.account.monthly_cap,
      "Account: no monthly cap.",
      b.unread.includes("account.monthly_cap")
    ),
    autoRechargeLine(b.auto_recharge.status),
    HOW_TO_READ,
  ].join("\n");
}
