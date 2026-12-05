/* PDF Distiller UI – plain JavaScript, no build step. */
"use strict";

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

// ------------------------------------------------------------------ saved preferences
// Kept in localStorage and, through the local server, in ~/.pdf-distiller/prefs.json: localStorage belongs to
// one port, and the app moves to another port when 8765 is taken. Without the file that looks like lost settings.
const PREF_KEYS = ["lang", "theme", "layout", "savedDots", "creditedDots"];
const putPrefs = (changes) => fetch("/api/prefs", {
  method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(changes) }).catch(() => {});
function setPref(key, value) {
  try { localStorage.setItem(key, value); } catch (_) {}
  putPrefs({ [key]: value });
}
async function syncPrefs() {
  let saved;
  try { saved = await (await fetch("/api/prefs")).json(); } catch (_) { return; }
  const older = {};
  for (const k of PREF_KEYS) {
    let local = null;
    try { local = localStorage.getItem(k); } catch (_) {}
    if (typeof saved[k] === "string") { if (local !== saved[k]) try { localStorage.setItem(k, saved[k]); } catch (_) {} }
    else if (local !== null) older[k] = local;  // set before the file existed: keep it there too
  }
  if (Object.keys(older).length) putPrefs(older);
  if (saved.theme === "light" || saved.theme === "dark") document.documentElement.dataset.theme = saved.theme;
}

// ------------------------------------------------------------------ language (i18n)
// Strings live in static/i18n/<lang>.json. A missing key falls back to English, then to the key itself.
// Plurals: if vars.n is a number, "<key>_<one|other…>" is tried first (Intl.PluralRules).
const LANGS = ["en", "de", "tr"];
const i18n = { lang: "en", dict: {}, en: {} };
function pickLang() {
  try { const s = localStorage.getItem("lang"); if (LANGS.includes(s)) return s; } catch (_) {}
  for (const l of navigator.languages || [navigator.language || ""]) {
    const b = String(l).slice(0, 2).toLowerCase();
    if (LANGS.includes(b)) return b;
  }
  return "en";
}
async function loadLang(lang) {
  const get = async (l) => (await fetch(`/static/i18n/${l}.json`)).json();
  if (!Object.keys(i18n.en).length) i18n.en = await get("en");
  i18n.dict = lang === "en" ? i18n.en : await get(lang);
  i18n.lang = lang;
  document.documentElement.lang = lang;
}
const has = (k) => k in i18n.dict || k in i18n.en;
function t(key, vars = {}) {
  let s;
  if (typeof vars.n === "number") {
    const k = `${key}_${new Intl.PluralRules(i18n.lang).select(vars.n)}`;
    s = i18n.dict[k] ?? i18n.en[k];
  }
  s = s ?? i18n.dict[key] ?? i18n.en[key] ?? key;
  return s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? num(vars[k]) : m));
}
const num = (v) => (typeof v === "number" ? v.toLocaleString(i18n.lang) : v);
function applyDom() {
  $$("[data-i18n]").forEach((el) => (el.textContent = t(el.dataset.i18n)));
  for (const a of ["title", "aria-label", "placeholder", "alt"]) {
    $$(`[data-i18n-${a}]`).forEach((el) => el.setAttribute(a, t(el.getAttribute(`data-i18n-${a}`))));
  }
  $$("#lang button").forEach((b) => {
    if (b.dataset.lang === i18n.lang) b.setAttribute("aria-current", "true"); else b.removeAttribute("aria-current");
  });
}
async function setLang(lang) {
  await loadLang(lang);
  setPref("lang", lang);
  applyDom();
  // redraw everything that renders dynamic text
  buildTiers(); syncControls(); setTool(state.tool); renderThumbs(); renderWords(); renderSummary(); renderRecent(); introText();
  if (state.doc) refreshPage();
  loadProfiles().catch(() => {});
}

const TIER_KEYS = ["remove_backgrounds", "remove_repeated", "remove_large_images",
  "remove_large_shapes", "remove_all_graphics", "text_mode"];
const kindText = (k) => t(`kind.${k}`);
const clsText = (c) => t(`cls.${c}`);
const emptyOverrides = () => ({ elements: {}, signatures: {}, regions: [], crops: [] });

const state = {
  maxMb: 300,       // largest PDF the server accepts (/api/version)
  doc: null,        // {id, name, n_pages, pages:[{w,h,rot}]}
  tiers: {},
  settings: null,
  overrides: emptyOverrides(),
  tool: "graphics", // graphics | text
  ops: [],          // [{src, rotate}]
  pos: 0,           // position within ops
  view: "split",
  history: [],
  future: [], // redo
  elements: [],
  reqSeq: 0,
  afterUrl: null,
};

// ------------------------------------------------------------------ helpers
// A request that never answers must not leave the app looking frozen: give up after a time limit and say so.
// The longest real job measured (export of 20 000 pages) takes ~15 s; 3 minutes only catches what is stuck.
const API_TIMEOUT_MS = 180_000;
async function api(path, opts = {}) {
  const signal = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(API_TIMEOUT_MS) : undefined;
  let r;
  try {
    r = await fetch(path, { ...opts, signal });
  } catch (e) {
    if (e.name === "TimeoutError") throw new Error(t("error.timeout"));
    throw new Error(t("error.no_connection"));  // the local server is not answering (stopped or crashed)
  }
  if (!r.ok) {
    let msg = t("error.request_failed", { status: r.status });
    try { const d = (await r.json()).detail; if (typeof d === "string") msg = has(d) ? t(d) : d; } catch (_) {}
    throw new Error(msg);
  }
  return r;
}
const post = (path, body) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const job = (extra = {}) => ({ settings: state.settings, overrides: state.overrides, ...extra });

let toastTimer;
function toast(msg, err = false) {
  const t = $("#toast");
  t.textContent = msg; t.className = "toast" + (err ? " err" : ""); t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), err ? 6000 : 2600);
}
// Confirms a change and offers the way back; users rarely discover Ctrl/Cmd+Z on their own.
function undoToast(msg) {
  const el = $("#toast");
  el.className = "toast"; el.hidden = false;
  el.innerHTML = `${esc(msg)} <button class="lnk">${esc(t("undo"))}</button>`;
  el.querySelector("button").onclick = () => { el.hidden = true; undo(); };
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (el.hidden = true), 5000);
}
function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
const pct = (v) => new Intl.NumberFormat(i18n.lang, { style: "percent", maximumFractionDigits: 0 }).format(v);
const curSrc = () => (state.ops[state.pos] ? state.ops[state.pos].src : null);

// ------------------------------------------------------------------ history (undo)
const current = () => JSON.stringify({ s: state.settings, o: state.overrides, p: state.ops });
function syncHistory() {
  $("#undo").disabled = state.history.length === 0;
  $("#redo").disabled = state.future.length === 0;
}
function snapshot() {
  state.history.push(current());
  if (state.history.length > 100) state.history.shift();
  state.future = []; // a new change after undo drops the undone steps, as in every editor
  syncHistory();
}
function restore(h) {
  const v = JSON.parse(h);
  state.settings = v.s; state.overrides = { ...emptyOverrides(), ...v.o }; state.ops = v.p;
  state.pos = Math.min(state.pos, Math.max(0, state.ops.length - 1));
  syncHistory(); syncControls(); renderThumbs(); refreshAll();
}
function undo() {
  const h = state.history.pop();
  if (!h) return;
  state.future.push(current());
  restore(h);
}
function redo() {
  const h = state.future.pop();
  if (!h) return;
  state.history.push(current());
  restore(h);
}

// ------------------------------------------------------------------ tiers and settings
function currentTier() {
  for (const [t, v] of Object.entries(state.tiers)) {
    if (TIER_KEYS.every((k) => v.settings[k] === state.settings[k])) return Number(t);
  }
  return null;
}
function buildTiers() {
  const tr = t; // the loop variable `t` shadows the translate function
  const box = $("#tiers");
  box.innerHTML = "";
  for (const t of [0, 1, 2, 3]) {
    const b = document.createElement("button");
    b.className = "tier"; b.dataset.t = t; b.setAttribute("role", "radio");
    const bars = [3, 2, 1].map((i) => `<i class="${t >= i ? "f" : ""}"></i>`).join("");
    b.innerHTML = `<span class="lvl" aria-hidden="true">${bars}</span><b>${esc(tr(`tier.${t}.name`))}</b><small>${esc(tr(`tier.${t}.desc`))}</small>`;
    b.onclick = () => setTier(t);
    box.appendChild(b);
  }
  const note = document.createElement("div");
  note.className = "custom-note"; note.id = "customNote";
  box.appendChild(note);
}
function setTier(t) {
  snapshot();
  for (const k of TIER_KEYS) state.settings[k] = state.tiers[t].settings[k];
  syncControls(); refreshAll();
}
function syncControls() {
  const s = state.settings;
  const tier = currentTier();
  $$(".tier").forEach((b) => {
    const on = Number(b.dataset.t) === tier;
    b.classList.toggle("on", on); b.setAttribute("aria-checked", on);
  });
  $("#customNote").textContent = tier === null ? t("tiers.custom") : "";
  $$("[data-s]").forEach((el) => {
    const k = el.dataset.s;
    if (el.type === "checkbox") el.checked = !!s[k];
    else if (el.type === "range") el.value = Math.round(s[k] * Number(el.dataset.scale || 1));
    else el.value = s[k];
  });
  $$("output[data-o]").forEach((o) => (o.textContent = pct(s[o.dataset.o])));
  $$("#nup button").forEach((b) => { const on = Number(b.dataset.n) === s.nup; b.classList.toggle("on", on); b.setAttribute("aria-checked", on); });
}
function bindControls() {
  $$("[data-s]").forEach((el) => {
    const k = el.dataset.s;
    const apply = () => {
      const v = el.type === "checkbox" ? el.checked
        : el.type === "range" ? Number(el.value) / Number(el.dataset.scale || 1) : el.value;
      state.settings[k] = v;
      syncControls(); refreshAll();
    };
    // avoid a history entry per slider step: write once when the drag starts
    el.addEventListener(el.type === "range" ? "pointerdown" : "change", () => snapshot());
    el.addEventListener(el.type === "range" ? "input" : "change", el.type === "range" ? debounce(apply, 120) : apply);
    if (el.type === "range") el.addEventListener("keydown", () => snapshot(), { once: false });
  });
  $$("#nup button").forEach((b) => (b.onclick = () => { snapshot(); state.settings.nup = Number(b.dataset.n); syncControls(); refreshSummary(); }));
}

// ------------------------------------------------------------------ opening a document
const isPdf = (f) => /\.pdf$/i.test(f.name) || f.type === "application/pdf";
const mb = (bytes) => new Intl.NumberFormat(i18n.lang, { maximumFractionDigits: 1 }).format(bytes / 1048576) + " MB";

// The user must always see that the file arrived and that the app is working on it,
// otherwise a 3-second analysis looks like a frozen app.
const loader = { timer: null, started: 0, frac: null };
function showLoader(stage, file, frac = null) {
  const el = $("#loader");
  el.hidden = false;
  el.dataset.stage = stage;
  $("#loadTitle").textContent = t(`load.${stage}`);
  if (file) $("#loadFile").textContent = `${file.name} · ${mb(file.size)}`;
  $("#loadBarWrap").classList.toggle("indet", frac === null);
  $("#loadBar").style.width = frac === null ? "" : `${Math.round(frac * 100)}%`;
  loader.frac = frac;
  if (!loader.timer) {
    loader.started = performance.now();
    loader.timer = setInterval(() => {
      const s = Math.round((performance.now() - loader.started) / 1000);
      $("#loadHint").textContent = s >= 3 ? t("load.slow", { s }) : ""; // reassure only when it actually takes long
    }, 500);
    loaderGlobe();
  }
}
// The export's dot globe fills while a file opens: with the upload share when known, else on a 2.5 s loop.
function loaderGlobe() {
  const ctx = $("#loadGlobe").getContext("2d"), still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const frame = (now) => {
    if (!loader.timer) return; // hidden
    const u = loader.frac ?? (still ? 0.6 : ((now - loader.started) / 2500) % 1);
    drawGlobe(ctx, u * WORLD_GOAL, { s: 1, x: 280, y: 280 });
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}
function hideLoader() {
  clearInterval(loader.timer); loader.timer = null;
  $("#loader").hidden = true; $("#loadHint").textContent = "";
}

// fetch() cannot report upload progress; XHR can.
function uploadPdf(file, onProgress) {
  return new Promise((resolve, reject) => {
    const fd = new FormData();
    fd.append("file", file);
    const x = new XMLHttpRequest();
    x.open("POST", "/api/open");
    x.responseType = "json";
    x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    x.upload.onload = () => onProgress(1);
    x.onload = () => {
      if (x.status >= 200 && x.status < 300) return resolve(x.response);
      const d = x.response?.detail;
      reject(new Error(typeof d === "string" ? (has(d) ? t(d) : d) : t("error.request_failed", { status: x.status })));
    };
    x.onerror = () => reject(new Error(t("error.no_connection")));
    x.timeout = 10 * API_TIMEOUT_MS;  // upload + analysis of a very large file
    x.ontimeout = () => reject(new Error(t("error.timeout")));
    x.send(fd);
  });
}

// Desktop app (pywebview): files open by path (recent list, one window per document). In a plain
// browser the path is hidden, so the file is uploaded and replaces the current one.
const desk = () => window.pywebview?.api;

async function openFile(file) {
  if (!file) return;
  if (!isPdf(file)) return toast(t("error.choose_pdf"), true);
  if (file.size > state.maxMb * 1024 * 1024) return toast(t("error.too_large"), true); // no long upload to learn it
  await opening(file, () => uploadPdf(file, (f) => (f < 1 ? showLoader("upload", null, f) : showLoader("analyze"))));
}
async function openPath(path) {
  if (!path || !desk()) return;
  const name = path.split(/[\\/]/).pop();
  await opening({ name, size: 0 }, async () => {
    showLoader("analyze");
    const d = await desk().open(path);
    if (d?.error) throw new Error(t(d.error));
    return d;
  });
}
// Shared by upload and path: one loader, one error path. With a document already open, the desktop app
// shows the new one in its own window and leaves this one as it is.
async function opening(file, load) {
  if (state.loading) return toast(t("load.busy"));
  state.loading = true;
  showLoader("upload", file, 0);
  if (!file.size) $("#loadFile").textContent = file.name;
  try {
    const d = await load();
    if (state.doc && desk()) { await desk().new_window(d.id, d.name); toast(t("window.opened", { name: d.name })); return; }
    await loadDoc(d);
  } catch (e) {
    toast(e.message, true);
    renderRecent();
  } finally {
    state.loading = false;
    hideLoader();
  }
}
async function loadDoc(d) {
  const prev = state.doc;
  state.doc = d;
  // browser: the new file replaced the old one, whose memory the server can free now. Desktop: the window
  // frees its documents when it closes.
  if (prev && prev.id !== d.id && !desk()) api(`/api/doc/${prev.id}`, { method: "DELETE" }).catch(() => {});
  if (desk()) desk().show(d.id);
  state.ops = d.pages.map((_, i) => ({ src: i, rotate: 0 }));
  state.pos = 0;
  state.overrides = emptyOverrides();
  state.words = null;
  state.history = []; state.future = []; syncHistory();
  document.title = `${d.name} · PDF Distiller`;
  document.body.classList.remove("nodoc");
  $("#empty").classList.add("hidden");
  $("#export").disabled = false;
  showLoader("render");
  renderThumbs();
  const first = refreshPage();
  refreshSummary(); refreshWords();
  await first;
  if (d.failed_pages?.length) {
    toast(t("load.failed_pages", { n: d.failed_pages.length, pages: d.failed_pages.slice(0, 10).map((i) => i + 1).join(", ") }), true);
  } else {
    toast(t("load.done", { name: d.name, n: d.n_pages }));
  }
}

// ------------------------------------------------------------------ recent files (desktop only)
async function renderRecent() {
  const box = $("#recent"), ol = $("#recentList");
  const items = desk() ? await desk().recent().catch(() => []) : [];
  box.hidden = !items.length;
  ol.innerHTML = "";
  const rel = new Intl.RelativeTimeFormat(i18n.lang, { numeric: "auto" });
  const ago = (s) => { const d = Math.round((s * 1000 - Date.now()) / 86400000); return d > -1 ? rel.format(0, "day") : rel.format(d, "day"); };
  for (const it of items) {
    const li = document.createElement("li");
    li.className = it.missing ? "gone" : "";
    li.innerHTML = `<button class="open" title="${esc(it.path)}"><img alt="" src="${esc(it.thumb || "")}">
      <span class="nm">${esc(it.name)}</span><small>${esc(t("recent.pages", { n: it.pages }))} · ${esc(ago(it.opened))}</small></button>
      ${it.missing ? `<p>${esc(t("recent.missing"))}</p><div class="row"><button class="btn small" data-a="pick">${esc(t("recent.pick"))}</button>
      <button class="btn ghost small" data-a="forget">${esc(t("recent.forget"))}</button></div>` : ""}`;
    li.querySelector(".open").onclick = () => (it.missing ? null : openPath(it.path));
    li.querySelector('[data-a="pick"]')?.addEventListener("click", async () => { await desk().forget(it.path); choosePdf(); });
    li.querySelector('[data-a="forget"]')?.addEventListener("click", async () => { await desk().forget(it.path); renderRecent(); });
    ol.appendChild(li);
  }
}
async function choosePdf() {
  if (!desk()) return $("#file").click();
  const path = await desk().choose();
  if (path) openPath(path);
}

// ------------------------------------------------------------------ start screen walkthrough
// Five scenes in CSS (style.css, .intro). One clock for all of them through the Web Animations API:
// a scene button seeks every animation to the same time and holds 5 s; after two rounds it rests on the
// result. Pausing is always possible (moving content, WCAG 2.2.2).
const intro = { hold: null, rounds: 0, seeking: false, loop: false };
const introEl = (id) => document.getElementById(`intro-${id}`);
function introText() {
  for (let i = 0; i < 5; i++) {
    introEl(`h${i}`).textContent = t(`intro.c${i}h`); introEl(`t${i}`).textContent = t(`intro.c${i}t`);
    introEl("scenes").children[i].setAttribute("aria-label", `${i + 1}. ${t(`intro.c${i}h`)}`);
  }
  introEl("rmTxt").textContent = t("intro.remove");
  introEl("lblBefore").textContent = t("intro.before"); introEl("lblAfter").textContent = t("intro.after");
  introEl("hold").textContent = t("intro.hold");
  introEl("capAll").textContent = [0, 1, 2, 3, 4].map((i) => `${t(`intro.c${i}h`)}. ${t(`intro.c${i}t`)}`).join(" ");
}
function bindIntro() {
  const stage = introEl("stage");
  // evaporation: the removed background, photo and banner rise as dots in their own colours
  const vap = introEl("vapour"), NS = "http://www.w3.org/2000/svg";
  const puff = (x0, y0, w, h, colors, n) => { for (let i = 0; i < n; i++) {
    const c = document.createElementNS(NS, "circle");
    c.setAttribute("cx", x0 + ((i * 37) % w)); c.setAttribute("cy", y0 + ((i * 53) % h)); c.setAttribute("r", 2.5 + (i % 3));
    c.setAttribute("fill", colors[i % colors.length]); c.setAttribute("class", "vap");
    c.style.setProperty("--dx", `${((i * 29) % 40) - 20}px`); c.style.setProperty("--dy", `${-40 - ((i * 17) % 50)}px`);
    c.style.animationDelay = `${(i % 7) * 0.05}s`; vap.appendChild(c);
  } };
  puff(204, 64, 150, 140, ["#1E2A44", "#2B3A58"], 30);
  puff(362, 100, 142, 96, ["#5C6B7E", "#3E4A59", "#C9D3DE"], 40);
  puff(202, 216, 316, 22, ["#1E3A6E", "#9DB4DA", "#F2C230"], 30);

  const anims = () => stage.getAnimations({ subtree: true });
  const dur = () => parseFloat(getComputedStyle($(".intro")).getPropertyValue("--T")) * 1000;
  const seek = (f) => { // crossing the loop end fires animationiteration too; those are not rounds
    intro.seeking = true; anims().forEach((a) => { a.currentTime = f * dur(); a.pause(); });
    requestAnimationFrame(() => requestAnimationFrame(() => (intro.seeking = false)));
  };
  const ended = (on) => stage.classList.toggle("ended", on);
  const play = () => { intro.hold = null; introEl("hold").classList.remove("on"); ended(false); anims().forEach((a) => a.play()); };
  for (const b of introEl("scenes").querySelectorAll("[data-at]")) b.onclick = () => {
    ended(false); seek(Number(b.dataset.at)); clearTimeout(intro.hold);
    intro.loop = true; // the viewer is watching on purpose: keep playing after the hold
    introEl("hold").classList.add("on"); intro.hold = setTimeout(play, 5000); // a new click restarts the 5 s
  };
  stage.addEventListener("animationiteration", (e) => {
    if (intro.seeking || intro.loop || !e.target.classList.contains("c0")) return;
    if (++intro.rounds >= 2) { seek(0.9); ended(true); } // rest on the result; a scene click starts it again
  });
  introText();
}

// ------------------------------------------------------------------ resizable columns
// Drag the edges of the side panels, or the line between the two pages; double-click resets.
// The previews are <img width:100%>, so they scale while dragging; a sharp render follows on release.
const LAYOUT_KEY = "layout";
function bindGutters() {
  const app = $("#app"), views = $("#views");
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const apply = (l) => {
    for (const k of ["lw", "rw"]) if (l[k]) app.style.setProperty(`--${k}`, `${l[k]}px`); else app.style.removeProperty(`--${k}`);
    if (l.sl) { views.style.setProperty("--sl", `${l.sl}fr`); views.style.setProperty("--sr", `${1 - l.sl}fr`); }
    else { views.style.removeProperty("--sl"); views.style.removeProperty("--sr"); }
  };
  let layout = {};
  try { layout = JSON.parse(localStorage.getItem(LAYOUT_KEY)) || {}; } catch (_) {}
  apply(layout);
  const save = () => setPref(LAYOUT_KEY, JSON.stringify(layout));
  const size = {
    lw: (x) => clamp(x - app.getBoundingClientRect().left, 220, 520),
    rw: (x) => clamp(app.getBoundingClientRect().right - x, 180, 460),
    sl: (x) => { const r = views.getBoundingClientRect(); return clamp((x - r.left) / r.width, 0.2, 0.8); },
  };
  const edge = { lw: () => $(".panel").getBoundingClientRect().right, rw: () => $("#rail").getBoundingClientRect().left,
    sl: () => $(".sheet.before").getBoundingClientRect().right };
  for (const [id, k] of [["#gutL", "lw"], ["#gutR", "rw"], ["#gutV", "sl"]]) {
    const g = $(id);
    const set = (x) => { layout[k] = size[k](x); apply(layout); };
    g.addEventListener("pointerdown", (e) => {
      e.preventDefault(); g.setPointerCapture(e.pointerId); g.classList.add("on"); document.body.classList.add("dragging");
      const move = (ev) => set(ev.clientX);
      const up = () => { g.removeEventListener("pointermove", move); g.classList.remove("on"); document.body.classList.remove("dragging"); save(); refreshPage(); };
      g.addEventListener("pointermove", move);
      g.addEventListener("pointerup", up, { once: true });
    });
    g.addEventListener("dblclick", () => { delete layout[k]; apply(layout); save(); refreshPage(); });
    g.addEventListener("keydown", (e) => {
      const d = { ArrowLeft: -16, ArrowRight: 16 }[e.key];
      if (!d) return;
      e.preventDefault(); e.stopPropagation(); set(edge[k]() + d); save(); refreshPage();
    });
  }
}


// ------------------------------------------------------------------ preview
function imgWidth(el) {
  const w = (el.closest(".frame")?.clientWidth || 700) * (window.devicePixelRatio || 1);
  return Math.min(1800, Math.max(300, Math.ceil(w / 100) * 100));
}
async function refreshPage() {
  if (!state.doc) return;
  const src = curSrc();
  if (src === null) { $("#pageLabel").textContent = t("page.none"); return; }
  $("#pageLabel").textContent = `${state.pos + 1} / ${state.ops.length}`;
  renderInkWarn();
  const seq = ++state.reqSeq;
  const before = $("#imgBefore");
  const w = imgWidth(before);
  const url = `/api/doc/${state.doc.id}/original/${src}.png?w=${w}`;
  if (before.dataset.url !== url) { before.src = url; before.dataset.url = url; }
  $("#busy").classList.add("on");
  try {
    const [elr, imr] = await Promise.all([
      post(`/api/doc/${state.doc.id}/elements`, job({ page: src })),
      post(`/api/doc/${state.doc.id}/processed.png`, job({ page: src, width: w })),
    ]);
    const els = (await elr.json()).elements;
    const blob = await imr.blob();
    if (seq !== state.reqSeq) return; // a newer request exists
    state.elements = els;
    if (state.crop.target) state.crop.target = els.find((e) => e.id === state.crop.target.id) || null;
    syncCropBar();
    drawOverlay();
    renderLayers();
    if (state.afterUrl) URL.revokeObjectURL(state.afterUrl);
    state.afterUrl = URL.createObjectURL(blob);
    $("#imgAfter").src = state.afterUrl;
  } catch (e) { toast(e.message, true); }
  finally { if (seq === state.reqSeq) $("#busy").classList.remove("on"); }
}

const inRegion = (v, b) => { const cy = (v[1] + v[3]) / 2; return b[1] <= cy && cy <= b[3] && v[0] < b[2] && v[2] > b[0]; };
const place = (d, [x0, y0, x1, y1]) => Object.assign(d.style, { left: `${x0 * 100}%`, top: `${y0 * 100}%`,
  width: `${Math.max((x1 - x0) * 100, 0.4)}%`, height: `${Math.max((y1 - y0) * 100, 0.4)}%` });
const cropsOf = (e) => state.overrides.crops.filter((c) => c.id === e.id || (c.all && c.sig === e.sig));
const isManual = (e) => !!(state.overrides.elements[e.id] || state.overrides.signatures[e.sig] ||
  (e.kind === "text" && state.overrides.regions.some((r) => inRegion(e.view, r.box))) ||
  (e.kind === "image" && cropsOf(e).length));
const contains = (v, [x, y]) => v[0] <= x && x <= v[2] && v[1] <= y && y <= v[3];
const SVGNS = "http://www.w3.org/2000/svg";
const ptsAttr = (pts) => pts.map(([x, y]) => `${x},${y}`).join(" ");

// Selectable elements per tool. White fills never use ink, so they are not shown.
function selectable(e) {
  if (state.tool === "text") return e.kind === "text";
  if (state.tool === "crop") return e.kind === "image";
  return e.kind !== "text" && e.cls !== "white";
}
// Elements at the clicked point, smallest first (select the clicked thing, not the large background on top)
function hitsAt(pt) {
  return state.elements.filter((e) => selectable(e) && contains(e.view, pt)).sort((a, b) => a.area - b.area);
}

function drawOverlay() {
  const ov = $("#overlay");
  ov.innerHTML = "";
  ov.dataset.tool = state.tool;
  if (state.tool === "text") {
    state.overrides.regions.forEach((r, k) => {
      const d = document.createElement("div");
      d.className = "region"; d.dataset.region = k; place(d, r.box);
      d.title = t("region.title");
      ov.appendChild(d);
    });
  }
  const els = state.elements.filter(selectable).sort((a, b) => b.area - a.area);
  const hot = new Set(inkRep()?.page_hot?.[String(curSrc())] || []);
  for (const e of els) {
    const d = document.createElement("div");
    d.className = `el k-${e.kind} c-${e.cls}` + (e.drop ? " drop" : "") + (isManual(e) ? " manual" : "") +
      (state.crop.target?.id === e.id ? " target" : "") + (!e.drop && hot.has(e.id) ? " inkhot" : "");
    d.dataset.id = e.id;
    place(d, e.view);
    d.title = describe(e);
    d.tabIndex = 0;
    d.setAttribute("role", "button");
    d.setAttribute("aria-label", describe(e));
    d.onkeydown = (ev) => {
      if (ev.key !== "Enter" && ev.key !== " ") return;
      ev.preventDefault(); const r = d.getBoundingClientRect(); activate(e, [], r.left + 8, r.top + 8);
    };
    ov.appendChild(d);
  }
  // crop shapes (computed by the server, in view coordinates)
  const svg = document.createElementNS(SVGNS, "svg");
  svg.setAttribute("class", "cropsvg"); svg.setAttribute("viewBox", "0 0 1 1"); svg.setAttribute("preserveAspectRatio", "none");
  if (state.tool === "crop") {
    for (const e of state.elements) {
      if (!e.clips) continue;
      for (const [kind, polys] of Object.entries(e.clips)) {
        for (const p of polys) {
          const poly = document.createElementNS(SVGNS, "polygon");
          poly.setAttribute("points", ptsAttr(p)); poly.setAttribute("class", `clip ${kind}`);
          svg.appendChild(poly);
        }
      }
    }
  }
  const live = document.createElementNS(SVGNS, "polygon");
  live.setAttribute("class", "live"); live.id = "liveShape";
  svg.appendChild(live);
  ov.appendChild(svg);
}

function describe(e) {
  const state_ = t(e.drop ? "el.drop" : "el.keep");
  if (e.kind === "text") return `“${e.text}” · ${state_}`;
  let s = `${kindText(e.kind)} · ${clsText(e.cls)} · ${state_}`;
  if (e.kind === "image" && e.clips) s += ` · ${t("el.cropped")}`;
  return s;
}

function activate(e, others, x, y) {
  if (state.tool === "text") return openTextMenu(e, x, y);
  if (state.tool === "crop") return setCropTarget(e);
  openMenu(e, x, y, others);
}
function markSelected(e) {
  $$(".el.chosen").forEach((n) => n.classList.remove("chosen"));
  $(`#overlay [data-id="${e.id}"]`)?.classList.add("chosen");
}

// ------------------------------------------------------------------ menus
function menuStart(x, y, headHtml) {
  const m = $("#menu");
  m.innerHTML = `<div class="head">${headHtml}</div>`;
  m.hidden = false;
  const button = (label, hint, onclick) => {
    const b = document.createElement("button");
    b.innerHTML = esc(label) + (hint ? `<small>${esc(hint)}</small>` : "");
    b.setAttribute("role", "menuitem");
    b.onclick = onclick;
    m.appendChild(b);
  };
  return {
    // an action that changes settings: undoable, refreshes the preview
    add(label, fn, hint) { button(label, hint, () => { closeMenu(); snapshot(); fn(); refreshAll(); undoToast(t("toast.changed")); }); },
    // navigation only (change selection, switch tool)
    link(label, fn, hint) { button(label, hint, () => { closeMenu(); fn(); }); },
    note(text) { const d = document.createElement("div"); d.className = "note"; d.textContent = text; m.appendChild(d); },
    sep() { m.appendChild(document.createElement("hr")); },
    show() {
      const r = m.getBoundingClientRect();
      m.style.left = `${Math.max(8, Math.min(x, innerWidth - r.width - 8))}px`;
      m.style.top = `${Math.max(8, Math.min(y, innerHeight - r.height - 8))}px`;
      m.querySelector("button")?.focus();
    },
  };
}
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const short = (t, n = 48) => (t.length > n ? t.slice(0, n - 1) + "…" : t);

function openMenu(e, x, y, others = []) {
  markSelected(e);
  const n = e.pages_with_sig;
  const head = `${kindText(e.kind)} · ${clsText(e.cls)}${n > 1 ? ` · ${t("menu.on_pages", { n })}` : ""} · ${t(e.drop ? "el.drop" : "el.keep")}`;
  const m = menuStart(x, y, esc(head));
  const O = state.overrides;
  if (e.cls === "text_image" && !e.drop) m.note(t("menu.auto_kept"));
  m.add(t(e.drop ? "menu.keep_page" : "menu.remove_page"), () => { O.elements[e.id] = e.drop ? "keep" : "remove"; });
  if (n > 1) {
    m.add(t("menu.remove_all", { n }), () => { O.signatures[e.sig] = "remove"; delete O.elements[e.id]; });
    m.add(t("menu.keep_all", { n }), () => { O.signatures[e.sig] = "keep"; delete O.elements[e.id]; });
  }
  if (e.kind === "image") m.link(t("menu.crop"), () => { setTool("crop"); setCropTarget(e); }, t("menu.crop_hint"));
  if (O.elements[e.id] || O.signatures[e.sig]) {
    m.sep();
    m.add(t("menu.reset_auto"), () => { delete O.elements[e.id]; delete O.signatures[e.sig]; });
  }
  if (others.length) {
    m.sep();
    m.note(t("menu.others"));
    others.slice(0, 6).forEach((o) => m.link(o.kind === "text"
      ? `${kindText("text")} · “${short(o.text || "", 28)}” · ${t(o.drop ? "el.drop" : "el.keep")}`
      : `${kindText(o.kind)} · ${clsText(o.cls)} · ${t(o.drop ? "el.drop" : "el.keep")}`,
    () => (o.kind === "text" ? openTextMenu(o, x, y) : openMenu(o, x, y, [e, ...others.filter((z) => z !== o)]))));
  }
  m.show();
}

function openTextMenu(e, x, y) {
  markSelected(e);
  const O = state.overrides;
  const n = e.pages_with_sig, r = e.pages_with_region;
  const head = `${kindText("text")}${n > 1 ? ` · ${t("text.same_n", { n })}` : ""}`;
  const m = menuStart(x, y, `${esc(head)}<span class="quote">“${esc(short(e.text || "…", 60))}”</span>`);
  if (e.drop) {
    m.add(t("menu.keep_page"), () => { O.elements[e.id] = "keep"; });
  } else {
    m.add(t("menu.remove_page"), () => { O.elements[e.id] = "remove"; });
    if (n > 1) m.add(t("menu.remove_all", { n }), () => { O.signatures[e.sig] = "remove"; delete O.elements[e.id]; },
      t("text.remove_all_hint"));
    if (r > n) m.add(t("text.remove_region", { n: r }), () => { O.regions.push({ box: e.region, action: "remove" }); delete O.elements[e.id]; },
      t("text.remove_region_hint"));
  }
  if (isManual(e)) {
    m.sep();
    m.add(t("text.undo"), () => {
      delete O.elements[e.id]; delete O.signatures[e.sig];
      O.regions = O.regions.filter((rg) => !inRegion(e.view, rg.box));
    }, t("text.undo_hint"));
  }
  m.show();
}

function openSelectionMenu(sel, box, x, y) {
  const O = state.overrides;
  const allDrop = sel.every((e) => e.drop);
  const sameEverywhere = sel.filter((e) => e.pages_with_sig > 1);
  const m = menuStart(x, y, `${esc(t("sel.head", { n: sel.length }))}<span class="quote">${esc(short(sel.map((e) => e.text).join(" · "), 70))}</span>`);
  if (!allDrop) m.add(t("sel.remove_page"), () => sel.forEach((e) => (O.elements[e.id] = "remove")));
  if (sameEverywhere.length) m.add(t("sel.remove_all"), () => sameEverywhere.forEach((e) => { O.signatures[e.sig] = "remove"; delete O.elements[e.id]; }),
    t("sel.remove_all_hint", { n: sameEverywhere.length }));
  m.add(t("sel.remove_region"), () => O.regions.push({ box, action: "remove" }), t("sel.remove_region_hint"));
  if (sel.some((e) => e.drop)) { m.sep(); m.add(t("sel.keep_page"), () => sel.forEach((e) => (O.elements[e.id] = "keep"))); }
  m.show();
}

function openRegionMenu(k, x, y) {
  const r = state.overrides.regions[k];
  const m = menuStart(x, y, esc(t(r.action === "remove" ? "region.head_remove" : "region.head_keep")));
  m.add(t("region.delete"), () => state.overrides.regions.splice(k, 1));
  m.show();
}
function closeMenu() { $("#menu").hidden = true; $$(".el.chosen, .el.picked").forEach((n) => n.classList.remove("chosen", "picked")); }

// ------------------------------------------------------------------ crop tool
// "erase" first: a student who circles a logo wants it gone, not printed alone.
state.crop = { target: null, shape: "rect", mode: "erase", all: false };

function setCropTarget(e) {
  state.crop.target = e;
  state.crop.all = state.crop.all && e && e.pages_with_sig > 1;
  syncCropBar(); drawOverlay();
}
function syncCropBar() {
  const c = state.crop, e = c.target;
  $("#cropbar").hidden = state.tool !== "crop";
  $("#cropStatus").textContent = e ? t(c.mode === "keep" ? "crop.drag_keep" : "crop.drag_erase") : t("crop.pick");
  $("#cropStatus").classList.toggle("go", !!e);
  $$("#cropShape button").forEach((b) => b.classList.toggle("on", b.dataset.v === c.shape));
  $$("#cropMode button").forEach((b) => b.classList.toggle("on", b.dataset.v === c.mode));
  const n = e ? e.pages_with_sig : 0;
  $("#cropAll").disabled = !e || n < 2;
  $("#cropAll").checked = !!(e && c.all);
  $("#cropAllLabel").textContent = n > 1 ? t("crop.all_n", { n }) : t("crop.all");
  $("#cropAuto").disabled = !e;
  $("#cropClear").disabled = !e || !cropsOf(e).length;
}
function addCrop(mode, points) {
  const e = state.crop.target;
  if (!e) return;
  snapshot();
  state.overrides.crops.push({ id: e.id, sig: e.sig, all: state.crop.all, mode, points });
  refreshAll();
}
function clearCrops() {
  const e = state.crop.target;
  if (!e) return;
  snapshot();
  state.overrides.crops = state.overrides.crops.filter((c) => !(c.id === e.id || (c.all && c.sig === e.sig)));
  refreshAll();
}

// ------------------------------------------------------------------ mouse on the preview
// Click: the smallest element at the point. Drag: region selection in the text tool, drawing in the crop tool.
const drag = { start: null, pts: [], active: false, justDragged: false };
function bindOverlay() {
  const ov = $("#overlay");
  const rel = (ev) => { const r = ov.getBoundingClientRect(); return [Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height))]; };
  const live = () => $("#liveShape");
  const canDrag = () => state.tool === "text" || (state.tool === "crop" && state.crop.target);
  let hoverId = null;

  ov.addEventListener("pointermove", (ev) => {
    if (drag.start) return;
    const h = hitsAt(rel(ev))[0];
    const id = h ? h.id : null;
    if (id === hoverId) return;
    $$(".el.hover").forEach((n) => n.classList.remove("hover"));
    if (id) $(`#overlay [data-id="${id}"]`)?.classList.add("hover");
    hoverId = id;
  });
  ov.addEventListener("pointerleave", () => { $$(".el.hover").forEach((n) => n.classList.remove("hover")); hoverId = null; });
  ov.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    drag.start = rel(ev); drag.pts = [drag.start]; drag.active = false;
    if (canDrag()) ov.setPointerCapture(ev.pointerId);
  });
  ov.addEventListener("pointermove", (ev) => {
    if (!drag.start || !canDrag()) return;
    const p = rel(ev), [sx, sy] = drag.start;
    if (!drag.active && Math.hypot(p[0] - sx, p[1] - sy) < 0.006) return;
    if (!drag.active) { drag.active = true; closeMenu(); }
    if (state.tool === "crop" && state.crop.shape === "free") {
      const last = drag.pts[drag.pts.length - 1];
      if (Math.hypot(p[0] - last[0], p[1] - last[1]) > 0.004 && drag.pts.length < 400) drag.pts.push(p);
      live()?.setAttribute("points", ptsAttr(drag.pts));
    } else {
      const r = [Math.min(p[0], sx), Math.min(p[1], sy), Math.max(p[0], sx), Math.max(p[1], sy)];
      drag.pts = [[r[0], r[1]], [r[2], r[1]], [r[2], r[3]], [r[0], r[3]]];
      live()?.setAttribute("points", ptsAttr(drag.pts));
    }
    live()?.setAttribute("class", `live ${state.tool === "crop" ? state.crop.mode : "select"}`);
  });
  ov.addEventListener("pointerup", (ev) => {
    if (!drag.start) return;
    const start = drag.start, pts = drag.pts.map(([x, y]) => [Math.round(x * 10000) / 10000, Math.round(y * 10000) / 10000]);
    const wasDrag = drag.active;
    drag.start = null; drag.active = false;
    live()?.setAttribute("points", "");
    if (!wasDrag) {
      const hs = hitsAt(start);
      if (state.tool === "text" && !hs.length) {
        const k = state.overrides.regions.findIndex((r) => contains(r.box, start));
        if (k >= 0) return openRegionMenu(k, ev.clientX, ev.clientY);
      }
      // graphics tool: also offer the text under the click (e.g. a URL hidden behind a photo)
      const under = state.tool === "graphics" ? state.elements.filter((e) => e.kind === "text" && contains(e.view, start)) : [];
      if (!hs.length && !under.length) { closeMenu(); return; }
      // setTimeout: after the click event that follows pointerup, or the document click handler closes the menu again
      if (!hs.length) { setTimeout(() => openTextMenu(under[0], ev.clientX, ev.clientY), 0); return; }
      setTimeout(() => activate(hs[0], [...hs.slice(1), ...under], ev.clientX, ev.clientY), 0);
      return;
    }
    if (state.tool === "text") {
      const box = [pts[0][0], pts[0][1], pts[2][0], pts[2][1]];
      const sel = state.elements.filter((e) => e.kind === "text" && inRegion(e.view, box));
      if (!sel.length) return toast(t("toast.no_text_here"));
      sel.forEach((e) => ov.querySelector(`[data-id="${e.id}"]`)?.classList.add("picked"));
      setTimeout(() => openSelectionMenu(sel, box, ev.clientX, ev.clientY), 0);
    } else if (state.tool === "crop" && pts.length >= 3) {
      addCrop(state.crop.mode, pts);
    }
  });
}

function setTool(tool) {
  state.tool = tool;
  $$("#tool button").forEach((b) => { const on = b.dataset.t === tool; b.classList.toggle("on", on); b.setAttribute("aria-checked", on); });
  $("#legendGraphics").hidden = tool !== "graphics";
  $("#legendText").hidden = tool !== "text";
  $("#capBefore").textContent = t(`cap.${tool}`);
  if (tool !== "crop") state.crop.target = null;
  syncCropBar(); closeMenu(); drawOverlay();
}

// ------------------------------------------------------------------ summary and ink
// The ink gauge measures every page: ~0.4 s on 60 pages, ~3.5 s on 500. Answers can arrive out of order
// and a slow one must not overwrite a newer one; while it runs the gauge dims (CSS delay: no flicker).
let summarySeq = 0;
const refreshSummary = debounce(async () => {
  if (!state.doc) return;
  const seq = ++summarySeq, gauge = $(".gauge");
  gauge.classList.add("busy"); gauge.setAttribute("aria-busy", "true");
  try {
    const r = await (await post(`/api/doc/${state.doc.id}/summary`, job({ ops: state.ops }))).json();
    if (seq !== summarySeq) return; // a newer request is on its way
    state.summary = r;
    renderSummary();
  } catch (e) { if (seq === summarySeq) toast(e.message, true); }
  finally { if (seq === summarySeq) { gauge.classList.remove("busy"); gauge.removeAttribute("aria-busy"); } }
}, 350);
function renderSummary() {
  const d = state.summary;
  if (!d) return;
  const o = d.ink.original, p = d.ink.processed;
  const scale = Math.max(o, 0.05);
  $("#inkBefore").style.height = `${Math.min(100, (o / scale) * 92)}%`;
  $("#inkAfter").style.height = `${Math.min(100, (p / scale) * 92)}%`;
  $("#savingPct").textContent = pct(Math.max(0, d.ink.saving));
  $("#savingNote").textContent = [t("gauge.less_ink"), t("gauge.removed", { n: d.removed }), t("gauge.sample", { n: d.ink.pages })].join(" · ");
  renderDots(o, p);
  renderInk(); drawOverlay();
}

// Saved ink as printer dots, with the formula shown: an A4 sheet at 600 dpi has 4961 x 7016 dot positions,
// a US Letter sheet 5100 x 6600.
const SHEETS = { a4: { name: "A4", w: 4961, h: 7016 }, letter: { name: "Letter", w: 5100, h: 6600 } };
const sheet = () => SHEETS[state.settings?.paper] || SHEETS.a4;
// Letter paper is the norm in these regions; everywhere else A4. Taken from the system language setting.
const LETTER_REGIONS = new Set(["US", "CA", "MX", "PH", "CL", "CO", "VE", "GT", "CR", "PA", "DO", "PR", "SV", "NI", "HN"]);
function defaultPaper() {
  for (const l of navigator.languages || [navigator.language || ""]) {
    const region = String(l).split("-")[1];
    if (region) return LETTER_REGIONS.has(region.toUpperCase()) ? "letter" : "a4";
  }
  return "a4";
}
function bigNum(v) {
  const f = (x) => x.toLocaleString(i18n.lang, { maximumFractionDigits: x < 100 ? 1 : 0 });
  if (v >= 1e9) return `${f(v / 1e9)} ${t("dots.billion")}`;
  if (v >= 1e6) return `${f(v / 1e6)} ${t("dots.million")}`;
  return Math.round(v).toLocaleString(i18n.lang);
}
// original ink x source pages - printed ink x printed pages / pages per sheet (server: ink_estimate)
const savedDots = () => {
  const ink = state.summary?.ink, s = sheet();
  return ink ? s.w * s.h * Math.max(0, ink.saved_pages || 0) : 0;
};
function renderDots(o, p) {
  const ink = state.summary.ink, saved = savedDots(), s = sheet();
  $("#dots").hidden = saved < 1;
  if (saved < 1) return;
  const p1 = (v) => new Intl.NumberFormat(i18n.lang, { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(v);
  $("#dotsLine").textContent = t("dots.line", { n: bigNum(saved) });
  $("#dotsHow").textContent = t("dots.how", {
    sheet: s.name, w: s.w, h: s.h, a4: bigNum(s.w * s.h), before: p1(o), after: p1(p),
    src: ink.src_pages, out: ink.out_pages, per_sheet: ink.nup > 1 ? t("dots.per_sheet", { k: ink.nup }) : "",
    n: bigNum(saved) });
}

function refreshAll() { refreshPage(); refreshSummary(); refreshWords(); }

// ------------------------------------------------------------------ ink warnings
// The server estimates every printed page (area x darkness of what is kept) and lists the elements
// that cost the most ink, so a student sees "this photo will drink your cartridge" before printing.
const inkRep = () => state.summary?.ink_report;
const posOfSrc = (src) => state.ops.findIndex((o) => o.src === src);
function renderInk() {
  const r = inkRep();
  const list = $("#inkList");
  list.innerHTML = "";
  const hot = (r?.hotspots || []).filter((h) => posOfSrc(h.page) >= 0);
  $("#inkHot").hidden = !hot.length;
  for (const h of hot) {
    const li = document.createElement("li");
    const where = h.pages > 1 ? t("ink.on_pages", { n: h.pages }) : t("ink.on_page", { n: posOfSrc(h.page) + 1 });
    li.innerHTML = `<button class="lnk" data-a="show">${esc(kindText(h.kind))} · ${esc(where)}</button>
      <span class="inkpct">${esc(t("ink.share", { pct: pct(h.share) }))}</span>
      <button class="btn small" data-a="rm">${esc(t(h.pages > 1 ? "ink.remove_all" : "ink.remove"))}</button>`;
    li.querySelector('[data-a="show"]').onclick = () => goTo(posOfSrc(h.page));
    li.querySelector('[data-a="rm"]').onclick = () => {
      snapshot();
      if (h.pages > 1) state.overrides.signatures[h.sig] = "remove"; else state.overrides.elements[h.id] = "remove";
      refreshAll(); undoToast(t("toast.removed"));
    };
    list.appendChild(li);
  }
  const heavy = new Set(r?.heavy || []);
  $$(".thumb").forEach((li, i) => li.classList.toggle("heavy", heavy.has(state.ops[i]?.src)));
  renderInkWarn();
}
function renderInkWarn() {
  const r = inkRep(), src = curSrc(), box = $("#inkWarn");
  const v = r && src !== null ? r.pages[src] : 0;
  box.hidden = !(r && v >= r.limit);
  if (box.hidden) return;
  box.innerHTML = `<strong>${esc(t("ink.page_heavy", { pct: pct(v) }))}</strong> ${esc(t("ink.page_heavy_hint"))}`;
}

// ------------------------------------------------------------------ page strip
function renderThumbs() {
  const ol = $("#thumbs");
  ol.innerHTML = "";
  if (!state.doc) return;
  $("#railCount").textContent = t("rail.count", { shown: state.ops.length, total: state.doc.n_pages });
  state.ops.forEach((op, i) => {
    const p = state.doc.pages[op.src];
    const li = document.createElement("li");
    li.className = "thumb" + (i === state.pos ? " cur" : "");
    const rot = op.rotate % 180 !== 0;
    li.style.setProperty("--ar", rot ? `${p.h}/${p.w}` : `${p.w}/${p.h}`);
    const up = esc(t("thumb.up")), down = esc(t("thumb.down")), rotT = esc(t("thumb.rotate"));
    li.innerHTML = `<button class="pick" aria-label="${esc(t("thumb.page", { n: i + 1 }))}"><div class="tw"><img loading="lazy" alt="" src="/api/doc/${state.doc.id}/original/${op.src}.png?w=280" style="transform:rotate(${op.rotate}deg);${rot ? `width:${(p.h / p.w) * 100}%` : ""}"></div></button>
      <div class="meta"><span>${i + 1}${op.src !== i ? ` <small>${esc(t("thumb.orig", { n: op.src + 1 }))}</small>` : ""} <span class="inkbadge">${esc(t("ink.badge"))}</span></span><span class="acts">
      <button data-a="up" title="${up}" aria-label="${up}">↑</button><button data-a="down" title="${down}" aria-label="${down}">↓</button>
      <button data-a="rot" title="${rotT}" aria-label="${rotT}">↻</button><button data-a="del" title="${esc(t("thumb.delete_title"))}" aria-label="${esc(t("thumb.delete"))}">✕</button></span></div>`;
    li.querySelector(".pick").onclick = () => goTo(i);
    li.querySelectorAll(".acts button").forEach((b) => (b.onclick = () => pageAction(i, b.dataset.a)));
    ol.appendChild(li);
  });
}
function pageAction(i, a) {
  snapshot();
  const ops = state.ops;
  if (a === "del") { ops.splice(i, 1); if (state.pos >= ops.length) state.pos = Math.max(0, ops.length - 1); }
  if (a === "rot") ops[i].rotate = (ops[i].rotate + 90) % 360;
  if (a === "up" && i > 0) { [ops[i - 1], ops[i]] = [ops[i], ops[i - 1]]; if (state.pos === i) state.pos--; }
  if (a === "down" && i < ops.length - 1) { [ops[i + 1], ops[i]] = [ops[i], ops[i + 1]]; if (state.pos === i) state.pos++; }
  renderThumbs(); renderInk(); refreshPage(); refreshWords();
  if (a === "del") refreshSummary(); // deleted pages are not printed: the saved dots change
  if (a === "del") undoToast(t("toast.page_removed", { n: i + 1 }));
}
function goTo(i) {
  if (!state.ops.length) return;
  state.pos = Math.max(0, Math.min(state.ops.length - 1, i));
  $$(".thumb").forEach((t, k) => t.classList.toggle("cur", k === state.pos));
  $$(".thumb")[state.pos]?.scrollIntoView({ block: "nearest" });
  closeMenu(); refreshPage();
}

// ------------------------------------------------------------------ word counter
const STOP = new Set(("der die das und in zu den von mit ist im dem nicht ein eine einer eines einem einen für auf auch es sich des sie wir " +
  "ich er als an bei aus oder wie so zum zur nach vom über unter durch wird werden wurde sind war hat haben kann können man nur noch wenn dass " +
  "da was wo um am aber bis bzw ggf usw sowie z b d h " +
  "the a an and or of to in on for is are be with as by at from this that it not can will was were has have its into if then than " +
  "ve ile bir bu da de için çok gibi daha olan ama ya veya mi mı mu mü ne o şu").split(" "));
const SORTS = ["desc", "asc", "alpha"];
const words = { data: null, sort: 0, seq: 0, cursor: {} };

const refreshWords = debounce(async () => {
  if (!state.doc || $("#paneWords").hidden) return;
  const seq = ++words.seq;
  try {
    const r = await post(`/api/doc/${state.doc.id}/words`, job({ pages: state.ops.map((o) => o.src), exclude_removed: $("#wRemoved").checked }));
    const d = await r.json();
    if (seq !== words.seq) return;
    words.data = d; renderWords();
  } catch (e) { toast(e.message, true); }
}, 300);

function visibleWords() {
  if (!words.data) return [];
  // Turkish İ/ı casing only in the Turkish UI (so a German/English "I" search does not become "ı")
  const lower = (s) => s.toLocaleLowerCase(i18n.lang === "tr" ? "tr" : "de");
  const q = lower($("#wordSearch").value.trim());
  const hideStop = $("#wStop").checked, hideNum = $("#wNum").checked;
  let list = words.data.words.filter((w) => {
    const k = w.w.toLocaleLowerCase("de");
    if (hideNum && w.num) return false;
    if (hideStop && (STOP.has(k) || w.w.length < 2)) return false;
    return !q || lower(w.w).includes(q);
  });
  const mode = SORTS[words.sort];
  const cmp = (a, b) => a.w.localeCompare(b.w, i18n.lang);
  if (mode === "asc") list = [...list].sort((a, b) => a.n - b.n || cmp(a, b));
  else if (mode === "alpha") list = [...list].sort(cmp);
  else list = [...list].sort((a, b) => b.n - a.n || cmp(a, b));
  return list;
}

function renderWords() {
  const ol = $("#words");
  const list = visibleWords();
  const d = words.data;
  $("#wordSort").textContent = t(`sort.${SORTS[words.sort]}`);
  $("#wordSum").textContent = d ? t("words.summary", { total: d.total, unique: d.unique, shown: list.length }) : "";
  const max = list.reduce((m, w) => Math.max(m, w.n), 1);
  const LIMIT = 1500;
  const pagesTitle = (w) => t("words.pages_title", { n: w.pages.length,
    list: w.pages.slice(0, 30).map((p) => p + 1).join(", ") + (w.pages.length > 30 ? "…" : "") });
  ol.innerHTML = list.slice(0, LIMIT).map((w, i) =>
    `<li tabindex="0" data-i="${i}" title="${esc(pagesTitle(w))}">
       <span class="w">${esc(w.w)}</span><span class="n">${num(w.n)}</span><span class="bar" style="width:calc(${(w.n / max) * 100}% - 12px)"></span></li>`).join("") +
    (list.length > LIMIT ? `<li class="more">${esc(t("words.limit", { n: LIMIT }))}</li>` : "");
  ol.querySelectorAll("li[data-i]").forEach((li) => {
    const w = list[Number(li.dataset.i)];
    const go = () => jumpToWord(w);
    li.onclick = go;
    li.onkeydown = (e) => { if (e.key === "Enter") go(); };
  });
}

function jumpToWord(w) {
  // each click jumps to the next page containing the word
  const positions = state.ops.map((o, i) => (w.pages.includes(o.src) ? i : -1)).filter((i) => i >= 0);
  if (!positions.length) return;
  const next = positions.find((i) => i > state.pos) ?? positions[0];
  goTo(next);
  toast(t("words.jump", { word: w.w, i: positions.indexOf(next) + 1, n: positions.length }));
}

const docStem = () => (state.doc?.name || "document").replace(/\.pdf$/i, "");
function exportCsv() {
  const list = visibleWords();
  const rows = [[t("csv.word"), t("csv.count"), t("csv.page_count"), t("csv.pages")], ...list.map((w) => [w.w, w.n, w.pages.length, w.pages.map((p) => p + 1).join(" ")])];
  const csv = "﻿" + rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(";")).join("\n");
  const name = `${docStem()}_${t("file.words_suffix")}.csv`;
  if (desk()) return desk().save(name, null, null, csv).then((r) => r?.error && toast(t(r.error), true));
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

function showTab(which) {
  for (const k of ["pages", "layers", "words"]) {
    const T = k[0].toUpperCase() + k.slice(1);
    $(`#tab${T}`).setAttribute("aria-selected", k === which);
    $(`#pane${T}`).hidden = k !== which;
  }
  if (which === "words") refreshWords();
  if (which === "layers") renderLayers();
}

// ------------------------------------------------------------------ layers
// Every element of the page, top (painted last) first, like the layer list of an image editor.
// Text hidden behind a photo can't be clicked in the preview, but it prints once the photo is
// removed; here it can always be reached.
const LAYER_ICON = { text: "T", image: "▣", fill: "■", stroke: "╱", shading: "◩" };
const coveredBy = (e, top) => {
  const [a, b] = [e.view, top.view];
  const w = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])), h = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  return w * h >= 0.8 * Math.max((a[2] - a[0]) * (a[3] - a[1]), 1e-9);
};
function renderLayers() {
  const ol = $("#layers");
  if (!ol || $("#paneLayers").hidden) return;
  ol.innerHTML = "";
  const els = state.elements.filter((e) => e.cls !== "white").sort((a, b) => b.z - a.z);
  if (!els.length) { ol.innerHTML = `<li class="empty">${esc(t("layers.empty"))}</li>`; return; }
  for (const e of els) {
    // hidden: a kept image painted later covers it
    const behind = !e.drop && els.some((o) => o.z > e.z && o.kind === "image" && !o.drop && coveredBy(e, o));
    const name = e.kind === "text" ? `“${short(e.text || "", 34)}”` : `${kindText(e.kind)} · ${clsText(e.cls)}`;
    const li = document.createElement("li");
    li.className = "layer" + (e.drop ? " off" : "") + (isManual(e) ? " manual" : "");
    li.innerHTML = `<button class="eye" aria-pressed="${!e.drop}" title="${esc(t(e.drop ? "layers.show" : "layers.hide"))}"
        aria-label="${esc(t(e.drop ? "layers.show" : "layers.hide"))}: ${esc(name)}">${e.drop ? "○" : "●"}</button>
      <button class="lname"><span class="lic">${LAYER_ICON[e.kind] || "·"}</span>${esc(name)}</button>
      ${behind ? `<span class="lbadge" title="${esc(t("layers.behind_title"))}">${esc(t("layers.behind"))}</span>` : ""}`;
    li.onmouseenter = () => highlight(e);
    li.onmouseleave = () => highlight(null);
    li.querySelector(".eye").onclick = () => {
      snapshot();
      state.overrides.elements[e.id] = e.drop ? "keep" : "remove";
      refreshAll(); undoToast(t(e.drop ? "toast.changed" : "toast.removed"));
    };
    li.querySelector(".lname").onclick = (ev) => {
      ev.stopPropagation();
      const r = ev.currentTarget.getBoundingClientRect();
      setTimeout(() => (e.kind === "text" ? openTextMenu(e, r.left, r.bottom) : openMenu(e, r.left, r.bottom)), 0);
    };
    ol.appendChild(li);
  }
}
function highlight(e) {
  $("#overlay .lyrhl")?.remove();
  if (!e) return;
  const d = document.createElement("div");
  d.className = "lyrhl"; place(d, e.view);
  $("#overlay").appendChild(d);
}

// ------------------------------------------------------------------ export
async function doExport() {
  const b = $("#export");
  b.disabled = true; b.textContent = t("export.busy");
  const saved = savedDots(), key = creditKey(), done = credits()[key] || 0;
  const gain = Math.max(0, saved - done), before = worldTotal(); // only what this file had not earned yet
  const show = gain >= 1 ? playWorld(before, before + gain) : null;
  let ok = false;
  try {
    const name = `${docStem()}_${t("file.print_suffix")}.pdf`; // the client names the file: suffix depends on the language
    if (desk()) { // desktop: a save dialog; the window's WebKit would show the PDF full-screen instead of saving it
      const r = await desk().save(name, state.doc.id, job({ ops: state.ops }));
      if (!r) return; // cancelled: nothing saved, no dots counted
      if (r.error) throw new Error(t(r.error));
    } else {
      const blob = await (await post(`/api/doc/${state.doc.id}/export`, job({ ops: state.ops }))).blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob); a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    }
    toast(t("export.done", { name }));
    ok = true;
    if (saved > done) setCredit(key, saved);
  } catch (e) { toast(e.message, true); }
  finally {
    b.disabled = false; b.textContent = t("export");
    if (show) await show.finish(ok, gain, saved);
  }
}

// ------------------------------------------------------------------ export reward: the pointillist globe
// Every saved dot lights one dot of a globe drawn from dots; the total grows export by export (stored
// locally, never sent anywhere). The animation runs from the old total to the new one, not from zero:
// the reward must be true. Land/sea: Natural Earth 1:110m land, rasterised to 120 x 60 cells of 3°.
const LAND = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAf4P+AAAAAAAAAAAAAAAD+P//ADQAAAYAAAAAAAZL8f/+AAAACADgAAAAAAYvsB/+AAAAgH/9BAAA8ADy/g/4AAMADf///+AeAAAAFHAf/+AMAgAAAAAA////7wcBgDv///////+B///+DAMAAPf//////9cAIP/+DoAACLP/////+BAAAD//j8AACCf/////4DAAAB//7+AAF////////CAAAAf//wAAB////////AAAAAf//wAAB/9e////9AAAAAf//gAAF34d////5AAAAAf/+AAAHBz+///9gAAAAAf/+AAAHCX+///+iAAAAAP/8AAAD4A////8MAAAAAH/4AAAH+Y////+QAAAAAB8IAAAP/+9///+AAAAAAA8AAAAf//+P//8AAAAAAAYEAAAf//fx/fwAAAAAAAcggAAf//Pg8egAAAAAAAHgAAA///vA4fCAAAAAAAAwAAA///8AYHAAAAAAAAAR0AAf//+AYBAAAAAAAAAD8AAP//+AAABAAAAAAAAD/gAEP/8AAIMAAAAAAAAD/gAAH/4AAG4AAAAAAAAH/4AAH/wAACaIAAAAAAAH/+AAD/gAACAHAAAAAAAH//AAD/gAAAwDgAAAAAAD//AAD/gAAAAAAAAAAAAB/+AAD/yAAAAZAA//////AB//8AZ///+Cf/AAAAAAf+AAD/EAAAD/gAAAAAAAf8AAB/MAAAP/wAAAAAAA/wAAB+AAAAP/4AAAAAAA/wAAB+AAAAP/4AAAAAAA/gAAA8AAAAH/4AAAAAAA/AAAAgAAAAEDwAAAAAAB+AAAAAAAAAABwCAAAAAB4AAAAAAAAAAAACAAAAAAwAAAAAAAAAAAAEAAAAABwAAAAAAAAAAAAIAAAAABgAAAAAAAAAAAAAAAAAABgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAQAAAAADwH///gAAAAAAA4AAALv/+/////AAAAQL08AAf/////////wAB////gAH//////////gAj///8AcP//////////AAH////8////////////gACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const WORLD_GOAL = 1e9; // dots that light the whole globe; beyond it the globe stays full and the total keeps counting
const WORLD_KEY = "savedDots";
const worldTotal = () => { try { return Number(localStorage.getItem(WORLD_KEY)) || 0; } catch (_) { return 0; } };
// The globe must stay true: exporting the same file again does not light its dots twice. Per file (name +
// page count) the largest saving already counted is kept; a later export adds only what goes beyond it.
const CREDIT_KEY = "creditedDots", MAX_CREDITS = 300;
const creditKey = () => `${state.doc.name}|${state.doc.n_pages}`;
function credits() { try { return JSON.parse(localStorage.getItem(CREDIT_KEY)) || {}; } catch (_) { return {}; } }
function setCredit(key, v) {
  const c = credits();
  delete c[key]; c[key] = v; // newest last
  const keys = Object.keys(c);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_CREDITS))) delete c[k];
  setPref(CREDIT_KEY, JSON.stringify(c));
}
let globe = null;
function globeDots() {
  if (globe) return globe;
  const bits = Uint8Array.from(atob(LAND), (c) => c.charCodeAt(0));
  const land = (lat, lon) => {
    const j = Math.min(59, Math.floor((90 - lat) / 3)), i = Math.min(119, Math.floor((((lon + 180) % 360) + 360) % 360 / 3));
    const k = j * 120 + i;
    return (bits[k >> 3] >> (7 - (k & 7))) & 1;
  };
  const R = 260, C = 280, step = 8.5, lat0 = (25 * Math.PI) / 180, lon0 = 15, deg = 180 / Math.PI;
  const pts = [];
  for (let dy = -R; dy <= R; dy += step) {
    for (let dx = -R; dx <= R; dx += step) {
      const x = dx / R, y = -dy / R, rho = Math.hypot(x, y);
      if (rho > 1) continue;
      const c = Math.asin(rho), sc = Math.sin(c), cc = Math.cos(c); // inverse orthographic projection
      const lat = rho ? Math.asin(cc * Math.sin(lat0) + (y * sc * Math.cos(lat0)) / rho) * deg : lat0 * deg;
      const lon = lon0 + Math.atan2(x * sc, rho * Math.cos(lat0) * cc - y * Math.sin(lat0) * sc) * deg;
      const h = Math.sin(dx * 12.9898 + dy * 78.233) * 43758.5453; // stable order: the same dots stay lit across sessions
      pts.push({ x: C + dx, y: C + dy, r: 1.2 + 2.6 * cc, land: land(lat, lon), o: h - Math.floor(h) });
    }
  }
  return (globe = pts.sort((a, b) => a.o - b.o));
}
function drawGlobe(ctx, lit, zoom) {
  const pts = globeDots(), k = Math.round(pts.length * Math.min(1, lit / WORLD_GOAL));
  const off = getComputedStyle(document.documentElement).getPropertyValue("--line").trim() || "#ccc";
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, 560, 560);
  ctx.setTransform(zoom.s, 0, 0, zoom.s, 280 - zoom.x * zoom.s, 280 - zoom.y * zoom.s);
  pts.forEach((p, i) => {
    ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, 7);
    ctx.fillStyle = i < k ? (p.land ? "#639922" : "#378ADD") : off;
    ctx.fill();
  });
}
function playWorld(from, to) {
  const box = $("#world"), ctx = $("#worldCanvas").getContext("2d"), pts = globeDots();
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const k0 = Math.round(pts.length * Math.min(1, from / WORLD_GOAL)), k1 = Math.round(pts.length * Math.min(1, to / WORLD_GOAL));
  // few new dots: fly in to where they light up, so a small saving still shows
  const fresh = pts.slice(k0, k1);
  const zoomTo = fresh.length && fresh.length < pts.length * 0.04
    ? { s: Math.min(3, Math.sqrt((pts.length * 0.04) / fresh.length)), x: fresh.reduce((a, p) => a + p.x, 0) / fresh.length, y: fresh.reduce((a, p) => a + p.y, 0) / fresh.length }
    : { s: 1, x: 280, y: 280 };
  const ease = (u) => u * u * (3 - 2 * u);
  const zoomAt = (u) => { const z = u < 0.25 ? ease(u / 0.25) : u > 0.75 ? ease((1 - u) / 0.25) : 1;
    return { s: 1 + (zoomTo.s - 1) * z, x: 280 + (zoomTo.x - 280) * z, y: 280 + (zoomTo.y - 280) * z }; };
  $("#worldHead").textContent = t("world.preparing");
  for (const id of ["#worldDots", "#worldLit", "#worldTotal"]) $(id).textContent = "";
  $("#worldClose").hidden = true;
  box.hidden = false;
  const MS = still ? 0 : 2600;
  const ran = new Promise((done) => {
    const t0 = performance.now();
    const frame = (now) => {
      const u = MS ? Math.min(1, (now - t0) / MS) : 1;
      drawGlobe(ctx, from + (to - from) * ease(Math.min(1, u / 0.85)), zoomAt(u));
      if (u < 1) requestAnimationFrame(frame); else done();
    };
    requestAnimationFrame(frame);
  });
  const close = () => { box.hidden = true; document.removeEventListener("keydown", esc_); $("#export").focus(); };
  const esc_ = (e) => { if (e.key === "Escape") close(); };
  return {
    async finish(ok, gain, saved) {
      if (!ok) { box.hidden = true; return; }
      await ran;
      setPref(WORLD_KEY, String(to));
      $("#worldHead").textContent = t("world.saved", { pct: pct(Math.max(0, state.summary.ink.saving)) });
      $("#worldDots").textContent = t("world.dots", { n: bigNum(saved) });
      $("#worldLit").textContent = t("world.lit", { n: bigNum(gain) });
      $("#worldTotal").textContent = t("world.total", { n: bigNum(to) });
      $("#worldClose").hidden = false; $("#worldClose").focus();
      $("#worldClose").onclick = close;
      box.onclick = (e) => { if (e.target === box) close(); };
      document.addEventListener("keydown", esc_);
    },
  };
}

// ------------------------------------------------------------------ profiles
let profiles = [];
async function loadProfiles(select) {
  profiles = await (await api("/api/profiles")).json();
  const sel = $("#profiles");
  const prev = sel.value;
  sel.innerHTML = profiles.map((p, i) => `<option value="${i}">${esc(profileLabel(p))}</option>`).join("");
  if (select) { const i = profiles.findIndex((p) => p.name === select && !p.builtin); if (i >= 0) sel.value = i; }
  else if (prev && profiles[Number(prev)]) sel.value = prev;
}
// Built-in profiles come with their file name (id); the display name is translated. User profiles keep their name.
const profileLabel = (p) => (p.builtin
  ? `${has(`profile.${p.name}`) ? t(`profile.${p.name}`) : p.name} ${t("profile.builtin_suffix")}` : p.name);
function bindProfiles() {
  $("#profApply").onclick = () => {
    const p = profiles[Number($("#profiles").value)];
    if (!p) return;
    snapshot(); state.settings = { ...p.settings }; syncControls(); refreshAll();
    toast(t("profile.applied", { name: profileLabel(p) }));
  };
  $("#profSave").onclick = async () => {
    const name = prompt(t("profile.prompt"));
    if (!name) return;
    try { const r = await (await api(`/api/profiles/${encodeURIComponent(name)}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(state.settings) })).json();
      await loadProfiles(r.name); toast(t("profile.saved", { name: r.name })); } catch (e) { toast(e.message, true); }
  };
  $("#profDelete").onclick = async () => {
    const p = profiles[Number($("#profiles").value)];
    if (!p) return;
    if (p.builtin) return toast(t("profile.cannot_delete_builtin"), true);
    if (!confirm(t("profile.confirm_delete", { name: p.name }))) return;
    try { await api(`/api/profiles/${encodeURIComponent(p.name)}`, { method: "DELETE" }); await loadProfiles(); toast(t("profile.deleted")); }
    catch (e) { toast(e.message, true); }
  };
}

// ------------------------------------------------------------------ startup
// day/night: html[data-theme] is set only by a pick (saved in localStorage, applied in index.html <head>)
const darkMq = matchMedia("(prefers-color-scheme: dark)");
const isDark = () => (document.documentElement.dataset.theme || (darkMq.matches ? "dark" : "light")) === "dark";
const syncTheme = () => $("#theme").setAttribute("aria-pressed", String(isDark()));
function toggleTheme() {
  const next = isDark() ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  setPref("theme", next);
  syncTheme();
}
async function init() {
  await syncPrefs();
  await loadLang(pickLang());
  applyDom();
  state.tiers = await (await api("/api/tiers")).json();
  state.settings = { ...state.tiers[1].settings, paper: defaultPaper() };
  // which code is running (compare with `git log -1`): hover the name, "v0.5.0 · 5a487a5 · date"
  api("/api/version").then((r) => r.json()).then((v) => {
    $("#brand").title = `v${v.version} · ${v.build}`;
    if (v.max_mb) state.maxMb = v.max_mb;
  }).catch(() => {});
  fetch("/static/logo.svg").then((r) => r.text()).then((svg) => { $("#logo").innerHTML = svg; }).catch(() => {});
  buildTiers(); bindControls(); bindProfiles(); syncControls(); setTool("graphics");
  loadProfiles().catch(() => {});
  syncTheme(); $("#theme").onclick = toggleTheme; darkMq.addEventListener("change", syncTheme);
  $$("#lang button").forEach((b) => (b.onclick = () => setLang(b.dataset.lang).catch((err) => toast(err.message, true))));

  $("#file").onchange = (e) => { openFile(e.target.files[0]); e.target.value = ""; };
  // desktop: the native dialog returns a path (needed for the recent list); the <input> would not
  $$('label[for="file"]').forEach((l) => l.addEventListener("click", (e) => { if (desk()) { e.preventDefault(); choosePdf(); } }));
  // a <label> is not keyboard-reachable on its own; tabindex + role in index.html, Enter/Space here
  $$('label[for="file"]').forEach((l) => l.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); l.click(); }
  }));
  $("#recentClear").onclick = async () => { await desk()?.clear_recent(); renderRecent(); };
  window.addEventListener("pywebviewready", renderRecent);
  if (desk()) renderRecent(); // the bridge may have been ready before this listener existed
  bindGutters();
  bindIntro();
  $("#export").onclick = doExport;
  $("#undo").onclick = undo; $("#redo").onclick = redo;
  $("#prev").onclick = () => goTo(state.pos - 1);
  $("#next").onclick = () => goTo(state.pos + 1);
  $("#resetPages").onclick = () => { if (!state.doc) return; snapshot(); state.ops = state.doc.pages.map((_, i) => ({ src: i, rotate: 0 })); state.pos = 0; renderThumbs(); refreshPage(); refreshSummary(); refreshWords(); };
  $$("#tool button").forEach((b) => (b.onclick = () => setTool(b.dataset.t)));
  bindOverlay();
  $$("#cropShape button").forEach((b) => (b.onclick = () => { state.crop.shape = b.dataset.v; syncCropBar(); }));
  $$("#cropMode button").forEach((b) => (b.onclick = () => { state.crop.mode = b.dataset.v; syncCropBar(); }));
  $("#cropAll").onchange = (e) => { state.crop.all = e.target.checked; };
  $("#cropAuto").onclick = () => addCrop("auto", []);
  $("#cropClear").onclick = clearCrops;
  $("#cropDone").onclick = () => setTool("graphics");
  $("#tabPages").onclick = () => showTab("pages");
  $("#tabWords").onclick = () => showTab("words");
  $("#tabLayers").onclick = () => showTab("layers");
  $("#wordSort").onclick = () => { words.sort = (words.sort + 1) % SORTS.length; renderWords(); };
  $("#wordCsv").onclick = exportCsv;
  $("#wordSearch").oninput = debounce(renderWords, 120);
  $("#wStop").onchange = renderWords; $("#wNum").onchange = renderWords; $("#wRemoved").onchange = refreshWords;
  document.addEventListener("keydown", (e) => {
    if (["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement?.tagName) || e.metaKey || e.ctrlKey) return;
    if (e.key === "t") setTool(state.tool === "text" ? "graphics" : "text");
    if (e.key === "k" || e.key === "c") setTool(state.tool === "crop" ? "graphics" : "crop"); // k: "Kırp" (TR), c: crop
  });
  $("#showOverlay").onchange = (e) => $("#overlay").classList.toggle("hidden", !e.target.checked);
  $$("#viewmode button").forEach((b) => (b.onclick = () => {
    state.view = b.dataset.v; $("#views").dataset.mode = state.view;
    $$("#viewmode button").forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-checked", x === b); });
    refreshPage();
  }));

  // Right rail as a drawer under 1100 px (CSS decides; JS only opens/closes and moves focus).
  const rail = $("#rail"), railBtn = $("#railToggle"), narrow = matchMedia("(max-width: 1100px)");
  const railOpen = () => rail.classList.contains("open");
  const setRail = (open, restoreFocus = true) => {
    rail.classList.toggle("open", open);
    $("#railScrim").classList.toggle("on", open);
    railBtn.setAttribute("aria-expanded", open);
    if (open) setTimeout(() => rail.querySelector('[role="tab"][aria-selected="true"]')?.focus(), 50); // after visibility flips
    else if (restoreFocus && rail.contains(document.activeElement)) railBtn.focus();
  };
  railBtn.onclick = (e) => { e.stopPropagation(); setRail(!railOpen()); };
  $("#railClose").onclick = () => setRail(false);
  $("#railScrim").onclick = () => setRail(false);
  narrow.addEventListener("change", () => { if (!narrow.matches && railOpen()) setRail(false, false); });

  document.addEventListener("click", (e) => {
    if ($("#menu").contains(e.target)) return;
    closeMenu();
    if (railOpen() && !rail.contains(e.target)) setRail(false, false); // the scrim covers the page; this catches the header
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      // a menu opened from the drawer closes first, the drawer on the next Escape
      if (!$("#menu").hidden) closeMenu(); else if (railOpen()) setRail(false);
    }
    if (["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement?.tagName)) return; // let fields undo their own typing
    const k = e.key.toLowerCase();
    if ((e.metaKey || e.ctrlKey) && (k === "y" || (k === "z" && e.shiftKey))) { e.preventDefault(); redo(); return; }
    if ((e.metaKey || e.ctrlKey) && k === "z") { e.preventDefault(); undo(); return; }
    if (e.key === "ArrowRight" || e.key === "PageDown") goTo(state.pos + 1);
    if (e.key === "ArrowLeft" || e.key === "PageUp") goTo(state.pos - 1);
  });
  window.addEventListener("resize", debounce(refreshPage, 300));

  // Drag feedback: a veil over the whole window says "drop to open" (or "only PDF") before the user lets go.
  // dragenter/dragleave fire for every child element, so a counter tells when the pointer really left.
  const empty = $("#empty"), veil = $("#dropveil");
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  const setVeil = (on, e) => {
    veil.hidden = !on; empty.classList.toggle("drag", on);
    if (!on) return;
    const it = e.dataTransfer.items?.[0];
    const bad = it && it.type && it.type !== "application/pdf"; // type can be empty while dragging; then assume OK
    veil.classList.toggle("bad", !!bad);
    $("#dropMsg").textContent = t(bad ? "drop.only_pdf" : !state.doc ? "drop.here" : desk() ? "drop.new_window" : "drop.replace");
  };
  // Desktop: pywebview passes the dropped file's path to Python, which hands it back here. If no path
  // arrives (e.g. a file dragged from a browser), fall back to uploading the file itself.
  let pendingDrop = null;
  window.__dropPath = (path) => { pendingDrop = null; openPath(path); };
  // files the system handed over (Finder "Open With", Dock, command line) before this page was ready
  const flush = () => { for (const p of window.__pendingPaths || []) window.__dropPath(p); window.__pendingPaths = []; };
  if (desk()) flush(); else window.addEventListener("pywebviewready", flush, { once: true });
  window.addEventListener("dragenter", (e) => { if (!hasFiles(e)) return; e.preventDefault(); if (depth++ === 0) setVeil(true, e); });
  window.addEventListener("dragover", (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = veil.classList.contains("bad") ? "none" : "copy"; });
  window.addEventListener("dragleave", (e) => { if (!hasFiles(e)) return; if (--depth <= 0) { depth = 0; setVeil(false); } });
  window.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); depth = 0; setVeil(false);
    const file = e.dataTransfer.files[0];
    if (!desk() || !file || !isPdf(file)) return openFile(file);
    pendingDrop = file;
    setTimeout(() => { if (pendingDrop === file) { pendingDrop = null; openFile(file); } }, 800);
  });

  // A second window opens with ?doc=<id>: the server already holds that document.
  const docId = new URLSearchParams(location.search).get("doc");
  if (docId) {
    showLoader("render");
    try { await loadDoc(await (await api(`/api/doc/${encodeURIComponent(docId)}`)).json()); }
    catch (e) { toast(e.message, true); }
    finally { hideLoader(); }
  }
}
init().catch((e) => toast(e.message, true));
