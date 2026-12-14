export interface ParallelSearchSnippet {
  title: string;
  url: string;
  excerpt: string;
  untrusted: true;
}

export interface ParallelSearchResponse {
  query: string;
  results: ParallelSearchSnippet[];
}

export interface ParallelClient {
  search(apiKey: string, query: string, maxResults: number): Promise<ParallelSearchResponse>;
}

/**
 * BYOK Parallel Search adapter.
 * Web text is always tagged `untrusted: true` — callers must treat excerpts strictly as data.
 */
export function createParallelClient(fetchImpl: typeof fetch = fetch): ParallelClient {
  return {
    async search(apiKey, query, maxResults) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      try {
        const res = await fetchImpl("https://api.parallel.ai/v1beta/search", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": apiKey,
          },
          body: JSON.stringify({
            objective: query,
            max_results: Math.min(Math.max(maxResults, 1), 10),
          }),
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`Parallel search failed with HTTP ${res.status}`);
        }
        const data = (await res.json()) as {
          results?: Array<{ title?: string; url?: string; excerpts?: string[] }>;
        };
        const isHttpUrl = (raw: unknown): raw is string => {
          if (typeof raw !== "string") return false;
          try {
            const parsed = new URL(raw);
            return parsed.protocol === "https:" || parsed.protocol === "http:";
          } catch {
            return false;
          }
        };
        const results: ParallelSearchSnippet[] = (data.results ?? [])
          .filter((r) => isHttpUrl(r.url))
          .slice(0, maxResults)
          .map((r) => ({
            title: String(r.title ?? "").slice(0, 200),
            url: String(r.url),
            excerpt: String((r.excerpts ?? [])[0] ?? "").slice(0, 600),
            untrusted: true as const,
          }));
        return { query, results };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
