// Paging, tab bar, keyboard shortcuts and the hero floor animation. Chat logic lives in app.js.
(() => {
  "use strict";

  const root = document.documentElement;
  root.classList.add("js");

  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  const pages = Array.from(document.querySelectorAll(".page"));
  const ids = pages.map((p) => p.id);
  const tabs = Array.from(document.querySelectorAll(".tabs a"));
  const ind = document.querySelector(".ind");
  const pg = document.getElementById("pg");
  let current = -1;

  // ---------- Active page ----------
  function moveIndicator() {
    const tab = tabs[current];
    if (!tab || !ind) return;
    const label = tab.querySelector(".t") || tab;
    const nav = tab.parentElement.getBoundingClientRect();
    const r = matchMedia("(max-width: 640px)").matches ? tab.getBoundingClientRect() : label.getBoundingClientRect();
    const pad = matchMedia("(max-width: 640px)").matches ? r.width * 0.3 : 0;
    ind.style.width = `${r.width - pad * 2}px`;
    ind.style.transform = `translateX(${r.left - nav.left + pad}px)`;
  }

  function setActive(i) {
    if (i === current || i < 0) return;
    current = i;
    pages[i].classList.add("seen");
    tabs.forEach((t, n) => (n === i ? t.setAttribute("aria-current", "true") : t.removeAttribute("aria-current")));
    if (pg) pg.textContent = String(i + 1).padStart(2, "0");
    moveIndicator();
    const hash = `#${ids[i]}`;
    if (location.hash !== hash && !(i === 0 && !location.hash)) history.replaceState(null, "", hash);
    hero.toggle(i === 0);
  }

  // A page is active when it crosses the middle of the viewport.
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) if (e.isIntersecting) setActive(pages.indexOf(e.target));
    },
    { rootMargin: "-50% 0px -50% 0px" },
  );

  function go(i, focus) {
    i = Math.max(0, Math.min(pages.length - 1, i));
    pages[i].scrollIntoView({ behavior: reduce.matches ? "auto" : "smooth", block: "start" });
    setActive(i);
    if (focus) {
      const h = pages[i].querySelector("h1, h2");
      if (h) h.focus({ preventScroll: true });
    }
  }

  function nearest() {
    let best = 0;
    let dist = Infinity;
    pages.forEach((p, n) => {
      const d = Math.abs(p.getBoundingClientRect().top);
      if (d < dist) { dist = d; best = n; }
    });
    return best;
  }

  // Any in-page link to a page id (tabs, mark, skip link, hero hint) pages smoothly.
  document.addEventListener("click", (e) => {
    const a = e.target.closest('a[href^="#"]');
    if (!a) return;
    const i = ids.indexOf(a.getAttribute("href").slice(1));
    if (i < 0) return;
    e.preventDefault();
    go(i, true);
    if (a.classList.contains("skip")) document.getElementById("q")?.focus({ preventScroll: true });
  });

  // ---------- Keyboard ----------
  const dialog = document.getElementById("keys");
  const typingTarget = (el) =>
    el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
    if (typingTarget(e.target) || (dialog && dialog.open)) return;

    if (e.key === "?") {
      e.preventDefault();
      openKeys();
      return;
    }
    if (/^[1-4]$/.test(e.key)) {
      e.preventDefault();
      go(Number(e.key) - 1, false);
      return;
    }

    const i = current < 0 ? nearest() : current;
    const r = pages[i].getBoundingClientRect();
    const vh = innerHeight;
    const down = e.key === "ArrowDown" || e.key === "PageDown" || e.key === "j";
    const up = e.key === "ArrowUp" || e.key === "PageUp" || e.key === "k";
    // On a page taller than the viewport, let the arrow keys read it first.
    if (down && r.bottom > vh + 4 && e.key !== "j") return;
    if (up && r.top < -4 && e.key !== "k") return;
    if (down) { e.preventDefault(); go(i + 1, false); }
    else if (up) { e.preventDefault(); go(i - 1, false); }
  });

  function openKeys() {
    if (!dialog || dialog.open) return;
    if (typeof dialog.showModal === "function") dialog.showModal();
  }
  document.getElementById("keys-open")?.addEventListener("click", openKeys);
  document.getElementById("keys-close")?.addEventListener("click", () => dialog.close());
  dialog?.addEventListener("click", (e) => { if (e.target === dialog) dialog.close(); });

  // Mobile: hide the bottom bar while the chat input has focus (on-screen keyboard).
  const q = document.getElementById("q");
  q?.addEventListener("focus", () => document.body.classList.add("typing-mode"));
  q?.addEventListener("blur", () => document.body.classList.remove("typing-mode"));

  addEventListener("resize", moveIndicator);

  // ---------- Hero: robots on the warehouse grid ----------
  const hero = (() => {
    const canvas = document.querySelector(".floor");
    const ctx = canvas && canvas.getContext("2d");
    if (!ctx) return { toggle() {} };

    const P = 40; // grid pitch, matches the CSS floor
    const DIRS = [[1, 0], [0, 1], [-1, 0], [0, -1]];
    let w = 0, h = 0, cols = 0, rows = 0, lanes = 0, colors = {}, bots = [], raf = 0, last = 0, running = false;

    function readColors() {
      const cs = getComputedStyle(root);
      colors = {
        grid: cs.getPropertyValue("--grid").trim(),
        bot: cs.getPropertyValue("--faint").trim(),
        accent: cs.getPropertyValue("--accent").trim(),
        line: cs.getPropertyValue("--line").trim(),
      };
    }

    const rand = (n) => Math.floor(Math.random() * n);

    function spawn(accent) {
      return {
        x: (rand(cols - 2) + 1), y: (rand(lanes - 2) + 1),
        d: rand(4), t: Math.random(), speed: 0.55 + Math.random() * 0.5,
        accent, trail: [],
      };
    }

    function resize() {
      const dpr = Math.min(devicePixelRatio || 1, 2);
      w = canvas.clientWidth; h = canvas.clientHeight;
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      cols = Math.ceil(w / P); rows = Math.ceil(h / P);
      // On narrow screens the text sits low, so robots keep to the top band that stays visible.
      lanes = w <= 640 ? Math.max(5, Math.floor(rows * 0.42)) : rows;
      const n = Math.max(4, Math.min(11, Math.round((cols * lanes) / 55)));
      bots = Array.from({ length: n }, (_, k) => spawn(k === 0));
      draw();
    }

    // Choose the next heading at a node: mostly straight, sometimes turn, never reverse.
    function turn(b) {
      const opts = [b.d, b.d, b.d, (b.d + 1) % 4, (b.d + 3) % 4].filter((d) => {
        const nx = b.x + DIRS[d][0], ny = b.y + DIRS[d][1];
        return nx >= 1 && ny >= 1 && nx < cols - 1 && ny < lanes - 1;
      });
      b.d = opts.length ? opts[rand(opts.length)] : (b.d + 2) % 4;
    }

    function step(dt) {
      for (const b of bots) {
        b.t += dt * b.speed;
        while (b.t >= 1) {
          b.t -= 1;
          b.trail.push([b.x, b.y]);
          if (b.trail.length > 6) b.trail.shift();
          b.x += DIRS[b.d][0]; b.y += DIRS[b.d][1];
          turn(b);
          // Occasionally pause at a node, like a robot waiting on a reservation.
          if (Math.random() < 0.08) b.t = -0.8 - Math.random();
        }
      }
    }

    function node(x, y) { return [x * P + P / 2, y * P + P / 2]; }

    function draw() {
      ctx.clearRect(0, 0, w, h);
      // Fiducial markers: small squares at every other node, over the CSS dot field.
      ctx.fillStyle = colors.grid;
      for (let y = 0; y < rows; y += 2) for (let x = (y / 2) % 2; x < cols; x += 2) {
        const [px, py] = node(x, y);
        ctx.fillRect(px - 2.5, py - 2.5, 5, 5);
      }
      for (const b of bots) {
        const t = Math.max(0, b.t);
        const [ax, ay] = node(b.x, b.y);
        const px = ax + DIRS[b.d][0] * P * t, py = ay + DIRS[b.d][1] * P * t;
        // Trail along the lanes just travelled.
        ctx.strokeStyle = b.accent ? colors.accent : colors.bot;
        ctx.lineWidth = 1;
        ctx.globalAlpha = b.accent ? 0.45 : 0.28;
        ctx.beginPath();
        b.trail.forEach(([tx, ty], k) => { const [nx, ny] = node(tx, ty); k ? ctx.lineTo(nx, ny) : ctx.moveTo(nx, ny); });
        if (b.trail.length) { ctx.lineTo(ax, ay); ctx.lineTo(px, py); ctx.stroke(); }
        // Body: a rounded square with a heading tick.
        ctx.globalAlpha = b.accent ? 0.95 : 0.55;
        ctx.fillStyle = b.accent ? colors.accent : colors.bot;
        const s = 12;
        ctx.beginPath();
        ctx.roundRect ? ctx.roundRect(px - s / 2, py - s / 2, s, s, 3) : ctx.rect(px - s / 2, py - s / 2, s, s);
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.fillStyle = colors.line;
        const hx = px + DIRS[b.d][0] * 3.2, hy = py + DIRS[b.d][1] * 3.2;
        ctx.fillRect(hx - 1.5, hy - 1.5, 3, 3);
      }
      ctx.globalAlpha = 1;
    }

    function frame(now) {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      step(dt);
      draw();
      raf = requestAnimationFrame(frame);
    }

    function toggle(on) {
      on = on && !reduce.matches && !document.hidden;
      if (on === running) return;
      running = on;
      if (on) { last = performance.now(); raf = requestAnimationFrame(frame); }
      else cancelAnimationFrame(raf);
    }

    readColors();
    resize();
    addEventListener("resize", () => { clearTimeout(resize.t); resize.t = setTimeout(resize, 150); });
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { readColors(); draw(); });
    document.addEventListener("visibilitychange", () => toggle(current === 0));
    reduce.addEventListener("change", () => toggle(current === 0));
    return { toggle };
  })();

  // ---------- Hero: type out the tagline once ----------
  const typed = document.querySelector(".typed");
  if (typed && !reduce.matches) {
    const text = typed.dataset.text || typed.textContent;
    const chars = [...text];
    const render = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]).replace("→", '<span class="arrow">→</span>');
    typed.textContent = "";
    let n = 0;
    setTimeout(function tick() {
      n += 1;
      typed.innerHTML = render(chars.slice(0, n).join(""));
      if (n < chars.length) setTimeout(tick, chars[n - 1] === " " ? 18 : 26 + Math.random() * 30);
    }, 650);
  }

  // ---------- Start ----------
  pages.forEach((p) => io.observe(p));
  const start = ids.indexOf(location.hash.slice(1));
  if (start > 0) {
    // Deep link: jump straight there (no animation), then mark it active.
    requestAnimationFrame(() => { pages[start].scrollIntoView({ block: "start" }); setActive(start); });
  } else {
    setActive(nearest());
  }
  document.fonts?.ready.then(moveIndicator);
})();
