import {
  buildChatRequest,
  chat,
  chatStream,
  CohereError,
  rerank,
  sseEvents,
  StreamedChat,
  type FetchFn,
  type ParsedChat,
  type RankedChunk,
} from "./cohere";
import { fallbackCitations } from "./citations";
import { languageReminder, LEAK_MARKERS, notCoveredAnswer, SYSTEM_PROMPT, withheldAnswer } from "./prompt";
import type {
  ChatRequestBody,
  ChatResponseBody,
  ChatTrace,
  Env,
  ErrorBody,
  HistoryTurn,
  KbChunk,
  StreamDoneBody,
} from "./types";

export const LIMITS = {
  MAX_MESSAGE_CHARS: 500,
  MAX_HISTORY_TURNS: 6, // most recent messages (user + assistant) forwarded to the model
  MAX_HISTORY_TURN_CHARS: 1500,
  MAX_BODY_BYTES: 16_384,
  /** Overall deadline for a streamed chat answer (from the upstream request until message-end). */
  STREAM_TIMEOUT_MS: 20_000,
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
  const { message, history, stream } = data as { message?: unknown; history?: unknown; stream?: unknown };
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
  return { ok: true, value: { message: msg, history: turns, stream: stream === true } };
}

/** Names Arthur and points back at nothing, so the previous question would only skew retrieval. */
function isStandalone(message: string): boolean {
  return (
    /arthur/i.test(message) &&
    !/^\s*(?:and|but|so|also|then|or)\b|\b(?:it|its|that|this|there|those|these|them|they|then|one|ones|else|other|before|after|more)\b/i.test(message) &&
    !/[那这它]|他们|之前|之后|以前|后来|其他|其它|别的|还有|另外|呢/.test(message)
  );
}

/** Short follow-ups ("what about there?") are reranked together with the previous user question. */
export function retrievalQuery(message: string, history: HistoryTurn[]): string {
  const prevUser = [...history].reverse().find((t) => t.role === "user");
  if (prevUser && [...message].length < 80 && !isStandalone(message)) return `${prevUser.content.slice(0, 300)}\n${message}`;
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

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** Metadata-only retrieval trace: ids, titles, scores, models, timings. Never chunk text or the prompt. */
export function buildTrace(opts: {
  query: string;
  candidates: number;
  threshold: number;
  ranked: RankedChunk[];
  models: { rerank: string; chat: string };
  rerankMs: number;
  chatMs?: number;
  totalMs: number;
}): ChatTrace {
  const timings: ChatTrace["timings_ms"] =
    typeof opts.chatMs === "number"
      ? { rerank: opts.rerankMs, chat: opts.chatMs, total: opts.totalMs }
      : { rerank: opts.rerankMs, total: opts.totalMs };
  return {
    query: opts.query,
    candidates: opts.candidates,
    threshold: opts.threshold,
    retrieved: opts.ranked.map((r) => ({ id: r.chunk.id, title: r.chunk.title, score: round3(r.score), used: r.used })),
    model: { ...opts.models },
    timings_ms: timings,
  };
}

/** Maps a pipeline failure to the public error status + body (shared by JSON responses and stream error events). */
export function failure(e: unknown): { status: number; body: ErrorBody } {
  if (e instanceof CohereError) {
    console.error(`cohere ${e.endpoint} failed (status ${e.status}): ${e.message}`);
    if (e.status === 429) {
      return { status: 503, body: { error: "The assistant is busy right now. Please try again in a moment.", code: "upstream_busy" } };
    }
    // A short reference (endpoint + status + trimmed upstream message) makes failures debuggable
    // from the browser. Never includes the key or a stack trace.
    const ref = `${e.endpoint.replace("/v2/", "")} ${e.status}: ${String(e.message).replace(/\s+/g, " ").slice(0, 140)}`;
    return { status: 502, body: { error: "The assistant couldn't answer right now. Please try again later.", code: "upstream_error", ref } };
  }
  console.error("unexpected chat error", (e as Error)?.message);
  return {
    status: 500,
    body: {
      error: "Something went wrong. Please try again later.",
      code: "internal_error",
      ref: String((e as Error)?.message ?? "unknown").slice(0, 140),
    },
  };
}

const SSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

export type Emit = (event: "delta" | "done" | "error", data: unknown) => Promise<void>;

/**
 * Returns a 200 text/event-stream response immediately and runs `run` while the client reads.
 * Each event is written as soon as it is produced (no buffering). Anything thrown after the
 * stream started becomes an `error` event with the same {error, code, ref} body as the JSON path.
 */
export function sseResponse(run: (emit: Emit) => Promise<void>): Response {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  const emit: Emit = (event, data) => writer.write(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
  void (async () => {
    try {
      await run(emit);
    } catch (e) {
      await emit("error", failure(e).body).catch(() => {});
    } finally {
      await writer.close().catch(() => {});
    }
  })();
  return new Response(readable, { status: 200, headers: SSE_HEADERS });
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
  const { message, history, stream } = parsed.value;

  if (!env.COHERE_API_KEY) {
    console.error("COHERE_API_KEY is not configured");
    return error(503, "not_configured", "The assistant is temporarily unavailable. Please try again later.");
  }
  const apiKey = env.COHERE_API_KEY;

  const chunkById = new Map(deps.chunks.map((c) => [c.id, c]));
  const models = { rerank: env.COHERE_RERANK_MODEL || "rerank-v5.0-pro", chat: env.COHERE_CHAT_MODEL || "command-a-03-2025" };
  const threshold = num(env.RERANK_THRESHOLD, 0.15);
  const query = retrievalQuery(message, history);
  const t0 = Date.now();

  // Everything up to the first streamed byte can still fail with a normal JSON error response.
  try {
    const ranked = await rerank(deps.fetch, apiKey, {
      model: models.rerank,
      query,
      chunks: deps.chunks,
      topN: num(env.RERANK_TOP_N, 5),
      threshold,
    });
    const rerankMs = Date.now() - t0;
    const used = ranked.filter((r) => r.used);
    const trace = (chatMs?: number) =>
      buildTrace({ query, candidates: deps.chunks.length, threshold, ranked, models, rerankMs, chatMs, totalMs: Date.now() - t0 });

    if (used.length === 0) {
      // Nothing relevant: skip the (more expensive) generation call entirely.
      const body: ChatResponseBody = { answer: notCoveredAnswer(message), citations: [], mode: "not_covered", trace: trace() };
      if (!stream) return json(body);
      return sseResponse(async (emit) => {
        await emit("delta", { text: body.answer });
        await emit("done", body);
      });
    }

    const usedChunks = used.map((r) => r.chunk);
    // The model sometimes returns no citations at all (seen mostly in follow-up turns).
    const cite = (r: ParsedChat) => (r.citations.length ? r.citations : fallbackCitations(r.answer, usedChunks));
    const reminder = languageReminder(message, history);

    const req = buildChatRequest({
      model: models.chat,
      systemPrompt: SYSTEM_PROMPT,
      history,
      message: reminder ? `${message}\n\n${reminder}` : message,
      chunks: usedChunks,
      maxTokens: num(env.MAX_OUTPUT_TOKENS, 450),
    });
    const t1 = Date.now();

    if (!stream) {
      const result = await chat(deps.fetch, apiKey, req, chunkById);
      if (leaksPrompt(result.answer)) {
        console.error("blocked answer that echoed the system prompt");
        return json({ answer: withheldAnswer(message), citations: [], mode: "not_covered", trace: trace(Date.now() - t1) });
      }
      return json({ answer: result.answer, citations: cite(result), mode: "grounded", trace: trace(Date.now() - t1) });
    }

    // Streaming: connect upstream first so HTTP-level failures (401, 429, ...) keep their JSON status codes.
    const upstream = await chatStream(deps.fetch, apiKey, req, AbortSignal.timeout(LIMITS.STREAM_TIMEOUT_MS));
    return sseResponse(async (emit) => {
      const acc = new StreamedChat();
      const events = sseEvents(upstream);
      let leaked = false;
      try {
        for (;;) {
          let next: IteratorResult<unknown>;
          try {
            next = await events.next();
          } catch (e) {
            if (e instanceof CohereError) throw e;
            // Timeout (AbortSignal) or a dropped upstream connection mid-stream.
            throw new CohereError(`stream interrupted: ${(e as Error)?.name ?? "unknown"}`, 0, "/v2/chat");
          }
          if (next.done) break;
          const delta = acc.push(next.value as Parameters<StreamedChat["push"]>[0]);
          if (delta) {
            // The text is already on its way to the browser, so the leak filter runs on the
            // accumulated text before each delta is forwarded and stops the stream when it trips.
            if (leaksPrompt(acc.text())) {
              leaked = true;
              break;
            }
            await emit("delta", { text: delta });
          }
          if (acc.ended) break;
        }
      } finally {
        await events.return(undefined).catch(() => {}); // cancels the upstream read if we stopped early
      }

      const chatMs = Date.now() - t1;
      if (leaked || leaksPrompt(acc.text())) {
        console.error("blocked answer that echoed the system prompt");
        const withheld = withheldAnswer(message);
        const done: StreamDoneBody = { answer: withheld, replace: withheld, citations: [], mode: "not_covered", trace: trace(chatMs) };
        await emit("done", done);
        return;
      }
      const result = acc.result(chunkById);
      if (!result.answer.trim()) throw new CohereError("empty chat response", 200, "/v2/chat");
      if (!acc.ended) console.error("chat stream ended without message-end");
      const done: StreamDoneBody = { answer: result.answer, citations: cite(result), mode: "grounded", trace: trace(chatMs) };
      await emit("done", done);
    });
  } catch (e) {
    const f = failure(e);
    return json(f.body, f.status);
  }
}
