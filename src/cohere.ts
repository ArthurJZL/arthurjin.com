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
 *
 * Chat v2 streaming: same request with stream: true; the response is server-sent events
 * (`event: <type>` + `data: <json>`; the SDK also tolerates a `data: [DONE]` terminator). Each JSON
 * payload carries its own `type`:
 *   message-start  { id, delta: { message: { role } } }
 *   content-start  { index, delta: { message: { content: { type: "text", text: "" } } } }
 *   content-delta  { index, delta: { message: { content: { text } } } }
 *   citation-start { index, delta: { message: { citations: { start, end, text, sources, type, content_index? } } } }
 *                  (one citation object per event; `index` numbers the citation, not the content block)
 *   citation-end   { index }
 *   content-end    { index }
 *   message-end    { delta: { finish_reason, usage, error? } }
 *   (+ tool-plan-delta / tool-call-* / debug, unused here)
 *   https://docs.cohere.com/reference/chat-stream , https://docs.cohere.com/docs/streaming ,
 *   https://docs.cohere.com/docs/rag-streaming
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

async function send(
  fetchFn: FetchFn,
  apiKey: string,
  path: string,
  body: unknown,
  opts: { accept?: string; signal?: AbortSignal } = {},
): Promise<Response> {
  let res: Response;
  try {
    res = await fetchFn(`${COHERE_BASE}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: opts.accept ?? "application/json",
        "X-Client-Name": "arthurjin-site",
      },
      body: JSON.stringify(body),
      signal: opts.signal ?? AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new CohereError(`network error: ${(err as Error)?.name ?? "unknown"}`, 0, path);
  }
  if (!res.ok) {
    // Body may contain useful diagnostics; it never contains our key. Truncate for logs.
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    throw new CohereError(`HTTP ${res.status}: ${detail}`, res.status, path);
  }
  return res;
}

async function post<T>(fetchFn: FetchFn, apiKey: string, path: string, body: unknown): Promise<T> {
  const res = await send(fetchFn, apiKey, path, body);
  return (await res.json()) as T;
}

// ---------- Rerank ----------

interface RerankResponse {
  results: { index: number; relevance_score: number }[];
}

export interface RankedChunk {
  chunk: KbChunk;
  score: number;
  /** score >= threshold: the chunk is sent to the chat model. */
  used: boolean;
}

export function chunkToRerankDoc(c: KbChunk): string {
  // Title carries a lot of signal for short sections ("Projects › canpii").
  return `${c.title}\n${c.text}`;
}

/** Returns the top_n results, best first, each flagged `used` when it clears the threshold. */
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
  // All top_n results come back (best first) so the trace can show near misses; only `used` ones
  // (score >= threshold) are passed on to generation.
  return data.results
    .filter((r) => typeof r.index === "number" && opts.chunks[r.index] && typeof r.relevance_score === "number")
    .sort((a, b) => b.relevance_score - a.relevance_score)
    .map((r) => ({ chunk: opts.chunks[r.index]!, score: r.relevance_score, used: r.relevance_score >= opts.threshold }));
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

// ---------- Chat (streaming) ----------

/** Starts a streamed chat call. Throws CohereError before any data flows (HTTP errors, network). */
export async function chatStream(
  fetchFn: FetchFn,
  apiKey: string,
  request: ReturnType<typeof buildChatRequest>,
  signal: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  const res = await send(fetchFn, apiKey, "/v2/chat", { ...request, stream: true }, { accept: "text/event-stream", signal });
  if (!res.body) throw new CohereError("empty stream body", res.status, "/v2/chat");
  return res.body;
}

export interface ChatStreamEvent {
  type?: string;
  index?: number;
  delta?: {
    message?: {
      content?: { type?: string; text?: string };
      citations?: ChatV2Citation | ChatV2Citation[];
    };
    finish_reason?: string;
    error?: string | null;
  };
}

function parseSseBlock(block: string): ChatStreamEvent[] {
  const lines = block.split(/\r?\n/);
  const data = lines.filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, ""));
  // Tolerate newline-delimited JSON (no "data:" prefix) as well.
  const payloads = data.length ? [data.join("\n")] : lines.filter((l) => l.trim().startsWith("{"));
  const out: ChatStreamEvent[] = [];
  for (const p of payloads) {
    if (!p.trim() || p.trim() === "[DONE]") continue;
    try {
      out.push(JSON.parse(p) as ChatStreamEvent);
    } catch {
      throw new CohereError("malformed stream event", 200, "/v2/chat");
    }
  }
  return out;
}

/** Incrementally parses a server-sent event stream into Cohere chat stream events. */
export async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<ChatStreamEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let m: RegExpExecArray | null;
      while ((m = /\r?\n\r?\n/.exec(buf))) {
        const block = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        yield* parseSseBlock(block);
      }
    }
    buf += decoder.decode();
    if (buf.trim()) yield* parseSseBlock(buf);
  } finally {
    // Stops the upstream request if the consumer bails out early (leak filter, errors).
    reader.cancel().catch(() => {});
  }
}

/**
 * Accumulates a streamed chat answer. The final answer and citations go through the same
 * parseChatResponse as the non-streaming path, so offsets refer to the full joined text.
 */
export class StreamedChat {
  private blocks: string[] = [];
  private citations: ChatV2Citation[] = [];
  finishReason?: string;
  ended = false;

  /** Applies one event; returns the text delta to forward (possibly ""). */
  push(ev: ChatStreamEvent): string {
    switch (ev?.type) {
      case "content-delta": {
        const text = ev.delta?.message?.content?.text;
        if (typeof text !== "string" || !text) return "";
        const i = typeof ev.index === "number" && ev.index >= 0 ? ev.index : 0;
        this.blocks[i] = (this.blocks[i] ?? "") + text;
        return text;
      }
      case "citation-start": {
        const c = ev.delta?.message?.citations;
        if (Array.isArray(c)) this.citations.push(...c);
        else if (c && typeof c === "object") this.citations.push(c);
        return "";
      }
      case "message-end": {
        if (ev.delta?.error) throw new CohereError(`stream error: ${String(ev.delta.error).slice(0, 200)}`, 200, "/v2/chat");
        this.finishReason = ev.delta?.finish_reason;
        this.ended = true;
        return "";
      }
      default:
        return "";
    }
  }

  text(): string {
    return Array.from(this.blocks, (b) => b ?? "").join("");
  }

  result(chunkById: Map<string, KbChunk>): ParsedChat {
    return parseChatResponse(
      {
        finish_reason: this.finishReason,
        message: {
          content: Array.from(this.blocks, (b) => ({ type: "text", text: b ?? "" })),
          citations: this.citations,
        },
      },
      chunkById,
    );
  }
}
