// Chute site: tabs, copy buttons, the room replay and the benchmark dots.
// No dependencies. Everything on the page is readable without this file.
(() => {
  "use strict";
  const root = document.documentElement;
  const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  const motion = () => !motionQuery.matches;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  if (motion()) root.classList.add("anim");

  /* ---------- copy to clipboard ---------- */
  const announce = document.getElementById("announce");
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch (_) { /* fall through */ }
    const ta = document.createElement("textarea");
    ta.value = text; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch (_) { ok = false; }
    ta.remove();
    return ok;
  }
  document.querySelectorAll("button.copy").forEach(btn => {
    let timer;
    btn.addEventListener("click", async () => {
      const text = btn.dataset.copy;
      const ok = await copyText(text);
      const done = btn.querySelector(".done");
      if (done) done.textContent = ok ? "Copied" : "Press Ctrl+C";
      btn.classList.add("copied");
      announce.textContent = ok ? `Copied ${text}` : `Could not copy ${text}`;
      clearTimeout(timer);
      timer = setTimeout(() => btn.classList.remove("copied"), 1600);
    });
  });

  /* ---------- tabs ---------- */
  const tabs = [...document.querySelectorAll('.seg [role="tab"]')];
  const pill = document.querySelector(".seg .pill");
  const caps = [...document.querySelectorAll(".cap[data-for]")];
  function placePill(tab, animate) {
    if (!pill || !tab) return;
    if (!animate) pill.style.transition = "none";
    pill.style.width = tab.offsetWidth + "px";
    pill.style.transform = `translateX(${tab.offsetLeft}px)`;
    if (!animate) { void pill.offsetWidth; pill.style.transition = ""; }
  }
  function select(tab, focus) {
    tabs.forEach(t => {
      const on = t === tab;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
      const panel = document.getElementById(t.getAttribute("aria-controls"));
      panel.hidden = !on;
      panel.classList.remove("show");
      if (on && motion() && panel.id !== "p-room") {
        panel.querySelectorAll(".tl > *").forEach((el, i) => { el.style.animationDelay = Math.min(i * 45, 600) + "ms"; });
        void panel.offsetWidth; panel.classList.add("show");
      }
    });
    caps.forEach(c => { c.hidden = c.dataset.for !== tab.getAttribute("aria-controls"); });
    placePill(tab, true);
    if (focus) tab.focus();
    if (tab.id === "t-room") room.start(); else room.stop();
  }
  tabs.forEach((tab, i) => {
    tab.addEventListener("click", () => select(tab, false));
    tab.addEventListener("keydown", e => {
      let j = null;
      if (e.key === "ArrowRight") j = (i + 1) % tabs.length;
      else if (e.key === "ArrowLeft") j = (i - 1 + tabs.length) % tabs.length;
      else if (e.key === "Home") j = 0;
      else if (e.key === "End") j = tabs.length - 1;
      if (j !== null) { e.preventDefault(); select(tabs[j], true); }
    });
  });
  const placeCurrent = () => placePill(tabs.find(t => t.getAttribute("aria-selected") === "true"), false);
  window.addEventListener("resize", placeCurrent);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(placeCurrent);
  placeCurrent();

  /* ---------- room replay ---------- */
  // Plays the room log in the order it happened (data-t holds the real
  // seconds since the first message), with the gaps compressed.
  const room = (() => {
    const panes = [...document.querySelectorAll("#p-room .pane")];
    const win = document.querySelector(".win");
    const events = [];
    panes.forEach((pane, p) => {
      pane.querySelectorAll(".ln").forEach((el, k) => {
        const typed = el.matches(".out, .say");
        events.push({
          el, pane, p, k, t: parseFloat(el.dataset.t),
          tl: pane.querySelector(".tl"),
          live: pane.querySelector(".live"),
          dir: el.querySelector(".dir"), tx: el.querySelector(".tx"),
          dirText: el.querySelector(".dir")?.textContent ?? "",
          text: typed ? (el.matches(".say") ? el.textContent : el.querySelector(".tx").textContent) : "",
          typed, arrives: el.matches(".in"),
        });
      });
    });
    events.sort((a, b) => a.t - b.t || a.p - b.p || a.k - b.k);

    let gen = 0, running = false, visible = true;
    const waiters = [];
    if ("IntersectionObserver" in window) {
      new IntersectionObserver(entries => {
        visible = entries[0].isIntersecting;
        if (visible) while (waiters.length) waiters.shift()();
      }, { threshold: 0.15 }).observe(win);
    }
    const whenVisible = () => (visible && !document.hidden) ? Promise.resolve() : new Promise(r => waiters.push(r));
    document.addEventListener("visibilitychange", () => { if (!document.hidden && visible) while (waiters.length) waiters.shift()(); });

    function showAll() {
      events.forEach(e => {
        e.el.classList.remove("pre", "arrive");
        if (e.typed) restore(e);
      });
      panes.forEach(p => { p.querySelector(".tl").scrollTop = 0; });
    }
    function restore(e) {
      if (e.el.matches(".say")) e.el.textContent = e.text;
      else { e.dir.textContent = e.dirText; e.tx.textContent = e.text; }
    }
    function toBottom(tl) {
      tl.scrollTo({ top: tl.scrollHeight, behavior: "smooth" });
    }
    function ping(live) {
      live.classList.remove("ping"); void live.offsetWidth; live.classList.add("ping");
    }
    async function type(e, my) {
      const caret = document.createElement("span");
      caret.className = "caret";
      const isSay = e.el.matches(".say");
      const target = isSay ? e.el : e.tx;
      if (isSay) e.el.textContent = ""; else { e.dir.textContent = ""; e.tx.textContent = ""; }
      e.el.classList.add("typing");
      e.el.appendChild(caret);
      // directive first, quickly, then the message
      if (!isSay) {
        for (let i = 1; i <= e.dirText.length; i++) {
          if (my !== gen) return;
          e.dir.textContent = e.dirText.slice(0, i);
          await sleep(12);
        }
      }
      const step = Math.max(1, Math.round(e.text.length / 70)); // about 70 frames per line at most
      const per = Math.min(24, 1000 / Math.ceil(e.text.length / step));
      for (let i = step; i < e.text.length + step; i += step) {
        if (my !== gen) return;
        target.textContent = e.text.slice(0, i);
        if (isSay) target.appendChild(caret);
        await sleep(per);
      }
      target.textContent = e.text;
      caret.remove();
      e.el.classList.remove("typing");
    }

    async function loop(my) {
      while (my === gen) {
        events.forEach(e => { e.el.classList.add("pre"); e.el.classList.remove("arrive"); });
        panes.forEach(p => { const tl = p.querySelector(".tl"); tl.scrollTop = 0; tl.classList.remove("gone"); });
        await sleep(350);
        let last = events[0].t;
        for (const e of events) {
          if (my !== gen) return;
          const gap = e.t - last; last = e.t;
          await sleep(Math.max(260, Math.min(1100, gap * 60)));
          await whenVisible();
          if (my !== gen) return;
          e.el.classList.remove("pre");
          e.el.classList.add("arrive");
          if (e.arrives) ping(e.live);
          toBottom(e.tl);
          if (e.typed) { await type(e, my); toBottom(e.tl); }
        }
        await sleep(5200);
        await whenVisible();
        if (my !== gen) return;
        panes.forEach(p => p.querySelector(".tl").classList.add("fade", "gone"));
        await sleep(550);
      }
    }
    return {
      start() {
        if (!motion()) { showAll(); return; }
        if (running) return;
        running = true; gen++;
        loop(gen);
      },
      stop() {
        gen++; running = false;
        showAll();
      },
    };
  })();
  room.start();
  motionQuery.addEventListener?.("change", () => { if (!motion()) { room.stop(); root.classList.remove("anim"); } });

  /* ---------- benchmark dots ---------- */
  const rows = document.querySelectorAll(".runs");
  if (motion() && "IntersectionObserver" in window) {
    const io = new IntersectionObserver(entries => {
      entries.forEach(entry => {
        if (!entry.isIntersecting) return;
        const row = entry.target;
        const base = row.closest(".team").previousElementSibling ? 450 : 0;
        row.querySelectorAll(".run").forEach((dot, i) => { dot.style.transitionDelay = base + i * 85 + "ms"; });
        row.classList.add("in");
        io.unobserve(row);
      });
    }, { threshold: 0.6 });
    rows.forEach(r => io.observe(r));
  } else {
    rows.forEach(r => r.classList.add("in"));
  }
})();
