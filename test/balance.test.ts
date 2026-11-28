import { describe, expect, it } from "vitest";
import { autoRechargeLine, balanceText, balanceUsd, HOW_TO_READ, toBalance } from "../src/balance.js";

/**
 * GET /v1/balance as the tools read and word it (src/balance.ts). The tool
 * itself, through a client and the stand-in API, is in tools.test.ts.
 */

/** The answer the API's own documentation prints. */
const ANSWER = {
  object: "balance",
  balance_usd: 12.5,
  reserved_usd: 3.06,
  available_usd: 9.44,
  api_key: {
    id: "k_abc123",
    name: "production",
    prefix: "sk-kn-aZ8x",
    monthly_limit: { limit_usd: 50, spent_usd: 12.25, remaining_usd: 37.75, resets_at: "2026-11-01T00:00:00.000Z" },
  },
  account: { monthly_cap: null },
  auto_recharge: { status: "off" },
};

describe("toBalance", () => {
  it("reads the API's answer, and leaves the key's id behind", () => {
    expect(toBalance(ANSWER)).toEqual({
      balance_usd: 12.5,
      reserved_usd: 3.06,
      available_usd: 9.44,
      api_key: {
        name: "production",
        prefix: "sk-kn-aZ8x",
        monthly_limit: { limit_usd: 50, spent_usd: 12.25, remaining_usd: 37.75, resets_at: "2026-11-01T00:00:00.000Z" },
      },
      account: { monthly_cap: null },
      auto_recharge: { status: "off" },
      unread: [],
    });
  });

  it("is null for an answer without the three wallet figures: that is not a balance, and not an empty wallet", () => {
    for (const not of [
      null,
      "ok",
      [],
      {},
      { object: "list", data: [] },
      { ...ANSWER, balance_usd: "12.5" },
      { ...ANSWER, reserved_usd: undefined },
      { ...ANSWER, available_usd: Number.NaN },
    ]) {
      expect(toBalance(not), JSON.stringify(not)).toBeNull();
    }
  });

  it("says what is available as the API gives it, never the balance less what is held", () => {
    // Overdrawn: the API's available is 0, not -0.75.
    const text = balanceText(toBalance({ ...ANSWER, balance_usd: -0.75, reserved_usd: 0, available_usd: 0 })!);
    expect(text).toContain("Wallet: -$0.75. Held for running tasks: $0.00. Available: $0.00.");
  });

  it("takes a wallet in the red as it is", () => {
    expect(toBalance({ ...ANSWER, balance_usd: -0.75, available_usd: 0 })).toMatchObject({ balance_usd: -0.75, available_usd: 0 });
  });

  it("reads a ceiling it cannot read whole as unread, not as none, and a missing part as unknown", () => {
    const b = toBalance({
      balance_usd: 1,
      reserved_usd: 0,
      available_usd: 1,
      api_key: { monthly_limit: { limit_usd: 5, spent_usd: "1", remaining_usd: 4 } },
      account: { monthly_cap: { limit_usd: 100, spent_usd: 20, remaining_usd: 80 } },
    })!;
    expect(b.api_key).toEqual({ name: "", prefix: "", monthly_limit: null });
    expect(b.unread).toEqual(["api_key.monthly_limit"]);
    expect(b.account.monthly_cap).toEqual({ limit_usd: 100, spent_usd: 20, remaining_usd: 80, resets_at: null });
    expect(b.auto_recharge.status).toBe("unknown");
    const text = balanceText(b);
    expect(text).toContain("This key, monthly limit: could not be read from the API's answer.");
    expect(text).not.toContain("no monthly limit");
    // Only an explicit null is none. The API always sends both ceilings, so
    // one it leaves out, or a part of the answer that is not an object, is
    // unknown: "no limit" would invite a spend it refuses.
    const missing = toBalance({ ...ANSWER, api_key: { name: "x", prefix: "y" }, account: {} })!;
    expect(missing.unread).toEqual(["api_key.monthly_limit", "account.monthly_cap"]);
    expect(balanceText(missing)).not.toContain("no monthly limit");
    expect(toBalance({ ...ANSWER, api_key: "k", account: [] })!.unread).toEqual(["api_key.monthly_limit", "account.monthly_cap"]);
    const none = toBalance({ ...ANSWER, api_key: { name: "x", prefix: "y", monthly_limit: null }, account: { monthly_cap: null } })!;
    expect(none.unread).toEqual([]);
    expect(none.api_key.monthly_limit).toBeNull();
  });

  it("passes on an auto-recharge status it does not know", () => {
    expect(toBalance({ ...ANSWER, auto_recharge: { status: "suspended" } })!.auto_recharge.status).toBe("suspended");
  });
});

describe("balanceUsd", () => {
  it("writes two decimals, and more where the amount has them", () => {
    expect(balanceUsd(12.5)).toBe("$12.50");
    expect(balanceUsd(50)).toBe("$50.00");
    expect(balanceUsd(0.0012)).toBe("$0.0012");
    expect(balanceUsd(0.224034)).toBe("$0.224034");
    expect(balanceUsd(0)).toBe("$0.00");
    expect(balanceUsd(1234.5)).toBe("$1234.50");
  });

  it("writes a wallet in the red with its sign before the dollar, and no minus for nothing", () => {
    expect(balanceUsd(-0.75)).toBe("-$0.75");
    expect(balanceUsd(-12)).toBe("-$12.00");
    expect(balanceUsd(-0.0000001)).toBe("$0.00");
  });
});

describe("balanceText", () => {
  it("says the wallet, what is held, what is available, each ceiling, and auto-recharge", () => {
    const text = balanceText(toBalance(ANSWER)!);
    expect(text.split("\n")).toEqual([
      "Wallet: $12.50. Held for running tasks: $3.06. Available: $9.44.",
      'Key "production" (sk-kn-aZ8x…), monthly limit: $50.00 a month, $12.25 spent, $37.75 left; the count starts again on 2026-11-01 (UTC).',
      "Account: no monthly cap.",
      "Auto-recharge: off. The wallet is topped up by hand at https://kunavo.com/app/billing.",
      HOW_TO_READ,
    ]);
  });

  it("says so when the key has no limit, and words an account cap like a limit", () => {
    const text = balanceText(
      toBalance({
        ...ANSWER,
        api_key: { name: "agent", prefix: "sk-kn-agent", monthly_limit: null },
        account: { monthly_cap: { limit_usd: 2000, spent_usd: 1999.5, remaining_usd: 0.5, resets_at: "2026-11-01T00:00:00.000Z" } },
      })!
    );
    expect(text).toContain('Key "agent" (sk-kn-agent…): no monthly limit of its own.');
    expect(text).toContain("Account monthly cap: $2000.00 a month, $1999.50 spent, $0.50 left; the count starts again on 2026-11-01 (UTC).");
  });

  it("leaves out a reset date the API did not give, and a name it did not give", () => {
    const text = balanceText(
      toBalance({
        balance_usd: 1,
        reserved_usd: 0,
        available_usd: 1,
        api_key: { monthly_limit: { limit_usd: 5, spent_usd: 1, remaining_usd: 4 } },
        account: {},
        auto_recharge: { status: "on" },
      })!
    );
    expect(text).toContain("This key, monthly limit: $5.00 a month, $1.00 spent, $4.00 left.");
    expect(text).not.toContain("starts again");
  });

  it("tells the three auto-recharge states apart, and passes on a fourth", () => {
    expect(autoRechargeLine("on")).toMatch(/^Auto-recharge: on\. .*refilled/);
    expect(autoRechargeLine("paused")).toMatch(/^Auto-recharge: paused\. .*stopped.*https:\/\/kunavo\.com\/app\/billing/);
    expect(autoRechargeLine("off")).toMatch(/^Auto-recharge: off\./);
    expect(autoRechargeLine("suspended")).toBe("Auto-recharge: suspended.");
  });

  it("explains what a request is refused on, without promising the listed price is the charge", () => {
    expect(HOW_TO_READ).toContain("refused with a 402 when that is more than available_usd, or more than the remaining_usd of a monthly limit");
    expect(HOW_TO_READ).toContain("times the number of images asked for");
    expect(HOW_TO_READ).toContain("or 32,000 output tokens when it sets none");
    expect(HOW_TO_READ).toContain("is not in reserved_usd");
    // A refill only under the owner's threshold, on the balance with the holds
    // left in (lib/billing/auto-recharge-decision.ts); a refill under way is
    // waited on, and the 402 that comes before it lands carries Retry-After.
    expect(HOW_TO_READ).toContain(
      "With auto-recharge on, a request over available_usd can first have the wallet refilled from the saved payment method (a charge to it) and be tried once more, " +
        "but only when balance_usd (holds not taken off) is under the threshold the account's owner set and the limits on refills allow it; " +
        "otherwise, or when the refill does not cover it, it is refused, and a 402 that comes while a refill is under way carries Retry-After."
    );
    expect(HOW_TO_READ).not.toMatch(/first has the wallet refilled|refused only when no refill is made/);
    expect(HOW_TO_READ).toContain("requests running at the same time can together take a key or the account past a limit");
    // The API judges a limit on its own count, which is not the one reported:
    // no promise that remaining_usd decides a request to the cent.
    expect(HOW_TO_READ).toContain("the API judges each request on a count of its own that can be up to a minute old");
    expect(HOW_TO_READ).toContain(
      "close to a limit a request under remaining_usd can be refused, or one over it admitted by as much as was charged in the last minute."
    );
    expect(HOW_TO_READ).toContain("The estimate is not the charge: a request can be charged more than its listed price");
  });

  it("promises no refill that the account's own limits on refills can stop", () => {
    expect(autoRechargeLine("on")).toContain("a refill those limits stop is not made");
  });

  it("promises no refill while the balance is at or over the owner's threshold, however little is available", () => {
    const on = autoRechargeLine("on");
    expect(on).toContain("When balance_usd (what running tasks hold not taken off) is under the threshold the account's owner set");
    expect(on).toContain("At or over the threshold no refill is made, however little is available");
    expect(on).not.toMatch(/a request needs more than is available, the wallet is refilled/);
  });
});
