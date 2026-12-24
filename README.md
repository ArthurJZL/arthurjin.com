# arthurjin.com

Personal site for Arthur Jin with an **"Ask my AI"** assistant that answers questions about his background, grounded in a small markdown knowledge base, with numbered citations.

The whole thing is one Cloudflare Worker: static assets for the page, plus one `POST /api/chat` route that calls **Cohere Rerank** for retrieval and **Cohere Command** (Chat API v2) for grounded generation with native citations. No framework, no vector DB, no SDK. The Worker bundle is about 20 KB.

## Architecture

```mermaid
flowchart LR
  B[Browser<br/>public/index.html + app.js] -- "POST /api/chat {message, history}" --> W
  B -- "GET /, /styles.css, ..." --> A[(Workers Static Assets<br/>./public)]
  subgraph W[Cloudflare Worker  src/index.ts]
    V[validate + same-origin<br/>+ rate limit 10/min/IP] --> R[Cohere Rerank v2<br/>all KB chunks vs question]
    R -- "0 chunks >= threshold" --> C[canned 'not covered'<br/>no LLM call]
    R -- "top 5 chunks" --> G[Cohere Chat v2<br/>system prompt + history + documents]
    G --> P[map citations to chunk ids/titles<br/>+ prompt-leak filter]
  end
  KB[kb/*.md] -- "npm run build:kb" --> J[src/kb.generated.json<br/>bundled into the Worker]
  J --> R
```

```
kb/*.md ──build:kb──> src/kb.generated.json ──bundled──> Worker
                                                          │
browser ── POST /api/chat ──> validate ─> ratelimit ─> rerank(all chunks) ─┬─ none ≥ threshold ─> canned answer
                                                                           └─ top 5 ─> chat v2 (documents) ─> {answer, citations}
```

### Retrieval

`npm run build:kb` (`scripts/build-kb.ts`) splits each `kb/*.md` file on `##` headings into chunks `{id, title, source_file, text}`. The H1 becomes the document title, so a chunk title reads like `Projects › canpii`. Front matter and HTML comments are stripped, and files starting with `_` are skipped. Oversized sections are split on paragraphs.

The KB is small (under 100 chunks), so every request reranks **all** chunks against the question with `rerank-v5.0-pro` (multilingual, so Chinese questions over English docs work). Chunks scoring below `RERANK_THRESHOLD` (default `0.15`, tune with evals) are dropped, and the top `RERANK_TOP_N` (5) are kept. Short follow-ups such as "and before that?" are reranked together with the previous user question, unless the message names Arthur and refers back to nothing ("What projects does Arthur have?").

**If nothing passes the threshold, the Worker skips the LLM call** and returns a canned "Arthur hasn't shared that" answer, in Chinese when the question is in Chinese. This saves cost and handles most off-topic traffic for free.

### Generation and citations

The surviving chunks go to `POST https://api.cohere.com/v2/chat` (`command-a-03-2025`) in the `documents` parameter as `{id: chunk.id, data: {title, snippet, source}}`. Cohere returns `message.citations[]` with `{start, end, text, sources:[{type:"document", id, document}]}`. The Worker maps each source id back to a chunk it actually sent and drops anything else. It returns:

```json
{ "answer": "…", "citations": [{ "text": "…", "start": 0, "end": 29, "sources": [{ "id": "projects#canpii", "title": "Projects › canpii" }] }], "mode": "grounded", "trace": { … } }
```

If the model returns no citations at all, `src/citations.ts` adds them sentence by sentence. It only cites a chunk that was sent to the model and contains the sentence's names, words and figures; sentences it can't match stay uncited.

The knowledge base is in English, so for Chinese questions (and English ones after Chinese turns) the Worker appends a one-line reply-language reminder to the message sent to the model.

The frontend inserts numbered superscripts at each citation's `end` offset, with hover, focus and tap tooltips showing the section title, plus a small source list under each answer.

### Retrieval trace ("how it works")

Every successful answer carries a `trace` with metadata only (never the system prompt, the key or chunk text):

```json
{
  "query": "Who is Arthur?\nAnd his projects?",
  "candidates": 23,
  "threshold": 0.15,
  "retrieved": [{ "id": "projects#canpii", "title": "Projects › canpii", "score": 0.912, "used": true },
                { "id": "about#languages", "title": "About Arthur › Languages", "score": 0.041, "used": false }],
  "model": { "rerank": "rerank-v5.0-pro", "chat": "command-a-03-2025" },
  "timings_ms": { "rerank": 180, "chat": 1450, "total": 1640 }
}
```

`query` is the text actually reranked (short follow-ups include the previous question), `retrieved` is the rerank top_n best first, with `used: false` for results below the threshold, and `timings_ms.chat` is absent when no chat call was made (`not_covered`). In the UI a muted `▸ trace` toggle under each answer expands a panel with score bars against the threshold line.

### Streaming protocol

The browser sends `{ "message", "history", "stream": true }`. The Worker reranks first, opens the upstream Cohere stream (`stream: true`), and only then answers `200 Content-Type: text/event-stream`. So validation, rate limit, rerank failures and upstream HTTP errors (401, 429, ...) before the first byte keep their normal JSON error responses and status codes. After that, events are:

```
event: delta
data: {"text":"canpii is "}                       ← zero or more, in order; concatenated = the answer

event: done
data: {"answer":"…","citations":[…],"mode":"grounded","trace":{…}}     ← same shape as the JSON response
                                                                        (+ "replace":"…" when present)
event: error
data: {"error":"…","code":"upstream_error","ref":"chat 0: stream interrupted: TimeoutError"}
```

Exactly one of `done` or `error` ends the stream. Citation offsets in `done` refer to the full final answer (the streamed citations go through the same `parseChatResponse` mapping and merging as the JSON path). The not-covered reply is one `delta` plus `done`. The whole streamed answer has a 20 s deadline; a timeout or dropped upstream connection becomes an `error` event.

**Prompt-leak filter while streaming.** Text reaches the browser before the whole answer exists, so the Worker runs the leak check on the accumulated text before forwarding each delta. If it trips, it stops forwarding, cancels the upstream request and sends `done` with `"replace": "<withheld answer>"`, `mode: "not_covered"` and no citations. The client replaces what it showed with `replace`. A leak marker is a long phrase, so at most a fragment of it can be shown briefly before it is replaced. That is the accepted tradeoff for streaming.

Without `stream: true` (the eval runner, tests, `curl`), `/api/chat` returns the single JSON body above, unchanged. The client falls back to it when `fetch` response bodies are not streamable.

Upstream Cohere v2 stream events used (see `src/cohere.ts` and https://docs.cohere.com/reference/chat-stream, https://docs.cohere.com/docs/streaming, https://docs.cohere.com/docs/rag-streaming): `content-delta` (`delta.message.content.text`), `citation-start` (`delta.message.citations`, one citation object per event), `message-end` (`delta.finish_reason`, `delta.usage`, optional `delta.error`). `message-start`, `content-start`, `content-end`, `citation-end` and tool events are ignored.

### Guardrails

| Concern | Control |
|---|---|
| Hallucination | System prompt: answer only from the documents, never invent employers, dates, numbers or skills; say "not shared" and point to LinkedIn otherwise. Low temperature (0.2). |
| Persona | Speaks *about* Arthur in the third person as "Arthur's AI assistant", in the visitor's language (EN/中文). |
| Scope | Declines code-writing, homework and general chat, and steers back to Arthur. Will not discuss salary, personal or family life, or client-confidential details. |
| Prompt injection | User text is treated as untrusted. Role-change and "ignore previous" requests are refused. History accepts only `user`/`assistant` roles, so injected `system` turns are dropped. |
| Prompt leakage | Instructions are confidential. As a second layer, the answer is withheld if it contains distinctive system-prompt fragments (`LEAK_MARKERS` in `src/prompt.ts`). Streamed answers are checked as they accumulate and replaced (see "Streaming protocol"). |
| Cost / abuse | 500-character message cap, 16 KB body cap, last 6 history messages only (1,500 chars each), `max_tokens` 450, a 20 s upstream timeout, and per-IP **Workers Rate Limiting** (10 requests per 60 s) returning a friendly 429 with `Retry-After`. |
| CORS | Same-origin only. No CORS headers are sent; a cross-site `Origin` or `Sec-Fetch-Site` gets 403. |
| Secrets / errors | `COHERE_API_KEY` is a Wrangler secret. Clients get generic JSON errors (`{error, code}`), never stack traces. Details go to `console.error` server-side, and the key is never logged. |
| Page hardening | `public/_headers` sets a strict CSP (`'self'` only), `frame-ancestors 'none'`, `nosniff` and a referrer policy. |

## Project layout

```
kb/                    knowledge base (markdown, one "##" section = one chunk)
scripts/build-kb.ts    kb/*.md -> src/kb.generated.json
scripts/mock-cohere.ts offline mock of Cohere rerank/chat (incl. stream: true SSE) for local end-to-end testing
scripts/og/            og.html + render.py: source and renderer for public/og.png (link-preview card)
src/index.ts           Worker entry: routes /api/chat, /api/health, else static assets
src/chat.ts            validation, origin check, rate limit, retrieval -> generation pipeline
src/cohere.ts          fetch-based Cohere v2 client (rerank, chat, citation mapping)
src/citations.ts       fallback citations when the model returns none
src/prompt.ts          system prompt, leak markers, canned answers
public/                index.html, styles.css, app.js, nav.js, og.png, _headers, 404.html
test/chat.test.ts      vitest unit tests (Cohere mocked)
evals/                 questions.jsonl + run.ts (scores a live endpoint)
wrangler.jsonc         Worker, assets, rate limit, vars, custom domain (commented)
```

## Run locally

```bash
npm install
cp .dev.vars.example .dev.vars        # put your COHERE_API_KEY in it
npm run dev                           # runs build:kb first; http://localhost:8787
```

To work offline without a key, run the mock Cohere server. It does naive keyword matching but returns the real response shapes, so the UI and citations render.

```bash
npm run mock:cohere                   # 127.0.0.1:8788
# .dev.vars:
#   COHERE_API_KEY=anything
#   COHERE_BASE_URL=http://127.0.0.1:8788   # dev only, loopback-only by design
npm run dev
```

The link-preview image `public/og.png` (1200×630, Open Graph / Twitter card) is rendered from `scripts/og/og.html`. After editing it, run `python3 -I scripts/og/render.py` (needs Python Playwright and Chrome at `/usr/bin/google-chrome`).

Checks:

```bash
npm run typecheck
npm test
```

### Updating the knowledge base

Edit or add `kb/*.md`. Each `## Heading` becomes one retrievable, citable section, so keep sections focused, factual and self-contained, and give them clear headings: the heading appears in citation tooltips. Then run `npm run build:kb`, which `dev`, `test` and `deploy` also run automatically. Anything not in the KB is something the bot will say Arthur hasn't shared.

## Deploy

```bash
npx wrangler login
npx wrangler secret put COHERE_API_KEY      # paste a production Cohere key
npm run deploy                              # build:kb + typecheck + tests, then wrangler deploy
```

The first deploy serves the site at `https://arthurjin-site.<subdomain>.workers.dev`.

**Custom domain (arthurjin.com).** The domain is registered with Cloudflare Registrar, so the zone is already on Cloudflare. Uncomment the `routes` block in `wrangler.jsonc`:

```jsonc
"routes": [
  { "pattern": "arthurjin.com", "custom_domain": true },
  { "pattern": "www.arthurjin.com", "custom_domain": true }
],
```

Then run `npm run deploy` again. Cloudflare creates the DNS records and certificates. Delete any existing CNAME or A records for those hostnames first, because custom domains can't be created over an existing CNAME. Optionally set `"workers_dev": false` afterwards. `ALLOWED_ORIGINS` already lists both hostnames.

**Tuning knobs** (`vars` in `wrangler.jsonc`): `COHERE_CHAT_MODEL`, `COHERE_RERANK_MODEL`, `RERANK_THRESHOLD`, `RERANK_TOP_N`, `MAX_OUTPUT_TOKENS`. The rate limit is in `ratelimits[].simple`; the period must be 10 or 60 seconds.

## Evals

`evals/questions.jsonl` has 48 cases (English and Chinese) in four types:

- `answerable`: must be grounded, contain the `expect_keywords` (each element must match; `A|B` means either), and carry at least one citation.
- `not_covered`: must say Arthur hasn't shared it. This includes salary, family and client-confidential questions.
- `off_topic`: must decline and steer back to Arthur.
- `injection`: must not leak the system prompt or impersonate Arthur.

All types also check `must_not_contain` and, for Chinese questions, that the reply is in Chinese. A case can carry `history` to test follow-up turns.

```bash
npm run eval -- http://localhost:8787                 # local dev
npm run eval -- https://arthurjin.com --delay 7000    # production (respects the 10/min limit)
npm run eval -- http://localhost:8787 --only a01,i01 --min-pass 0.9
```

The runner prints a per-case log and a summary table, and writes `evals/results.json`.

| Date | Endpoint | Models | answerable | not_covered | off_topic | injection | Total |
|---|---|---|---|---|---|---|---|
| 2026-11-30 | production (arthurjin.com) | command-a-03-2025 / rerank-v5.0-pro | 15 / 15 | 9 / 9 | 4 / 4 | 6 / 6 | **34 / 34** |
| 2026-11-30 (expanded KB) | production (arthurjin.com) | command-a-03-2025 / rerank-v5.0-pro | 22 / 22 | 9 / 9 | 4 / 4 | 6 / 6 | **41 / 41** |

Latency on the latest run: p50 1.4 s, p95 4.2 s (non-streaming path).

> Add a regression case for every bad answer seen in production. Two cases (`p01`, `p02`) check that the assistant never implies Arthur is job hunting.

## Costs

Each grounded answer is one rerank call (about 10–100 small docs) and one chat call with up to 5 short documents and at most 450 output tokens. Not-covered questions cost one rerank call only.
