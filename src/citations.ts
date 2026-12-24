/**
 * Fallback citations for grounded answers that came back from the model without any.
 *
 * Works sentence by sentence and only cites a chunk that was sent to the model and that visibly
 * contains what the sentence says. It compares English words, names and numbers, which also works
 * for Chinese answers over the English knowledge base because names and figures stay the same.
 * It is deliberately strict: a sentence with too little to compare gets no citation.
 */
import type { Citation, KbChunk } from "./types";

/** Share of a sentence's terms that must appear in the chunk. */
const MIN_COVERAGE = 0.6;
const MIN_TERMS = 2;

const STOPWORDS = new Set(
  (
    "a an and are as at be been but by can did do does for from had has have he her him his how if in into is it its " +
    "of on or she so such than that the their them then there these they this those to was we were what when which who " +
    "will with you your also about arthur jin"
  ).split(" "),
);

/** Sentences that say something is NOT covered, or only point to LinkedIn, are never cited. */
const NOT_A_CLAIM = /(?:has|have|is|does|did)(?: not|n['’]t) (?:shared?|mention|cover)|linkedin|没有[^，。]{0,12}(?:分享|提到|提及)|未[^，。]{0,8}(?:分享|提到|提及)|抱歉/i;

function terms(text: string): { words: Set<string>; numbers: Set<string> } {
  const words = new Set<string>();
  const numbers = new Set<string>();
  const s = text.toLowerCase().replace(/(\d),(?=\d{3})/g, "$1");
  for (const t of s.match(/\d+(?:\.\d+)?|[a-z][a-z0-9+]*/g) ?? []) {
    if (/^\d/.test(t)) numbers.add(String(Number(t))); // 1.000 = 1, 09 = 9
    else if (t.length > 1 && !STOPWORDS.has(t)) words.add(t);
  }
  // Hyphenated names also count as a whole, so rmf-mcp isn't mistaken for rmf-agent.
  for (const t of s.match(/[a-z][a-z0-9+]*(?:-[a-z0-9+]+)+/g) ?? []) words.add(t);
  return { words, numbers };
}

/** [start, end) of each sentence or list line, without list markers and surrounding space. */
function sentences(answer: string): [number, number][] {
  const out: [number, number][] = [];
  // A "." ends a sentence only before a space or the end, so 0.797 and arthurjin.com stay whole.
  for (const m of answer.matchAll(/(?:[^\n.!?。！？]|[.!?](?!\s|$))+[.!?。！？]*/g)) {
    const lead = /^\s*(?:[-•*]\s+)?/.exec(m[0])![0].length;
    const start = m.index + lead;
    const end = m.index + m[0].trimEnd().length;
    if (end > start) out.push([start, end]);
  }
  return out;
}

/** `chunks`: the chunks sent to the model, best match first (ties go to the earlier one). */
export function fallbackCitations(answer: string, chunks: KbChunk[]): Citation[] {
  const docs = chunks.map((chunk) => ({ chunk, ...terms(`${chunk.title}\n${chunk.text}`) }));
  const citations: Citation[] = [];
  for (const [start, end] of sentences(answer)) {
    const text = answer.slice(start, end);
    if (NOT_A_CLAIM.test(text)) continue;
    const { words, numbers } = terms(text);
    const total = words.size + numbers.size;
    if (total < MIN_TERMS) continue;

    let best: { chunk: KbChunk; coverage: number } | undefined;
    for (const d of docs) {
      // A figure the chunk doesn't contain means the chunk doesn't support the sentence.
      if ([...numbers].some((n) => !d.numbers.has(n))) continue;
      const hits = numbers.size + [...words].filter((w) => d.words.has(w)).length;
      const coverage = hits / total;
      if (hits >= MIN_TERMS && coverage >= MIN_COVERAGE && coverage > (best?.coverage ?? 0)) best = { chunk: d.chunk, coverage };
    }
    if (!best) continue;

    const prev = citations.at(-1);
    if (prev && prev.sources[0]!.id === best.chunk.id && start <= prev.end + 2) {
      prev.end = end; // one marker for consecutive sentences from the same source
      prev.text = answer.slice(prev.start, end);
    } else {
      citations.push({ text, start, end, sources: [{ id: best.chunk.id, title: best.chunk.title }] });
    }
  }
  return citations;
}
