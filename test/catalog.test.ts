import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ENDPOINTS,
  formatUsd,
  modelPageUrl,
  priceOf,
  toCatalogModel,
  type ApiModel,
} from "../src/catalog.js";

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/models.json", import.meta.url), "utf8")
) as { data: ApiModel[] };

describe("formatUsd", () => {
  it("keeps the decimals a price has, between two and six", () => {
    expect(formatUsd(7)).toBe("$7.00");
    expect(formatUsd(17.5)).toBe("$17.50");
    expect(formatUsd(0.36)).toBe("$0.36");
    expect(formatUsd(0.2)).toBe("$0.20");
    expect(formatUsd(0.04)).toBe("$0.04");
    expect(formatUsd(0.0273)).toBe("$0.0273");
    expect(formatUsd(0.114)).toBe("$0.114");
    // Four decimals would print this one under what a call costs.
    expect(formatUsd(0.02625)).toBe("$0.02625");
    expect(formatUsd(4.375)).toBe("$4.375");
    expect(formatUsd(0)).toBe("$0.00");
  });

  it("rounds past six decimals instead of printing noise", () => {
    expect(formatUsd(0.12345678)).toBe("$0.123457");
  });
});

describe("priceOf", () => {
  it("reads a text model's two rates, per 1M tokens", () => {
    const price = priceOf({
      id: "t",
      kunavo: {
        endpoint: "chat",
        billing: { unit: "per_1m_tokens", inputPer1MMicroCents: 140_000_000, outputPer1MMicroCents: 700_000_000 },
      },
    });
    expect(price).toEqual({
      unit: "per_1m_tokens",
      input_usd: 1.4,
      output_usd: 7,
      display: "$1.40 in / $7.00 out per 1M tokens",
    });
  });

  it("says when a long prompt is billed at a multiple", () => {
    const price = priceOf({
      id: "t",
      kunavo: {
        endpoint: "chat",
        billing: {
          unit: "per_1m_tokens",
          inputPer1MMicroCents: 80_000_000,
          outputPer1MMicroCents: 400_000_000,
          longContext: { aboveInputTokens: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
        },
      },
    });
    expect(price.long_context).toEqual({
      above_input_tokens: 272_000,
      input_multiplier: 2,
      output_multiplier: 1.5,
    });
    expect(price.display).toBe(
      "$0.80 in / $4.00 out per 1M tokens; above 272,000 input tokens the whole request is billed at 2x input and 1.5x output"
    );
  });

  it("names what a flat price is for by the endpoint", () => {
    const flat = (endpoint: string, unit: string) =>
      priceOf({ id: "m", kunavo: { endpoint, billing: { unit, perCallMicroCents: 9_000_000 } } });
    expect(flat("image", "per_image").display).toBe("$0.09 per image");
    expect(flat("image_edit", "per_image").unit).toBe("per_image");
    expect(flat("video", "per_call")).toMatchObject({ unit: "per_video", display: "$0.09 per video" });
    expect(flat("audio_music", "per_call")).toMatchObject({ unit: "per_song", display: "$0.09 per song" });
    expect(flat("tts", "per_call")).toMatchObject({ unit: "per_call", display: "$0.09 per call" });
  });

  it("reads a per-second price", () => {
    expect(
      priceOf({ id: "v", kunavo: { endpoint: "video", billing: { unit: "per_second", perSecondMicroCents: 24_600_000 } } })
    ).toEqual({ unit: "per_second", amount_usd: 0.246, display: "$0.246 per second of video" });
  });

  it("does not invent a price the API did not publish", () => {
    for (const billing of [undefined, {}, { unit: "per_1m_tokens" }, { unit: "per_image" }, { unit: "per_parsec" }]) {
      const price = priceOf({ id: "x", kunavo: { endpoint: "chat", billing } });
      expect(price.unit).toBe("unknown");
      expect(price.input_usd).toBeUndefined();
      expect(price.amount_usd).toBeUndefined();
    }
  });
});

describe("the gateway's own model list", () => {
  it("is not empty and every entry has a price", () => {
    expect(fixture.data.length).toBeGreaterThan(0);
    for (const m of fixture.data) {
      const model = toCatalogModel(m);
      expect(model.price.unit, m.id).not.toBe("unknown");
      expect(model.price.display, m.id).toMatch(/^\$\d/);
      expect(ENDPOINTS as readonly string[], m.id).toContain(model.endpoint);
      expect(model.name.length, m.id).toBeGreaterThan(0);
    }
  });

  it("gives text models a context window and media models none", () => {
    for (const m of fixture.data.map(toCatalogModel)) {
      if (m.endpoint === "chat") {
        expect(m.context_window, m.id).toBeGreaterThan(0);
        expect(m.max_output_tokens, m.id).toBeGreaterThan(0);
      } else {
        expect(m.context_window, m.id).toBeNull();
        expect(m.max_output_tokens, m.id).toBeNull();
      }
    }
  });

  it("does not pass on the gateway's internal billing fields", () => {
    for (const m of fixture.data.map(toCatalogModel)) {
      expect(JSON.stringify(m), m.id).not.toMatch(/markupFactor|MicroCents/);
    }
  });
});

describe("a model priced by tier", () => {
  const tiered = (tiers: unknown, billing: Record<string, unknown>, endpoint = "video"): ApiModel => ({
    id: "clip-model",
    kunavo: { endpoint, billing, tiers },
  });
  const byResolution = {
    parameter: "resolution",
    default: "720p",
    options: [
      { id: "480p", price_usd: 0.114 },
      { id: "720p", price_usd: 0.246 },
      { id: "1080p", price_usd: 0.612 },
    ],
  };

  it("is worded tier by tier, the default marked, and priced at its default tier", () => {
    const price = priceOf(tiered(byResolution, { unit: "per_second", perSecondMicroCents: 24_600_000 }));
    expect(price).toEqual({
      unit: "per_second",
      amount_usd: 0.246,
      display: "$0.114 at 480p, $0.246 at 720p (default), $0.612 at 1080p per second of video",
    });
  });

  it("is worded once when every tier costs the same", () => {
    const same = { parameter: "resolution", default: "1K", options: [{ id: "1K", price_usd: 0.04 }, { id: "2K", price_usd: 0.04 }] };
    expect(priceOf(tiered(same, { unit: "per_image", perCallMicroCents: 4_000_000 }, "image")).display).toBe(
      "$0.04 at 1K, 2K per image"
    );
  });

  it("is worded as before by a list that does not give tiers, or gives them in a shape this code does not know", () => {
    for (const tiers of [undefined, null, "720p", { ...byResolution, default: "4k" }]) {
      expect(priceOf(tiered(tiers, { unit: "per_call", perCallMicroCents: 36_000_000 })).display, JSON.stringify(tiers)).toBe(
        "$0.36 per video"
      );
    }
  });

  it("carries its tiers and clip lengths, and null for each where the list has none", () => {
    const model = toCatalogModel({
      id: "clip-model",
      kunavo: {
        endpoint: "video",
        billing: { unit: "per_second", perSecondMicroCents: 24_600_000 },
        tiers: byResolution,
        duration_seconds: { min: 4, max: 15, default: 5 },
      },
    } as ApiModel);
    expect(model.tiers).toEqual(byResolution);
    expect(model.duration_seconds).toEqual({ min: 4, max: 15, default: 5 });
    const older = toCatalogModel({ id: "old", kunavo: { endpoint: "video", billing: { unit: "per_call", perCallMicroCents: 1 } } });
    expect(older.tiers).toBeNull();
    expect(older.duration_seconds).toBeNull();
  });

  it("reads every entry of the gateway's own list: tiers on the tiered, clip lengths on the per-second", () => {
    for (const entry of fixture.data) {
      const model = toCatalogModel(entry);
      const k = entry.kunavo as { tiers: unknown; duration_seconds: unknown };
      expect(model.tiers, entry.id).toEqual(k.tiers);
      expect(model.duration_seconds, entry.id).toEqual(k.duration_seconds);
      if (model.tiers) {
        // The listed price is the default tier's, as the API charges a request that names none.
        const def = model.tiers.options.find((t) => t.id === model.tiers!.default)!;
        expect(model.price.amount_usd, entry.id).toBe(def.price_usd);
        for (const t of model.tiers.options) expect(model.price.display, entry.id).toContain(formatUsd(t.price_usd));
      }
    }
  });
});

describe("modelPageUrl", () => {
  it("is the model's page on kunavo.com", () => {
    expect(modelPageUrl("claude-sonnet-5")).toBe("https://kunavo.com/models/claude-sonnet-5");
  });
});
