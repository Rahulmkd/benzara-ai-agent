import { GoogleGenAI } from "@google/genai";
import axios, { type AxiosInstance } from "axios";
import type { Logger } from "pino";
import {
  type SearchProviderName,
  SearchProviderNameSchema,
  type SearchResultItem,
} from "../models/competitor.schema.js";
import { AppError, ErrorCode, ExternalApiError, normalizeError } from "../utils/errors.js";
import { getLogger } from "../utils/logger.js";
import { sleep, withRetry } from "../utils/retry.js";

export interface SearchQueryOptions {
  maxResults?: number;
  country?: string;
  searchType?: "shopping" | "web";
}

export interface ISearchService {
  readonly providerName: SearchProviderName;
  search(query: string, options?: SearchQueryOptions): Promise<SearchResultItem[]>;
}

export interface SearchServiceConfig {
  provider: SearchProviderName;
  apiKey?: string;
  googleCseId?: string;
  geminiModel?: string;
  minRequestIntervalMs?: number;
  maxRetries?: number;
  timeoutMs?: number;
  logger?: Logger;
  httpClient?: AxiosInstance;
}

const KNOWN_MARKETPLACES: Array<[RegExp, string]> = [
  [/amazon\./i, "Amazon"],
  [/wayfair\./i, "Wayfair"],
  [/walmart\./i, "Walmart"],
  [/homedepot\./i, "The Home Depot"],
  [/target\./i, "Target"],
  [/overstock\./i, "Overstock"],
  [/bedbathandbeyond\./i, "Bed Bath & Beyond"],
  [/ashleyfurniture\./i, "Ashley Furniture"],
  [/lowes\./i, "Lowe's"],
  [/houzz\./i, "Houzz"],
  [/raymourflanigan\./i, "Raymour & Flanigan"],
  [/bobsdiscountfurniture\.|mybobs\./i, "Bob's Discount Furniture"],
  [/homethreads\./i, "HomeThreads"],
  [/benjara\./i, "Benjara"],
  [/walmartimages\./i, "Walmart"],
  [/ebay\./i, "eBay"],
  [/macys\./i, "Macy's"],
  [/jcpenney\./i, "JCPenney"],
];

/**
 * Validates and normalizes an external URL, returning null if invalid or non-HTTP(S).
 */
export function validateAndNormalizeUrl(rawUrl: string | undefined | null): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Extracts a clean marketplace/website name from explicit source label or URL hostname.
 */
export function extractMarketplaceName(url: string, explicitSource?: string | null): string {
  if (explicitSource && explicitSource.trim().length > 0) {
    return explicitSource.trim();
  }

  try {
    const hostname = new URL(url).hostname.replace(/^www\./i, "");
    for (const [pattern, label] of KNOWN_MARKETPLACES) {
      if (pattern.test(hostname)) {
        return label;
      }
    }
    return hostname;
  } catch {
    return "Unknown Marketplace";
  }
}

/**
 * Parses a displayed currency price string or number into a positive numeric USD value.
 * Rejects zero, negative, NaN, or implausibly malformed prices.
 */
export function parseDisplayedPrice(
  rawInput: string | number | null | undefined,
): { price: number | null; currency: string | null; rawPriceText: string | null } {
  if (rawInput === null || rawInput === undefined) {
    return { price: null, currency: null, rawPriceText: null };
  }

  if (typeof rawInput === "number") {
    if (!Number.isFinite(rawInput) || rawInput <= 0) {
      return { price: null, currency: null, rawPriceText: String(rawInput) };
    }
    return {
      price: Math.round(rawInput * 100) / 100,
      currency: "USD",
      rawPriceText: `$${rawInput.toFixed(2)}`,
    };
  }

  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { price: null, currency: null, rawPriceText: null };
  }

  // Match explicit USD/dollar formatted prices (e.g. "$499.99", "US $1,249.00", "USD 399")
  const match =
    /(?:US\s*)?(?:\$|USD\s*)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?/i.exec(trimmed) ??
    /^\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?\s*(?:USD)?\s*$/i.exec(trimmed);

  if (!match || !match[1]) {
    return { price: null, currency: null, rawPriceText: trimmed };
  }

  const whole = match[1].replace(/,/g, "");
  const frac = match[2] ?? "00";
  const parsed = Number(`${whole}.${frac.padEnd(2, "0")}`);

  if (!Number.isFinite(parsed) || parsed <= 0) {
    return { price: null, currency: null, rawPriceText: trimmed };
  }

  return {
    price: Math.round(parsed * 100) / 100,
    currency: "USD",
    rawPriceText: match[0].trim(),
  };
}

/**
 * Removes duplicate search results by canonicalized URL and normalized (marketplace + title).
 */
export function deduplicateSearchResults(items: SearchResultItem[]): SearchResultItem[] {
  const seenUrls = new Set<string>();
  const seenProductKeys = new Set<string>();
  const unique: SearchResultItem[] = [];

  for (const item of items) {
    let canonicalUrl = item.url.toLowerCase();
    try {
      const u = new URL(item.url);
      canonicalUrl = `${u.origin}${u.pathname}`.replace(/\/+$/, "").toLowerCase();
    } catch {
      // keep raw lowered
    }

    const titleKey = `${item.marketplace.toLowerCase()}::${item.title.trim().toLowerCase().replace(/\s+/g, " ")}`;
    if (seenUrls.has(canonicalUrl) || seenProductKeys.has(titleKey)) {
      continue;
    }

    seenUrls.add(canonicalUrl);
    seenProductKeys.add(titleKey);
    unique.push(item);
  }

  return unique;
}

class SimpleRateLimiter {
  private lastCallTime = 0;

  constructor(private readonly minIntervalMs: number) {}

  public async waitTurn(): Promise<void> {
    if (this.minIntervalMs <= 0) return;
    const now = Date.now();
    const elapsed = now - this.lastCallTime;
    if (elapsed < this.minIntervalMs) {
      await sleep(this.minIntervalMs - elapsed);
    }
    this.lastCallTime = Date.now();
  }
}

interface SerperShoppingItem {
  title?: string;
  source?: string;
  link?: string;
  price?: string;
  delivery?: string;
  rating?: number;
}

interface SerperOrganicItem {
  title?: string;
  link?: string;
  snippet?: string;
  price?: string;
  priceRange?: string;
}

interface TavilyResultItem {
  title?: string;
  url?: string;
  content?: string;
}

interface GoogleCseItem {
  title?: string;
  link?: string;
  snippet?: string;
  displayLink?: string;
  pagemap?: {
    offer?: Array<{ price?: string; pricecurrency?: string }>;
  };
}

/**
 * Configurable web search client supporting Serper (Google Search & Shopping),
 * Tavily, Google Custom Search, and Gemini Google Search Grounding.
 */
export class SearchService implements ISearchService {
  public readonly providerName: SearchProviderName;
  private readonly apiKey: string;
  private readonly googleCseId: string | undefined;
  private readonly geminiModel: string;
  private readonly maxRetries: number;
  private readonly httpClient: AxiosInstance;
  private readonly rateLimiter: SimpleRateLimiter;
  private readonly logger: Logger;

  constructor(config: SearchServiceConfig) {
    const providerParsed = SearchProviderNameSchema.safeParse(config.provider);
    if (!providerParsed.success) {
      throw new AppError(
        `Unsupported search provider "${String(config.provider)}". Supported providers: serper, tavily, google_cse, gemini_search.`,
        {
          code: ErrorCode.CONFIGURATION_ERROR,
          isRetryable: false,
          context: { provider: config.provider },
        },
      );
    }
    this.providerName = providerParsed.data;
    this.apiKey = config.apiKey?.trim() ?? "";
    this.googleCseId = config.googleCseId?.trim();
    this.geminiModel = config.geminiModel ?? "gemini-3.5-flash-lite";
    this.maxRetries = Math.max(1, config.maxRetries ?? 3);
    this.rateLimiter = new SimpleRateLimiter(config.minRequestIntervalMs ?? 1100);
    this.logger = config.logger ?? getLogger().child({ component: "search-service", provider: this.providerName });
    this.httpClient =
      config.httpClient ??
      axios.create({
        timeout: config.timeoutMs ?? 15_000,
      });

    if (!this.apiKey) {
      throw new AppError(
        `SearchService provider "${this.providerName}" requires an API key`,
        {
          code: ErrorCode.CONFIGURATION_ERROR,
          isRetryable: false,
          context: { provider: this.providerName },
        },
      );
    }

    if (this.providerName === "google_cse" && !this.googleCseId) {
      throw new AppError('SearchService provider "google_cse" requires googleCseId', {
        code: ErrorCode.CONFIGURATION_ERROR,
        isRetryable: false,
      });
    }
  }

  public async search(
    query: string,
    options: SearchQueryOptions = {},
  ): Promise<SearchResultItem[]> {
    const cleanQuery = query.trim();
    if (!cleanQuery) return [];
    const maxResults = Math.max(1, Math.min(options.maxResults ?? 8, 20));

    return withRetry(
      async () => {
        await this.rateLimiter.waitTurn();

        try {
          switch (this.providerName) {
            case "serper":
              return await this.searchSerper(cleanQuery, maxResults, options);
            case "tavily":
              return await this.searchTavily(cleanQuery, maxResults);
            case "google_cse":
              return await this.searchGoogleCse(cleanQuery, maxResults);
            case "gemini_search":
              return await this.searchViaGeminiGrounding(cleanQuery, maxResults);
          }
        } catch (error) {
          throw normalizeError(error, {
            provider: this.providerName,
            operation: "web_search",
          });
        }
      },
      {
        maxAttempts: this.maxRetries,
        initialDelayMs: 1000,
        maxDelayMs: 30_000,
        operationName: `search:${this.providerName}`,
        logger: this.logger,
      },
    );
  }

  private async searchSerper(
    query: string,
    maxResults: number,
    options: SearchQueryOptions,
  ): Promise<SearchResultItem[]> {
    const endpoint =
      options.searchType === "web"
        ? "https://google.serper.dev/search"
        : "https://google.serper.dev/shopping";

    const response = await this.httpClient.post<{
      shopping?: SerperShoppingItem[];
      organic?: SerperOrganicItem[];
    }>(
      endpoint,
      {
        q: query,
        gl: options.country ?? "us",
        hl: "en",
        num: maxResults,
      },
      {
        headers: {
          "Content-Type": "application/json",
          "X-API-KEY": this.apiKey,
        },
      },
    );

    const results: SearchResultItem[] = [];
    for (const item of response.data.shopping ?? []) {
      const validUrl = validateAndNormalizeUrl(item.link);
      if (!validUrl || !item.title) continue;
      const parsedPrice = parseDisplayedPrice(item.price);
      results.push({
        title: item.title.trim(),
        url: validUrl,
        snippet: [item.source, item.delivery].filter(Boolean).join(" - "),
        marketplace: extractMarketplaceName(validUrl, item.source),
        displayedPrice: parsedPrice.price,
        currency: parsedPrice.currency,
        rawPriceText: parsedPrice.rawPriceText,
        provider: "serper",
        queryUsed: query,
      });
    }

    for (const item of response.data.organic ?? []) {
      const validUrl = validateAndNormalizeUrl(item.link);
      if (!validUrl || !item.title) continue;
      const parsedPrice = parseDisplayedPrice(item.price ?? item.priceRange ?? item.snippet);
      results.push({
        title: item.title.trim(),
        url: validUrl,
        snippet: item.snippet ?? "",
        marketplace: extractMarketplaceName(validUrl),
        displayedPrice: parsedPrice.price,
        currency: parsedPrice.currency,
        rawPriceText: parsedPrice.rawPriceText,
        provider: "serper",
        queryUsed: query,
      });
    }

    return deduplicateSearchResults(results).slice(0, maxResults);
  }

  private async searchTavily(query: string, maxResults: number): Promise<SearchResultItem[]> {
    const response = await this.httpClient.post<{ results?: TavilyResultItem[] }>(
      "https://api.tavily.com/search",
      {
        query,
        search_depth: "basic",
        max_results: maxResults,
      },
      {
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
      },
    );

    const results: SearchResultItem[] = [];
    for (const item of response.data.results ?? []) {
      const validUrl = validateAndNormalizeUrl(item.url);
      if (!validUrl || !item.title) continue;
      const parsedPrice = parseDisplayedPrice(item.content);
      results.push({
        title: item.title.trim(),
        url: validUrl,
        snippet: item.content ?? "",
        marketplace: extractMarketplaceName(validUrl),
        displayedPrice: parsedPrice.price,
        currency: parsedPrice.currency,
        rawPriceText: parsedPrice.rawPriceText,
        provider: "tavily",
        queryUsed: query,
      });
    }

    return deduplicateSearchResults(results).slice(0, maxResults);
  }

  private async searchGoogleCse(query: string, maxResults: number): Promise<SearchResultItem[]> {
    const response = await this.httpClient.get<{ items?: GoogleCseItem[] }>(
      "https://www.googleapis.com/customsearch/v1",
      {
        params: {
          key: this.apiKey,
          cx: this.googleCseId,
          q: query,
          num: Math.min(maxResults, 10),
        },
      },
    );

    const results: SearchResultItem[] = [];
    for (const item of response.data.items ?? []) {
      const validUrl = validateAndNormalizeUrl(item.link);
      if (!validUrl || !item.title) continue;
      const offerPrice = item.pagemap?.offer?.[0]?.price;
      const parsedPrice = parseDisplayedPrice(offerPrice ?? item.snippet);
      results.push({
        title: item.title.trim(),
        url: validUrl,
        snippet: item.snippet ?? "",
        marketplace: extractMarketplaceName(validUrl, item.displayLink),
        displayedPrice: parsedPrice.price,
        currency: parsedPrice.currency,
        rawPriceText: parsedPrice.rawPriceText,
        provider: "google_cse",
        queryUsed: query,
      });
    }

    return deduplicateSearchResults(results).slice(0, maxResults);
  }

  private async searchViaGeminiGrounding(
    query: string,
    maxResults: number,
  ): Promise<SearchResultItem[]> {
    const ai = new GoogleGenAI({ apiKey: this.apiKey });
    const response = await ai.models.generateContent({
      model: this.geminiModel,
      contents: `Search for real furniture product listings matching: "${query}". List matching retail product pages with their exact displayed USD price.`,
      config: {
        tools: [{ googleSearch: {} }],
      },
    });

    const metadata = response.candidates?.[0]?.groundingMetadata;
    const chunks = metadata?.groundingChunks ?? [];
    if (chunks.length === 0) {
      throw new ExternalApiError("Gemini Google Search grounding returned no web sources", {
        provider: "gemini_search",
        isRetryable: false,
      });
    }

    const supports = metadata?.groundingSupports ?? [];
    const results: SearchResultItem[] = [];

    chunks.forEach((chunk, index) => {
      const validUrl = validateAndNormalizeUrl(chunk.web?.uri);
      const title = chunk.web?.title?.trim();
      if (!validUrl || !title) return;

      const linkedText = supports
        .filter((s) => s.groundingChunkIndices?.includes(index))
        .map((s) => s.segment?.text ?? "")
        .join(" ");

      const parsedPrice = parseDisplayedPrice(linkedText || title);
      results.push({
        title,
        url: validUrl,
        snippet: linkedText,
        marketplace: extractMarketplaceName(validUrl, title),
        displayedPrice: parsedPrice.price,
        currency: parsedPrice.currency,
        rawPriceText: parsedPrice.rawPriceText,
        provider: "gemini_search",
        queryUsed: query,
      });
    });

    return deduplicateSearchResults(results).slice(0, maxResults);
  }
}

export function createSearchService(config: SearchServiceConfig): ISearchService {
  return new SearchService(config);
}
