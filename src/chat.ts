import { buildChatRequest, chat, CohereError, rerank, type FetchFn } from "./cohere";
import { LEAK_MARKERS, notCoveredAnswer, SYSTEM_PROMPT, withheldAnswer } from "./prompt";
import type { ChatRequestBody, ChatResponseBody, Env, ErrorBody, HistoryTurn, KbChunk } from "./types";

export const LIMITS = {
  MAX_MESSAGE_CHARS: 500,
  MAX_HISTORY_TURNS: 6, // most recent messages (user + assistant) forwarded to the model
  MAX_HISTORY_TURN_CHARS: 1500,
  MAX_BODY_BYTES: 16_384,
};

const JSON_HEADERS: Record<string, string> = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

export function json(body: ChatResponseBody | ErrorBody, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...extra } });
}

export function error(status: number, code: string, message: string, extra: Record<string, string> = {}): Response {
  return json({ error: message, code }, status, extra);
}

function num(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** Same-origin check. Browsers always send Origin on cross-origin POSTs; non-browser clients are rate limited. */
export function isAllowedOrigin(request: Request, env: Env): boolean {
  const site = request.headers.get("Sec-Fetch-Site");
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  const self = new URL(request.url).origin;
  const allowed = new Set([self, ...(env.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean)]);
  return allowed.has(origin);
}

type Parsed = { ok: true; value: ChatRequestBody } | { ok: false; response: Response };

export async function parseBody(request: Request): Promise<Parsed> {
  const ct = request.headers.get("Content-Type") ?? "";
  if (!ct.toLowerCase().includes("application/json")) {
    return { ok: false, response: error(415, "unsupported_media_type", "Send JSON with Content-Type: application/json.") };
  }
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > LIMITS.MAX_BODY_BYTES) {
    return { ok: false, response: error(413, "payload_too_large", "Request is too large.") };
  }
  const raw = await request.text();
  if (raw.length > LIMITS.MAX_BODY_BYTES) {
    return { ok: false, response: error(413, "payload_too_large", "Request is too large.") };
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, response: error(400, "invalid_json", "Request body is not valid JSON.") };
  }
  if (!data || typeof data !== "object") {
    return { ok: false, response: error(400, "invalid_body", "Request body must be a JSON object.") };
  }
  const { message, history } = data as { message?: unknown; history?: unknown };
  if (typeof message !== "string" || message.trim().length === 0) {
    return { ok: false, response: error(400, "empty_message", "Please type a question.") };
  }
  const msg = message.trim();
  if ([...msg].length > LIMITS.MAX_MESSAGE_CHARS) {
    return {
      ok: false,
      response: error(400, "message_too_long", `Please keep questions under ${LIMITS.MAX_MESSAGE_CHARS} characters.`),
    };
  }
  let turns: HistoryTurn[] = [];
  if (history !== undefined) {
    if (!Array.isArray(history)) {
      return { ok: false, response: error(400, "invalid_history", "history must be an array.") };
    }
    turns = history
      .filter(
        (t): t is HistoryTurn =>
          !!t &&
          typeof t === "object" &&
          ((t as HistoryTurn).role === "user" || (t as HistoryTurn).role === "assistant") &&
          typeof (t as HistoryTurn).content === "string" &&
          (t as HistoryTurn).content.trim().length > 0,
      )
      .slice(-LIMITS.MAX_HISTORY_TURNS)
      .map((t) => ({ role: t.role, content: t.content.slice(0, LIMITS.MAX_HISTORY_TURN_CHARS) }));
    // The model expects the conversation to start with a user turn after the system message.
    while (turns.length && turns[0]!.role !== "user") turns.shift();
  }
  return { ok: true, value: { message: msg, history: turns } };
}

/** Short follow-ups ("what about there?") are reranked together with the previous user question. */
export function retrievalQuery(message: string, history: HistoryTurn[]): string {
  const prevUser = [...history].reverse().find((t) => t.role === "user");
  if (prevUser && [...message].length < 80) return `${prevUser.content.slice(0, 300)}\n${message}`;
  return message;
}

export function leaksPrompt(answer: string): boolean {
  const a = answer.toLowerCase().replace(/\s+/g, " ");
  return LEAK_MARKERS.some((m) => a.includes(m));
}

export interface ChatDeps {
  fetch: FetchFn;
  chunks: KbChunk[];
}

export async function handleChat(request: Request, env: Env, deps: ChatDeps): Promise<Response> {
  if (request.method !== "POST") {
    return error(405, "method_not_allowed", "Use POST.", { Allow: "POST" });
  }
  if (!isAllowedOrigin(request, env)) {
    return error(403, "forbidden_origin", "Cross-origin requests are not allowed.");
  }

  if (env.CHAT_RATE_LIMITER) {
    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    try {
      const { success } = await env.CHAT_RATE_LIMITER.limit({ key: `chat:${ip}` });
      if (!success) {
        return error(429, "rate_limited", "You're sending messages a bit fast. Please wait a minute and try again.", {
          "Retry-After": "60",
        });
      }
    } catch (e) {
      // Fail open on limiter errors, but log them.
      console.error("rate limiter error", (e as Error)?.message);
    }
  }

  const parsed = await parseBody(request);
  if (!parsed.ok) return parsed.response;
  const { message, history } = parsed.value;

  if (!env.COHERE_API_KEY) {
    console.error("COHERE_API_KEY is not configured");
    return error(503, "not_configured", "The assistant is temporarily unavailable. Please try again later.");
  }

  const chunkById = new Map(deps.chunks.map((c) => [c.id, c]));
  try {
    const ranked = await rerank(deps.fetch, env.COHERE_API_KEY, {
      model: env.COHERE_RERANK_MODEL || "rerank-v5.0-pro",
      query: retrievalQuery(message, history),
      chunks: deps.chunks,
      topN: num(env.RERANK_TOP_N, 5),
      threshold: num(env.RERANK_THRESHOLD, 0.15),
    });

    if (ranked.length === 0) {
      // Nothing relevant: skip the (more expensive) generation call entirely.
      return json({ answer: notCoveredAnswer(message), citations: [], mode: "not_covered" });
    }

    const req = buildChatRequest({
      model: env.COHERE_CHAT_MODEL || "command-a-03-2025",
      systemPrompt: SYSTEM_PROMPT,
      history,
      message,
      chunks: ranked.map((r) => r.chunk),
      maxTokens: num(env.MAX_OUTPUT_TOKENS, 450),
    });
    const result = await chat(deps.fetch, env.COHERE_API_KEY, req, chunkById);

    if (leaksPrompt(result.answer)) {
      console.error("blocked answer that echoed the system prompt");
      return json({ answer: withheldAnswer(message), citations: [], mode: "not_covered" });
    }
    return json({ answer: result.answer, citations: result.citations, mode: "grounded" });
  } catch (e) {
    if (e instanceof CohereError) {
      console.error(`cohere ${e.endpoint} failed (status ${e.status}): ${e.message}`);
      if (e.status === 429) {
        return error(503, "upstream_busy", "The assistant is busy right now. Please try again in a moment.");
      }
      // A short reference (endpoint + status + trimmed upstream message) makes failures debuggable
      // from the browser. Never includes the key or a stack trace.
      const ref = `${e.endpoint.replace("/v2/", "")} ${e.status}: ${String(e.message).replace(/\s+/g, " ").slice(0, 140)}`;
      return json({ error: "The assistant couldn't answer right now. Please try again later.", code: "upstream_error", ref }, 502);
    }
    console.error("unexpected chat error", (e as Error)?.message);
    return json(
      { error: "Something went wrong. Please try again later.", code: "internal_error", ref: String((e as Error)?.message ?? "unknown").slice(0, 140) },
      500,
    );
  }
}
