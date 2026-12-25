// Chat client for /api/chat. No framework, no storage: history lives in memory for this tab only.
(() => {
  "use strict";

  const MAX_CHARS = 500;
  const MAX_HISTORY = 6;

  const log = document.getElementById("log");
  const form = document.getElementById("chat-form");
  const input = document.getElementById("q");
  const send = document.getElementById("send");
  const count = document.getElementById("count");
  const chips = Array.from(document.querySelectorAll(".chip"));
  const year = document.getElementById("year");
  if (year) year.textContent = String(new Date().getFullYear());

  /** @type {{role: "user"|"assistant", content: string}[]} */
  const history = [];
  let busy = false;
  let traceSeq = 0;

  // Streamed answers need fetch body streams; otherwise ask for the plain JSON response.
  const canStream =
    typeof ReadableStream === "function" && typeof TextDecoder === "function" && "body" in Response.prototype;

  const esc = (s) =>
    s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  // Escape, drop stray markdown emphasis, keep line breaks.
  const fmt = (s) => esc(s.replace(/\*\*(.+?)\*\*/g, "$1")).replace(/\n/g, "<br>");

  /** Blank lines split paragraphs; runs of "- " or "• " lines become a real list. */
  function paragraphs(html) {
    let out = "";
    for (const block of html.split(/(?:<br>){2,}/)) {
      let text = [];
      let items = [];
      const flush = () => {
        if (text.length) out += `<p>${text.join("<br>")}</p>`;
        if (items.length) out += `<ul class="points">${items.map((i) => `<li>${i}</li>`).join("")}</ul>`;
        text = [];
        items = [];
      };
      for (const line of block.split("<br>")) {
        const item = /^\s*[-•]\s+(.*)$/.exec(line);
        if (item ? text.length : items.length) flush();
        if (item) items.push(item[1]);
        else text.push(line);
      }
      flush();
    }
    return out;
  }

  /**
   * Insert numbered superscripts at the end of each cited span.
   * Sources are numbered by first appearance within this answer.
   */
  function renderAnswer(answer, citations) {
    const numbers = new Map(); // source id -> n
    const titles = new Map();
    const marks = new Map(); // end offset -> Set<source id>
    for (const c of citations || []) {
      if (typeof c.end !== "number" || c.end > answer.length) continue;
      // A span may end after a line break; its marker belongs to the text before it.
      const end = answer.slice(0, c.end).trimEnd().length;
      for (const s of c.sources || []) {
        if (!numbers.has(s.id)) numbers.set(s.id, numbers.size + 1);
        titles.set(s.id, s.title);
        if (!marks.has(end)) marks.set(end, new Set());
        marks.get(end).add(s.id);
      }
    }

    let html = "";
    let cursor = 0;
    const ends = [...marks.keys()].sort((a, b) => a - b);
    for (const end of ends) {
      // Keep the markers on the same line as the character before them and any punctuation after.
      const last = /[^\s*]$/u.exec(answer.slice(cursor, end))?.[0] ?? "";
      const next = /^[，。、；：！？）,.;:!?)]/.exec(answer.slice(end))?.[0] ?? "";
      html += `${fmt(answer.slice(cursor, end - last.length))}<span class="keep">${fmt(last)}`;
      cursor = marks.has(end + next.length) ? end : end + next.length;
      const ids = [...marks.get(end)].sort((a, b) => numbers.get(a) - numbers.get(b));
      html += ids
        .map((id) => {
          const n = numbers.get(id);
          const t = esc(titles.get(id) || "Source");
          return `<button type="button" class="cite" aria-expanded="false" aria-label="Source ${n}: ${t}">${n}<span class="tip" role="tooltip">${t}</span></button>`;
        })
        .join("");
      html += `${fmt(answer.slice(end, cursor))}</span>`;
    }
    html += fmt(answer.slice(cursor));

    let out = paragraphs(html);
    if (numbers.size) {
      const items = [...numbers.entries()]
        .map(([id, n]) => `<li><b>${n}</b><span>${esc(titles.get(id) || id)}</span></li>`)
        .join("");
      out += `<ol class="sources" aria-label="Sources">${items}</ol>`;
    }
    return out;
  }

  const ms = (n) => (typeof n !== "number" ? null : n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`);
  const pct = (x) => `${Math.max(0, Math.min(1, Number(x) || 0)) * 100}%`;

  /**
   * "How it works" panel: which KB sections rerank returned, their scores vs the threshold,
   * the models and timings. Collapsed by default behind a small `trace` toggle.
   * Bar widths are set via CSSOM in applyBars() (the CSP forbids inline style attributes).
   */
  function renderTrace(trace) {
    if (!trace || !Array.isArray(trace.retrieved)) return "";
    const id = `trace-${++traceSeq}`;
    const th = Number(trace.threshold) || 0;
    const used = trace.retrieved.filter((r) => r.used).length;
    const rows = trace.retrieved
      .map((r) => {
        const score = Number(r.score) || 0;
        return (
          `<li class="${r.used ? "used" : ""}">` +
          `<span class="tr-mark" aria-hidden="true"></span>` +
          `<span class="tr-title" title="${esc(String(r.title || r.id))}">${esc(String(r.title || r.id))}</span>` +
          `<span class="tr-bar" aria-hidden="true"><i data-w="${pct(score)}"></i><b data-l="${pct(th)}"></b></span>` +
          `<span class="tr-score">${score.toFixed(3)}</span>` +
          `<span class="sr-only">${r.used ? ", sent to the model" : ", below threshold"}</span></li>`
        );
      })
      .join("");
    const t = trace.timings_ms || {};
    const chat = ms(t.chat);
    const timings = [`rerank ${ms(t.rerank) ?? "–"}`, chat ? `chat ${chat}` : "chat skipped", `total ${ms(t.total) ?? "–"}`].join(" · ");
    const models = `${esc(String(trace.model?.rerank ?? "?"))} → ${esc(String(trace.model?.chat ?? "?"))}${chat ? "" : " (not called)"}`;
    return (
      `<div class="trace">` +
      `<button type="button" class="trace-btn" aria-expanded="false" aria-controls="${id}"><span class="tri" aria-hidden="true">▸</span> trace</button>` +
      `<div class="trace-panel" id="${id}" hidden>` +
      `<p class="tr-row"><span class="k">query</span><span class="v q">${esc(String(trace.query ?? ""))}</span></p>` +
      `<p class="tr-row"><span class="k">rerank</span><span class="v">${Number(trace.candidates) || 0} sections → top ${trace.retrieved.length}, ${used} sent to the model</span></p>` +
      (rows ? `<ol class="tr-list" aria-label="Retrieved sections with relevance scores">${rows}</ol>` : "") +
      `<p class="tr-row tr-th"><span class="k">cutoff</span><span class="v"><span class="tick" aria-hidden="true"></span>${th.toFixed(2)} rerank threshold: sections below the line aren't used</span></p>` +
      `<p class="tr-row"><span class="k">models</span><span class="v">${models}</span></p>` +
      `<p class="tr-row"><span class="k">time</span><span class="v">${timings}</span></p>` +
      `</div></div>`
    );
  }

  function applyBars(el) {
    el.querySelectorAll(".tr-bar i[data-w]").forEach((i) => (i.style.width = i.dataset.w));
    el.querySelectorAll(".tr-bar b[data-l]").forEach((b) => (b.style.left = b.dataset.l));
  }

  function nearBottom() {
    return log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  }

  function add(role, html, extraClass = "") {
    const el = document.createElement("div");
    el.className = `msg ${role === "user" ? "user" : "bot"} ${extraClass}`.trim();
    el.innerHTML = html;
    log.appendChild(el);
    log.scrollTop = log.scrollHeight;
    return el;
  }

  function setBusy(v) {
    busy = v;
    send.disabled = v;
    chips.forEach((c) => (c.disabled = v));
    log.setAttribute("aria-busy", String(v));
  }

  function showError(data, status) {
    const msg =
      (data && data.error) ||
      (status === 429
        ? "You're sending messages a bit fast. Please wait a minute and try again."
        : "The assistant couldn't answer right now. Please try again later.");
    const ref = data && data.ref ? `<p class="err-ref"><code>ref: ${esc(String(data.ref))}</code></p>` : "";
    add("bot", `<p>${esc(msg)}</p>${ref}`, "error");
  }

  /** Reads our server-sent events ("event: x\ndata: {json}\n\n") and calls onEvent(name, data). */
  async function readEvents(res, onEvent) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const flush = (block) => {
      let name = "message";
      const data = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("event:")) name = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (!data.length) return;
      let parsed = null;
      try {
        parsed = JSON.parse(data.join("\n"));
      } catch {
        return;
      }
      onEvent(name, parsed);
    };
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let m;
      while ((m = /\r?\n\r?\n/.exec(buf))) {
        flush(buf.slice(0, m.index));
        buf = buf.slice(m.index + m[0].length);
      }
    }
    buf += decoder.decode();
    if (buf.trim()) flush(buf);
  }

  async function ask(question) {
    const q = question.trim();
    if (!q || busy) return;
    if ([...q].length > MAX_CHARS) {
      add("bot", `<p>Please keep questions under ${MAX_CHARS} characters.</p>`, "error");
      return;
    }

    add("user", paragraphs(fmt(q)));
    input.value = "";
    autosize();
    setBusy(true);
    const typing = add(
      "bot",
      '<span class="typing" aria-label="Assistant is typing"><span></span><span></span><span></span></span>',
    );

    let bubble = null; // the answer element, created on the first streamed delta
    let raf = 0;
    const drop = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      typing.remove();
      if (bubble) bubble.remove();
      bubble = null;
    };

    // Final render: citations, sources and the trace toggle, replacing the plain streamed text.
    const finish = (answer, citations, trace) => {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      typing.remove();
      const html = renderAnswer(answer, citations) + renderTrace(trace);
      const stick = nearBottom();
      if (bubble) {
        bubble.classList.remove("streaming");
        bubble.innerHTML = html;
      } else {
        bubble = add("bot", html);
      }
      applyBars(bubble);
      if (stick) log.scrollTop = log.scrollHeight;
      history.push({ role: "user", content: q }, { role: "assistant", content: answer });
      if (history.length > MAX_HISTORY) history.splice(0, history.length - MAX_HISTORY);
    };

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: q, history: history.slice(-MAX_HISTORY), stream: canStream }),
      });
      const type = res.headers.get("Content-Type") || "";

      if (res.ok && res.body && type.includes("text/event-stream")) {
        let text = "";
        let final = null;
        let failed = null;
        const paint = () => {
          raf = 0;
          const stick = nearBottom();
          if (!bubble) {
            typing.remove();
            bubble = add("bot", "", "streaming");
          }
          // Plain escaped text while streaming; citations arrive with the final event.
          bubble.innerHTML = paragraphs(fmt(text) + '<span class="caret" aria-hidden="true"></span>');
          if (stick) log.scrollTop = log.scrollHeight;
        };
        await readEvents(res, (event, data) => {
          if (event === "delta" && data && typeof data.text === "string") {
            text += data.text;
            if (!raf) raf = requestAnimationFrame(paint);
          } else if (event === "done") {
            final = data;
          } else if (event === "error") {
            failed = data;
          }
        });
        if (failed || !final) {
          drop();
          showError(failed, 502);
          return;
        }
        // `replace` = the server withheld what was streamed (prompt-leak filter); show it instead.
        const answer =
          typeof final.replace === "string" ? final.replace : typeof final.answer === "string" ? final.answer : text;
        finish(answer, typeof final.replace === "string" ? [] : final.citations, final.trace);
        return;
      }

      let data = null;
      try {
        data = await res.json();
      } catch {
        /* non-JSON error page */
      }
      if (!res.ok || !data || typeof data.answer !== "string") {
        drop();
        showError(data, res.status);
        return;
      }
      finish(data.answer, data.citations, data.trace);
    } catch {
      drop();
      add("bot", "<p>Network error. Check your connection and try again.</p>", "error");
    } finally {
      setBusy(false);
      input.focus();
    }
  }

  // Tap-to-toggle tooltips (hover/focus handled in CSS).
  log.addEventListener("click", (e) => {
    const tb = e.target.closest(".trace-btn");
    if (tb) {
      const panel = document.getElementById(tb.getAttribute("aria-controls"));
      const open = tb.getAttribute("aria-expanded") !== "true";
      tb.setAttribute("aria-expanded", String(open));
      tb.querySelector(".tri").textContent = open ? "▾" : "▸";
      if (panel) panel.hidden = !open;
      if (open && panel) {
        const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
        panel.scrollIntoView({ block: "nearest", behavior: smooth ? "smooth" : "auto" });
      }
      return;
    }
    const btn = e.target.closest(".cite");
    document.querySelectorAll('.cite[aria-expanded="true"]').forEach((b) => {
      if (b !== btn) b.setAttribute("aria-expanded", "false");
    });
    if (btn) btn.setAttribute("aria-expanded", btn.getAttribute("aria-expanded") === "true" ? "false" : "true");
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") document.querySelectorAll('.cite[aria-expanded="true"]').forEach((b) => b.setAttribute("aria-expanded", "false"));
  });

  function autosize() {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
    count.textContent = String([...input.value].length);
  }

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    ask(input.value);
  });
  input.addEventListener("input", autosize);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      ask(input.value);
    }
  });
  chips.forEach((chip) => chip.addEventListener("click", () => ask(chip.textContent || "")));
})();
