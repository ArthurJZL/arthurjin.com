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
 */
import { createServer } from "node:http";

const PORT = Number(process.env.MOCK_PORT ?? 8788);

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
    const out = req.url === "/v2/rerank" ? rerank(body) : req.url === "/v2/chat" ? chat(body) : null;
    if (!out) {
      res.writeHead(404).end('{"message":"not found"}');
      return;
    }
    console.log(`${req.method} ${req.url} model=${body.model}`);
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(out));
  });
}).listen(PORT, "127.0.0.1", () => console.log(`mock Cohere listening on http://127.0.0.1:${PORT}`));
