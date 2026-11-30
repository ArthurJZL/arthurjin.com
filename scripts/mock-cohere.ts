/**
 * Tiny offline stand-in for the Cohere v2 Rerank + Chat endpoints, for local end-to-end testing
 * (UI, citations rendering, eval runner plumbing) without an API key or network.
 *
 *   npx tsx scripts/mock-cohere.ts            # listens on 127.0.0.1:8788
 *   # .dev.vars:  COHERE_API_KEY=anything
 *   #             COHERE_BASE_URL=http://127.0.0.1:8788
 *   npm run dev
 *
 * Rerank = naive token overlap. Chat = quotes the first sentence of the top document with a citation.
 * The response shapes mirror the real v2 API; the *quality* obviously does not.
 *
 * Chat with `stream: true` answers as server-sent events in the v2 stream shape (message-start,
 * content-start, content-delta..., citation-start/end, content-end, message-end), one small text
 * piece every MOCK_DELAY_MS (default 70ms) so progressive rendering is visible.
 */
import { createServer } from "node:http";

const PORT = Number(process.env.MOCK_PORT ?? 8788);
const DELAY_MS = Number(process.env.MOCK_DELAY_MS ?? 70);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function tokens(s: string): Set<string> {
  const lower = s.toLowerCase();
  const words = lower.match(/[a-z0-9+-]{3,}/g) ?? [];
  const cjk = lower.match(/[一-鿿]/g) ?? [];
  const stop = new Set(["the", "and", "what", "does", "his", "him", "about", "tell", "arthur", "who", "how", "for", "with", "you", "your", "are", "did", "can", "is"]);
  return new Set([...words.filter((w) => !stop.has(w)), ...cjk]);
}

function rerank(body: any) {
  const q = tokens(String(body.query ?? ""));
  const docs: string[] = body.documents ?? [];
  const results = docs
    .map((d, index) => {
      const t = tokens(d);
      let hit = 0;
      for (const w of q) if (t.has(w)) hit++;
      return { index, relevance_score: q.size ? Math.min(1, hit / q.size) : 0 };
    })
    .sort((a, b) => b.relevance_score - a.relevance_score)
    .slice(0, body.top_n ?? docs.length);
  return { id: "mock-rerank", results, meta: { api_version: { version: "2" } } };
}

function chat(body: any) {
  const doc = body.documents?.[0];
  const snippet: string = String(doc?.data?.snippet ?? "").replace(/^PLACEHOLDER\.\s*/, "");
  const first = (snippet.match(/^[^.!?。！？]+[.!?。！？]/)?.[0] ?? snippet).trim();
  const prefix = "Here's what Arthur has shared: ";
  const text = `${prefix}${first} (mock answer)`;
  return {
    id: "mock-chat",
    finish_reason: "COMPLETE",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      citations: doc
        ? [
            {
              start: prefix.length,
              end: prefix.length + first.length,
              text: first,
              type: "TEXT_CONTENT",
              sources: [{ type: "document", id: doc.id, document: { id: doc.id, ...doc.data } }],
            },
          ]
        : [],
    },
    usage: { billed_units: { input_tokens: 1, output_tokens: 1 } },
  };
}

/** Streams the same answer as chat() as Cohere v2 SSE events. */
async function chatStream(body: any, res: import("node:http").ServerResponse) {
  const full = chat(body);
  const text = full.message.content[0]!.text;
  const citations = full.message.citations;
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  const send = (e: { type: string; [k: string]: unknown }) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  send({ type: "message-start", id: "mock-chat", delta: { message: { role: "assistant" } } });
  send({ type: "content-start", index: 0, delta: { message: { content: { type: "text", text: "" } } } });
  const pieces = text.match(/\S+\s*/g) ?? [text];
  let sent = 0;
  let cited = 0;
  for (const p of pieces) {
    if (res.destroyed) return;
    await sleep(DELAY_MS);
    send({ type: "content-delta", index: 0, delta: { message: { content: { text: p } } } });
    sent += p.length;
    // Like the real API, a citation arrives once the text it covers has streamed.
    while (cited < citations.length && citations[cited]!.end <= sent) {
      send({ type: "citation-start", index: cited, delta: { message: { citations: citations[cited] } } });
      send({ type: "citation-end", index: cited });
      cited++;
    }
  }
  send({ type: "content-end", index: 0 });
  send({
    type: "message-end",
    delta: { finish_reason: "COMPLETE", usage: { billed_units: { input_tokens: 1, output_tokens: pieces.length }, tokens: { input_tokens: 1, output_tokens: pieces.length } } },
  });
  res.end();
}

createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const auth = req.headers.authorization ?? "";
    if (!auth.startsWith("Bearer ")) {
      res.writeHead(401, { "Content-Type": "application/json" }).end('{"message":"no api key"}');
      return;
    }
    let body: any = {};
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      res.writeHead(400).end('{"message":"bad json"}');
      return;
    }
    if (req.url === "/v2/chat" && body.stream === true) {
      console.log(`${req.method} ${req.url} model=${body.model} (stream)`);
      void chatStream(body, res);
      return;
    }
    const out = req.url === "/v2/rerank" ? rerank(body) : req.url === "/v2/chat" ? chat(body) : null;
    if (!out) {
      res.writeHead(404).end('{"message":"not found"}');
      return;
    }
    console.log(`${req.method} ${req.url} model=${body.model}`);
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(out));
  });
}).listen(PORT, "127.0.0.1", () => console.log(`mock Cohere listening on http://127.0.0.1:${PORT}`));
