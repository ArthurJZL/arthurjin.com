import { error, handleChat } from "./chat";
import { COHERE_BASE, type FetchFn } from "./cohere";
import kb from "./kb.generated.json";
import type { Env, KbChunk } from "./types";

const CHUNKS: KbChunk[] = kb.chunks;

/**
 * Dev-only: COHERE_BASE_URL (set in .dev.vars) redirects Cohere calls to a local mock
 * (scripts/mock-cohere.ts). Restricted to loopback so the API key can never be sent elsewhere.
 */
export function makeFetch(env: Env): FetchFn {
  const override = env.COHERE_BASE_URL;
  if (override) {
    const host = new URL(override).hostname;
    if (host === "127.0.0.1" || host === "localhost") {
      return (input, init) => fetch(String(input).replace(COHERE_BASE, override.replace(/\/+$/, "")), init);
    }
    console.error("ignoring non-loopback COHERE_BASE_URL");
  }
  return (input, init) => fetch(input, init);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/chat") {
        return await handleChat(request, env, { fetch: makeFetch(env), chunks: CHUNKS });
      }
      if (url.pathname === "/api/health") {
        return new Response(JSON.stringify({ ok: true, kb_version: kb.version, chunks: kb.chunk_count }), {
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        });
      }
      if (url.pathname.startsWith("/api/")) return error(404, "not_found", "Not found.");
      return env.ASSETS.fetch(request);
    } catch (e) {
      console.error("unhandled error", (e as Error)?.message);
      return error(500, "internal_error", "Something went wrong. Please try again later.");
    }
  },
} satisfies ExportedHandler<Env>;
