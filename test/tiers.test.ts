import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { defaultTier, tierFault, toDurationRange, toTiers, type Tiers } from "../src/tiers.js";

/**
 * `kunavo.tiers` and `kunavo.duration_seconds` of the model list, as the
 * tools read them (src/tiers.ts): what is taken, what is not, and when a
 * request's tier is refused before it is sent.
 *
 * The entries are the fixture's, which is the real GET /v1/models route's
 * answer to the catalog; no tier or price is typed in here except as an
 * example of a shape.
 */

type Entry = { id: string; kunavo: { endpoint: string; tiers: unknown; duration_seconds: unknown; billing: { unit: string } } };
const fixture = JSON.parse(readFileSync(new URL("./fixtures/models.json", import.meta.url), "utf8")) as { data: Entry[] };
const tiered = fixture.data.filter((m) => m.kunavo.tiers !== null);
const price = (usd: number) => `$${usd}`;

describe("toTiers", () => {
  it("reads every tiered entry of the list whole", () => {
    expect(tiered.length).toBeGreaterThan(5);
    for (const m of tiered) {
      const tiers = toTiers(m.kunavo.tiers);
      expect(tiers, m.id).not.toBeNull();
      expect(tiers, m.id).toEqual(m.kunavo.tiers);
      expect(defaultTier(tiers!).id, m.id).toBe(tiers!.default);
    }
  });

  it("is null for an entry without tiers, and for a list that never heard of the field", () => {
    for (const m of fixture.data.filter((x) => x.kunavo.tiers === null)) expect(toTiers(m.kunavo.tiers), m.id).toBeNull();
    expect(toTiers(undefined)).toBeNull();
  });

  it("takes nothing of a tier list it cannot read whole", () => {
    const good = { parameter: "resolution", default: "720p", options: [{ id: "480p", price_usd: 0.1 }, { id: "720p", price_usd: 0.2 }] };
    expect(toTiers(good)).toEqual(good);
    for (const bad of [
      "720p",
      [],
      { ...good, parameter: 7 },
      { ...good, parameter: "" },
      { ...good, default: null },
      { ...good, options: [] },
      { ...good, options: "720p" },
      { ...good, options: [{ id: "480p", price_usd: 0.1 }, { id: "720p" }] },
      { ...good, options: [{ id: "480p", price_usd: 0.1 }, { id: "720p", price_usd: "0.2" }] },
      { ...good, options: [{ id: "480p", price_usd: 0.1 }, { id: "720p", price_usd: -1 }] },
      { ...good, options: [{ id: "480p", price_usd: 0.1 }, { id: "", price_usd: 0.2 }] },
      { ...good, options: [{ id: "480p", price_usd: 0.1 }, null] },
      // A default that is none of the options says nothing of what a request without a tier costs.
      { ...good, default: "1080p" },
    ]) {
      expect(toTiers(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("copies the id and the price of an option and nothing else the API may add", () => {
    const tiers = toTiers({
      parameter: "resolution",
      default: "720p",
      note: "x",
      options: [{ id: "720p", price_usd: 0.2, label: "HD", cost: 0.1 }],
    });
    expect(tiers).toEqual({ parameter: "resolution", default: "720p", options: [{ id: "720p", price_usd: 0.2 }] });
  });
});

describe("toDurationRange", () => {
  it("reads the range of every entry billed per second, and is null on the rest", () => {
    const perSecond = fixture.data.filter((m) => m.kunavo.billing.unit === "per_second");
    expect(perSecond.length).toBeGreaterThan(3);
    for (const m of fixture.data) {
      const range = toDurationRange(m.kunavo.duration_seconds);
      if (m.kunavo.billing.unit === "per_second") expect(range, m.id).toEqual(m.kunavo.duration_seconds);
      else expect(range, m.id).toBeNull();
    }
  });

  it("is null for a range that is not one", () => {
    expect(toDurationRange({ min: 4, max: 15, default: 5 })).toEqual({ min: 4, max: 15, default: 5 });
    for (const bad of [
      undefined,
      null,
      "4-15",
      { min: 4, max: 15 },
      { min: 15, max: 4, default: 5 },
      { min: 4, max: 15, default: 20 },
      { min: 4, max: 15, default: 3 },
      { min: 0, max: 15, default: 5 },
      { min: 4.5, max: 15, default: 5 },
      { min: "4", max: 15, default: 5 },
    ]) {
      expect(toDurationRange(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("tierFault", () => {
  const byResolution = { id: "clip-model", tiers: toTiers({ parameter: "resolution", default: "720p", options: [{ id: "480p", price_usd: 0.114 }, { id: "720p", price_usd: 0.246 }, { id: "1080p", price_usd: 0.612 }] }) };
  const bySpeed = { id: "speed-model", tiers: toTiers({ parameter: "rendering_speed", default: "BALANCED", options: [{ id: "TURBO", price_usd: 0.02625 }, { id: "BALANCED", price_usd: 0.0525 }] }) };
  const flat = { id: "flat-model", tiers: null };

  it("lets through a request that names no tier, and one that names a tier of the model", () => {
    expect(tierFault(byResolution, {}, price)).toBeNull();
    expect(tierFault(byResolution, { resolution: "1080p" }, price)).toBeNull();
    expect(tierFault(byResolution, { resolution: "1080P" }, price)).toBeNull();
    expect(tierFault(bySpeed, { rendering_speed: "turbo" }, price)).toBeNull();
    expect(tierFault(bySpeed, {}, price)).toBeNull();
  });

  it("leaves any value in the model's own field to the API, which reads some the list does not give and refuses the rest", () => {
    // A tier of another name ("1K" is nano-banana-pro's 2K tier on the
    // gateway), a Veo model's pixel size, a typo: the API makes the first two
    // at the tier they name and refuses the third with a 400 naming the tiers.
    for (const value of ["4K", "1K", "1920x1080", "no-such-tier"]) {
      expect(tierFault(byResolution, { resolution: value }, price), value).toBeNull();
    }
    expect(tierFault(bySpeed, { rendering_speed: "WARP" }, price)).toBeNull();
  });

  it("refuses the tier field the model is not priced by, and says which one it is priced by", () => {
    const said = tierFault(bySpeed, { resolution: "2K" }, price)!;
    expect(said).toContain('Model "speed-model" is priced by rendering_speed, and does not read resolution');
    expect(said).toContain('the API refuses "2K" there with a 400, so nothing was sent.');
    expect(said).toContain("TURBO ($0.02625), BALANCED ($0.0525, the default)");
    const other = tierFault(byResolution, { rendering_speed: "TURBO" }, price)!;
    expect(other).toContain('Model "clip-model" is priced by resolution, and does not read rendering_speed');
    // Also when the model's own field is given and right: the other one is still not read.
    expect(tierFault(byResolution, { resolution: "720p", rendering_speed: "TURBO" }, price)).toContain("does not read rendering_speed");
  });

  it("judges nothing on a model the list gives no tiers for", () => {
    expect(tierFault(flat, { resolution: "4K", rendering_speed: "TURBO" }, price)).toBeNull();
  });

  it("judges nothing on a model priced by a field the tools do not take", () => {
    // gpt-image-1.5 is priced by `quality` in the catalog (not on sale when
    // this was written). Its tier cannot be chosen through these tools, and a
    // resolution or a render speed does not move it: nothing to refuse.
    const byQuality = { id: "quality-model", tiers: toTiers({ parameter: "quality", default: "medium", options: [{ id: "medium", price_usd: 0.03 }, { id: "high", price_usd: 0.165 }] }) };
    expect(byQuality.tiers).not.toBeNull();
    expect(tierFault(byQuality, { resolution: "4K", rendering_speed: "TURBO" }, price)).toBeNull();
  });

  it("holds for every tiered model of the list: each of its tiers passes, and so does a made-up one, which is the API's to refuse", () => {
    for (const m of tiered) {
      const model = { id: m.id, tiers: toTiers(m.kunavo.tiers) };
      const field = model.tiers!.parameter as "resolution" | "rendering_speed";
      for (const t of model.tiers!.options) {
        expect(tierFault(model, { [field]: t.id }, price), `${m.id} ${t.id}`).toBeNull();
        expect(tierFault(model, { [field]: t.id.toLowerCase() }, price), `${m.id} ${t.id}`).toBeNull();
      }
      expect(tierFault(model, { [field]: "no-such-tier" }, price), m.id).toBeNull();
      const other = field === "resolution" ? "rendering_speed" : "resolution";
      expect(tierFault(model, { [other]: "x" }, price), m.id).toContain(`does not read ${other}`);
    }
  });
});
