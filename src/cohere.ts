/**
 * Minimal Cohere v2 client (fetch-based, no SDK, so the Worker bundle stays tiny).
 *
 * Rerank v2: POST https://api.cohere.com/v2/rerank
 *   req  { model, query, documents: string[], top_n?, max_tokens_per_doc? }
 *   resp { results: [{ index, relevance_score }], id?, meta? }
 *   https://docs.cohere.com/reference/rerank
 *
 * Chat v2:   POST https://api.cohere.com/v2/chat
 *   req  { model, messages: [{role, content}], documents?: [{ id?, data: {...} }], max_tokens?, temperature? }
 *   resp { id, finish_reason, message: { role, content: [{type:"text", text}], citations?: [{start, end, text,
 *          sources: [{ type: "document", id, document: {...} }], type?, content_index? }] }, usage? }
 *   https://docs.cohere.com/reference/chat , https://docs.cohere.com/docs/rag-citations
 */
import type { Citation, HistoryTurn, KbChunk } from "./types";

export const COHERE_BASE = "https://api.cohere.com";
const TIMEOUT_MS = 20_000;

export class CohereError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly endpoint: string,
  ) {
    super(message);
    this.name = "CohereError";
  }
}

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

async function post<T>(fetchFn: FetchFn, apiKey: string, path: string, body: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetchFn(`${COHERE_BASE}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Client-Name": "arthurjin-site",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new CohereError(`network error: ${(err as Error)?.name ?? "unknown"}`, 0, path);
  }
  if (!res.ok) {
    // Body may contain useful diagnostics; it never contains our key. Truncate for logs.
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    throw new CohereError(`HTTP ${res.status}: ${detail}`, res.status, path);
  }
  return (await res.json()) as T;
}

// ---------- Rerank ----------

interface RerankResponse {
  results: { index: number; relevance_score: number }[];
}

export interface RankedChunk {
  chunk: KbChunk;
  score: number;
}

export function chunkToRerankDoc(c: KbChunk): string {
  // Title carries a lot of signal for short sections ("Projects › canpii").
  return `${c.title}\n${c.text}`;
}

export async function rerank(
  fetchFn: FetchFn,
  apiKey: string,
  opts: { model: string; query: string; chunks: KbChunk[]; topN: number; threshold: number },
): Promise<RankedChunk[]> {
  if (opts.chunks.length === 0) return [];
  const data = await post<RerankResponse>(fetchFn, apiKey, "/v2/rerank", {
    model: opts.model,
    query: opts.query,
    documents: opts.chunks.map(chunkToRerankDoc),
    top_n: Math.min(opts.topN, opts.chunks.length),
    max_tokens_per_doc: 1024,
  });
  if (!Array.isArray(data?.results)) throw new CohereError("malformed rerank response", 200, "/v2/rerank");
  return data.results
    .filter((r) => typeof r.index === "number" && opts.chunks[r.index] && r.relevance_score >= opts.threshold)
    .sort((a, b) => b.relevance_score - a.relevance_score)
    .map((r) => ({ chunk: opts.chunks[r.index]!, score: r.relevance_score }));
}

// ---------- Chat ----------

interface ChatV2Citation {
  start?: number;
  end?: number;
  text?: string;
  content_index?: number;
  sources?: { type?: string; id?: string; document?: Record<string, unknown> }[];
}

interface ChatV2Response {
  id?: string;
  finish_reason?: string;
  message?: {
    role?: string;
    content?: { type?: string; text?: string }[];
    citations?: ChatV2Citation[];
  };
}

export interface ChatDocument {
  id: string;
  data: { title: string; snippet: string; source: string };
}

export function buildChatRequest(opts: {
  model: string;
  systemPrompt: string;
  history: HistoryTurn[];
  message: string;
  chunks: KbChunk[];
  maxTokens: number;
}) {
  const documents: ChatDocument[] = opts.chunks.map((c) => ({
    id: c.id,
    data: { title: c.title, snippet: c.text, source: c.source_file },
  }));
  return {
    model: opts.model,
    messages: [
      { role: "system", content: opts.systemPrompt },
      ...opts.history.map((t) => ({ role: t.role, content: t.content })),
      { role: "user", content: opts.message },
    ],
    documents,
    max_tokens: opts.maxTokens,
    temperature: 0.2,
    stream: false,
  };
}

export interface ParsedChat {
  answer: string;
  citations: Citation[];
  finishReason?: string;
}

/**
 * Join text content blocks and map Cohere citations to {text,start,end,sources:[{id,title}]}.
 * Offsets are rebased onto the joined answer when the response has more than one text block.
 */
export function parseChatResponse(data: ChatV2Response, chunkById: Map<string, KbChunk>): ParsedChat {
  const blocks = (data?.message?.content ?? []).filter((b) => b?.type === "text" && typeof b.text === "string");
  const offsets: number[] = [];
  let answer = "";
  for (const b of blocks) {
    offsets.push(answer.length);
    answer += b.text!;
  }

  const citations: Citation[] = [];
  for (const c of data?.message?.citations ?? []) {
    if (typeof c.start !== "number" || typeof c.end !== "number") continue;
    const base = offsets[c.content_index ?? 0] ?? 0;
    const start = base + c.start;
    const end = base + c.end;
    if (start < 0 || end > answer.length || end <= start) continue;

    const sources: { id: string; title: string }[] = [];
    for (const s of c.sources ?? []) {
      if (s?.type && s.type !== "document") continue;
      const id = String(s?.id ?? s?.document?.["id"] ?? "");
      const chunk = chunkById.get(id);
      // Only surface sources we actually sent; never echo arbitrary model-provided strings.
      if (chunk && !sources.some((x) => x.id === id)) sources.push({ id, title: chunk.title });
    }
    if (sources.length === 0) continue;
    citations.push({ text: answer.slice(start, end), start, end, sources });
  }
  citations.sort((a, b) => a.start - b.start);
  // Merge overlapping or adjacent citations that point at the same sources, so the UI shows
  // one marker per claim instead of a cluster of superscripts on fragments.
  const merged: Citation[] = [];
  for (const c of citations) {
    const prev = merged[merged.length - 1];
    const sameSources =
      prev && prev.sources.length === c.sources.length && prev.sources.every((s, i) => s.id === c.sources[i]?.id);
    if (prev && sameSources && c.start <= prev.end + 2) {
      prev.end = Math.max(prev.end, c.end);
      prev.text = answer.slice(prev.start, prev.end);
    } else {
      merged.push({ ...c, sources: [...c.sources] });
    }
  }
  return { answer, citations: merged, finishReason: data?.finish_reason };
}

export async function chat(
  fetchFn: FetchFn,
  apiKey: string,
  request: ReturnType<typeof buildChatRequest>,
  chunkById: Map<string, KbChunk>,
): Promise<ParsedChat> {
  const data = await post<ChatV2Response>(fetchFn, apiKey, "/v2/chat", request);
  const parsed = parseChatResponse(data, chunkById);
  if (!parsed.answer.trim()) throw new CohereError("empty chat response", 200, "/v2/chat");
  return parsed;
}
