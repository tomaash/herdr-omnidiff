// OmniDiff for Herdr — Thin GPUI presenter backed by the native Rust `herdr-omnidiff` engine.
import { View, div, svg, image } from "gpui-kit";
import {
  v_flex,
  h_flex,
  InputState,
  Input,
  Scrollbar,
  SliderState,
  Slider,
  SliderTrack,
  SliderIndicator,
  SliderThumb,
  v_virtual_list,
  VirtualListScrollHandle,
} from "gpui-base";
import {
  spaces,
  panes,
  focused,
  exec,
  watchFolder,
  theme,
  settings,
  window,
  props,
  run,
  closeOverlay,
  notify,
  shared,
  setShared,
  nextCommand,
  appHome,
  home,
} from "herdr";

const BIN = "@HERDR_OMNIDIFF_BIN@";
const ICONS = "mods/omnidiff/icons";
const ROW_H = 22;
const CHAR_PX = 7.5;
const WRAP_CHAR_PX = 7.15;
const WRAP_STORAGE_KEY = "omnidiff.wrapLines";

const SUMMARY_LABELS = {
  no_changes: "Identical",
  new_file: "New file",
  deleted_file: "Deleted file",
  whitespace_only: "Whitespace only",
  comment_only: "Comments only",
  refactor_moved_only: "Moved only",
};

function currentLocation() {
  const space = spaces().find((s) => s.active);
  const f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on =
    f?.pane === null
      ? f.terminal?.includes("/")
        ? f.terminal.split("/")[0]
        : null
      : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder || "", on };
}

function formatBytes(bytes) {
  if (bytes == null) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function withAlpha(hex, alpha) {
  if (!hex || typeof hex !== "string" || !hex.startsWith("#")) return "#00000000";
  if (hex.length === 4) {
    return `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}${alpha}`;
  }
  return `${hex.slice(0, 7)}${alpha}`;
}

const NOISE_DIR_RE =
  /(?:^|\/)(?:target|node_modules|\.build|DerivedData|\.DerivedData|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.next|\.turbo|\.gradle)(?:\/|$)/;

function buildPalette(t) {
  return {
    segI: withAlpha(t.ansi2, "3a"),
    segD: withAlpha(t.ansi1, "3a"),
    segU: withAlpha(t.ansi3, "40"),
    segM: withAlpha(t.ansi4, "28"),
    rowI: withAlpha(t.ansi2, "14"),
    rowD: withAlpha(t.ansi1, "14"),
    rowU: withAlpha(t.ansi3, "12"),
    rowM: withAlpha(t.ansi4, "12"),
    emptySplit: withAlpha(t.chrome, "88"),
    stagedBg: withAlpha(t.ansi2, "28"),
    reviewedBg: withAlpha(t.ansi6, "28"),
    summaryBg: withAlpha(t.ansi4, "24"),
    fallbackBg: withAlpha(t.ansi3, "24"),
  };
}

function sameFileEntry(a, b) {
  if (!a || !b) return false;
  return (
    a.status === b.status &&
    a.add === b.add &&
    a.del === b.del &&
    a.binary === b.binary &&
    a.staged_part === b.staged_part &&
    a.unstaged_part === b.unstaged_part &&
    (a.old_path ?? null) === (b.old_path ?? null)
  );
}

export function classifyWatchPaths(
  root,
  changedPaths,
  inSuppressWindow = false,
  suppressedPath = null
) {
  const rootClean = String(root || "").replace(/\/+$/, "");
  const paths = new Set();
  if (!Array.isArray(changedPaths) || changedPaths.length === 0) {
    return {
      relevant: !inSuppressWindow,
      wildcard: true,
      touchesGit: false,
      paths,
    };
  }

  let wildcard = false;
  let touchesGit = false;
  let anyWorktree = false;

  for (const raw of changedPaths) {
    const p = String(raw || "").replace(/\/+$/, "");
    if (!p || p === rootClean) {
      wildcard = true;
      continue;
    }
    const rel = p.startsWith(`${rootClean}/`) ? p.slice(rootClean.length + 1) : p;
    if (
      /(?:^|\/)\.DS_Store$/.test(rel) ||
      rel.endsWith(".omnidiff-tmp") ||
      rel.endsWith(".swp") ||
      rel.endsWith("~")
    ) {
      continue;
    }
    if (rel === ".git") {
      touchesGit = true;
      continue;
    }
    if (rel.startsWith(".git/")) {
      if (rel.endsWith(".lock")) continue;
      if (
        rel === ".git/index" ||
        rel === ".git/HEAD" ||
        rel === ".git/packed-refs" ||
        rel === ".git/MERGE_HEAD" ||
        rel === ".git/REBASE_HEAD" ||
        rel === ".git/CHERRY_PICK_HEAD" ||
        rel.startsWith(".git/refs/")
      ) {
        touchesGit = true;
      }
      continue;
    }
    if (NOISE_DIR_RE.test(rel)) continue;
    if (inSuppressWindow && suppressedPath && rel === suppressedPath) continue;
    paths.add(rel);
    anyWorktree = true;
  }

  if (inSuppressWindow && !wildcard && !anyWorktree) {
    return { relevant: false, wildcard: false, touchesGit, paths };
  }

  return {
    relevant: wildcard || touchesGit || anyWorktree,
    wildcard,
    touchesGit,
    paths,
  };
}

export function pickNextPathAfterMutation(
  list,
  prevList,
  prevSelected,
  prevIdx,
  advanceFromStage
) {
  if (!list.length) return null;
  if (!prevSelected) {
    return (list.find((f) => f.unstaged_part) ?? list[0]).path;
  }

  const stillEntry = list.find((f) => f.path === prevSelected) ?? null;

  if (advanceFromStage) {
    if (stillEntry) {
      // In "all" scope, staged files remain in `list`; advance to next unstaged file
      const curIdx = list.findIndex((f) => f.path === prevSelected);
      for (let off = 1; off < list.length; off++) {
        const cand = list[(curIdx + off) % list.length];
        if (cand.unstaged_part) return cand.path;
      }
      if (curIdx >= 0 && curIdx + 1 < list.length) {
        return list[curIdx + 1].path;
      }
      return prevSelected;
    }

    // In "unstaged" scope, staged file left `list`; advance to next surviving neighbor
    if (prevIdx >= 0 && prevList.length > 0) {
      for (let off = 1; off < prevList.length; off++) {
        const candPath = prevList[(prevIdx + off) % prevList.length];
        const match = list.find((f) => f.path === candPath);
        if (match && match.unstaged_part) return match.path;
      }
      for (let off = 1; off < prevList.length; off++) {
        const candPath = prevList[(prevIdx + off) % prevList.length];
        if (list.some((f) => f.path === candPath)) return candPath;
      }
    }
    const clamped = Math.min(Math.max(0, prevIdx), list.length - 1);
    return list[clamped].path;
  }

  if (!stillEntry) {
    if (prevIdx >= 0 && prevList.length > 0) {
      for (let off = 1; off < prevList.length; off++) {
        const candPath = prevList[(prevIdx + off) % prevList.length];
        if (list.some((f) => f.path === candPath)) return candPath;
      }
    }
    const clamped = Math.min(Math.max(0, prevIdx), list.length - 1);
    return list[clamped].path;
  }

  return prevSelected;
}

const WRAP_BREAK_CHARS = new Set([" ", "\t", ",", ";", "/", "(", "[", "{", "|", "&"]);

export function wrapSegments(segs, maxCols) {
  const limit = Math.max(16, Math.floor(maxCols || 80));
  if (!Array.isArray(segs) || segs.length === 0) {
    return [[{ t: " " }]];
  }

  let quickLen = 0;
  for (let i = 0; i < segs.length; i++) {
    quickLen += (segs[i].t || "").length;
  }
  if (quickLen <= limit) {
    return [segs];
  }

  const chars = [];
  const ops = [];
  for (let i = 0; i < segs.length; i++) {
    const op = segs[i].op;
    const text = segs[i].t || "";
    for (const ch of text) {
      chars.push(ch);
      ops.push(op);
    }
  }
  if (chars.length <= limit) {
    return [segs];
  }

  const lines = [];
  const minBreakOffset = Math.max(10, Math.floor(limit * 0.58));
  let pos = 0;
  while (pos < chars.length) {
    let end = Math.min(chars.length, pos + limit);
    if (end < chars.length) {
      for (let brk = end; brk >= pos + minBreakOffset; brk--) {
        if (WRAP_BREAK_CHARS.has(chars[brk - 1])) {
          end = brk;
          break;
        }
      }
    }

    const lineSegs = [];
    let curOp = ops[pos];
    let curText = chars[pos];
    for (let k = pos + 1; k < end; k++) {
      if (ops[k] === curOp) {
        curText += chars[k];
      } else {
        lineSegs.push(curOp ? { t: curText, op: curOp } : { t: curText });
        curOp = ops[k];
        curText = chars[k];
      }
    }
    lineSegs.push(curOp ? { t: curText, op: curOp } : { t: curText });
    lines.push(lineSegs);
    pos = end;
  }

  return lines;
}

export function buildWrappedUnifiedRows(rows, maxCols) {
  const out = [];
  const chunkRows = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.kind === "chunk") {
      if (row.chunk_idx != null) chunkRows[row.chunk_idx] = out.length;
      out.push(row);
      continue;
    }
    if (row.kind === "elide") {
      out.push(row);
      continue;
    }
    const wrapped = wrapSegments(row.segs ?? [], maxCols);
    if (wrapped.length === 1) {
      out.push(row);
      continue;
    }
    out.push({
      ...row,
      segs: wrapped[0],
    });
    for (let part = 1; part < wrapped.length; part++) {
      out.push({
        key: `${row.key}:w${part}`,
        kind: "line",
        chunk_idx: row.chunk_idx,
        old_no: null,
        new_no: null,
        marker: "↪",
        continuation: true,
        row_bg: row.row_bg,
        segs: wrapped[part],
      });
    }
  }
  return { rows: out, chunkRows };
}

export function buildWrappedSplitRows(rows, maxCols) {
  const out = [];
  const chunkRows = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.kind === "chunk") {
      if (row.chunk_idx != null) chunkRows[row.chunk_idx] = out.length;
      out.push(row);
      continue;
    }
    if (row.kind === "elide") {
      out.push(row);
      continue;
    }
    const leftLines = row.left ? wrapSegments(row.left.segs ?? [], maxCols) : null;
    const rightLines = row.right ? wrapSegments(row.right.segs ?? [], maxCols) : null;
    const numParts = Math.max(leftLines?.length ?? 1, rightLines?.length ?? 1);
    if (numParts === 1) {
      out.push(row);
      continue;
    }
    for (let part = 0; part < numParts; part++) {
      const left = !row.left
        ? null
        : part < leftLines.length
          ? {
              line_no: part === 0 ? row.left.line_no : null,
              marker: part === 0 ? row.left.marker : "↪",
              continuation: part > 0,
              row_bg: row.left.row_bg,
              segs: leftLines[part],
            }
          : {
              pad: true,
              row_bg: row.left.row_bg,
            };
      const right = !row.right
        ? null
        : part < rightLines.length
          ? {
              line_no: part === 0 ? row.right.line_no : null,
              marker: part === 0 ? row.right.marker : "↪",
              continuation: part > 0,
              row_bg: row.right.row_bg,
              segs: rightLines[part],
            }
          : {
              pad: true,
              row_bg: row.right.row_bg,
            };
      out.push({
        key: part === 0 ? row.key : `${row.key}:w${part}`,
        kind: "pair",
        chunk_idx: row.chunk_idx,
        left,
        right,
      });
    }
  }
  return { rows: out, chunkRows };
}

export default class OmniDiffMod extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.diffScroll = VirtualListScrollHandle.new();

    this.size = { width: props()?.overlay ? 1800 : 460, height: 860 };
    this.sidebarCollapsed = false;
    this.scope = "all"; // "all" | "unstaged" | "staged" | "commits"
    this.viewPref = "auto"; // "auto" | "unified" | "split"
    this.preset = "default"; // "default" | "minimal" | "full"
    this.wrapLines = false;
    try {
      this.wrapLines = localStorage.getItem(WRAP_STORAGE_KEY) === "1";
    } catch {}
    this.scrollX = 0;
    this.syncingHSlider = false;
    this.wrapCache = null;

    this.hScrollSlider = SliderState.new({ min: 0, max: 1000, step: 1, value: 0 });
    this.hScrollSlider.on("change", (val, cx) => {
      if (this.syncingHSlider) return;
      const num = Array.isArray(val) ? val[0] : Number(val) || 0;
      const { maxScrollX } = this.diffLayoutMetrics();
      const next = maxScrollX > 0 ? Math.round((num / 1000) * maxScrollX) : 0;
      if (next !== this.scrollX) {
        this.scrollX = next;
        cx.notify();
      }
    });

    this.contextKey = "";
    this.status = null;
    this.selectedCommit = null;
    this.commitFiles = [];
    this.selectedPath = null;
    this.diff = null;
    this.activeChunk = 0;
    this.expandedFolds = new Set();

    this.loadingStatus = false;
    this.loadingDiff = false;
    this.busy = false;
    this.typing = false;
    this.error = null;
    this.banner = null;
    this.watchedRoot = null;
    this.reqSeq = 0;
    this.mutationSeq = 0;
    this.pendingOps = 0;
    this.opTail = Promise.resolve();
    this.needsStatusSync = false;
    this.needsFullReconcile = false;
    this.suppressWatchUntil = 0;
    this.suppressedPath = null;
    this.pendingWatch = null;
    this.watchDebounceTask = null;

    this.commitInput = InputState.new({ placeholder: "Commit message…" });
    this.commitMessage = "";
    this.commitInput.on("change", (_e, cx) => {
      const prev = Boolean(this.commitMessage.trim());
      this.commitMessage = this.commitInput.value();
      if (prev !== Boolean(this.commitMessage.trim())) cx.notify();
    });
    this.commitInput.on("submit", (_e, cx) => this.commit(cx));
    this.commitInput.on("focus", (_e, cx) => {
      this.typing = true;
      cx.notify();
    });
    this.commitInput.on("blur", (_e, cx) => {
      this.typing = false;
      cx.notify();
    });

    this.binPath = !BIN.startsWith("@") ? BIN : `${home()}/.local/bin/herdr-omnidiff`;

    if (window()) {
      try {
        const panels = shared("workspace.panels");
        if (Array.isArray(panels) && !panels.includes("changes")) {
          setShared("workspace.panels", [...panels, "changes"]);
        }
      } catch {}

      this.binPromise = this.resolveBin();
      this.listenCommands(cx);
      this.refreshStatus(cx);
      cx.timer.every(10000, (cx) => {
        if (!this.busy && this.pendingOps === 0 && !this.loadingStatus) {
          this.refreshStatus(cx, true, { timerPoll: true });
        }
      });
    } else {
      this.binPromise = Promise.resolve(null);
    }
  }

  async resolveBin() {
    if (!BIN.startsWith("@")) return BIN;
    const candidates = [
      `${home()}/.local/bin/herdr-omnidiff`,
      "herdr-omnidiff",
    ];
    for (const c of candidates) {
      try {
        const r = await exec(c, ["--help"]);
        if (r.code === 0) {
          this.binPath = c;
          return c;
        }
      } catch {}
    }
    return null;
  }

  async api(sub, args = [], loc = null) {
    const bin = await this.binPromise;
    if (!bin) {
      throw new Error("herdr-omnidiff binary not found (~/.local/bin/herdr-omnidiff)");
    }
    const { cwd, on } = loc ?? currentLocation();
    const fullArgs = ["api", sub, "--app-home", appHome()];
    if (cwd) fullArgs.push("--cwd", cwd);
    fullArgs.push(...args);
    const r = await exec(bin, fullArgs, on ? { on } : undefined);
    if (r.code !== 0) {
      let msg = (r.stderr || r.stdout || "").trim();
      try {
        const parsed = JSON.parse(msg);
        if (parsed?.error) msg = parsed.error;
      } catch {}
      throw new Error(msg || `herdr-omnidiff ${sub} exited ${r.code}`);
    }
    return JSON.parse(r.stdout);
  }

  listenCommands(cx) {
    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "focus") {
          this.handle.focus();
        } else if (cmd === "next_chunk") {
          this.stepChunk(1, cx);
        } else if (cmd === "prev_chunk") {
          this.stepChunk(-1, cx);
        } else if (cmd === "toggle_view") {
          this.cycleViewMode(cx);
        } else if (cmd === "toggle_wrap") {
          this.toggleWrapLines(cx);
        } else if (cmd === "close") {
          const oid = props()?.overlay;
          if (oid) closeOverlay(oid);
        }
        cx.notify();
      }
    });
  }

  scheduleDebouncedWatch(root, cx, delayMs = 120) {
    if (this.watchDebounceTask) {
      this.watchDebounceTask.cancel();
      this.watchDebounceTask = null;
    }
    this.watchDebounceTask = cx.timer.after(delayMs, (timerCx) => {
      this.watchDebounceTask = null;
      if (this.watchedRoot !== root || !this.pendingWatch) return;
      if (this.busy || this.pendingOps > 0) {
        this.scheduleDebouncedWatch(root, timerCx, 180);
        return;
      }
      const hint = this.pendingWatch;
      this.pendingWatch = null;
      this.refreshStatus(timerCx, true, hint);
    });
  }

  watchRepo(root, on, cx) {
    if (on || !root || this.watchedRoot === root) return;
    this.watchedRoot = root;
    cx.spawn(async (cx) => {
      try {
        while (this.watchedRoot === root) {
          const changedPaths = await watchFolder(root);
          if (this.watchedRoot !== root) break;
          const inSuppress = Date.now() < this.suppressWatchUntil;
          const info = classifyWatchPaths(
            root,
            changedPaths,
            inSuppress,
            this.suppressedPath
          );
          if (!info.relevant) continue;

          if (!this.pendingWatch) {
            this.pendingWatch = {
              wildcard: info.wildcard,
              touchesGit: info.touchesGit,
              paths: new Set(info.paths),
            };
          } else {
            this.pendingWatch.wildcard ||= info.wildcard;
            this.pendingWatch.touchesGit ||= info.touchesGit;
            for (const p of info.paths) this.pendingWatch.paths.add(p);
          }
          this.scheduleDebouncedWatch(root, cx, 120);
        }
      } catch {
        this.watchedRoot = null;
      }
    });
  }

  activeFiles() {
    if (!this.status) return [];
    if (this.scope === "unstaged") return this.status.unstaged ?? [];
    if (this.scope === "staged") return this.status.staged ?? [];
    if (this.scope === "commits") return this.commitFiles ?? [];
    return this.status.all ?? [];
  }

  isWide() {
    return this.size.width >= 760;
  }

  sidebarWidth() {
    if (!this.isWide() || this.sidebarCollapsed) return 0;
    return this.size.width >= 980 ? 276 : 258;
  }

  diffPaneWidth() {
    return Math.max(240, this.size.width - this.sidebarWidth());
  }

  effectiveViewMode() {
    if (this.viewPref === "split" || this.viewPref === "unified") return this.viewPref;
    return this.diffPaneWidth() >= 920 ? "split" : "unified";
  }

  codeFont() {
    return settings().font || settings().font_family || "JetBrains Mono";
  }

  diffLayoutMetrics() {
    const d = this.diff;
    const mode = this.effectiveViewMode();
    const paneW = this.diffPaneWidth();
    const gutterW = paneW < 440 ? 34 : 42;

    if (!d || d.binary) {
      return {
        mode,
        paneW,
        gutterW,
        codeViewportW: Math.max(100, paneW - 96),
        codeContentW: Math.max(100, paneW - 96),
        maxScrollX: 0,
        wrapCols: 80,
      };
    }

    if (mode === "split") {
      const colW = Math.floor(Math.max(220, paneW - 3) / 2);
      const stickyW = gutterW + 15;
      const codeViewportW = Math.max(80, colW - stickyW);
      const maxChars = d.max_split_chars ?? 40;
      const codeContentW = Math.max(codeViewportW, Math.ceil(maxChars * CHAR_PX) + 44);
      const maxScrollX = this.wrapLines ? 0 : Math.max(0, codeContentW - codeViewportW);
      const wrapCols = Math.max(18, Math.floor((codeViewportW - 18) / WRAP_CHAR_PX));
      return { mode, paneW, gutterW, codeViewportW, codeContentW, maxScrollX, wrapCols };
    }

    const stickyW = gutterW * 2 + 17;
    const codeViewportW = Math.max(100, paneW - stickyW);
    const maxChars = d.max_unified_chars ?? 60;
    const codeContentW = Math.max(codeViewportW, Math.ceil(maxChars * CHAR_PX) + 44);
    const maxScrollX = this.wrapLines ? 0 : Math.max(0, codeContentW - codeViewportW);
    const wrapCols = Math.max(22, Math.floor((codeViewportW - 18) / WRAP_CHAR_PX));
    return { mode, paneW, gutterW, codeViewportW, codeContentW, maxScrollX, wrapCols };
  }

  resolvedRowsAndChunkMap(metrics = null) {
    const d = this.diff;
    const m = metrics ?? this.diffLayoutMetrics();
    if (!d || d.binary) return { rows: [], chunkRows: null };

    const rawRows = m.mode === "split" ? d.split_rows ?? [] : d.unified_rows ?? [];
    if (!this.wrapLines) {
      return { rows: rawRows, chunkRows: null };
    }

    const cached = this.wrapCache;
    if (
      cached &&
      cached.diff === d &&
      cached.mode === m.mode &&
      cached.wrapCols === m.wrapCols
    ) {
      return cached;
    }

    const built =
      m.mode === "split"
        ? buildWrappedSplitRows(rawRows, m.wrapCols)
        : buildWrappedUnifiedRows(rawRows, m.wrapCols);
    this.wrapCache = {
      diff: d,
      mode: m.mode,
      wrapCols: m.wrapCols,
      rows: built.rows,
      chunkRows: built.chunkRows,
    };
    return this.wrapCache;
  }

  visualRowForChunk(idx) {
    const chunks = this.diff?.chunks ?? [];
    const c = chunks[idx];
    if (!c) return 0;
    const m = this.diffLayoutMetrics();
    if (this.wrapLines) {
      const { chunkRows } = this.resolvedRowsAndChunkMap(m);
      if (chunkRows && chunkRows[idx] != null) return chunkRows[idx];
    }
    return m.mode === "split" ? c.split_row : c.unified_row;
  }

  resetScrollX() {
    this.scrollX = 0;
    if (this.hScrollSlider) {
      this.syncingHSlider = true;
      this.hScrollSlider.set_value(0);
      this.syncingHSlider = false;
    }
  }

  setScrollX(nextPx, maxScrollX, cx) {
    const clamped = maxScrollX > 0 ? Math.max(0, Math.min(Math.round(nextPx), maxScrollX)) : 0;
    if (clamped === this.scrollX) return false;
    this.scrollX = clamped;
    if (this.hScrollSlider) {
      const sliderVal = maxScrollX > 0 ? Math.round((clamped / maxScrollX) * 1000) : 0;
      this.syncingHSlider = true;
      this.hScrollSlider.set_value(sliderVal);
      this.syncingHSlider = false;
    }
    cx.notify();
    return true;
  }

  nudgeScrollX(deltaPx, cx) {
    if (this.wrapLines) return;
    const { maxScrollX } = this.diffLayoutMetrics();
    if (maxScrollX <= 0) return;
    const cur = Math.min(this.scrollX, maxScrollX);
    this.setScrollX(cur + deltaPx, maxScrollX, cx);
  }

  toggleWrapLines(cx) {
    this.wrapLines = !this.wrapLines;
    try {
      localStorage.setItem(WRAP_STORAGE_KEY, this.wrapLines ? "1" : "0");
    } catch {}
    this.resetScrollX();
    if (this.diff?.chunks?.length) {
      const row = this.visualRowForChunk(this.activeChunk);
      this.diffScroll.scroll_to_item(Math.max(0, row - 1), "top");
    }
    cx.notify();
  }

  onDiffScrollWheel(e, maxScrollX, cx, allowVerticalAsHorizontal = false) {
    if (this.wrapLines || maxScrollX <= 0) return;
    const dx = e.delta?.x ?? 0;
    const dy = e.delta?.y ?? 0;
    let delta = dx;
    if (Math.abs(delta) < 0.25 && (allowVerticalAsHorizontal || e.modifiers?.shift)) {
      delta = dy;
    }
    if (Math.abs(delta) < 0.25) return;
    const cur = Math.min(this.scrollX, maxScrollX);
    if (this.setScrollX(cur - delta, maxScrollX, cx)) {
      cx.stop_propagation();
    }
  }

  commitsArg() {
    return this.scope === "commits" ? "30" : "0";
  }

  mergeStatus(st) {
    if (
      st &&
      (!st.commits || st.commits.length === 0) &&
      this.status?.root === st.root &&
      this.status?.commits?.length
    ) {
      st.commits = this.status.commits;
    }
    this.status = st;
  }

  markWatchSuppression(ms = 650, path = null) {
    this.suppressWatchUntil = Date.now() + ms;
    this.suppressedPath = path;
  }

  acquireOpLock() {
    this.pendingOps += 1;
    const prev = this.opTail ?? Promise.resolve();
    let releaseNext;
    const current = new Promise((resolve) => {
      releaseNext = resolve;
    });
    this.opTail = current;
    return prev.then(() => () => {
      this.pendingOps = Math.max(0, this.pendingOps - 1);
      releaseNext();
    });
  }

  async syncStatusOnly(cx) {
    const loc = currentLocation();
    if (!loc.cwd) return;
    try {
      const st = await this.api("status", ["--commits", this.commitsArg()], loc);
      if (JSON.stringify(currentLocation()) !== this.contextKey) return;
      this.mergeStatus(st);
      if (this.scope !== "commits" && this.selectedPath) {
        const list = this.activeFiles();
        if (!list.some((f) => f.path === this.selectedPath)) {
          this.selectedPath = list.length ? list[0].path : null;
          if (this.selectedPath) {
            this.expandedFolds.clear();
            await this.loadDiff(this.selectedPath, cx, false);
          } else {
            this.diff = null;
          }
        }
      }
    } catch {}
  }

  async drainQueuedSync(cx) {
    if (this.pendingOps > 0) return;
    if (this.needsFullReconcile) {
      this.needsFullReconcile = false;
      this.needsStatusSync = false;
      this.refreshStatus(cx, true, { forceDiff: true });
      return;
    }
    if (this.needsStatusSync) {
      this.needsStatusSync = false;
      await this.syncStatusOnly(cx);
      cx.notify();
    }
  }

  refreshStatus(cx, quiet = false, watchHint = null) {
    if (!window()) return;
    const loc = currentLocation();
    const locKey = JSON.stringify(loc);
    const switchedContext = locKey !== this.contextKey;
    if (switchedContext) {
      this.contextKey = locKey;
      this.status = null;
      this.diff = null;
      this.selectedPath = null;
      this.selectedCommit = null;
      this.commitFiles = [];
      this.expandedFolds.clear();
      this.wrapCache = null;
      this.resetScrollX();
      this.error = null;
      this.banner = null;
      this.watchedRoot = null;
      this.pendingWatch = null;
      if (this.watchDebounceTask) {
        this.watchDebounceTask.cancel();
        this.watchDebounceTask = null;
      }
    }
    if (!loc.cwd) {
      this.error = "No active workspace folder";
      cx.notify();
      return;
    }

    const mutSeq = this.mutationSeq;
    const prevEntry =
      !switchedContext && this.selectedPath
        ? this.activeFiles().find((f) => f.path === this.selectedPath) ?? null
        : null;
    if (!quiet) this.loadingStatus = true;

    cx.spawn(async (cx) => {
      try {
        const st = await this.api("status", ["--commits", this.commitsArg()], loc);
        if (
          JSON.stringify(currentLocation()) !== locKey ||
          this.busy ||
          this.pendingOps > 0 ||
          mutSeq !== this.mutationSeq
        ) {
          return;
        }
        this.mergeStatus(st);
        this.error = null;
        this.watchRepo(st.root, loc.on, cx);

        if (this.scope === "commits") {
          if (!this.selectedCommit && st.commits?.length) {
            await this.selectCommit(st.commits[0].hash, cx, true);
            return;
          }
        } else {
          const list = this.activeFiles();
          const prevPath = this.selectedPath;
          if (this.selectedPath && !list.some((f) => f.path === this.selectedPath)) {
            this.selectedPath = null;
            this.diff = null;
          }
          if (!this.selectedPath && list.length > 0) {
            this.selectedPath = (
              (this.scope === "all" ? list.find((f) => f.unstaged_part) : null) ?? list[0]
            ).path;
          }
          if (this.selectedPath) {
            const switched = this.selectedPath !== prevPath;
            if (switched) this.expandedFolds.clear();
            const nextEntry = list.find((f) => f.path === this.selectedPath) ?? null;
            const canSkipDiff =
              quiet &&
              !switched &&
              !watchHint?.forceDiff &&
              this.diff?.path === this.selectedPath &&
              sameFileEntry(prevEntry, nextEntry) &&
              ((watchHint?.paths &&
                !watchHint.wildcard &&
                !watchHint.touchesGit &&
                !watchHint.paths.has(this.selectedPath) &&
                (!nextEntry?.old_path || !watchHint.paths.has(nextEntry.old_path))) ||
                (watchHint?.timerPoll && this.scope === "staged"));
            if (!canSkipDiff) {
              await this.loadDiff(this.selectedPath, cx, !switched);
            }
          } else {
            this.diff = null;
          }
        }
      } catch (e) {
        if (JSON.stringify(currentLocation()) === locKey) {
          this.error = String(e?.message ?? e);
          this.status = null;
          this.diff = null;
        }
      } finally {
        this.loadingStatus = false;
        cx.notify();
      }
    });
  }

  async selectCommit(hash, cx, silent = false) {
    this.selectedCommit = hash;
    this.selectedPath = null;
    this.diff = null;
    if (!silent) cx.notify();
    try {
      const res = await this.api("commit-files", ["--hash", hash]);
      if (this.selectedCommit !== hash) return;
      this.commitFiles = res.files ?? [];
      if (this.commitFiles.length > 0) {
        this.selectedPath = this.commitFiles[0].path;
        await this.loadDiff(this.selectedPath, cx, true);
      }
    } catch (e) {
      this.banner = `Commit load error: ${e?.message ?? e}`;
    }
    cx.notify();
  }

  async loadDiff(path, cx, keepScroll = false) {
    const files = this.activeFiles();
    const entry = files.find((f) => f.path === path);
    if (!entry && this.scope !== "commits") {
      this.diff = null;
      return;
    }
    const seq = ++this.reqSeq;
    const silentReload = keepScroll && this.diff?.path === path;
    if (!silentReload) this.loadingDiff = true;
    const apiScope = this.scope === "commits" ? "commit" : this.scope;
    const args = ["--scope", apiScope, "--path", path, "--preset", this.preset];
    if (entry?.old_path) args.push("--old-path", entry.old_path);
    if (apiScope === "commit" && this.selectedCommit) {
      args.push("--commit", this.selectedCommit);
    }
    if (this.expandedFolds.size > 0) {
      args.push("--expand", [...this.expandedFolds].join(","));
    }

    try {
      const d = await this.api("diff", args);
      if (seq !== this.reqSeq) return;
      const prevChunk = this.activeChunk;
      this.diff = d;
      this.wrapCache = null;
      if (!keepScroll) {
        this.resetScrollX();
        const firstUnstaged =
          this.scope === "all" && d.chunks?.length
            ? d.chunks.findIndex((c) => !c.staged && c.patchable)
            : -1;
        this.activeChunk = firstUnstaged >= 0 ? firstUnstaged : 0;
        if (d.chunks?.length) {
          const row = this.visualRowForChunk(this.activeChunk);
          this.diffScroll.scroll_to_item(Math.max(0, row - 1), "top");
        } else {
          this.diffScroll.scroll_to_item(0, "top");
        }
      } else {
        this.activeChunk = Math.min(prevChunk, Math.max(0, (d.chunks?.length ?? 1) - 1));
      }
    } catch (e) {
      if (seq === this.reqSeq) {
        this.banner = `Diff failed: ${e?.message ?? e}`;
      }
    } finally {
      if (seq === this.reqSeq) {
        this.loadingDiff = false;
        cx.notify();
      }
    }
  }

  pickFile(path, cx) {
    if (this.selectedPath === path && this.diff) return;
    this.selectedPath = path;
    this.expandedFolds.clear();
    this.banner = null;
    cx.spawn(async (cx) => {
      await this.loadDiff(path, cx, false);
    });
    cx.notify();
  }

  switchScope(nextScope, cx) {
    if (this.scope === nextScope) return;
    this.scope = nextScope;
    this.selectedPath = null;
    this.diff = null;
    this.expandedFolds.clear();
    this.banner = null;
    cx.spawn(async (cx) => {
      if (nextScope === "commits") {
        if (!this.status?.commits?.length) {
          try {
            const st = await this.api("status", ["--commits", "30"]);
            this.mergeStatus(st);
          } catch {}
        }
        const first = this.status?.commits?.[0]?.hash;
        if (first) await this.selectCommit(first, cx, true);
      } else {
        const list = this.activeFiles();
        if (list.length > 0) {
          this.selectedPath = (
            (nextScope === "all" ? list.find((f) => f.unstaged_part) : null) ?? list[0]
          ).path;
          await this.loadDiff(this.selectedPath, cx, false);
        }
      }
      cx.notify();
    });
    cx.notify();
  }

  cycleViewMode(cx) {
    const cur = this.effectiveViewMode();
    this.viewPref = cur === "split" ? "unified" : "split";
    this.resetScrollX();
    if (this.diff?.chunks?.length) {
      const row = this.visualRowForChunk(this.activeChunk);
      this.diffScroll.scroll_to_item(Math.max(0, row - 1), "top");
    }
    cx.notify();
  }

  cyclePreset(cx) {
    this.preset =
      this.preset === "default"
        ? "minimal"
        : this.preset === "minimal"
          ? "full"
          : "default";
    if (this.selectedPath) {
      cx.spawn(async (cx) => {
        await this.loadDiff(this.selectedPath, cx, true);
      });
    }
    cx.notify();
  }

  stepFile(delta, cx) {
    const list = this.activeFiles();
    if (!list.length) return;
    const idx = list.findIndex((f) => f.path === this.selectedPath);
    const next = (idx < 0 ? 0 : idx + delta + list.length) % list.length;
    this.pickFile(list[next].path, cx);
  }

  stepChunk(delta, cx) {
    const chunks = this.diff?.chunks ?? [];
    if (!chunks.length) return;
    const next = (this.activeChunk + delta + chunks.length) % chunks.length;
    this.jumpToChunk(next, cx);
  }

  jumpToChunk(idx, cx) {
    const chunks = this.diff?.chunks ?? [];
    if (idx < 0 || idx >= chunks.length) return;
    this.activeChunk = idx;
    const row = this.visualRowForChunk(idx);
    this.diffScroll.scroll_to_item(Math.max(0, row - 1), "top");
    cx.notify();
  }

  handleRowClick(key, cx) {
    this.handle.focus();
    if (key.startsWith("elide:")) {
      const foldId = key.slice("elide:".length);
      this.expandedFolds.add(foldId);
      if (this.selectedPath) {
        cx.spawn(async (cx) => {
          await this.loadDiff(this.selectedPath, cx, true);
        });
      }
      return;
    }
    if (key.startsWith("chunk:")) {
      const idx = Number(key.slice("chunk:".length));
      if (!Number.isNaN(idx)) {
        const c = this.diff?.chunks?.[idx];
        if (this.activeChunk === idx && c?.move_info?.target_chunk != null) {
          this.jumpToChunk(c.move_info.target_chunk, cx);
        } else {
          this.activeChunk = idx;
          cx.notify();
        }
      }
      return;
    }
    const parts = key.split(":");
    if ((parts[0] === "u" || parts[0] === "s") && parts.length >= 2) {
      const idx = Number(parts[1]);
      if (!Number.isNaN(idx)) {
        this.activeChunk = idx;
        cx.notify();
      }
    }
  }

  handleRowRightClick(key, cx) {
    this.handleRowClick(key, cx);
    // Right-clicking a chunk toggles its ✓ Reviewed state for rapid agent code review
    if (this.diff?.chunks?.length && this.scope !== "commits") {
      this.toggleChunkReview(cx);
    }
  }

  setChunkRowFlag(chunk, field, value) {
    const d = this.diff;
    if (!d || !chunk) return;
    const uRow = d.unified_rows?.[chunk.unified_row];
    if (uRow && uRow.kind === "chunk") uRow[field] = value;
    const sRow = d.split_rows?.[chunk.split_row];
    if (sRow && sRow.kind === "chunk") sRow[field] = value;
  }

  updateStatusFileFlags(path, patchFn) {
    if (!this.status) return;
    for (const key of ["all", "unstaged", "staged"]) {
      const arr = this.status[key];
      if (!Array.isArray(arr)) continue;
      for (const f of arr) {
        if (f.path === path) patchFn(f);
      }
    }
  }

  runMutation(label, sub, args, cx, opts = {}) {
    if (opts.guardBusy && this.busy) return;
    this.busy = true;
    this.mutationSeq++;
    this.banner = null;

    cx.spawn(async (cx) => {
      const release = await this.acquireOpLock();
      const prevList = this.activeFiles().map((f) => f.path);
      const prevSelected = this.selectedPath;
      const prevIdx = prevSelected ? prevList.indexOf(prevSelected) : -1;
      try {
        this.markWatchSuppression(750, opts.targetPath ?? null);
        const res = await this.api(sub, args);
        this.markWatchSuppression(750, opts.targetPath ?? null);
        if (label) this.banner = label;
        await this.refreshAfterMutation(cx, {
          sub,
          prevList,
          prevSelected,
          prevIdx,
          targetPath: opts.targetPath ?? null,
        });
        return res;
      } catch (e) {
        this.banner = String(e?.message ?? e).replace(/\s*\n\s*/g, " · ");
      } finally {
        release();
        if (this.pendingOps === 0) {
          this.busy = false;
          await this.drainQueuedSync(cx);
        }
        cx.notify();
      }
    });
    cx.notify();
  }

  async refreshAfterMutation(cx, meta = {}) {
    const {
      sub = "",
      prevList = [],
      prevSelected = this.selectedPath,
      prevIdx = -1,
      targetPath = null,
    } = meta;
    const loc = currentLocation();
    const st = await this.api("status", ["--commits", this.commitsArg()], loc);
    this.mergeStatus(st);
    if (this.scope !== "commits") {
      const list = this.activeFiles();
      const stillEntry = prevSelected ? list.find((f) => f.path === prevSelected) : null;
      const actedOnSelected = !targetPath || targetPath === prevSelected;
      const advanceFromStage =
        actedOnSelected &&
        (sub === "stage-file" ||
          (sub === "stage-chunk" && (!stillEntry || !stillEntry.unstaged_part)));

      this.selectedPath = pickNextPathAfterMutation(
        list,
        prevList,
        prevSelected,
        prevIdx,
        advanceFromStage
      );

      if (this.selectedPath) {
        const switchedFile = this.selectedPath !== prevSelected;
        if (switchedFile) {
          this.expandedFolds.clear();
        }
        await this.loadDiff(this.selectedPath, cx, !switchedFile);
        if (
          !switchedFile &&
          sub === "stage-chunk" &&
          this.scope === "all" &&
          stillEntry?.unstaged_part
        ) {
          const chunks = this.diff?.chunks ?? [];
          for (let off = 0; off < chunks.length; off++) {
            const candIdx = (this.activeChunk + off) % chunks.length;
            if (!chunks[candIdx].staged && chunks[candIdx].patchable) {
              this.jumpToChunk(candIdx, cx);
              break;
            }
          }
        }
      } else {
        this.diff = null;
      }
    }
  }

  currentChunk() {
    const chunks = this.diff?.chunks ?? [];
    if (!chunks.length) return null;
    return chunks[Math.min(this.activeChunk, chunks.length - 1)] ?? null;
  }

  stageActiveChunk(cx) {
    if (!this.diff || this.scope === "staged" || this.scope === "commits") return;
    const targetPath = this.diff.path;
    const oldPath = this.diff.old_path ?? null;
    const entry = this.activeFiles().find((f) => f.path === targetPath);
    if ((this.diff.chunks?.length ?? 0) === 0) {
      if (!entry || entry.unstaged_part) {
        this.stageFile(targetPath, cx);
      }
      return;
    }
    const c = this.currentChunk();
    if (!c || !c.patchable) return;

    const chunks = this.diff.chunks ?? [];
    if (this.scope === "all") {
      if (entry && !entry.unstaged_part) return;
      if (c.staged) {
        for (let off = 1; off < chunks.length; off++) {
          const candIdx = (this.activeChunk + off) % chunks.length;
          if (!chunks[candIdx].staged && chunks[candIdx].patchable) {
            this.jumpToChunk(candIdx, cx);
            return;
          }
        }
        return;
      }
    }

    const scope = this.scope === "unstaged" ? "unstaged" : "all";
    const args = [
      "--scope",
      scope,
      "--path",
      targetPath,
      "--b-start",
      String(c.b_start),
      "--b-end",
      String(c.b_end),
      "--a-start",
      String(c.a_start),
      "--a-end",
      String(c.a_end),
      "--sig",
      c.signature,
    ];
    if (oldPath) args.push("--old-path", oldPath);

    // Fast 0ms optimistic path in `all` scope when other unstaged hunks remain in this file:
    // HEAD (`b_start..b_end`) and Working Tree (`a_start..a_end`) are invariant across index stages.
    if (this.scope === "all") {
      let nextUnstaged = -1;
      for (let off = 1; off < chunks.length; off++) {
        const candIdx = (this.activeChunk + off) % chunks.length;
        if (!chunks[candIdx].staged && chunks[candIdx].patchable) {
          nextUnstaged = candIdx;
          break;
        }
      }

      if (nextUnstaged >= 0) {
        c.staged = true;
        this.setChunkRowFlag(c, "staged", true);
        this.updateStatusFileFlags(targetPath, (f) => {
          f.staged_part = true;
        });
        this.banner = `Staged hunk ${c.index + 1}/${chunks.length}`;
        this.mutationSeq++;
        this.jumpToChunk(nextUnstaged, cx);

        cx.spawn(async (cx) => {
          const release = await this.acquireOpLock();
          try {
            this.markWatchSuppression(750, null);
            await this.api("stage-chunk", args);
            this.markWatchSuppression(750, null);
            this.needsStatusSync = true;
          } catch (e) {
            this.banner = String(e?.message ?? e).replace(/\s*\n\s*/g, " · ");
            this.needsFullReconcile = true;
          } finally {
            release();
            await this.drainQueuedSync(cx);
            cx.notify();
          }
        });
        return;
      }

      // Last unstaged hunk in file: update badge immediately, then run full file-advance flow
      c.staged = true;
      this.setChunkRowFlag(c, "staged", true);
    }

    this.runMutation(
      `Staged hunk ${c.index + 1} in ${targetPath}`,
      "stage-chunk",
      args,
      cx,
      { targetPath, guardBusy: scope !== "all" }
    );
  }

  unstageActiveChunk(cx) {
    if (!this.diff || (this.scope !== "staged" && this.scope !== "all")) return;
    const targetPath = this.diff.path;
    const oldPath = this.diff.old_path ?? null;
    const entry = this.activeFiles().find((f) => f.path === targetPath);
    if ((this.diff.chunks?.length ?? 0) === 0) {
      if (this.scope === "staged" || entry?.staged_part) {
        this.unstageFile(targetPath, cx);
      }
      return;
    }
    const c = this.currentChunk();
    if (!c || !c.patchable) return;
    if (this.scope === "all" && !c.staged) return;
    const scope = this.scope === "staged" ? "staged" : "all";
    const args = [
      "--scope",
      scope,
      "--path",
      targetPath,
      "--b-start",
      String(c.b_start),
      "--b-end",
      String(c.b_end),
      "--a-start",
      String(c.a_start),
      "--a-end",
      String(c.a_end),
      "--sig",
      c.signature,
    ];
    if (oldPath) args.push("--old-path", oldPath);

    if (this.scope === "all") {
      c.staged = false;
      this.setChunkRowFlag(c, "staged", false);
      const anyStillStaged = (this.diff.chunks ?? []).some((h) => h.staged);
      this.updateStatusFileFlags(targetPath, (f) => {
        f.unstaged_part = true;
        f.staged_part = anyStillStaged;
      });
      this.banner = `Unstaged hunk ${c.index + 1}/${this.diff.chunks?.length ?? 1}`;
      this.mutationSeq++;
      cx.notify();

      cx.spawn(async (cx) => {
        const release = await this.acquireOpLock();
        try {
          this.markWatchSuppression(750, null);
          await this.api("unstage-chunk", args);
          this.markWatchSuppression(750, null);
          this.needsStatusSync = true;
        } catch (e) {
          this.banner = String(e?.message ?? e).replace(/\s*\n\s*/g, " · ");
          this.needsFullReconcile = true;
        } finally {
          release();
          await this.drainQueuedSync(cx);
          cx.notify();
        }
      });
      return;
    }

    this.runMutation(`Unstaged hunk ${c.index + 1}`, "unstage-chunk", args, cx, {
      targetPath,
      guardBusy: true,
    });
  }

  revertActiveChunk(cx) {
    const c = this.currentChunk();
    if (!c || !c.patchable || !this.diff || this.scope === "staged" || this.scope === "commits") return;
    const targetPath = this.diff.path;
    const scope = this.scope === "unstaged" ? "unstaged" : "all";
    const args = [
      "--scope",
      scope,
      "--path",
      targetPath,
      "--b-start",
      String(c.b_start),
      "--b-end",
      String(c.b_end),
      "--a-start",
      String(c.a_start),
      "--a-end",
      String(c.a_end),
      "--sig",
      c.signature,
    ];
    if (this.diff.old_path) args.push("--old-path", this.diff.old_path);
    if (this.diff.file_sha256) args.push("--expected-hash", this.diff.file_sha256);
    this.runMutation(
      `Reverted hunk ${c.index + 1} · Press Undo (z) to restore`,
      "revert-chunk",
      args,
      cx,
      { targetPath, guardBusy: true }
    );
  }

  toggleChunkReview(cx) {
    const c = this.currentChunk();
    if (!c || !this.diff) return;
    const targetPath = this.diff.path;
    const sig = c.signature;
    const next = !c.reviewed;
    c.reviewed = next;
    this.setChunkRowFlag(c, "reviewed", next);
    cx.notify();

    cx.spawn(async (cx) => {
      const release = await this.acquireOpLock();
      try {
        const res = await this.api("review-toggle", [
          "--path",
          targetPath,
          "--chunk-sig",
          sig,
        ]);
        if (typeof res?.reviewed === "boolean" && this.diff?.path === targetPath) {
          const match = this.diff.chunks?.find((h) => h.signature === sig);
          if (match && match.reviewed !== res.reviewed) {
            match.reviewed = res.reviewed;
            this.setChunkRowFlag(match, "reviewed", res.reviewed);
          }
        }
      } catch (e) {
        c.reviewed = !next;
        this.setChunkRowFlag(c, "reviewed", !next);
        this.banner = String(e?.message ?? e).replace(/\s*\n\s*/g, " · ");
      } finally {
        release();
        await this.drainQueuedSync(cx);
        cx.notify();
      }
    });
  }

  toggleFileReview(path, fileSig, cx) {
    const existing = this.activeFiles().find((f) => f.path === path);
    const next = !(existing?.reviewed ?? false);
    this.updateStatusFileFlags(path, (f) => {
      f.reviewed = next;
    });
    if (this.diff?.path === path) {
      this.diff.file_reviewed = next;
    }
    cx.notify();

    const args = ["--path", path];
    if (fileSig) args.push("--file-sig", fileSig);
    cx.spawn(async (cx) => {
      const release = await this.acquireOpLock();
      try {
        const res = await this.api("review-toggle", args);
        if (typeof res?.reviewed === "boolean") {
          this.updateStatusFileFlags(path, (f) => {
            f.reviewed = res.reviewed;
          });
        }
      } catch (e) {
        this.updateStatusFileFlags(path, (f) => {
          f.reviewed = !next;
        });
        this.banner = String(e?.message ?? e).replace(/\s*\n\s*/g, " · ");
      } finally {
        release();
        await this.drainQueuedSync(cx);
        cx.notify();
      }
    });
  }

  stageFile(path, cx) {
    const entry = this.activeFiles().find((f) => f.path === path);
    const args = ["--path", path];
    if (entry?.old_path) args.push("--old-path", entry.old_path);
    this.runMutation(`Staged ${path}`, "stage-file", args, cx, {
      targetPath: path,
    });
  }

  unstageFile(path, cx) {
    const entry = this.activeFiles().find((f) => f.path === path);
    const args = ["--path", path];
    if (entry?.old_path) args.push("--old-path", entry.old_path);
    this.runMutation(`Unstaged ${path}`, "unstage-file", args, cx, {
      targetPath: path,
    });
  }

  discardFile(path, cx) {
    const scope = this.scope === "unstaged" ? "unstaged" : "all";
    this.runMutation(
      `Discarded ${path} · Press Undo (z) to restore`,
      "discard-file",
      ["--scope", scope, "--path", path],
      cx,
      { targetPath: path, guardBusy: true }
    );
  }

  undoLast(cx) {
    if (!this.status?.undo_count) return;
    this.runMutation("Restored previous snapshot from Undo journal", "undo", [], cx, {
      guardBusy: true,
    });
  }

  commit(cx) {
    const msg = this.commitMessage.trim();
    if (!msg || this.busy || !this.status) return;
    const hasStaged = (this.status.staged?.length ?? 0) > 0;
    const hasAny = (this.status.all?.length ?? 0) > 0;
    if (!hasStaged && !hasAny) return;

    this.busy = true;
    this.mutationSeq++;
    this.banner = null;
    cx.spawn(async (cx) => {
      const release = await this.acquireOpLock();
      try {
        this.markWatchSuppression(900, null);
        const args = ["--message", msg];
        if (!hasStaged) args.push("--stage-all");
        await this.api("commit", args);
        this.markWatchSuppression(900, null);
        this.commitMessage = "";
        this.commitInput.set_value("");
        this.banner = "Committed changes";
        await this.refreshAfterMutation(cx);
      } catch (e) {
        this.banner = `Commit failed: ${e?.message ?? e}`;
      } finally {
        release();
        if (this.pendingOps === 0) {
          this.busy = false;
          await this.drainQueuedSync(cx);
        }
        cx.notify();
      }
    });
    cx.notify();
  }

  openInTui(repoReviewOnly, cx) {
    cx.spawn(async (cx) => {
      try {
        const apiScope = this.scope === "commits" ? "commit" : this.scope;
        const args = ["--scope", apiScope, "--preset", this.preset];
        if (!repoReviewOnly && this.selectedPath) {
          args.push("--path", this.selectedPath);
          const entry = this.activeFiles().find((f) => f.path === this.selectedPath);
          if (entry?.old_path) args.push("--old-path", entry.old_path);
          if (apiScope === "commit" && this.selectedCommit) {
            args.push("--commit", this.selectedCommit);
          }
        }
        const spec = await this.api("prepare-tui", args);
        const f = focused();
        const overlayId = props()?.overlay;
        if (!overlayId && f?.pane) {
          run("terminal.open", {
            place: "right",
            folder: spec.cwd,
            argv: spec.argv,
            name: spec.title,
          });
        } else {
          run("tab.new", {
            name: spec.title,
            folder: spec.cwd,
            argv: spec.argv,
          });
          if (overlayId) closeOverlay(overlayId);
        }
      } catch (e) {
        notify({
          title: "Cannot launch OmniDiff TUI",
          body: String(e?.message ?? e),
          level: "error",
        });
      }
      cx.notify();
    });
  }

  onKeyDown(e, cx) {
    if (this.typing) {
      if (e.key === "escape") {
        this.typing = false;
        this.handle.focus();
        cx.stop_propagation();
        cx.notify();
      }
      return;
    }
    const mod = e.modifiers?.control || e.modifiers?.alt || e.modifiers?.platform;
    if (mod) return;

    switch (e.key) {
      case "j":
      case "down":
        this.stepFile(1, cx);
        cx.stop_propagation();
        break;
      case "k":
      case "up":
        this.stepFile(-1, cx);
        cx.stop_propagation();
        break;
      case "n":
      case "]":
        this.stepChunk(1, cx);
        cx.stop_propagation();
        break;
      case "p":
      case "[":
        this.stepChunk(-1, cx);
        cx.stop_propagation();
        break;
      case "s":
        if (e.modifiers?.shift || e.key_char === "S") {
          if (this.selectedPath) this.stageFile(this.selectedPath, cx);
        } else {
          this.stageActiveChunk(cx);
        }
        cx.stop_propagation();
        break;
      case "S":
        if (this.selectedPath) this.stageFile(this.selectedPath, cx);
        cx.stop_propagation();
        break;
      case "u":
        if (e.modifiers?.shift || e.key_char === "U") {
          if (this.selectedPath) this.unstageFile(this.selectedPath, cx);
        } else {
          this.unstageActiveChunk(cx);
        }
        cx.stop_propagation();
        break;
      case "U":
        if (this.selectedPath) this.unstageFile(this.selectedPath, cx);
        cx.stop_propagation();
        break;
      case "x":
        this.revertActiveChunk(cx);
        cx.stop_propagation();
        break;
      case "v":
        this.toggleChunkReview(cx);
        cx.stop_propagation();
        break;
      case "m": {
        const c = this.currentChunk();
        if (c?.move_info?.target_chunk != null) {
          this.jumpToChunk(c.move_info.target_chunk, cx);
          cx.stop_propagation();
        }
        break;
      }
      case "z":
        this.undoLast(cx);
        cx.stop_propagation();
        break;
      case "t":
        this.openInTui(false, cx);
        cx.stop_propagation();
        break;
      case "tab":
        this.cycleViewMode(cx);
        cx.stop_propagation();
        break;
      case "w":
        this.toggleWrapLines(cx);
        cx.stop_propagation();
        break;
      case "left":
      case "h":
      case "H":
        this.nudgeScrollX(
          e.modifiers?.shift || e.key === "H" ? -240 : -80,
          cx
        );
        cx.stop_propagation();
        break;
      case "right":
      case "l":
      case "L":
        this.nudgeScrollX(
          e.modifiers?.shift || e.key === "L" ? 240 : 80,
          cx
        );
        cx.stop_propagation();
        break;
      case "0":
      case "home":
        if (!this.wrapLines) {
          const { maxScrollX } = this.diffLayoutMetrics();
          this.setScrollX(0, maxScrollX, cx);
          cx.stop_propagation();
        }
        break;
      case "$":
      case "end":
        if (!this.wrapLines) {
          const { maxScrollX } = this.diffLayoutMetrics();
          this.setScrollX(maxScrollX, maxScrollX, cx);
          cx.stop_propagation();
        }
        break;
      case "b":
        this.sidebarCollapsed = !this.sidebarCollapsed;
        cx.stop_propagation();
        cx.notify();
        break;
      case "r":
        this.refreshStatus(cx);
        cx.stop_propagation();
        break;
      case "escape": {
        const overlayId = props()?.overlay;
        if (overlayId) {
          closeOverlay(overlayId);
          cx.stop_propagation();
        }
        break;
      }
    }
  }

  async close(_cx) {
    if (!window() || !this.binPath) return;
    try {
      await exec(this.binPath, ["api", "cleanup", "--app-home", appHome()]);
    } catch {}
  }

  // ---- Rendering Helpers ---------------------------------------------------

  renderSegments(segs, t, pal) {
    return segs.map((seg) => {
      if (!seg.op) {
        return div().flex_none().whitespace_nowrap().child(seg.t);
      }
      const bg =
        seg.op === "i"
          ? pal.segI
          : seg.op === "d"
            ? pal.segD
            : seg.op === "u"
              ? pal.segU
              : pal.segM;
      const fg = seg.op === "m" ? t.muted : t.foreground;
      return div()
        .flex_none()
        .whitespace_nowrap()
        .rounded(2)
        .bg(bg)
        .text_color(fg)
        .child(seg.t);
    });
  }

  rowBgColor(tag, pal) {
    if (tag === "i") return pal.rowI;
    if (tag === "d") return pal.rowD;
    if (tag === "u") return pal.rowU;
    if (tag === "m") return pal.rowM;
    return null;
  }

  markerColor(marker, t) {
    if (marker === "+") return t.ansi2;
    if (marker === "-") return t.ansi1;
    if (marker === "~") return t.ansi3;
    if (marker === "⇄") return t.ansi4;
    return t.dim;
  }

  renderChunkBanner(row, t, pal) {
    const active = row.chunk_idx === this.activeChunk;
    return h_flex()
      .w_full()
      .h(ROW_H)
      .flex_none()
      .px(10)
      .gap(8)
      .items_center()
      .overflow_hidden()
      .bg(active ? t.selected : t.raised)
      .border_l(2)
      .border_color(active ? t.accent : t.border)
      .child(
        div()
          .flex_none()
          .text_size(10.5)
          .font_semibold()
          .whitespace_nowrap()
          .text_color(active ? t.foreground : t.muted)
          .child(row.text ?? "")
      )
      .when(Boolean(row.breadcrumb), (el) =>
        el.child(
          div()
            .min_w(0)
            .truncate()
            .text_size(10.5)
            .text_color(t.ansi4)
            .child(`@ ${row.breadcrumb}`)
        )
      )
      .when(Boolean(row.move_hint), (el) =>
        el.child(
          div()
            .flex_none()
            .px(5)
            .rounded(3)
            .bg(t.surface)
            .text_size(10)
            .whitespace_nowrap()
            .text_color(t.ansi6)
            .child(row.move_hint)
        )
      )
      .when(this.scope === "all" && Boolean(row.staged), (el) =>
        el.child(
          div()
            .flex_none()
            .px(5)
            .rounded(3)
            .bg(pal.stagedBg)
            .text_size(10)
            .whitespace_nowrap()
            .text_color(t.ansi2)
            .child("Staged")
        )
      )
      .when(Boolean(row.reviewed), (el) =>
        el.child(
          div()
            .flex_none()
            .px(5)
            .rounded(3)
            .bg(pal.reviewedBg)
            .text_size(10)
            .whitespace_nowrap()
            .text_color(t.ansi6)
            .child("✓ Reviewed")
        )
      );
  }

  renderElideBanner(row, t) {
    return h_flex()
      .w_full()
      .h(ROW_H)
      .flex_none()
      .px(12)
      .items_center()
      .bg(t.chrome)
      .text_color(t.dim)
      .text_size(10.5)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .child(row.text ?? "… unchanged lines …");
  }

  renderUnifiedRow(row, t, pal, gutterW, scrollX = 0) {
    if (row.kind === "chunk") return this.renderChunkBanner(row, t, pal);
    if (row.kind === "elide") return this.renderElideBanner(row, t);

    const active = row.chunk_idx != null && row.chunk_idx === this.activeChunk;
    const bg = this.rowBgColor(row.row_bg, pal);
    const marker = row.marker ?? " ";
    return h_flex()
      .w_full()
      .h(ROW_H)
      .flex_none()
      .items_center()
      .overflow_hidden()
      .when(Boolean(bg), (el) => el.bg(bg))
      .border_l(2)
      .border_color(active ? t.accent : "#00000000")
      .child(
        div()
          .w(gutterW)
          .flex_none()
          .px(3)
          .text_right()
          .whitespace_nowrap()
          .text_color(t.dim)
          .child(row.old_no != null ? String(row.old_no) : "")
      )
      .child(
        div()
          .w(gutterW)
          .flex_none()
          .px(3)
          .text_right()
          .whitespace_nowrap()
          .text_color(t.dim)
          .child(row.new_no != null ? String(row.new_no) : "")
      )
      .child(
        div()
          .w(15)
          .flex_none()
          .text_center()
          .text_color(this.markerColor(marker, t))
          .child(marker)
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .h_full()
          .overflow_hidden()
          .flex()
          .items_center()
          .child(
            h_flex()
              .flex_none()
              .pr(16)
              .items_center()
              .when(scrollX > 0, (el) => el.ml(-scrollX))
              .children(this.renderSegments(row.segs ?? [], t, pal))
          )
      );
  }

  renderSplitSide(cell, t, pal, gutterW, scrollX = 0) {
    if (!cell) {
      return h_flex().flex_1().min_w(0).h(ROW_H).bg(pal.emptySplit);
    }
    const bg = this.rowBgColor(cell.row_bg, pal);
    if (cell.pad) {
      return h_flex()
        .flex_1()
        .min_w(0)
        .h(ROW_H)
        .when(Boolean(bg), (el) => el.bg(bg));
    }
    return h_flex()
      .flex_1()
      .min_w(0)
      .h(ROW_H)
      .items_center()
      .overflow_hidden()
      .when(Boolean(bg), (el) => el.bg(bg))
      .child(
        div()
          .w(gutterW)
          .flex_none()
          .px(3)
          .text_right()
          .whitespace_nowrap()
          .text_color(t.dim)
          .child(cell.line_no != null ? String(cell.line_no) : "")
      )
      .child(
        div()
          .w(15)
          .flex_none()
          .text_center()
          .text_color(this.markerColor(cell.marker, t))
          .child(cell.marker)
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .h_full()
          .overflow_hidden()
          .flex()
          .items_center()
          .child(
            h_flex()
              .flex_none()
              .pr(16)
              .items_center()
              .when(scrollX > 0, (el) => el.ml(-scrollX))
              .children(this.renderSegments(cell.segs ?? [], t, pal))
          )
      );
  }

  renderSplitRow(row, t, pal, gutterW, scrollX = 0) {
    if (row.kind === "chunk") return this.renderChunkBanner(row, t, pal);
    if (row.kind === "elide") return this.renderElideBanner(row, t);

    const active = row.chunk_idx != null && row.chunk_idx === this.activeChunk;
    return h_flex()
      .w_full()
      .h(ROW_H)
      .flex_none()
      .items_center()
      .overflow_hidden()
      .border_l(2)
      .border_color(active ? t.accent : "#00000000")
      .child(this.renderSplitSide(row.left, t, pal, gutterW, scrollX))
      .child(div().w(1).h(ROW_H).flex_none().bg(t.border))
      .child(this.renderSplitSide(row.right, t, pal, gutterW, scrollX));
  }

  renderBinaryView(d, t) {
    const c = d.content;
    const isPic = c?.kind === "picture" || Boolean(c?.comparison) || Boolean(d.picture_media);

    return v_flex()
      .id("omnidiff-binary")
      .flex_1()
      .min_h(0)
      .overflow_y_scrollbar()
      .p(14)
      .gap(12)
      .when(isPic, (el) => {
        const comp = c?.comparison;
        const pct =
          comp?.total_pixels > 0
            ? ((comp.changed_pixels / comp.total_pixels) * 100).toFixed(2)
            : null;
        const bInfo = c?.before;
        const aInfo = c?.after;
        return el
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .justify_between()
              .child(
                v_flex()
                  .gap(2)
                  .child(
                    div()
                      .font_semibold()
                      .child("Content-Aware Picture Diff")
                  )
                  .child(
                    div()
                      .text_size(11.5)
                      .text_color(t.muted)
                      .child(
                        pct != null
                          ? `${comp.changed_pixels.toLocaleString()} / ${comp.total_pixels.toLocaleString()} pixels changed (${pct}%)${comp.layout_kept ? " · layout preserved" : ""}`
                          : "Image added, deleted, or resized"
                      )
                  )
              )
              .child(this.tuiActionPill("Inspect Pixel Diff in TUI", t))
          )
          .when(Boolean(d.picture_media), (pEl) =>
            pEl.child(
              h_flex()
                .items_stretch()
                .gap(10)
                .w_full()
                .child(
                  v_flex()
                    .flex_1()
                    .p(8)
                    .gap(6)
                    .rounded(8)
                    .border_1()
                    .border_color(t.border)
                    .bg(t.surface)
                    .child(
                      div()
                        .text_size(11)
                        .text_color(t.muted)
                        .child(
                          bInfo
                            ? `Before · ${bInfo.format} ${bInfo.width}×${bInfo.height} (${formatBytes(bInfo.bytes)})`
                            : "Before · (absent)"
                        )
                    )
                    .when(Boolean(d.picture_media?.before_rel), (im) =>
                      im.child(
                        image(d.picture_media.before_rel).max_w(360).h(180)
                      )
                    )
                )
                .child(
                  v_flex()
                    .flex_1()
                    .p(8)
                    .gap(6)
                    .rounded(8)
                    .border_1()
                    .border_color(t.border)
                    .bg(t.surface)
                    .child(
                      div()
                        .text_size(11)
                        .text_color(t.muted)
                        .child(
                          aInfo
                            ? `After · ${aInfo.format} ${aInfo.width}×${aInfo.height} (${formatBytes(aInfo.bytes)})`
                            : "After · (deleted)"
                        )
                    )
                    .when(Boolean(d.picture_media?.after_rel), (im) =>
                      im.child(
                        image(d.picture_media.after_rel).max_w(360).h(180)
                      )
                    )
                )
            )
          )
          .when(Boolean(comp?.regions?.length), (rEl) =>
            rEl.child(
              v_flex()
                .p(8)
                .gap(4)
                .rounded(8)
                .bg(t.surface)
                .border_1()
                .border_color(t.border)
                .child(
                  div()
                    .text_size(11)
                    .font_semibold()
                    .text_color(t.muted)
                    .child(`Changed Bounding Regions (${comp.regions.length})`)
                )
                .children(
                  comp.regions.slice(0, 8).map((reg, i) =>
                    div()
                      .text_size(11)
                      .text_color(t.dim)
                      .child(
                        `#${i + 1}: (${reg.x}, ${reg.y}) · ${reg.width}×${reg.height}px (${reg.changed_pixels} px)`
                      )
                  )
                )
            )
          );
      })
      .when(!isPic && c?.kind === "container", (el) => {
        const members = c.members ?? [];
        return el
          .child(
            h_flex()
              .items_center()
              .justify_between()
              .gap(8)
              .child(
                v_flex()
                  .gap(2)
                  .child(
                    div()
                      .font_semibold()
                      .child(`Structured ${c.family ?? "Container"} Diff`)
                  )
                  .child(
                    div()
                      .text_size(11.5)
                      .text_color(t.muted)
                      .child(
                        `${members.length} changed member${members.length === 1 ? "" : "s"} · ${c.unchanged ?? 0} unchanged`
                      )
                  )
              )
              .child(this.tuiActionPill("Open Visual Viewer in TUI", t))
          )
          .child(
            v_flex()
              .gap(4)
              .children(
                members.slice(0, 120).map((m, idx) => {
                  const col =
                    m.status === "added"
                      ? t.ansi2
                      : m.status === "removed"
                        ? t.ansi1
                        : t.ansi3;
                  let detail = "";
                  if (m.detail?.kind === "text") {
                    detail = `+${m.detail.added} −${m.detail.removed} lines`;
                  } else if (m.detail?.kind === "binary") {
                    detail = `${formatBytes(m.detail.before_bytes)} → ${formatBytes(m.detail.after_bytes)}`;
                  } else if (m.detail?.kind === "picture") {
                    detail = "visual diff";
                  }
                  return h_flex()
                    .id(`mem-${idx}`)
                    .px(10)
                    .h(26)
                    .gap(8)
                    .items_center()
                    .rounded(6)
                    .bg(t.surface)
                    .border_1()
                    .border_color(t.border)
                    .child(
                      div()
                        .w(58)
                        .flex_none()
                        .text_size(10.5)
                        .font_semibold()
                        .text_color(col)
                        .child(m.status.toUpperCase())
                    )
                    .child(div().flex_1().min_w(0).truncate().text_size(11.5).child(m.key))
                    .when(Boolean(detail), (de) =>
                      de.child(div().flex_none().text_size(11).text_color(t.dim).child(detail))
                    );
                })
              )
          );
      })
      .when(!isPic && c?.kind !== "container", (el) =>
        el
          .child(div().text_color(t.muted).child("Binary file changed"))
          .child(this.tuiActionPill("Inspect in OmniDiff TUI", t))
      );
  }

  tuiActionPill(label, t) {
    return h_flex()
      .id("btn-open-tui-card")
      .h(28)
      .px(10)
      .gap(6)
      .items_center()
      .rounded(7)
      .cursor_pointer()
      .bg(t.solid)
      .text_color(t.solid_foreground)
      .text_size(11.5)
      .on_click((_e, cx) => this.openInTui(false, cx))
      .child(svg(`${ICONS}/terminal.svg`).size(13).text_color(t.solid_foreground))
      .child(label);
  }

  renderHunkToolbar(t, pal) {
    const d = this.diff;
    if (!d) return null;
    const chunks = d.chunks ?? [];
    const cur = this.currentChunk();
    const editable = this.scope !== "commits";
    const isStaged = this.scope === "staged";
    const paneW = this.diffPaneWidth();
    const compactActions = paneW < 430;
    const font = this.codeFont();
    const stop = (_e, cx) => cx.stop_propagation();
    const fileEntry = this.activeFiles().find((f) => f.path === d.path);
    const canStageHunk =
      this.scope === "unstaged" ||
      (this.scope === "all" && (!fileEntry || Boolean(fileEntry.unstaged_part)));
    const summaryLabel = d.summary ? SUMMARY_LABELS[d.summary] ?? d.summary : null;

    const digits = String(Math.max(1, chunks.length)).length;
    const counterW = Math.max(38, (digits * 2 + 1) * 7 + 10);

    const actionBtn = (id, label, icon, color, tip, handler, opts = {}) => {
      const { active = false, width = null } = opts;
      const iconOnly = compactActions && Boolean(icon);
      return h_flex()
        .id(id)
        .h(24)
        .when(width != null, (el) => el.w(width).justify_center())
        .when(width == null, (el) => el.px(iconOnly ? 6 : 7))
        .gap(4)
        .flex_none()
        .items_center()
        .rounded(5)
        .cursor_pointer()
        .border_1()
        .border_color(active ? color : t.border)
        .bg(active ? withAlpha(color, "24") : t.surface)
        .text_color(color ?? t.foreground)
        .text_size(11)
        .whitespace_nowrap()
        .tooltip(tip)
        .hover((s) => s.bg(t.hover))
        .on_mouse_down("left", stop)
        .on_click((_e, cx) => {
          this.handle.focus();
          handler(cx);
        })
        .when(Boolean(icon), (el) =>
          el.child(svg(`${ICONS}/${icon}.svg`).size(11.5).text_color(color ?? t.foreground))
        )
        .when(!iconOnly, (el) => el.child(label));
    };

    const stageSlotW = compactActions ? 26 : 68;
    const revertSlotW = compactActions ? 26 : 60;
    const reviewSlotW = compactActions ? 26 : 74;
    const hasSemanticCounts =
      d.counts.insertions > 0 ||
      d.counts.deletions > 0 ||
      d.counts.updates > 0 ||
      d.counts.moves > 0;

    return h_flex()
      .h(34)
      .flex_none()
      .px(8)
      .gap(6)
      .items_center()
      .overflow_hidden()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .when(chunks.length > 0, (el) =>
        el.child(
          h_flex()
            .h(24)
            .px(1)
            .gap(1)
            .flex_none()
            .items_center()
            .rounded(6)
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .child(
              div()
                .id("hunk-prev")
                .w(24)
                .h(22)
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .rounded(4)
                .cursor_pointer()
                .text_color(t.muted)
                .tooltip("Previous hunk (p / [)")
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => {
                  this.handle.focus();
                  this.stepChunk(-1, cx);
                })
                .child(svg(`${ICONS}/chevron-left.svg`).size(13).text_color(t.muted))
            )
            .child(
              div()
                .w(counterW)
                .flex_none()
                .font_family(font)
                .text_size(11)
                .font_semibold()
                .text_center()
                .whitespace_nowrap()
                .text_color(t.foreground)
                .child(`${Math.min(this.activeChunk + 1, chunks.length)}/${chunks.length}`)
            )
            .child(
              div()
                .id("hunk-next")
                .w(24)
                .h(22)
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .rounded(4)
                .cursor_pointer()
                .text_color(t.muted)
                .tooltip("Next hunk (n / ])")
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => {
                  this.handle.focus();
                  this.stepChunk(1, cx);
                })
                .child(svg(`${ICONS}/chevron-right.svg`).size(13).text_color(t.muted))
            )
        )
      )
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .gap(6)
          .items_center()
          .overflow_hidden()
          .when(paneW >= 380 && Boolean(d.language), (el) =>
            el.child(
              div()
                .flex_none()
                .px(5)
                .py(1)
                .rounded(4)
                .bg(t.raised)
                .text_size(10)
                .whitespace_nowrap()
                .text_color(t.muted)
                .child(d.language)
            )
          )
          .when(paneW >= 440 && Boolean(summaryLabel), (el) =>
            el.child(
              div()
                .flex_none()
                .px(5)
                .py(1)
                .rounded(4)
                .bg(pal.summaryBg)
                .text_size(10)
                .whitespace_nowrap()
                .text_color(t.ansi4)
                .child(summaryLabel)
            )
          )
          .when(paneW >= 540 && hasSemanticCounts, (el) =>
            el.child(
              h_flex()
                .flex_none()
                .gap(5)
                .items_center()
                .text_size(10.5)
                .when(d.counts.insertions > 0, (x) =>
                  x.child(div().whitespace_nowrap().text_color(t.ansi2).child(`+${d.counts.insertions}`))
                )
                .when(d.counts.deletions > 0, (x) =>
                  x.child(div().whitespace_nowrap().text_color(t.ansi1).child(`−${d.counts.deletions}`))
                )
                .when(d.counts.updates > 0, (x) =>
                  x.child(div().whitespace_nowrap().text_color(t.ansi3).child(`~${d.counts.updates}`))
                )
                .when(d.counts.moves > 0, (x) =>
                  x.child(div().whitespace_nowrap().text_color(t.ansi4).child(`⇄${d.counts.moves}`))
                )
            )
          )
      )
      .when(chunks.length > 0, (el) =>
        el.child(
          h_flex()
            .gap(5)
            .flex_none()
            .items_center()
            .when(Boolean(cur?.move_info?.target_chunk != null), (mEl) =>
              mEl.child(
                actionBtn(
                  "hunk-jump-move",
                  compactActions ? "⇄" : "Move",
                  null,
                  t.ansi6,
                  "Jump to moved counterpart (m)",
                  (cx) => this.jumpToChunk(cur.move_info.target_chunk, cx)
                )
              )
            )
            .when(editable && !isStaged && Boolean(cur?.patchable), (sEl) =>
              sEl
                .when(this.scope === "all" && Boolean(cur?.staged), (unEl) =>
                  unEl.child(
                    actionBtn(
                      "hunk-unstage",
                      "Unstage",
                      "unstage",
                      t.ansi3,
                      "Unstage this hunk from index (u)",
                      (cx) => this.unstageActiveChunk(cx),
                      { width: stageSlotW }
                    )
                  )
                )
                .when(!(this.scope === "all" && Boolean(cur?.staged)) && canStageHunk, (stEl) =>
                  stEl.child(
                    actionBtn(
                      "hunk-stage",
                      "Stage",
                      "stage",
                      t.ansi2,
                      "Accept / stage this hunk to Git index (s)",
                      (cx) => this.stageActiveChunk(cx),
                      { width: stageSlotW }
                    )
                  )
                )
                .child(
                  actionBtn(
                    "hunk-revert",
                    "Revert",
                    "revert",
                    t.ansi1,
                    "Reject / revert this hunk in working tree (x · reversible via Undo)",
                    (cx) => this.revertActiveChunk(cx),
                    { width: revertSlotW }
                  )
                )
            )
            .when(editable && isStaged && Boolean(cur?.patchable), (uEl) =>
              uEl.child(
                actionBtn(
                  "hunk-unstage",
                  "Unstage",
                  "unstage",
                  t.ansi3,
                  "Unstage this hunk from index (u)",
                  (cx) => this.unstageActiveChunk(cx),
                  { width: stageSlotW }
                )
              )
            )
            .when(editable, (rEl) =>
              rEl.child(
                actionBtn(
                  "hunk-review",
                  cur?.reviewed ? "Reviewed" : "Review",
                  "check",
                  cur?.reviewed ? t.ansi6 : t.muted,
                  "Mark hunk reviewed (v or right-click row)",
                  (cx) => this.toggleChunkReview(cx),
                  { active: Boolean(cur?.reviewed), width: reviewSlotW }
                )
              )
            )
        )
      )
      .when(chunks.length === 0 && editable, (el) =>
        el
          .when(!isStaged && (!fileEntry || Boolean(fileEntry.unstaged_part)), (stEl) =>
            stEl.child(
              actionBtn(
                "file-stage-toolbar",
                compactActions ? "Stage" : "Stage File",
                "stage",
                t.ansi2,
                "Stage file to Git index (s / S)",
                (cx) => this.stageFile(d.path, cx)
              )
            )
          )
          .when(
            isStaged ||
              (this.scope === "all" &&
                Boolean(fileEntry?.staged_part) &&
                !fileEntry?.unstaged_part),
            (unEl) =>
              unEl.child(
                actionBtn(
                  "file-unstage-toolbar",
                  compactActions ? "Unstage" : "Unstage File",
                  "unstage",
                  t.ansi3,
                  "Unstage file from index (u / U)",
                  (cx) => this.unstageFile(d.path, cx)
                )
              )
          )
      );
  }

  renderFileRow(f, t) {
    const selected = this.selectedPath === f.path;
    const parts = f.path.split("/");
    const name = parts.pop();
    const statusColor =
      f.status === "A" || f.status === "?"
        ? t.ansi2
        : f.status === "D" || f.status === "U"
          ? t.ansi1
          : f.status === "R"
            ? t.ansi4
            : t.ansi3;

    const miniBtn = (id, icon, tip, color, onClick) =>
      div()
        .id(id)
        .size(19)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .rounded(4)
        .text_color(color)
        .tooltip(tip)
        .hover((s) => s.bg(t.raised))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((e, cx) => {
          cx.stop_propagation();
          onClick(e, cx);
        })
        .child(svg(`${ICONS}/${icon}.svg`).size(11).text_color(color));

    return h_flex()
      .id(`file-${f.path}`)
      .h(27)
      .flex_none()
      .px(7)
      .gap(6)
      .items_center()
      .rounded(6)
      .cursor_pointer()
      .when(selected, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.pickFile(f.path, cx))
      .child(
        div()
          .w(13)
          .flex_none()
          .text_size(10.5)
          .font_semibold()
          .text_color(statusColor)
          .child(f.status)
      )
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .items_center()
          .when(Boolean(f.reviewed), (el) =>
            el.child(div().mr(4).text_size(10).text_color(t.ansi2).child("✓"))
          )
          .child(
            div()
              .text_color(t.dim)
              .text_size(11.5)
              .truncate()
              .child(parts.length ? parts.join("/") + "/" : "")
          )
          .child(
            div()
              .min_w(0)
              .text_size(12)
              .truncate()
              .text_color(f.reviewed ? t.muted : t.foreground)
              .child(name)
          )
      )
      .when(f.add > 0, (el) =>
        el.child(div().flex_none().text_size(10.5).text_color(t.ansi2).child(`+${f.add}`))
      )
      .when(f.del > 0, (el) =>
        el.child(div().flex_none().text_size(10.5).text_color(t.ansi1).child(`−${f.del}`))
      )
      .when(this.scope !== "commits", (el) =>
        el
          .when(this.scope !== "staged" && f.unstaged_part, (x) =>
            x.child(
              miniBtn(`st-${f.path}`, "stage", "Stage file (S)", t.ansi2, (_e, cx) =>
                this.stageFile(f.path, cx)
              )
            )
          )
          .when(this.scope === "staged" || (this.scope === "all" && f.staged_part && !f.unstaged_part), (x) =>
            x.child(
              miniBtn(`un-${f.path}`, "unstage", "Unstage file (U)", t.ansi3, (_e, cx) =>
                this.unstageFile(f.path, cx)
              )
            )
          )
          .when(this.scope !== "staged", (x) =>
            x.child(
              miniBtn(`rv-${f.path}`, "revert", "Discard file changes (Undoable)", t.dim, (_e, cx) =>
                this.discardFile(f.path, cx)
              )
            )
          )
      );
  }

  renderSidebarOrList(t, fullHeight) {
    const files = this.activeFiles();
    const commits = this.status?.commits ?? [];
    const st = this.status;

    const scopeTab = (id, label, count) => {
      const active = this.scope === id;
      return h_flex()
        .id(`scope-${id}`)
        .h(23)
        .px(5.5)
        .gap(3)
        .flex_none()
        .items_center()
        .rounded(5)
        .cursor_pointer()
        .whitespace_nowrap()
        .bg(active ? t.selected : "#00000000")
        .text_color(active ? t.foreground : t.muted)
        .text_size(10.5)
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.switchScope(id, cx))
        .child(label)
        .when(count != null, (el) =>
          el.child(div().text_size(10).text_color(t.dim).child(String(count)))
        );
    };

    const hasUnstagedAny = (st?.unstaged?.length ?? 0) > 0;
    const hasStagedAny = (st?.staged?.length ?? 0) > 0;
    const batchRow =
      this.scope === "all" && (hasUnstagedAny || hasStagedAny)
        ? h_flex()
            .px(8)
            .py(4)
            .justify_between()
            .items_center()
            .gap(4)
            .border_b(1)
            .border_color(t.border)
            .child(div().text_size(10.5).text_color(t.dim).child("Changes"))
            .child(
              h_flex()
                .gap(4)
                .items_center()
                .when(hasUnstagedAny, (el) =>
                  el.child(
                    div()
                      .id("batch-stage-all")
                      .px(6)
                      .py(1)
                      .rounded(4)
                      .cursor_pointer()
                      .bg(t.surface)
                      .border_1()
                      .border_color(t.border)
                      .text_size(10.5)
                      .text_color(t.ansi2)
                      .hover((s) => s.bg(t.hover))
                      .on_click((_e, cx) =>
                        this.runMutation("Staged all files", "stage-all", [], cx)
                      )
                      .child("+ Stage All")
                  )
                )
                .when(hasStagedAny, (el) =>
                  el.child(
                    div()
                      .id("batch-unstage-all")
                      .px(6)
                      .py(1)
                      .rounded(4)
                      .cursor_pointer()
                      .bg(t.surface)
                      .border_1()
                      .border_color(t.border)
                      .text_size(10.5)
                      .text_color(t.ansi3)
                      .hover((s) => s.bg(t.hover))
                      .on_click((_e, cx) =>
                        this.runMutation("Unstaged all files", "unstage-all", [], cx)
                      )
                      .child("− Unstage All")
                  )
                )
            )
        : this.scope === "unstaged" && hasUnstagedAny
        ? h_flex()
            .px(8)
            .py(4)
            .justify_between()
            .items_center()
            .border_b(1)
            .border_color(t.border)
            .child(div().text_size(10.5).text_color(t.dim).child("Working tree"))
            .child(
              div()
                .id("batch-stage-all")
                .px(6)
                .py(1)
                .rounded(4)
                .cursor_pointer()
                .bg(t.surface)
                .border_1()
                .border_color(t.border)
                .text_size(10.5)
                .text_color(t.ansi2)
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => this.runMutation("Staged all files", "stage-all", [], cx))
                .child("+ Stage All")
            )
        : this.scope === "staged" && hasStagedAny
          ? h_flex()
              .px(8)
              .py(4)
              .justify_between()
              .items_center()
              .border_b(1)
              .border_color(t.border)
              .child(div().text_size(10.5).text_color(t.dim).child("Index (staged)"))
              .child(
                div()
                  .id("batch-unstage-all")
                  .px(6)
                  .py(1)
                  .rounded(4)
                  .cursor_pointer()
                  .bg(t.surface)
                  .border_1()
                  .border_color(t.border)
                  .text_size(10.5)
                  .text_color(t.ansi3)
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) =>
                    this.runMutation("Unstaged all files", "unstage-all", [], cx)
                  )
                  .child("− Unstage All")
              )
          : null;

    const sidebarW = this.size.width >= 980 ? 276 : 258;
    const maxStackedH = Math.max(96, Math.min(200, Math.round(this.size.height * 0.3)));

    return v_flex()
      .when(fullHeight, (el) =>
        el.w(sidebarW).flex_none().h_full().border_r(1).border_color(t.border)
      )
      .when(!fullHeight, (el) =>
        el
          .w_full()
          .flex_none()
          .h(Math.min(maxStackedH, Math.max(76, files.length * 28 + 44)))
          .border_b(1)
          .border_color(t.border)
      )
      .min_h(0)
      .child(
        h_flex()
          .h(31)
          .flex_none()
          .px(6)
          .gap(2)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .overflow_x_scrollbar()
          .child(scopeTab("all", "All", st?.all?.length ?? 0))
          .child(scopeTab("unstaged", "Unstaged", st?.unstaged?.length ?? 0))
          .child(scopeTab("staged", "Staged", st?.staged?.length ?? 0))
          .child(scopeTab("commits", "Commits", null))
      )
      .when(Boolean(batchRow), (el) => el.child(batchRow))
      .when(this.scope === "commits", (el) =>
        el.child(
          v_flex()
            .id("omnidiff-commits")
            .flex_none()
            .h(fullHeight ? 170 : 84)
            .overflow_y_scrollbar()
            .p(5)
            .border_b(1)
            .border_color(t.border)
            .children(
              commits.map((c) =>
                h_flex()
                  .id(`cm-${c.hash}`)
                  .h(24)
                  .flex_none()
                  .px(7)
                  .gap(6)
                  .items_center()
                  .rounded(5)
                  .cursor_pointer()
                  .when(this.selectedCommit === c.hash, (x) => x.bg(t.selected))
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => this.selectCommit(c.hash, cx))
                  .child(
                    div().flex_none().text_size(10.5).text_color(t.ansi4).child(c.short)
                  )
                  .child(div().flex_1().min_w(0).truncate().text_size(11.5).child(c.subject))
              )
            )
        )
      )
      .child(
        v_flex()
          .id("omnidiff-files")
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .p(5)
          .children(files.map((f) => this.renderFileRow(f, t)))
          .when(!files.length, (el) =>
            el.child(
              div()
                .p(10)
                .text_size(11.5)
                .text_color(t.dim)
                .child(
                  this.error ||
                    (this.loadingStatus
                      ? "Scanning repository…"
                      : this.scope === "staged"
                        ? "Nothing staged in index"
                        : "Working tree clean")
                )
            )
          )
      );
  }

  renderCompactFileBar(t) {
    const files = this.activeFiles();
    const stop = (_e, cx) => cx.stop_propagation();
    const curIdx = this.selectedPath
      ? files.findIndex((f) => f.path === this.selectedPath)
      : -1;
    const curName = this.selectedPath
      ? this.selectedPath.split("/").pop()
      : files.length
        ? "Select file"
        : "Clean";
    const scopes = ["all", "unstaged", "staged", "commits"];
    const scopeLabel =
      this.scope === "all"
        ? `All (${this.status?.all?.length ?? 0})`
        : this.scope === "unstaged"
          ? `Unstaged (${this.status?.unstaged?.length ?? 0})`
          : this.scope === "staged"
            ? `Staged (${this.status?.staged?.length ?? 0})`
            : "Commits";

    return h_flex()
      .h(29)
      .w_full()
      .flex_none()
      .px(8)
      .gap(6)
      .items_center()
      .bg(t.surface)
      .border_b(1)
      .border_color(t.border)
      .child(
        div()
          .id("compact-scope-cycle")
          .px(6)
          .py(1)
          .flex_none()
          .rounded(4)
          .cursor_pointer()
          .bg(t.raised)
          .border_1()
          .border_color(t.border)
          .text_size(10.5)
          .whitespace_nowrap()
          .text_color(t.muted)
          .tooltip("Cycle scope (All / Unstaged / Staged / Commits)")
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", stop)
          .on_click((_e, cx) => {
            const next = scopes[(scopes.indexOf(this.scope) + 1) % scopes.length];
            this.switchScope(next, cx);
          })
          .child(scopeLabel)
      )
      .when(files.length > 0, (el) =>
        el
          .child(
            div()
              .id("compact-file-prev")
              .size(22)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .rounded(4)
              .cursor_pointer()
              .tooltip("Previous file (k)")
              .hover((s) => s.bg(t.hover))
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => this.stepFile(-1, cx))
              .child(svg(`${ICONS}/chevron-left.svg`).size(12).text_color(t.muted))
          )
          .child(
            div()
              .id("compact-file-expand")
              .flex_1()
              .min_w(0)
              .cursor_pointer()
              .truncate()
              .text_size(11.5)
              .font_semibold()
              .text_color(t.foreground)
              .tooltip(`${this.selectedPath ?? ""} — click to expand file list (b)`)
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => {
                this.sidebarCollapsed = false;
                cx.notify();
              })
              .child(curName)
          )
          .child(
            div()
              .flex_none()
              .text_size(10.5)
              .whitespace_nowrap()
              .text_color(t.dim)
              .child(`${Math.max(1, curIdx + 1)}/${files.length}`)
          )
          .child(
            div()
              .id("compact-file-next")
              .size(22)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .rounded(4)
              .cursor_pointer()
              .tooltip("Next file (j)")
              .hover((s) => s.bg(t.hover))
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => this.stepFile(1, cx))
              .child(svg(`${ICONS}/chevron-right.svg`).size(12).text_color(t.muted))
          )
      )
      .when(!files.length, (el) =>
        el.child(div().flex_1().text_size(11).text_color(t.dim).truncate().child(curName))
      );
  }

  renderHorizontalScrollbar(metrics, effectiveScrollX, t) {
    const { paneW, codeViewportW, codeContentW, maxScrollX } = metrics;
    const font = this.codeFont();
    const stop = (_e, cx) => cx.stop_propagation();
    const trackAvail = Math.max(80, paneW - 142);
    const thumbW = Math.max(
      34,
      Math.min(
        Math.max(38, Math.floor(trackAvail * 0.7)),
        Math.round((codeViewportW / Math.max(1, codeContentW)) * trackAvail)
      )
    );
    const halfThumb = Math.round(thumbW / 2);
    const offsetCols = Math.round(effectiveScrollX / CHAR_PX);
    const overflowCols = Math.max(1, Math.ceil(maxScrollX / CHAR_PX));

    return h_flex()
      .id("omnidiff-hscroll-bar")
      .h(20)
      .w_full()
      .flex_none()
      .px(6)
      .gap(4)
      .items_center()
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .on_mouse_down("left", stop)
      .on_scroll_wheel((e, cx) =>
        this.onDiffScrollWheel(e, maxScrollX, cx, true)
      )
      .child(
        div()
          .id("hscroll-left")
          .size(16)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded(3)
          .cursor_pointer()
          .tooltip("Scroll left (← / h)")
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            this.handle.focus();
            this.nudgeScrollX(-180, cx);
          })
          .child(svg(`${ICONS}/chevron-left.svg`).size(11).text_color(t.muted))
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .h(16)
          .flex()
          .items_center()
          .child(
            Slider.new(this.hScrollSlider)
              .w_full()
              .child(
                SliderTrack.new(this.hScrollSlider)
                  .flex()
                  .items_center()
                  .h(16)
                  .w_full()
                  .px(halfThumb)
                  .cursor_pointer()
                  .child(
                    SliderIndicator.new(this.hScrollSlider)
                      .relative()
                      .w_full()
                      .h(5)
                      .rounded(3)
                      .bg(t.surface)
                      .range_style((fill) => fill.bg("#00000000"))
                      .child(
                        SliderThumb.new(this.hScrollSlider)
                          .w(thumbW)
                          .h(8)
                          .rounded(4)
                          .bg(t.muted)
                          .hover((s) => s.bg(t.foreground))
                          .ml(-halfThumb)
                          .cursor_pointer()
                      )
                  )
              )
          )
      )
      .child(
        div()
          .id("hscroll-right")
          .size(16)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded(3)
          .cursor_pointer()
          .tooltip("Scroll right (→ / l)")
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            this.handle.focus();
            this.nudgeScrollX(180, cx);
          })
          .child(svg(`${ICONS}/chevron-right.svg`).size(11).text_color(t.muted))
      )
      .child(
        div()
          .id("hscroll-col-reset")
          .w(52)
          .flex_none()
          .font_family(font)
          .text_size(9.5)
          .text_right()
          .whitespace_nowrap()
          .cursor_pointer()
          .text_color(offsetCols > 0 ? t.foreground : t.dim)
          .tooltip(
            offsetCols > 0
              ? `Scrolled +${offsetCols} cols — click to reset to start (0)`
              : `+${overflowCols} more cols to the right — scroll or drag bar`
          )
          .on_click((_e, cx) => {
            this.handle.focus();
            this.setScrollX(0, maxScrollX, cx);
          })
          .child(offsetCols > 0 ? `+${offsetCols}ch` : `→+${overflowCols}ch`)
      )
      .child(
        div()
          .id("hscroll-wrap-pill")
          .px(5)
          .h(15)
          .flex_none()
          .flex()
          .items_center()
          .rounded(3)
          .cursor_pointer()
          .bg(t.surface)
          .border_1()
          .border_color(t.border)
          .text_size(9.5)
          .whitespace_nowrap()
          .text_color(t.muted)
          .tooltip("Soft-wrap long lines instead of horizontal scroll (w)")
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => {
            this.handle.focus();
            this.toggleWrapLines(cx);
          })
          .child("Wrap")
      );
  }

  renderDiffPane(t, pal) {
    const d = this.diff;
    const metrics = this.diffLayoutMetrics();
    const { mode, gutterW, maxScrollX } = metrics;
    const font = this.codeFont();

    if (!d) {
      return v_flex()
        .flex_1()
        .h_full()
        .min_w(0)
        .min_h(0)
        .when(this.sidebarCollapsed, (el) => el.child(this.renderCompactFileBar(t)))
        .child(
          v_flex()
            .flex_1()
            .w_full()
            .min_h(0)
            .items_center()
            .justify_center()
            .gap(8)
            .p(16)
            .child(
              div()
                .text_size(12.5)
                .text_color(t.dim)
                .child(
                  this.error ||
                    (this.loadingDiff
                      ? "Computing AST diff…"
                      : this.activeFiles().length
                        ? "Select a file to inspect"
                        : "No uncommitted changes")
                )
            )
            .when(Boolean(this.status?.root), (el) =>
              el.child(
                h_flex()
                  .id("btn-empty-tui-review")
                  .h(28)
                  .px(10)
                  .gap(6)
                  .items_center()
                  .rounded(7)
                  .cursor_pointer()
                  .border_1()
                  .border_color(t.border)
                  .bg(t.surface)
                  .text_size(11.5)
                  .text_color(t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => this.openInTui(true, cx))
                  .child(svg(`${ICONS}/terminal.svg`).size(13).text_color(t.muted))
                  .child("Open OmniDiff Git Review TUI")
              )
            )
        );
    }

    const toolbar = this.renderHunkToolbar(t, pal);
    if (d.binary) {
      return v_flex()
        .flex_1()
        .h_full()
        .min_w(0)
        .min_h(0)
        .when(this.sidebarCollapsed, (el) => el.child(this.renderCompactFileBar(t)))
        .when(Boolean(toolbar), (el) => el.child(toolbar))
        .child(this.renderBinaryView(d, t));
    }

    const { rows } = this.resolvedRowsAndChunkMap(metrics);
    const effectiveScrollX = maxScrollX > 0 ? Math.min(this.scrollX, maxScrollX) : 0;

    return v_flex()
      .flex_1()
      .h_full()
      .min_w(0)
      .min_h(0)
      .when(this.sidebarCollapsed, (el) => el.child(this.renderCompactFileBar(t)))
      .when(Boolean(toolbar), (el) => el.child(toolbar))
      .child(
        div()
          .id("omnidiff-viewport")
          .flex_1()
          .min_h(0)
          .relative()
          .overflow_hidden()
          .font_family(font)
          .text_size(11.5)
          .on_scroll_wheel((e, cx) =>
            this.onDiffScrollWheel(e, maxScrollX, cx, false)
          )
          .child(
            v_virtual_list(
              "omnidiff-rows",
              rows.length,
              ROW_H,
              (i) => rows[i]?.key ?? String(i),
              (range) =>
                rows
                  .slice(range.start, range.end)
                  .map((row) =>
                    mode === "split"
                      ? this.renderSplitRow(row, t, pal, gutterW, effectiveScrollX)
                      : this.renderUnifiedRow(row, t, pal, gutterW, effectiveScrollX)
                  )
            )
              .size_full()
              .track_scroll(this.diffScroll)
              .on_item_click((key, cx) => this.handleRowClick(key, cx))
              .on_item_secondary_click((key, _e, cx) =>
                this.handleRowRightClick(key, cx)
              )
          )
          .child(
            Scrollbar.vertical("omnidiff-rows")
              .viewport_from_layout()
              .absolute()
              .inset_0()
          )
      )
      .when(!this.wrapLines && maxScrollX > 0, (el) =>
        el.child(this.renderHorizontalScrollbar(metrics, effectiveScrollX, t))
      );
  }

  renderHeader(t, pal) {
    const overlayId = props()?.overlay;
    const mode = this.effectiveViewMode();
    const narrowHeader = this.size.width < 440;
    const ultraNarrow = this.size.width < 360;
    const undoCount = this.status?.undo_count ?? 0;
    const stop = (_e, cx) => cx.stop_propagation();

    const iconBtn = (id, icon, tip, onClick, active = false) =>
      div()
        .id(id)
        .size(25)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .rounded(6)
        .cursor_pointer()
        .bg(active ? t.selected : "#00000000")
        .text_color(active ? t.foreground : t.muted)
        .tooltip(tip)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", stop)
        .on_click((_e, cx) => {
          this.handle.focus();
          onClick(cx);
        })
        .child(
          svg(`${ICONS}/${icon}.svg`)
            .size(13.5)
            .text_color(active ? t.foreground : t.muted)
        );

    return h_flex()
      .h(40)
      .flex_none()
      .px(narrowHeader ? 9 : 12)
      .gap(narrowHeader ? 4 : 6)
      .items_center()
      .overflow_hidden()
      .border_b(1)
      .border_color(t.border)
      .bg(t.chrome)
      .child(svg(`${ICONS}/omnidiff.svg`).size(15).text_color(t.accent))
      .when(!ultraNarrow, (el) =>
        el.child(div().flex_none().font_semibold().whitespace_nowrap().child("OmniDiff"))
      )
      .when(Boolean(this.status?.branch), (el) =>
        el.child(
          div()
            .px(6)
            .py(1)
            .rounded(4)
            .border_1()
            .border_color(t.border)
            .text_size(10.5)
            .text_color(t.muted)
            .truncate()
            .max_w(narrowHeader ? 84 : 140)
            .child(this.status.branch)
        )
      )
      .when(!this.status?.omnidiff_bin && Boolean(this.status), (el) =>
        el.child(
          div()
            .flex_none()
            .px(5)
            .py(1)
            .rounded(4)
            .bg(pal.fallbackBg)
            .text_size(10)
            .text_color(t.ansi3)
            .child("fallback")
        )
      )
      .child(div().flex_1().min_w(0))
      .when(undoCount > 0, (el) =>
        el.child(
          h_flex()
            .id("btn-undo")
            .h(24)
            .px(narrowHeader ? 6 : 7)
            .gap(4)
            .flex_none()
            .items_center()
            .rounded(5)
            .cursor_pointer()
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .text_size(11)
            .whitespace_nowrap()
            .text_color(t.foreground)
            .tooltip(
              `Undo: ${this.status?.undo_top?.label ?? "last discard"} (z)`
            )
            .hover((s) => s.bg(t.hover))
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => {
              this.handle.focus();
              this.undoLast(cx);
            })
            .child(svg(`${ICONS}/undo.svg`).size(12).text_color(t.foreground))
            .child(narrowHeader ? String(undoCount) : `Undo (${undoCount})`)
        )
      )
      .child(
        div()
          .id("btn-preset")
          .h(24)
          .px(narrowHeader ? 6 : 7)
          .flex_none()
          .flex()
          .items_center()
          .rounded(5)
          .cursor_pointer()
          .bg(t.surface)
          .border_1()
          .border_color(t.border)
          .text_size(10.5)
          .whitespace_nowrap()
          .text_color(t.muted)
          .tooltip("Cycle OmniDiff render preset (Default / Minimal / Full)")
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", stop)
          .on_click((_e, cx) => {
            this.handle.focus();
            this.cyclePreset(cx);
          })
          .child(
            this.preset === "minimal"
              ? narrowHeader
                ? "Min"
                : "Minimal"
              : this.preset === "full"
                ? "Full"
                : narrowHeader
                  ? "Auto"
                  : "Auto preset"
          )
      )
      .child(
        iconBtn(
          "btn-wrap-lines",
          "wrap",
          this.wrapLines
            ? "Soft line wrap enabled — click for horizontal scroll (w)"
            : "Soft-wrap long lines to fit pane width (w)",
          (cx) => this.toggleWrapLines(cx),
          this.wrapLines
        )
      )
      .child(
        iconBtn(
          "btn-view-mode",
          mode === "split" ? "split" : "unified",
          `Switch to ${mode === "split" ? "Unified" : "Side-by-Side"} view (Tab)`,
          (cx) => this.cycleViewMode(cx),
          mode === "split"
        )
      )
      .child(
        iconBtn(
          "btn-toggle-files",
          this.sidebarCollapsed ? "chevron-right" : "chevron-left",
          this.sidebarCollapsed ? "Show file list (b)" : "Collapse file list (b)",
          (cx) => {
            this.sidebarCollapsed = !this.sidebarCollapsed;
            cx.notify();
          },
          !this.sidebarCollapsed
        )
      )
      .child(
        iconBtn(
          "btn-open-tui",
          "terminal",
          "Open interactive OmniDiff TUI with Kitty graphics (t)",
          (cx) => this.openInTui(false, cx)
        )
      )
      .child(
        iconBtn("btn-refresh", "refresh", "Refresh status (r)", (cx) =>
          this.refreshStatus(cx)
        )
      )
      .when(Boolean(overlayId), (el) =>
        el.child(
          iconBtn("btn-close-overlay", "close", "Close window (Esc)", () =>
            closeOverlay(overlayId)
          )
        )
      );
  }

  renderFooter(t) {
    const stagedCount = this.status?.staged?.length ?? 0;
    const allCount = this.status?.all?.length ?? 0;
    const canCommit =
      Boolean(this.commitMessage.trim()) &&
      !this.busy &&
      (stagedCount > 0 || allCount > 0);
    const btnLabel = this.busy
      ? "Working…"
      : stagedCount > 0
        ? `Commit staged (${stagedCount})`
        : `Commit all (${allCount})`;

    return v_flex()
      .flex_none()
      .border_t(1)
      .border_color(t.border)
      .bg(t.chrome)
      .when(Boolean(this.banner), (el) =>
        el.child(
          h_flex()
            .px(10)
            .py(4)
            .justify_between()
            .items_center()
            .bg(t.raised)
            .border_b(1)
            .border_color(t.border)
            .child(div().text_size(11).text_color(t.muted).truncate().child(this.banner))
            .child(
              div()
                .id("dismiss-banner")
                .cursor_pointer()
                .text_size(10.5)
                .text_color(t.dim)
                .on_click((_e, cx) => {
                  this.banner = null;
                  cx.notify();
                })
                .child("×")
            )
        )
      )
      .child(
        h_flex()
          .p(8)
          .gap(8)
          .items_center()
          .child(
            div()
              .id("omnidiff-commit-box")
              .flex_1()
              .min_w(0)
              .h(30)
              .px(9)
              .flex()
              .items_center()
              .rounded(7)
              .bg(t.background)
              .border_1()
              .border_color(this.typing ? t.accent : t.border)
              .cursor_text()
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .child(
                Input.new(this.commitInput)
                  .h_full()
                  .text_size(12)
                  .text_color(t.foreground)
              )
          )
          .child(
            div()
              .id("omnidiff-commit-btn")
              .h(30)
              .px(12)
              .flex_none()
              .flex()
              .items_center()
              .rounded(7)
              .bg(canCommit ? t.solid : t.raised)
              .text_color(canCommit ? t.solid_foreground : t.dim)
              .text_size(11.5)
              .when(canCommit, (el) => el.cursor_pointer())
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => this.commit(cx))
              .child(btnLabel)
          )
      );
  }

  render(cx) {
    if (window() && JSON.stringify(currentLocation()) !== this.contextKey && !this.loadingStatus) {
      this.refreshStatus(cx, true);
    }

    const t = theme();
    const pal = buildPalette(t);
    const wide = this.isWide();

    return v_flex()
      .id("omnidiff-root")
      .size_full()
      .min_h(0)
      .rounded(10)
      .border_1()
      .border_color(t.border)
      .overflow_hidden()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(13)
      .track_focus(this.handle)
      .on_size_change((size, cx) => {
        if (
          Math.abs(size.width - this.size.width) > 2 ||
          Math.abs(size.height - this.size.height) > 2
        ) {
          this.size = size;
          cx.notify();
        }
      })
      .on_key_down((e, cx) => this.onKeyDown(e, cx))
      .child(this.renderHeader(t, pal))
      .child(
        (wide ? h_flex().items_stretch() : v_flex())
          .id("omnidiff-body")
          .flex_1()
          .min_w(0)
          .min_h(0)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .when(!this.sidebarCollapsed, (el) =>
            el.child(this.renderSidebarOrList(t, wide))
          )
          .child(this.renderDiffPane(t, pal))
      )
      .when(this.scope !== "commits", (el) => el.child(this.renderFooter(t)));
  }
}
