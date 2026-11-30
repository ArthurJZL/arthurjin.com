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

export interface ChatResponseBody {
  answer: string;
  citations: Citation[];
  /** "grounded" = LLM answer over retrieved docs; "not_covered" = canned answer, no LLM call. */
  mode: "grounded" | "not_covered";
}

export interface ErrorBody {
  error: string;
  code: string;
  /** Short, non-sensitive failure reference (upstream endpoint + status), for debugging. */
  ref?: string;
}
