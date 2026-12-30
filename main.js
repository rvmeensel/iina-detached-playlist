//
// Detached Playlist plugin for IINA (entry script)
//
// A separate, floating playlist window detached from the video window, aiming to
// match what IINA's embedded sidebar shows: a Playlist tab AND a Chapters tab,
// with a duration on every row.
//
// Data sources (plugin-only, verified against IINA source):
//   * item list      -> iina.mpv.getNative("playlist")   (works while idle)
//   * mutations      -> iina.playlist.play/remove/move/add/playNext/playPrevious
//   * shuffle / loop -> iina.mpv.command("playlist-shuffle") / set("loop-playlist")
//   * chapters       -> iina.core.getChapters() + playChapter (mpv "chapter" fallback)
//   * current time   -> iina.core.status.duration/position (live)
//   * DURATIONS      -> 3-tier: playback history -> persistent probe cache ->
//                       background probe with /usr/bin/mdls (Spotlight metadata,
//                       built into macOS). IINA's own duration cache is private,
//                       so this is how we get a duration for files never played.

/* global iina */
const { core, menu, event, playlist, mpv, standaloneWindow, preferences, utils } = iina;

let windowCreated = false;
let autoOpen = false;
let historyMap = {};
let lastWindowTitle = null;
let isShuffled = false;
let lastPlaylistCount = null;

const URL_RE = /^[a-zA-Z][a-zA-Z0-9+\-.]*:\/\//;

// ---------------------------------------------------------------------------
// Duration probe cache (persisted across launches)
// ---------------------------------------------------------------------------

let durCache = {};
let probeQueue = [];
let probing = {}; // paths currently in flight (not yet in durCache, not in the queue)
let probeActive = 0;
const PROBE_MAX = 3;

// The cache is keyed by a hash of the path, never the path itself, so the
// preferences file does not end up holding a readable list of what you played.
// FNV-1a with two seeds, combined into 64 bits.
function hashPath(p) {
  let h1 = 0x811c9dc5, h2 = 0xc2b2ae35;
  for (let i = 0; i < p.length; i++) {
    const c = p.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
  }
  return ("0000000" + h1.toString(16)).slice(-8) + ("0000000" + h2.toString(16)).slice(-8);
}

function loadDurCache() {
  try {
    const raw = preferences.get("durationCache");
    if (typeof raw !== "string" || !raw) return;
    const obj = JSON.parse(raw) || {};
    // Builds before 1.0 stored absolute paths as keys. Drop those so an old
    // cache stops keeping a readable record around.
    let clean = {}, migrated = false;
    for (const k in obj) {
      if (k.indexOf("/") >= 0) { migrated = true; continue; }
      clean[k] = obj[k];
    }
    durCache = clean;
    if (migrated) saveDurCache();
  } catch (e) { durCache = {}; }
}
function saveDurCache() {
  try {
    preferences.set("durationCache", JSON.stringify(durCache));
    preferences.sync();
  } catch (e) {}
}

// ffprobe is only used as a fallback (Spotlight does not index .mkv duration).
// exec() needs an ABSOLUTE path for binaries outside IINA's bundle.
const FFPROBE_PATHS = ["/opt/homebrew/bin/ffprobe", "/usr/local/bin/ffprobe"];

function parseSeconds(r) {
  if (!r || typeof r.stdout !== "string") return 0;
  const f = parseFloat(String(r.stdout).trim()); // "(null)" -> NaN
  return isFinite(f) && f > 0 ? f : 0;
}

function probeNext() {
  if (probeActive >= PROBE_MAX || !probeQueue.length) return;
  const path = probeQueue.shift();
  probeActive++;
  probing[path] = true;

  const done = (secs) => {
    probeActive--;
    delete probing[path];
    durCache[hashPath(path)] = secs > 0 ? secs : 0; // remember failures too (0) so we dont re-probe
    if (probeQueue.length) probeNext();
    if (probeActive === 0 && probeQueue.length === 0) { saveDurCache(); render(); }
  };

  const run = (bin, args, onResult) => {
    let p = null;
    try { p = utils.exec(bin, args); } catch (e) { return onResult(0); }
    if (p && typeof p.then === "function") p.then((r) => onResult(parseSeconds(r)), () => onResult(0));
    else onResult(0);
  };

  // Fallback chain: try each ffprobe location until one yields a duration.
  const tryFfprobe = (i) => {
    if (i >= FFPROBE_PATHS.length) return done(0);
    run(FFPROBE_PATHS[i],
      ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path],
      (v) => (v > 0 ? done(v) : tryFfprobe(i + 1)));
  };

  // mdls ships with macOS; -raw prints just the value (or "(null)").
  run("/usr/bin/mdls", ["-name", "kMDItemDurationSeconds", "-raw", path],
    (v) => (v > 0 ? done(v) : tryFfprobe(0)));
}

function queueProbes(items) {
  let queued = false;
  items.forEach((it) => {
    if (it.isNetwork || it.duration > 0) return;
    const path = it.filename;
    if (!path) return;
    if (Object.prototype.hasOwnProperty.call(durCache, hashPath(path))) return;
    if (probing[path]) return; // already being probed right now
    if (probeQueue.indexOf(path) >= 0) return;
    probeQueue.push(path);
    queued = true;
  });
  if (queued) for (let i = 0; i < PROBE_MAX; i++) probeNext();
}

// ---------------------------------------------------------------------------
// Playback history (duration/progress for previously-played files)
// ---------------------------------------------------------------------------

function urlToKey(u) {
  if (!u) return "";
  if (u.indexOf("file://") === 0) {
    let p = u.slice(7);
    try { p = decodeURIComponent(p); } catch (e) {}
    return p;
  }
  return u;
}

function refreshHistory() {
  historyMap = {};
  let hist = null;
  try { hist = core.getHistory(); } catch (e) { hist = null; }
  if (!Array.isArray(hist)) return;
  hist.forEach((h) => {
    const dur = Number(h.duration) || 0;
    const prog = h.progress === null || h.progress === undefined ? null : Number(h.progress);
    const entry = { duration: dur, progress: prog };
    const key = urlToKey(h.url);
    if (key) historyMap[key] = entry;
    if (h.url) historyMap[h.url] = entry;
  });
}

function lookupHistory(filename) {
  if (!filename) return null;
  return historyMap[filename] || historyMap[urlToKey(filename)] || null;
}

// ---------------------------------------------------------------------------
// Reading state
// ---------------------------------------------------------------------------

function baseName(path) {
  if (!path) return "";
  let p = String(path).split(/[?#]/)[0];
  const parts = p.split("/");
  let last = parts[parts.length - 1] || p;
  try { last = decodeURIComponent(last); } catch (e) {}
  return last;
}
function stripExt(s) { return String(s).replace(/\.[^.\/\\ ]{1,8}$/, ""); }
function nameOf(item) {
  let b;
  if (item.title && String(item.title).trim()) b = item.title;
  else if (item.isNetwork) b = item.filename;
  else b = baseName(item.filename);
  return stripExt(b) || item.filename || "Untitled";
}

function readItems() {
  let raw = null;
  try { raw = mpv.getNative("playlist"); } catch (e) { raw = null; }

  let base;
  if (Array.isArray(raw) && raw.length > 0) {
    base = raw.map((e, i) => ({
      index: i, filename: e.filename || "", title: e.title || "",
      isCurrent: !!e.current, isPlaying: !!e.playing,
    }));
  } else {
    let list = [];
    try { list = playlist.list() || []; } catch (e) { list = []; }
    base = list.map((e, i) => ({
      index: i, filename: e.filename || "", title: e.title && e.title !== null ? e.title : "",
      isCurrent: !!e.isCurrent, isPlaying: !!e.isPlaying,
    }));
  }

  return base.map((it) => {
    const h = lookupHistory(it.filename);
    const cached = durCache[hashPath(it.filename)];
    let duration = 0;
    if (h && h.duration > 0) duration = h.duration;
    else if (cached > 0) duration = cached;
    return {
      index: it.index, filename: it.filename, title: it.title,
      isCurrent: it.isCurrent, isPlaying: it.isPlaying,
      isNetwork: URL_RE.test(it.filename),
      duration,
      progress: h && h.progress !== null ? h.progress : null,
    };
  });
}

// ---------------------------------------------------------------------------
// Chapters (mirrors IINA's embedded Chapters tab: title + "start -> end")
// ---------------------------------------------------------------------------

function readChapters() {
  let chs = [];
  try { chs = core.getChapters() || []; } catch (e) { chs = []; }
  if (!Array.isArray(chs)) chs = [];

  let total = 0;
  try { total = Number(core.status.duration) || 0; } catch (e) {}

  let curCh = -1;
  try {
    const c = Number(mpv.getNumber("chapter"));
    if (isFinite(c)) curCh = c;
  } catch (e) {}

  return chs.map((c, i) => ({
    index: i,
    title: c.title && String(c.title).trim() ? String(c.title) : "Chapter " + i,
    start: Number(c.start) || 0,
    end: i + 1 < chs.length ? Number(chs[i + 1].start) || 0 : total,
    isCurrent: i === curCh,
  }));
}

function playChapterAt(i) {
  try {
    if (typeof core.playChapter === "function") { core.playChapter(i); return; }
    if (typeof core.playChapterWithIndex === "function") { core.playChapterWithIndex(i); return; }
  } catch (e) {}
  try { mpv.set("chapter", i); } catch (e) {}
}

// ---------------------------------------------------------------------------

function isPaused() {
  try { return !!core.status.paused; } catch (e) { return false; }
}
function loopOn() {
  try {
    const v = mpv.getString("loop-playlist");
    return !!v && v !== "no" && v !== "0";
  } catch (e) { return false; }
}
function currentIndexOf(items) {
  for (let i = 0; i < items.length; i++) if (items[i].isCurrent) return items[i].index;
  return -1;
}
function currentPlayback(items) {
  const ci = currentIndexOf(items);
  if (ci < 0) return null;
  let duration = 0, position = 0;
  try { duration = Number(core.status.duration) || 0; } catch (e) {}
  try { position = Number(core.status.position) || 0; } catch (e) {}
  return { index: ci, duration, position };
}

function updateWindowTitle(items) {
  const ci = currentIndexOf(items);
  const title = ci >= 0 ? nameOf(items[ci]) : "Playlist";
  if (title !== lastWindowTitle) {
    lastWindowTitle = title;
    try { standaloneWindow.setProperty({ title }); } catch (e) {}
  }
}

function getPlaylistCount() {
  try {
    const c = mpv.getNumber("playlist-count");
    if (typeof c === "number" && isFinite(c)) return c;
  } catch (e) {}
  return readItems().length;
}

function syncShuffleState() {
  const count = getPlaylistCount();
  if (isShuffled && (count < 2 || (lastPlaylistCount !== null && count !== lastPlaylistCount))) {
    isShuffled = false;
  }
  lastPlaylistCount = count;
  try {
    standaloneWindow.postMessage("shuffleState", { isShuffled });
  } catch (e) {}
}

function render() {
  if (!windowCreated) return;
  const items = readItems();
  updateWindowTitle(items);
  queueProbes(items); // fill in missing durations in the background
  standaloneWindow.postMessage("playlist:update", {
    items,
    chapters: readChapters(),
    paused: isPaused(),
    loop: loopOn(),
    current: currentPlayback(items),
  });
  syncShuffleState();
}

function pushProgress() {
  if (!windowCreated) return;
  const items = readItems();
  const cur = currentPlayback(items);
  if (!cur) return;
  standaloneWindow.postMessage("progress", {
    index: cur.index, duration: cur.duration, position: cur.position, paused: isPaused(),
  });
}

// ---------------------------------------------------------------------------
// Window lifecycle
// ---------------------------------------------------------------------------

function setupWindow() {
  standaloneWindow.loadFile("ui/playlist.html");
  windowCreated = true;

  standaloneWindow.onMessage("ui:ready", () => render());
  standaloneWindow.onMessage("play", (d) => { if (d && typeof d.index === "number") playlist.play(d.index); });
  standaloneWindow.onMessage("remove", (d) => {
      if (d && typeof d.index === "number") {
        isShuffled = false;
        playlist.remove(d.index);
      }
    });
    standaloneWindow.onMessage("move", (d) => {
      if (d && typeof d.from === "number" && typeof d.to === "number" && d.from !== d.to) {
        isShuffled = false;
        playlist.move(d.from, d.to);
        render();
      }
    });
  standaloneWindow.onMessage("next", () => playlist.playNext());
  standaloneWindow.onMessage("prev", () => playlist.playPrevious());
  standaloneWindow.onMessage("toggle-pause", () => (isPaused() ? core.resume() : core.pause()));
  standaloneWindow.onMessage("refresh", () => { refreshHistory(); render(); });
  standaloneWindow.onMessage("play-chapter", (d) => { if (d && typeof d.index === "number") playChapterAt(d.index); });
  standaloneWindow.onMessage("shuffle", () => {
      const count = getPlaylistCount();
      if (count < 2) {
        isShuffled = false;
        render();
        return;
      }
      try {
        if (isShuffled) {
          mpv.command("playlist-unshuffle", []);
          isShuffled = false;
        } else {
          mpv.command("playlist-shuffle", []);
          isShuffled = true;
        }
      } catch (e) {}
      render();
    });
  standaloneWindow.onMessage("toggle-loop", () => {
    const on = loopOn();
    try { mpv.set("loop-playlist", on ? "no" : "inf"); } catch (e) {}
    render();
  });
  standaloneWindow.onMessage("play-next", (d) => {
      if (!d || typeof d.index !== "number") return;
      const items = readItems();
      const ci = currentIndexOf(items);
      if (ci < 0 || d.index === ci) return;
      isShuffled = false;
      playlist.move(d.index, ci + 1);
      render();
    });
    standaloneWindow.onMessage("remove-others", () => {
      const items = readItems();
      const others = items.filter((it) => !it.isCurrent).map((it) => it.index);
      if (others.length) {
        isShuffled = false;
        playlist.remove(others);
      }
      render();
    });
    standaloneWindow.onMessage("add-files", () => {
      let p = null;
      try { p = utils.chooseFile("Add to Playlist", { chooseDir: false }); } catch (e) { return; }
      const add = (res) => {
        const ok = typeof res === "string" ? res.length > 0 : Array.isArray(res) && res.length > 0;
        if (ok) {
          isShuffled = false;
          playlist.add(res, -1);
          render();
        }
      };
      if (p && typeof p.then === "function") p.then(add);
      else if (p) add(p);
    });

  standaloneWindow.onMessage("reveal", (d) => {
    // "Reveal in Finder" is not exposed; open the ENCLOSING FOLDER instead
    // (utils.open on a file opens it in the default app, so we pass the dir).
    if (!d || typeof d.index !== "number") return;
    const it = readItems().filter((x) => x.index === d.index)[0];
    if (!it || it.isNetwork) return;
    const slash = it.filename.lastIndexOf("/");
    const dir = slash > 0 ? it.filename.slice(0, slash) : "/";
    try { utils.open(dir); } catch (e) {}
  });

  standaloneWindow.setProperty({ title: "Playlist", resizable: true });
  standaloneWindow.setFrame(380, 560, undefined, undefined);
}

function toggleWindow() {
  if (!windowCreated) { setupWindow(); standaloneWindow.open(); return; }
  if (standaloneWindow.isOpen()) standaloneWindow.close();
  else { standaloneWindow.open(); render(); }
}

function onFileLoaded() {
  refreshHistory();
  if (autoOpen && !windowCreated) { setupWindow(); standaloneWindow.open(); }
  render();
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

try { autoOpen = !!preferences.get("autoOpenDetachedPlaylist"); } catch (e) { autoOpen = false; }
loadDurCache();
refreshHistory();

menu.addItem(menu.item("Detached Playlist Window", toggleWindow, { keyBinding: "Alt+p" }));

event.on("iina.file-loaded", onFileLoaded);
event.on("mpv.playlist-pos.changed", render);
event.on("mpv.playlist-count.changed", render);
event.on("mpv.pause.changed", render);
event.on("mpv.chapter.changed", render);
event.on("mpv.seek", pushProgress);
