import { Effect, Option, Schema } from "effect";
import {
  MethodologyPricingRow, normalizePricingModel, PRICING_TABLE, PRICING_VERSION, PROVIDERS,
  type Provider, type StoredBurst,
} from "@quotanerf/shared";
import { BurstStore, StorageError } from "./storage.ts";

export const sources = {
  codex: "https://developers.openai.com/api/docs/pricing",
  claude: "https://platform.claude.com/docs/en/about-claude/pricing",
  antigravity: "https://aistudio.google.com/docs/pricing.md",
  index: "https://models.dev/api.json",
};
const vendors = { codex: "openai", claude: "anthropic", antigravity: "google" } as const;
type Price = typeof MethodologyPricingRow.Type;
const Revision = Schema.fromJsonString(Schema.Array(MethodologyPricingRow));
const key = (row: Pick<Price, "model" | "provider">) => row.provider + ":" + row.model;

export const loadCatalog = Effect.fn("Pricing.load")(function* () {
  const store = yield* BurstStore;
  const frozen = new Map(PRICING_TABLE.map(row => [key(row), row]));
  const latest = new Map<string, Price>();
  let version = PRICING_VERSION;
  for (const revision of yield* store.priceRevisions()) {
    const prices = yield* Schema.decodeUnknownEffect(Revision)(revision.rates).pipe(
      Effect.mapError(() => new StorageError({ operation: "pricing.load", message: "Invalid pricing revision" })),
    );
    for (const row of prices) {
      latest.set(key(row), row);
      if (!frozen.has(key(row))) {
        frozen.set(key(row), row);
        version = PRICING_VERSION + "+" + revision.day;
      }
    }
  }
  function priced(bursts: readonly StoredBurst[]) {
    return bursts.flatMap(burst => {
      const rates = frozen.get(key(burst)) ?? frozen.get(burst.provider + ":" + normalizePricingModel(burst.model));
      return rates ? [{ ...burst, rates }] : [];
    });
  }
  return { version, frozen, latest, priced };
});

function rows(table: string) {
  return Array.from(table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi), row =>
    Array.from(row[1]!.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi), cell =>
      cell[1]!.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim()));
}

function amount(cell = "") {
  const match = /^\$(\d+(?:\.\d+)?)(?: \/ MTok)?$/.exec(cell);
  return match ? Number(match[1]) : NaN;
}

function geminiPrices(page: string) {
  const prices: Price[] = [];
  const provider = "antigravity";
  for (const section of page.split(/^## /m)) {
    const model = section.match(/^.*\{#(gemini-[a-z0-9.-]+)\}/)?.[1];
    const table = section.match(/^Standard\s+<table\b[^>]*>([\s\S]*?)<\/table>/m)?.[1];
    if (!model || !table || !section.includes("`" + model + "`")) continue;
    const cells = rows(table);
    if (cells[0]?.[2] !== "Paid Tier, per 1M tokens in USD") continue;
    const value = (label: string) => cells.find(c => c[0] === label)?.[2];
    const input = amount(value("Input price"));
    const output = amount(value("Output price (including thinking tokens)"));
    const cache = value("Context caching price")?.split(" Implicit caching only")[0];
    prices.push({ provider, model, inputPer1M: input, outputPer1M: output, reasoningPer1M: output,
      cachedInputPer1M: amount(cache), cacheWritePer1M: input });
  }
  return prices;
}

function standardPrices(provider: Provider, page: string): Price[] {
  if (provider === "antigravity") return geminiPrices(page);
  const prices: Price[] = [];
  const claude = provider === "claude";
  const block = claude ? page : page.split(/data-value="standard"><div class="hidden">Standard<\/div>/)[1]?.split("data-value=")[0];
  const table = block?.match(/<table\b[^>]*>([\s\S]*?)<\/table>/)?.[1];
  if (!table) return [];
  // Anthropic places marketing copy in the same cell as the model name.
  const cells = rows(table.replace(/<span class="text-caption text-secondary">[^<]*<\/span>/g, ""));
  const header = claude ? "Name|Input|Output|5m writes|1h writes|Hits and refreshes"
    : "Model|Input|Output|Cached input|30m write|12h write";
  if (!cells.some(c => c.join("|") === header)) return [];
  for (const [label, input, output, fourth, fifth, sixth] of cells) {
    const model = claude
      ? label?.match(/^Claude [A-Za-z]+ \d+\.\d+$/)?.[0].toLowerCase().replace(/[ .]/g, "-")
      : label?.match(/^gpt-[a-z0-9.-]+$/)?.[0];
    if (!model) continue;
    prices.push({ provider, model, inputPer1M: amount(input), outputPer1M: amount(output),
      reasoningPer1M: amount(output), cachedInputPer1M: amount(claude ? sixth : fourth),
      cacheWritePer1M: amount(claude ? fourth : fifth) });
  }
  return prices;
}

const Index = Schema.Record(Schema.String, Schema.Struct({ models: Schema.Record(Schema.String, Schema.Unknown) }));
const Model = Schema.Struct({ id: Schema.String, cost: Schema.Struct({
  input: Schema.Finite, output: Schema.Finite, cache_read: Schema.Finite,
  cache_write: Schema.optionalKey(Schema.Finite), reasoning: Schema.optionalKey(Schema.Finite),
}) });

async function read(url: string) {
  const response = await fetch(url, { headers: { "Accept-Language": "en-US" }, redirect: "error", signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error("Price source unavailable");
  return response;
}

export async function verifiedPrices(urls: typeof sources = sources) {
  const index = Schema.decodeUnknownSync(Index)(await (await read(urls.index)).json());
  return Promise.allSettled(PROVIDERS.map(async provider => {
    const page = await (await read(urls[provider])).text();
    const candidates = standardPrices(provider, page);
    const counts = new Map<string, number>();
    for (const row of candidates) counts.set(row.model, (counts.get(row.model) ?? 0) + 1);
    const verified = candidates.filter(row => {
      if (counts.get(row.model) !== 1) return false;
      const match = Schema.decodeUnknownOption(Model)(index[vendors[provider]]?.models[row.model]);
      if (Option.isNone(match) || match.value.id !== row.model) return false;
      const cost = match.value.cost;
      return row.inputPer1M > 0 && row.outputPer1M > 0 && row.cachedInputPer1M > 0 && row.cacheWritePer1M > 0 &&
        row.inputPer1M === cost.input && row.outputPer1M === cost.output &&
        row.cachedInputPer1M === cost.cache_read &&
        row.cacheWritePer1M === (cost.cache_write ?? (provider === "antigravity" ? cost.input : NaN)) &&
        row.reasoningPer1M === (cost.reasoning ?? cost.output);
    });
    if (!verified.length) throw new Error("No matching standard rates");
    return verified;
  }));
}

export const bootstrapPrices = Effect.fn("Pricing.bootstrap")(function* (nowIso: string, urls = sources) {
  const catalog = yield* loadCatalog();
  if (catalog.latest.size) return catalog;
  const issues = yield* refreshPrices(nowIso, urls, catalog.latest);
  for (const message of issues.values()) yield* Effect.logWarning(message);
  return yield* loadCatalog();
});

export const refreshPrices = Effect.fn("Pricing.refresh")(function* (
  verifiedAt: string, urls: typeof sources = sources, known?: ReadonlyMap<string, Price>,
) {
  const store = yield* BurstStore;
  const latest = known ?? (yield* loadCatalog()).latest;
  const checks = yield* Effect.promise(() => verifiedPrices(urls).catch(() => null));
  const issues = new Map<string, string>();
  if (!checks) {
    issues.set("index", "Couldn’t read Models.dev. Existing rates remain in use.");
    return issues;
  }
  const changes: Price[] = [];
  for (const [i, check] of checks.entries()) {
    if (check.status === "rejected") {
      issues.set(PROVIDERS[i]!, PROVIDERS[i] + " · Couldn’t verify standard prices. Retrying tomorrow.");
      continue;
    }
    for (const row of check.value) {
      const prior = latest.get(key(row));
      if (!prior || prior.inputPer1M !== row.inputPer1M || prior.outputPer1M !== row.outputPer1M ||
          prior.cachedInputPer1M !== row.cachedInputPer1M || prior.cacheWritePer1M !== row.cacheWritePer1M) {
        changes.push(row);
      }
    }
  }
  if (changes.length) yield* store.addPriceRevision(verifiedAt, JSON.stringify(changes));
  return issues;
});
