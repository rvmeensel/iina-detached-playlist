//
// Detached Playlist remix for IINA (sidebar entry script)
//
// Runs inside IINA's plugin sidebar (requires "sidebarTab" in Info.json),
// keeping Playlist + Chapters tabs, durations, search, URL-add, queue and
// tail-preserving shuffle.
//
// Data sources (plugin-only):
//   * item list      -> iina.mpv.getNative("playlist")   (works while idle)
//   * mutations      -> iina.playlist.play/remove/move/add/playNext/playPrevious
//   * shuffle / loop -> tail shuffle via playlist.move / mpv "loop-playlist"
//   * chapters       -> iina.core.getChapters() + playChapter (mpv "chapter" fallback)
//   * current time   -> iina.core.status.duration/position (live)
//   * DURATIONS      -> 3-tier: playback history -> persistent probe cache ->
//                       background probe with /usr/bin/mdls + ffprobe fallback.

/* global iina */
const { core, menu, event, playlist, mpv, sidebar, preferences, utils } = iina;

let sidebarLoaded = false;
let sidebarReady = false;
let autoOpen = false;
let historyMap = {};
let isShuffled = false;
let lastPlaylistCount = null;
let queueCount = 0;
let lastCurrentIdx = null;
let unshuffledTail = null;

const URL_RE = /^[a-zA-Z][a-zA-Z0-9+\-.]*:\/\//;

// ---------------------------------------------------------------------------
// Duration probe cache (persisted across launches)
// ---------------------------------------------------------------------------

let durCache = {};
let probeQueue = [];
let probing = {};
let probeActive = 0;
const PROBE_MAX = 3;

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

const FFPROBE_PATHS = ["/opt/homebrew/bin/ffprobe", "/usr/local/bin/ffprobe"];

function parseSeconds(r) {
  if (!r || typeof r.stdout !== "string") return 0;
  const f = parseFloat(String(r.stdout).trim());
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
    durCache[hashPath(path)] = secs > 0 ? secs : 0;
    if (probeQueue.length) probeNext();
    if (probeActive === 0 && probeQueue.length === 0) { saveDurCache(); render(); }
  };

  const run = (bin, args, onResult) => {
    let p = null;
    try { p = utils.exec(bin, args); } catch (e) { return onResult(0); }
    if (p && typeof p.then === "function") p.then((r) => onResult(parseSeconds(r)), () => onResult(0));
    else onResult(0);
  };

  const tryFfprobe = (i) => {
    if (i >= FFPROBE_PATHS.length) return done(0);
    run(FFPROBE_PATHS[i],
      ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path],
      (v) => (v > 0 ? done(v) : tryFfprobe(i + 1)));
  };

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
    if (probing[path]) return;
    if (probeQueue.indexOf(path) >= 0) return;
    probeQueue.push(path);
    queued = true;
  });
  if (queued) for (let i = 0; i < PROBE_MAX; i++) probeNext();
}

// ---------------------------------------------------------------------------
// Playback history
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
// Chapters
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
// Queue & shuffle helpers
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

function getPlaylistCount() {
  try {
    const c = mpv.getNumber("playlist-count");
    if (typeof c === "number" && isFinite(c)) return c;
  } catch (e) {}
  return readItems().length;
}

function resetShuffle() {
  isShuffled = false;
  unshuffledTail = null;
}

function applyTailOrder(startIdx, targetFilenames) {
  const current = readItems().map((it) => it.filename);
  for (let i = 0; i < targetFilenames.length; i++) {
    const targetIdx = startIdx + i;
    const foundIdx = current.indexOf(targetFilenames[i], targetIdx);
    if (foundIdx > targetIdx) {
      playlist.move(foundIdx, targetIdx);
      const [moved] = current.splice(foundIdx, 1);
      current.splice(targetIdx, 0, moved);
    }
  }
}

function syncShuffleState() {
  const count = getPlaylistCount();
  if (isShuffled && (count < 2 || (lastPlaylistCount !== null && count !== lastPlaylistCount))) {
    resetShuffle();
  }
  lastPlaylistCount = count;
  if (!sidebarReady) return;
  try {
    sidebar.postMessage("shuffleState", { isShuffled });
  } catch (e) {}
}

function syncQueueState(items) {
  const ci = currentIndexOf(items);
  const n = items.length;
  if (ci < 0 || n < 2) {
    queueCount = 0;
    lastCurrentIdx = ci >= 0 ? ci : null;
    return;
  }
  if (lastCurrentIdx !== null && ci !== lastCurrentIdx) {
    const step = ci - lastCurrentIdx;
    queueCount = (step > 0 && step <= queueCount) ? queueCount - step : 0;
  }
  lastCurrentIdx = ci;
  const maxQueue = Math.max(0, n - 1 - ci);
  if (queueCount > maxQueue) queueCount = maxQueue;
}

function enqueueItem(index, atFront) {
  const items = readItems();
  const n = items.length;
  const ci = currentIndexOf(items);
  if (ci < 0 || index < 0 || index >= n || index === ci) return;

  const oldStart = ci + 1;
  const oldEnd = Math.min(n - 1, ci + queueCount);
  const wasInQueue = queueCount > 0 && index >= oldStart && index <= oldEnd;

  const targetSlot = atFront
    ? ci + 1
    : Math.min(n, ci + 1 + queueCount);

  const needsMove = index !== targetSlot && index + 1 !== targetSlot;

  let newCi = ci;
  if (needsMove) {
    const finalTo = index < targetSlot ? targetSlot - 1 : targetSlot;
    if (index < ci) newCi--;
    if (finalTo <= newCi) newCi++;
  }

  lastCurrentIdx = newCi;
  if (!wasInQueue) queueCount++;
  queueCount = Math.min(queueCount, Math.max(0, n - 1 - newCi));

  if (needsMove) {
    resetShuffle();
    playlist.move(index, targetSlot);
  }
  render();
}

function updateQueueOnMove(from, to) {
  const items = readItems();
  const n = items.length;
  const ci = currentIndexOf(items);
  if (ci < 0 || from < 0 || from >= n || to < 0 || to > n || from === to || from + 1 === to) return;

  const finalTo = from < to ? to - 1 : to;
  if (from === ci) {
    queueCount = 0;
    lastCurrentIdx = finalTo;
    return;
  }

  let newCi = ci;
  if (from < ci) newCi--;
  if (finalTo <= newCi) newCi++;
  lastCurrentIdx = newCi;

  if (queueCount <= 0) return;

  const oldStart = ci + 1;
  const oldEnd = Math.min(n - 1, ci + queueCount);
  const wasIn = from >= oldStart && from <= oldEnd;

  if (wasIn) {
    const stillIn = finalTo >= newCi + 1 && finalTo <= newCi + queueCount;
    if (!stillIn) queueCount = Math.max(0, queueCount - 1);
  } else {
    const addedIn = finalTo >= newCi + 1 && finalTo <= newCi + queueCount;
    if (addedIn) queueCount++;
  }
}

function render() {
  if (!sidebarReady) return;
  const items = readItems();
  syncQueueState(items);
  queueProbes(items);
  try {
    sidebar.postMessage("playlist:update", {
      items,
      chapters: readChapters(),
      paused: isPaused(),
      loop: loopOn(),
      current: currentPlayback(items),
      queueCount,
    });
  } catch (e) {}
  syncShuffleState();
}

function pushProgress() {
  if (!sidebarReady) return;
  const items = readItems();
  const cur = currentPlayback(items);
  if (!cur) return;
  try {
    sidebar.postMessage("progress", {
      index: cur.index, duration: cur.duration, position: cur.position, paused: isPaused(),
    });
  } catch (e) {}
}
// ---------------------------------------------------------------------------
// Shortcuts
// ---------------------------------------------------------------------------

let pendingTab = null;
let currentTab = "playlist";

function isMySidebarOpen() {
  try {
    const active = core.window.sidebar;
    return typeof active === "string" && active.startsWith("plugin:");
  } catch (e) {
    return false;
  }
}

function hideSidebar() {
  try {
    if (typeof sidebar.hide === "function") {
      sidebar.hide();
    } else {
      core.window.sidebar = null;
    }
  } catch (e) {}
}

function openTab(tab) {
  if (isMySidebarOpen()) {
    hideSidebar();
    return;
  }

  currentTab = tab;
  showSidebar();

  if (sidebarReady) {
    try {
      sidebar.postMessage("switch-tab", { tab });
    } catch (e) {}
  } else {
    pendingTab = tab;
  }
}


function getShortcut(key, fallback) {
  try {
    const v = preferences.get(key);
    if (typeof v === "string") return v.trim();
  } catch (e) {}
  return fallback;
}

function registerMenu() {
  const plKey = getShortcut("shortcutOpenPlaylist", "Alt+p");
  const chKey = getShortcut("shortcutOpenChapters", "Alt+c");

  try {
    if (typeof menu.removeAllItems === "function") menu.removeAllItems();
  } catch (e) {}

  menu.addItem(
    menu.item(
      "Show Playlist Tab",
      () => openTab("playlist"),
      plKey ? { keyBinding: plKey } : {}
    )
  );
  menu.addItem(
    menu.item(
      "Show Chapters Tab",
      () => openTab("chapters"),
      chKey ? { keyBinding: chKey } : {}
    )
  );

    try {
      if (typeof menu.forceUpdate === "function") menu.forceUpdate();
    } catch (e) {}
}

// ---------------------------------------------------------------------------
// Sidebar lifecycle
// ---------------------------------------------------------------------------

function setupSidebar() {
  if (sidebarLoaded) return;
  sidebarLoaded = true;

  sidebar.loadFile("ui/playlist.html");

  sidebar.onMessage("ui:ready", () => {
    sidebarReady = true;
    render();
      if (pendingTab) {
        try {
          sidebar.postMessage("switch-tab", { tab: pendingTab });
        } catch (e) {}
        pendingTab = null;
      }
  });
  sidebar.onMessage("play", (d) => { if (d && typeof d.index === "number") playlist.play(d.index); });
  sidebar.onMessage("remove", (d) => {
    if (d && typeof d.index === "number") {
      resetShuffle();
      const items = readItems();
      const ci = currentIndexOf(items);
      if (queueCount > 0 && ci >= 0) {
        if (d.index < ci) lastCurrentIdx = ci - 1;
        else if (d.index === ci) {
          queueCount = Math.max(0, queueCount - 1);
          lastCurrentIdx = ci;
        } else if (d.index <= ci + queueCount) {
          queueCount = Math.max(0, queueCount - 1);
        }
      }
      playlist.remove(d.index);
    }
  });
  sidebar.onMessage("move", (d) => {
    if (d && typeof d.from === "number" && typeof d.to === "number" && d.from !== d.to) {
      if (d.from + 1 === d.to) return;
      resetShuffle();
      updateQueueOnMove(d.from, d.to);
      playlist.move(d.from, d.to);
      render();
    }
  });
  sidebar.onMessage("toggle-pause", () => (isPaused() ? core.resume() : core.pause()));
  sidebar.onMessage("refresh", () => { refreshHistory(); render(); });
  sidebar.onMessage("play-chapter", (d) => { if (d && typeof d.index === "number") playChapterAt(d.index); });
  sidebar.onMessage("shuffle", () => {
      const items = readItems();
      const n = items.length;
      if (n < 2) {
        resetShuffle();
        queueCount = 0;
        lastCurrentIdx = null;
        render();
        return;
      }

      const ci = currentIndexOf(items);
      const qCount = ci >= 0 ? Math.min(queueCount, Math.max(0, n - 1 - ci)) : 0;
      const queueFiles = qCount > 0
        ? items.slice(ci + 1, ci + 1 + qCount).map((it) => it.filename)
        : [];

      try {
        if (!isShuffled) {
          // 1 enkele native call in mpv i.p.v. N keer playlist.move()
          mpv.command("playlist-shuffle", []);

          // Alleen huidige video + wachtrij terug vooraan zetten (1 + qCount moves)
          const after = readItems();
          const files = after.map((it) => it.filename);
          const newCi = currentIndexOf(after);

          if (newCi > 0) {
            playlist.move(newCi, 0);
            const [cur] = files.splice(newCi, 1);
            files.splice(0, 0, cur);
          }

          let placed = 0;
          if (newCi >= 0) {
            for (const qFile of queueFiles) {
              const targetIdx = 1 + placed;
              const foundIdx = files.indexOf(qFile, targetIdx);
              if (foundIdx === -1) continue;
              if (foundIdx > targetIdx) {
                playlist.move(foundIdx, targetIdx);
                const [moved] = files.splice(foundIdx, 1);
                files.splice(targetIdx, 0, moved);
              }
              placed++;
            }
          }

          lastCurrentIdx = newCi >= 0 ? 0 : null;
          queueCount = placed;
          isShuffled = true;
        } else {
          // 1 enkele native call om de vorige shuffle terug te draaien
          mpv.command("playlist-unshuffle", []);

          // Eventuele wachtrij terug direct achter de huidige video zetten
          if (queueFiles.length > 0) {
            const after = readItems();
            const files = after.map((it) => it.filename);
            let newCi = currentIndexOf(after);

            if (newCi >= 0) {
              let placed = 0;
              for (const qFile of queueFiles) {
                const targetSlot = newCi + 1 + placed;
                let foundIdx = files.indexOf(qFile, targetSlot);
                if (foundIdx === -1) {
                  foundIdx = files.slice(0, newCi).indexOf(qFile);
                }
                if (foundIdx === -1) continue;

                if (foundIdx < newCi) {
                  playlist.move(foundIdx, targetSlot);
                  const [moved] = files.splice(foundIdx, 1);
                  files.splice(targetSlot - 1, 0, moved);
                  newCi--;
                } else if (foundIdx > targetSlot) {
                  playlist.move(foundIdx, targetSlot);
                  const [moved] = files.splice(foundIdx, 1);
                  files.splice(targetSlot, 0, moved);
                }
                placed++;
              }
              lastCurrentIdx = newCi;
              queueCount = placed;
            }
          }

          resetShuffle();
        }
      } catch (e) {}

      render();
    });
  sidebar.onMessage("toggle-loop", () => {
    const on = loopOn();
    try { mpv.set("loop-playlist", on ? "no" : "inf"); } catch (e) {}
    render();
  });
  sidebar.onMessage("play-next", (d) => {
    if (!d || typeof d.index !== "number") return;
    enqueueItem(d.index, true);
  });
  sidebar.onMessage("add-to-queue", (d) => {
    if (!d || typeof d.index !== "number") return;
    enqueueItem(d.index, false);
  });
  sidebar.onMessage("remove-others", () => {
    const items = readItems();
    const others = items.filter((it) => !it.isCurrent).map((it) => it.index);
    if (others.length) {
      resetShuffle();
      queueCount = 0;
      lastCurrentIdx = 0;
      playlist.remove(others);
    }
    render();
  });
  sidebar.onMessage("add-files", () => {
    let p = null;
    try { p = utils.chooseFile("Add to Playlist", { chooseDir: false }); } catch (e) { return; }
    const add = (res) => {
      const ok = typeof res === "string" ? res.length > 0 : Array.isArray(res) && res.length > 0;
      if (ok) {
        resetShuffle();
        playlist.add(res, -1);
        render();
      }
    };
    if (p && typeof p.then === "function") p.then(add);
    else if (p) add(p);
  });
  sidebar.onMessage("add-url", (d) => {
    const raw = d && typeof d.url === "string" ? d.url.trim() : "";
    if (!raw) return;

    resetShuffle();

    const beforeFiles = readItems().map((it) => it.filename);
    const beforeLen = beforeFiles.length;

    try {
      playlist.add(raw, -1);
    } catch (e) {
      try { mpv.command("loadfile", [raw, "append"]); } catch (e2) {}
    }

    let attempts = 0;
    const tryEnqueue = () => {
      attempts++;
      const items = readItems();
      const ci = currentIndexOf(items);

      let addedIdx = -1;
      for (let i = items.length - 1; i >= beforeLen; i--) {
        if (items[i].filename === raw) { addedIdx = i; break; }
      }
      if (addedIdx < 0 && items.length > beforeLen) {
        addedIdx = items.length - 1;
      }

      if (addedIdx < 0) {
        if (attempts < 10) setTimeout(tryEnqueue, 100);
        else render();
        return;
      }

      if (ci < 0 || addedIdx === ci) {
        render();
        return;
      }

      const targetSlot = Math.min(items.length, ci + 1 + queueCount);
      const finalTo = addedIdx < targetSlot ? targetSlot - 1 : targetSlot;

      if (addedIdx !== finalTo) {
        let newCi = ci;
        if (addedIdx < ci) newCi--;
        if (finalTo <= newCi) newCi++;

        lastCurrentIdx = newCi;
        queueCount = Math.min(queueCount + 1, Math.max(0, items.length - 1 - newCi));
        playlist.move(addedIdx, targetSlot);
      } else {
        queueCount = Math.min(queueCount + 1, Math.max(0, items.length - 1 - ci));
      }

      render();
    };

    setTimeout(tryEnqueue, 120);
  });
  sidebar.onMessage("reveal", (d) => {
    if (!d || typeof d.index !== "number") return;
    const it = readItems().filter((x) => x.index === d.index)[0];
    if (!it || it.isNetwork) return;
    const slash = it.filename.lastIndexOf("/");
    const dir = slash > 0 ? it.filename.slice(0, slash) : "/";
    try { utils.open(dir); } catch (e) {}
  });
    sidebar.onMessage("close", () => hideSidebar());
}

function showSidebar() {
  setupSidebar();
  try {
    if (typeof sidebar.show === "function") sidebar.show();
  } catch (e) {}
}

registerMenu();

function onFileLoaded() {
  refreshHistory();
  if (autoOpen && sidebarLoaded && typeof sidebar.show === "function") {
    try { sidebar.show(); } catch (e) {}
  }
  render();
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

try { autoOpen = !!preferences.get("autoOpenDetachedPlaylist"); } catch (e) { autoOpen = false; }
loadDurCache();
refreshHistory();


event.on("iina.window-loaded", setupSidebar);
event.on("iina.file-loaded", onFileLoaded);
event.on("mpv.playlist-pos.changed", render);
event.on("mpv.playlist-count.changed", render);
event.on("mpv.pause.changed", render);
event.on("mpv.chapter.changed", render);
event.on("mpv.seek", pushProgress);
