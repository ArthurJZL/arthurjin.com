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

  const esc = (s) =>
    s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  // Escape, drop stray markdown emphasis, keep line breaks.
  const fmt = (s) => esc(s.replace(/\*\*(.+?)\*\*/g, "$1")).replace(/\n/g, "<br>");

  function paragraphs(html) {
    return html
      .split(/(?:<br>){2,}/)
      .map((p) => `<p>${p}</p>`)
      .join("");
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
      for (const s of c.sources || []) {
        if (!numbers.has(s.id)) numbers.set(s.id, numbers.size + 1);
        titles.set(s.id, s.title);
        if (!marks.has(c.end)) marks.set(c.end, new Set());
        marks.get(c.end).add(s.id);
      }
    }

    let html = "";
    let cursor = 0;
    const ends = [...marks.keys()].sort((a, b) => a - b);
    for (const end of ends) {
      html += fmt(answer.slice(cursor, end));
      cursor = end;
      const ids = [...marks.get(end)].sort((a, b) => numbers.get(a) - numbers.get(b));
      html += ids
        .map((id) => {
          const n = numbers.get(id);
          const t = esc(titles.get(id) || "Source");
          return `<button type="button" class="cite" aria-expanded="false" aria-label="Source ${n}: ${t}">${n}<span class="tip" role="tooltip">${t}</span></button>`;
        })
        .join("");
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

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: q, history: history.slice(-MAX_HISTORY) }),
      });
      let data = null;
      try {
        data = await res.json();
      } catch {
        /* non-JSON error page */
      }
      typing.remove();

      if (!res.ok || !data || typeof data.answer !== "string") {
        const msg =
          (data && data.error) ||
          (res.status === 429
            ? "You're sending messages a bit fast. Please wait a minute and try again."
            : "The assistant couldn't answer right now. Please try again later.");
        const ref = data && data.ref ? `<p class="err-ref"><code>ref: ${esc(String(data.ref))}</code></p>` : "";
        add("bot", `<p>${esc(msg)}</p>${ref}`, "error");
        return;
      }

      add("bot", renderAnswer(data.answer, data.citations));
      history.push({ role: "user", content: q }, { role: "assistant", content: data.answer });
      if (history.length > MAX_HISTORY) history.splice(0, history.length - MAX_HISTORY);
    } catch {
      typing.remove();
      add("bot", "<p>Network error. Check your connection and try again.</p>", "error");
    } finally {
      setBusy(false);
      input.focus();
    }
  }

  // Tap-to-toggle tooltips (hover/focus handled in CSS).
  log.addEventListener("click", (e) => {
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
