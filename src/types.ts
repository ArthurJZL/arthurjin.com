export interface Env {
  ASSETS: Fetcher;
  CHAT_RATE_LIMITER?: RateLimit;
  COHERE_API_KEY?: string;
  COHERE_CHAT_MODEL?: string;
  COHERE_RERANK_MODEL?: string;
  RERANK_THRESHOLD?: string;
  RERANK_TOP_N?: string;
  MAX_OUTPUT_TOKENS?: string;
  ALLOWED_ORIGINS?: string;
  /** Dev only: loopback URL of a mock Cohere server (see scripts/mock-cohere.ts). */
  COHERE_BASE_URL?: string;
}

export interface KbChunk {
  id: string;
  title: string;
  source_file: string;
  text: string;
}

export type Role = "user" | "assistant";

export interface HistoryTurn {
  role: Role;
  content: string;
}

export interface ChatRequestBody {
  message: string;
  history: HistoryTurn[];
  /** true = answer as a server-sent event stream (see README "Streaming protocol"). */
  stream: boolean;
}

export interface CitationSource {
  id: string;
  title: string;
}

export interface Citation {
  text: string;
  start: number;
  end: number;
  sources: CitationSource[];
}

export interface TraceItem {
  id: string;
  title: string;
  /** Rerank relevance score, rounded to 3 decimals. */
  score: number;
  /** true = passed the threshold and was sent to the chat model as a document. */
  used: boolean;
}

/**
 * "How it works" retrieval trace returned with every answer. Deliberately metadata only:
 * never the system prompt, the API key, or chunk text.
 */
export interface ChatTrace {
  /** The query actually sent to rerank (short follow-ups include the previous user question). */
  query: string;
  /** Number of KB chunks reranked. */
  candidates: number;
  threshold: number;
  /** Rerank top_n results, best first, including those below the threshold (used=false). */
  retrieved: TraceItem[];
  model: { rerank: string; chat: string };
  /** chat is absent when no chat call was made (not_covered). */
  timings_ms: { rerank: number; chat?: number; total: number };
}

export interface ChatResponseBody {
  answer: string;
  citations: Citation[];
  /** "grounded" = LLM answer over retrieved docs; "not_covered" = canned answer, no LLM call. */
  mode: "grounded" | "not_covered";
  trace: ChatTrace;
}

/** Final event of a streamed answer (event: done). */
export interface StreamDoneBody extends ChatResponseBody {
  /** Present when the streamed text must be replaced (e.g. the prompt-leak filter tripped). */
  replace?: string;
}

export interface ErrorBody {
  error: string;
  code: string;
  /** Short, non-sensitive failure reference (upstream endpoint + status), for debugging. */
  ref?: string;
}
