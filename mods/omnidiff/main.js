// OmniDiff for Herdr — Thin GPUI presenter backed by the native Rust `herdr-omnidiff` engine.
import { View, div, svg, image } from "gpui-kit";
import {
  v_flex,
  h_flex,
  InputState,
  Input,
  Scrollbar,
  ScrollHandle,
  SliderState,
  Slider,
  SliderTrack,
  SliderIndicator,
  SliderThumb,
  v_virtual_list,
  VirtualListScrollHandle,
  Popover,
} from "gpui-base";
import {
  spaces,
  panes,
  agents,
  focused,
  exec,
  hc,
  knownAgents,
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

function commitAge(commit) {
  if (!commit?.timestamp) return commit?.date || "";
  const mins = Math.floor((Date.now() / 1000 - commit.timestamp) / 60);
  if (mins < 1) return "now";
  if (mins < 60) return mins + "m ago";
  if (mins < 1440) return Math.floor(mins / 60) + "h ago";
  return Math.floor(mins / 1440) + "d ago";
}

// A repo outside the scanned folder (e.g. the main checkout of the worktree the
// terminal is in) comes back with its absolute path; its folder name is enough.
function repoLabel(repo) {
  const name = repo?.name ?? "";
  return name.startsWith("/") ? name.split("/").filter(Boolean).pop() ?? name : name;
}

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

export function parseHexRgb(hex) {
  if (!hex || typeof hex !== "string" || !hex.startsWith("#")) return null;
  const raw = hex.slice(1);
  if (raw.length === 3 || raw.length === 4) {
    const r = parseInt(raw[0] + raw[0], 16);
    const g = parseInt(raw[1] + raw[1], 16);
    const b = parseInt(raw[2] + raw[2], 16);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
    return [r, g, b];
  }
  if (raw.length === 6 || raw.length === 8) {
    const r = parseInt(raw.slice(0, 2), 16);
    const g = parseInt(raw.slice(2, 4), 16);
    const b = parseInt(raw.slice(4, 6), 16);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
    return [r, g, b];
  }
  return null;
}

function toHex6(hex, fallback = "#888888") {
  const rgb = parseHexRgb(hex);
  if (!rgb) return fallback;
  return (
    "#" +
    rgb
      .map((c) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, "0"))
      .join("")
  );
}

export function mixHex(baseHex, tintHex, weight) {
  const a = parseHexRgb(baseHex);
  const b = parseHexRgb(tintHex);
  if (!a && !b) return "#000000";
  if (!a) return toHex6(tintHex);
  if (!b) return toHex6(baseHex);
  const w = Math.max(0, Math.min(1, weight));
  const r = Math.round(a[0] * (1 - w) + b[0] * w);
  const g = Math.round(a[1] * (1 - w) + b[1] * w);
  const bl = Math.round(a[2] * (1 - w) + b[2] * w);
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${bl.toString(16).padStart(2, "0")}`;
}

function contrastInk(hex) {
  const rgb = parseHexRgb(hex);
  if (!rgb) return "#ffffff";
  const lum = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
  return lum > 152 ? "#0d111a" : "#ffffff";
}

export function parseChunkHeaderText(text) {
  const raw = String(text ?? "");
  const sepIdx = raw.indexOf(" · ");
  const hunkLabel = sepIdx >= 0 ? raw.slice(0, sepIdx).trim() : raw.trim();
  const rangeLabel = sepIdx >= 0 ? raw.slice(sepIdx + 3).trim() : "";
  const m = rangeLabel.match(/^@@\s*-(\d+),(\d+)\s+\+(\d+),(\d+)\s*@@$/);
  if (!m) {
    return {
      hunkLabel,
      rangeLabel,
      beforeRange: "",
      afterRange: "",
      delLines: 0,
      addLines: 0,
    };
  }
  return {
    hunkLabel,
    rangeLabel,
    beforeRange: `@@ -${m[1]},${m[2]} @@`,
    afterRange: `@@ +${m[3]},${m[4]} @@`,
    delLines: Number(m[2]) || 0,
    addLines: Number(m[4]) || 0,
  };
}

const NOISE_DIR_RE =
  /(?:^|\/)(?:target|node_modules|\.build|DerivedData|\.DerivedData|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.next|\.turbo|\.gradle)(?:\/|$)/;

export function buildPalette(t, isDark = true) {
  const bg = t.background || (isDark ? "#1a1b26" : "#f5f5f7");
  const surface = t.surface || bg;
  const accent = t.accent || t.ansi4 || "#7aa2f7";
  // Blend terminal green (often warm lime) slightly toward theme cyan for crisp IDE diff-emerald
  const addAccent = mixHex(t.ansi2 || "#9ece6a", t.ansi6 || accent, isDark ? 0.34 : 0.16);
  const delAccent = toHex6(t.ansi1, "#f7768e");
  const moveAccent = toHex6(t.ansi5 || accent, "#bb9af7");
  const updAccent = toHex6(accent, "#7aa2f7");
  const askAccent = toHex6(t.ansi6 || accent, "#7dcfff");

  const segI = mixHex(bg, addAccent, isDark ? 0.32 : 0.28);
  const segD = mixHex(bg, delAccent, isDark ? 0.30 : 0.26);
  const segU = mixHex(bg, updAccent, isDark ? 0.30 : 0.24);
  const segM = mixHex(bg, moveAccent, isDark ? 0.25 : 0.20);

  // Guarantee elevated luminance + accent tint for hunk headers even when raised/chrome ~= bg
  const raisedBase = mixHex(
    mixHex(bg, t.raised || surface, 0.50),
    isDark ? "#ffffff" : "#000000",
    isDark ? 0.05 : 0.03
  );
  const chunkBg = mixHex(raisedBase, accent, isDark ? 0.17 : 0.13);
  const chunkActiveBg = mixHex(raisedBase, accent, isDark ? 0.29 : 0.23);
  const chunkHoverBg = mixHex(raisedBase, accent, isDark ? 0.23 : 0.18);
  const chunkBorder = mixHex(t.border || bg, accent, isDark ? 0.44 : 0.38);
  const chunkActiveBorder = mixHex(t.border || bg, accent, isDark ? 0.80 : 0.72);
  const chunkEndBorder = mixHex(t.border || bg, accent, isDark ? 0.34 : 0.28);
  const chunkActiveEndBorder = mixHex(t.border || bg, accent, isDark ? 0.65 : 0.56);
  const chunkRail = mixHex(bg, accent, isDark ? 0.52 : 0.46);
  const chunkActiveRail = updAccent;
  const chunkActiveInk = toHex6(t.accent_foreground, contrastInk(updAccent));
  const chunkBadgeBg = mixHex(chunkBg, accent, isDark ? 0.22 : 0.16);
  const chunkBadgeText = toHex6(t.foreground, isDark ? "#e0e6ff" : "#1a1b26");
  const chunkRangeText = mixHex(
    toHex6(t.foreground, isDark ? "#c0caf5" : "#1f2335"),
    askAccent,
    isDark ? 0.42 : 0.34
  );
  const chunkScopeBg = mixHex(chunkBg, isDark ? "#000000" : "#ffffff", isDark ? 0.26 : 0.45);

  return {
    addText: addAccent,
    delText: delAccent,
    moveText: moveAccent,
    updText: updAccent,
    askText: askAccent,
    askBg: mixHex(surface, askAccent, isDark ? 0.20 : 0.15),
    askRowBg: mixHex(bg, askAccent, isDark ? 0.18 : 0.14),
    queuedRowBg: mixHex(bg, moveAccent, isDark ? 0.13 : 0.10),
    queuedBadgeBg: mixHex(surface, moveAccent, isDark ? 0.22 : 0.16),
    segI,
    segD,
    segU,
    segM,
    rowI: mixHex(bg, addAccent, isDark ? 0.13 : 0.12),
    rowD: mixHex(bg, delAccent, isDark ? 0.12 : 0.11),
    rowU: mixHex(bg, updAccent, isDark ? 0.12 : 0.11),
    rowM: mixHex(bg, moveAccent, isDark ? 0.11 : 0.10),
    emptySplit: mixHex(bg, "#000000", isDark ? 0.22 : 0.055),
    chunkBg,
    chunkActiveBg,
    chunkHoverBg,
    chunkBorder,
    chunkActiveBorder,
    chunkEndBorder,
    chunkActiveEndBorder,
    chunkRail,
    chunkActiveRail,
    chunkActiveInk,
    chunkBadgeBg,
    chunkBadgeText,
    chunkRangeText,
    chunkScopeBg,
    foldBg: mixHex(bg, "#000000", isDark ? 0.24 : 0.045),
    foldRule: mixHex(t.border || bg, t.muted || accent, isDark ? 0.22 : 0.18),
    stagedBg: mixHex(surface, addAccent, 0.22),
    reviewedBg: mixHex(surface, t.ansi6 || accent, 0.22),
    summaryBg: mixHex(surface, accent, 0.20),
    fallbackBg: mixHex(surface, t.ansi3 || accent, 0.20),
    tui: {
      insert_bg: segI,
      delete_bg: segD,
      move_bg: segM,
      update_bg: segU,
      overlay_fg: toHex6(t.foreground, "#c0caf5"),
      cross_highlight_bg: mixHex(bg, accent, isDark ? 0.38 : 0.30),
      search_bg: mixHex(bg, t.ansi3 || accent, isDark ? 0.36 : 0.28),
      before_title_fg: delAccent,
      after_title_fg: addAccent,
    },
  };
}

const SYNTAX_KEYWORDS = new Set([
  "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
  "crate", "def", "default", "defer", "delete", "do", "dyn", "elif", "else",
  "enum", "export", "extends", "extern", "finally", "fn", "for", "from", "func",
  "function", "go", "guard", "if", "impl", "import", "in", "interface", "let",
  "loop", "match", "mod", "move", "mut", "namespace", "new", "override", "package",
  "priv", "private", "protected", "protocol", "pub", "public", "raise", "readonly",
  "ref", "return", "select", "static", "struct", "super", "switch", "throw",
  "throws", "trait", "try", "type", "typeof", "unsafe", "use", "var", "where",
  "while", "with", "yield",
]);

const SYNTAX_LITERALS = new Set([
  "true", "false", "True", "False", "null", "nil", "None", "Some", "Ok", "Err",
  "undefined", "NaN", "Infinity", "self", "Self", "this",
]);

const SYNTAX_PRIMITIVES = new Set([
  "bool", "boolean", "char", "f32", "f64", "i8", "i16", "i32", "i64", "i128",
  "isize", "u8", "u16", "u32", "u64", "u128", "usize", "str", "string", "number",
  "void", "any", "never", "unknown", "object", "symbol", "bigint", "int", "float",
]);

const RUST_TOKEN_RE =
  /(\/\/.*)|(#!?\[[^\]]*\])|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])')|('(?:static|[a-z_][a-z0-9_]*)\b)|\b(0x[0-9a-fA-F_]+|0b[01_]+|0o[0-7_]+|\d[\d_]*(?:\.[\d_]+)?)\b|\b([A-Za-z_][A-Za-z0-9_]*!(?=\s*[([{])|[A-Za-z_][A-Za-z0-9_]*(?=\s*\()|[A-Za-z_][A-Za-z0-9_]*\b)/g;

const GENERIC_CODE_TOKEN_RE =
  /(\/\/.*|--\s.*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b(0x[0-9a-fA-F_]+|0b[01_]+|0o[0-7_]+|\d[\d_]*(?:\.[\d_]+)?)\b|\b([A-Za-z_][A-Za-z0-9_$]*(?=\s*\()|[A-Za-z_][A-Za-z0-9_$]*\b)/g;

const PROSE_TOKEN_RE = /(`[^`]+`)|(\*\*[^*]+\*\*)/g;

function isProseFile(lang, path) {
  const l = String(lang || "").toLowerCase();
  if (l === "markdown" || l === "plain text" || l === "text") return true;
  return /\.(?:md|mdx|txt|rst|adoc)$/i.test(String(path || ""));
}

export function tokenizeSyntaxSegment(text, t, lang, isProse, state, onHighlightBg) {
  if (!text) return [];
  const defaultFg = t.foreground;
  const punctFg = onHighlightBg ? t.foreground : t.muted || t.foreground;
  const commentFg = t.dim || t.muted || defaultFg;

  if (state.inComment) {
    return [{ t: text, fg: commentFg }];
  }

  if (isProse) {
    if (!state.seenNonSpace && /^\s*#{1,6}\s/.test(text)) {
      state.seenNonSpace = true;
      return [{ t: text, fg: t.ansi4 || t.accent || defaultFg }];
    }
    if (/\S/.test(text)) state.seenNonSpace = true;
    const runs = [];
    const pushRun = (s, fg) => {
      if (!s) return;
      if (runs.length && runs[runs.length - 1].fg === fg) {
        runs[runs.length - 1].t += s;
      } else {
        runs.push({ t: s, fg });
      }
    };
    let last = 0;
    PROSE_TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = PROSE_TOKEN_RE.exec(text)) !== null) {
      if (m.index > last) pushRun(text.slice(last, m.index), defaultFg);
      if (m[1]) pushRun(m[0], t.ansi6 || t.accent || defaultFg);
      else pushRun(m[0], t.ansi3 || defaultFg);
      last = m.index + m[0].length;
    }
    if (last < text.length) pushRun(text.slice(last), defaultFg);
    return runs;
  }

  const runs = [];
  const pushRun = (s, fg) => {
    if (!s) return;
    if (runs.length && runs[runs.length - 1].fg === fg) {
      runs[runs.length - 1].t += s;
    } else {
      runs.push({ t: s, fg });
    }
  };

  let work = text;
  if (!state.seenNonSpace) {
    const hashMatch = /^(\s*)(#(?!!|\[|[0-9a-fA-F]{3,8}\b).*)$/.exec(work);
    if (hashMatch) {
      state.seenNonSpace = true;
      state.inComment = true;
      pushRun(hashMatch[1], defaultFg);
      pushRun(work.slice(hashMatch[1].length), commentFg);
      return runs;
    }
  }
  if (/\S/.test(work)) state.seenNonSpace = true;

  const isRust = String(lang || "").toLowerCase() === "rust";
  const re = isRust ? RUST_TOKEN_RE : GENERIC_CODE_TOKEN_RE;
  re.lastIndex = 0;
  let last = 0;
  let m;

  while ((m = re.exec(work)) !== null) {
    if (m.index > last) {
      const gap = work.slice(last, m.index);
      pushRun(gap, /^\s+$/.test(gap) ? defaultFg : punctFg);
    }
    const tok = m[0];
    if (m[1]) {
      // Line comment (`//...` or `-- ...`) — consumes remainder of line across later segments too
      state.inComment = true;
      pushRun(tok, commentFg);
    } else if (isRust && m[2]) {
      // Rust attribute `#[...]`
      pushRun(tok, t.ansi6 || t.ansi3 || defaultFg);
    } else if ((isRust && m[3]) || (!isRust && m[2])) {
      // String / char literal
      pushRun(tok, t.ansi2 || defaultFg);
    } else if (isRust && m[4]) {
      // Rust lifetime `'a`, `'static`
      pushRun(tok, t.ansi3 || t.ansi5 || defaultFg);
    } else if ((isRust && m[5]) || (!isRust && m[3])) {
      // Numeric literal
      pushRun(tok, t.ansi3 || defaultFg);
    } else {
      // Identifier / keyword / call / type
      const ident = tok;
      let fg = defaultFg;
      if (ident.endsWith("!")) {
        fg = t.ansi4 || t.accent || defaultFg;
      } else if (SYNTAX_KEYWORDS.has(ident)) {
        fg = t.ansi5 || t.accent || defaultFg;
      } else if (SYNTAX_LITERALS.has(ident)) {
        fg = t.ansi3 || defaultFg;
      } else if (SYNTAX_PRIMITIVES.has(ident) || (/^[A-Z]/.test(ident) && /[a-z]/.test(ident))) {
        fg = t.ansi6 || t.ansi3 || defaultFg;
      } else if (/^[A-Z][A-Z0-9_]{1,}$/.test(ident)) {
        fg = t.ansi3 || defaultFg;
      } else {
        const afterIdx = m.index + tok.length;
        if (work[afterIdx] === "(" || /^\s*\(/.test(work.slice(afterIdx, afterIdx + 4))) {
          fg = t.ansi4 || t.accent || defaultFg;
        }
      }
      pushRun(tok, fg);
    }
    last = m.index + tok.length;
  }

  if (last < work.length) {
    const tail = work.slice(last);
    pushRun(tail, state.inComment ? commentFg : /^\s+$/.test(tail) ? defaultFg : punctFg);
  }
  return runs;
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

const MAX_SNIPPET_LINES = 80;

export function normalizeRowKey(key) {
  return String(key || "").replace(/:w\d+$/, "");
}

function segsToPlainText(segs) {
  if (!Array.isArray(segs)) return "";
  let s = "";
  for (let i = 0; i < segs.length; i++) s += segs[i].t || "";
  return s;
}

function diffRowPrefix(marker, rowBg) {
  if (marker === "+" || rowBg === "i") return "+";
  if (marker === "-" || rowBg === "d") return "-";
  if (marker === "~" || marker === "⇄") {
    return rowBg === "d" ? "-" : rowBg === "i" ? "+" : "~";
  }
  return " ";
}

function capSnippetLines(lines) {
  if (lines.length <= MAX_SNIPPET_LINES) return lines.join("\n");
  const rest = lines.length - MAX_SNIPPET_LINES;
  return [...lines.slice(0, MAX_SNIPPET_LINES), `  ... (${rest} more lines)`].join("\n");
}

function programIcon(prog, size, color) {
  if (!prog?.icon) return null;
  return prog.tint
    ? svg(prog.icon).size(size).flex_none().text_color(color)
    : image(prog.icon).w(size).h(size).flex_none();
}

export function resolveSelectionDetails(
  diff,
  mode,
  startIdx,
  endIdx,
  side = "both",
  anchorIdx = null
) {
  if (!diff || diff.binary) return null;
  const rawRows = mode === "split" ? diff.split_rows ?? [] : diff.unified_rows ?? [];
  if (!rawRows.length) return null;

  const lo = Math.max(0, Math.min(startIdx, endIdx, rawRows.length - 1));
  const hi = Math.max(0, Math.min(Math.max(startIdx, endIdx), rawRows.length - 1));
  const codeRows = [];
  for (let i = lo; i <= hi; i++) {
    const r = rawRows[i];
    if (r && (r.kind === "line" || r.kind === "pair")) codeRows.push(r);
  }
  if (!codeRows.length) return null;

  let effectiveSide = mode === "split" ? side || "both" : "both";
  if (mode === "split" && effectiveSide === "before") {
    if (!codeRows.some((r) => r.left && !r.left.pad && r.left.line_no != null)) {
      effectiveSide = "both";
    }
  } else if (mode === "split" && effectiveSide === "after") {
    if (!codeRows.some((r) => r.right && !r.right.pad && r.right.line_no != null)) {
      effectiveSide = "both";
    }
  }

  const oldNos = [];
  const newNos = [];
  const snippetLines = [];
  let chunkIdx = null;

  if (mode === "split") {
    if (effectiveSide === "before") {
      for (const r of codeRows) {
        if (chunkIdx == null && r.chunk_idx != null) chunkIdx = r.chunk_idx;
        const l = r.left && !r.left.pad ? r.left : null;
        if (!l) continue;
        if (l.line_no != null) oldNos.push(l.line_no);
        const pfx = diffRowPrefix(l.marker, l.row_bg);
        snippetLines.push(`${pfx} ${String(l.line_no ?? "").padStart(4, " ")} | ${segsToPlainText(l.segs)}`);
      }
    } else if (effectiveSide === "after") {
      for (const r of codeRows) {
        if (chunkIdx == null && r.chunk_idx != null) chunkIdx = r.chunk_idx;
        const ri = r.right && !r.right.pad ? r.right : null;
        if (!ri) continue;
        if (ri.line_no != null) newNos.push(ri.line_no);
        const pfx = diffRowPrefix(ri.marker, ri.row_bg);
        snippetLines.push(`${pfx} ${String(ri.line_no ?? "").padStart(4, " ")} | ${segsToPlainText(ri.segs)}`);
      }
    } else {
      let pendingBefore = [];
      let pendingAfter = [];
      const flush = () => {
        if (pendingBefore.length) {
          snippetLines.push(...pendingBefore);
          pendingBefore = [];
        }
        if (pendingAfter.length) {
          snippetLines.push(...pendingAfter);
          pendingAfter = [];
        }
      };
      for (const r of codeRows) {
        if (chunkIdx == null && r.chunk_idx != null) chunkIdx = r.chunk_idx;
        const l = r.left && !r.left.pad ? r.left : null;
        const ri = r.right && !r.right.pad ? r.right : null;
        if (l?.line_no != null) oldNos.push(l.line_no);
        if (ri?.line_no != null) newNos.push(ri.line_no);

        if (l && ri && l.marker === " " && ri.marker === " " && !l.row_bg && !ri.row_bg) {
          flush();
          snippetLines.push(`  ${String(ri.line_no).padStart(4, " ")} | ${segsToPlainText(ri.segs)}`);
        } else {
          if (l) {
            const p = diffRowPrefix(l.marker, l.row_bg);
            pendingBefore.push(
              `${p === " " ? "-" : p} ${String(l.line_no ?? "").padStart(4, " ")} | ${segsToPlainText(l.segs)}`
            );
          }
          if (ri) {
            const p = diffRowPrefix(ri.marker, ri.row_bg);
            pendingAfter.push(
              `${p === " " ? "+" : p} ${String(ri.line_no ?? "").padStart(4, " ")} | ${segsToPlainText(ri.segs)}`
            );
          }
        }
      }
      flush();
    }
  } else {
    for (const r of codeRows) {
      if (chunkIdx == null && r.chunk_idx != null) chunkIdx = r.chunk_idx;
      if (r.old_no != null) oldNos.push(r.old_no);
      if (r.new_no != null) newNos.push(r.new_no);
      const pfx = diffRowPrefix(r.marker, r.row_bg);
      const ln = r.new_no ?? r.old_no ?? "";
      snippetLines.push(`${pfx} ${String(ln).padStart(4, " ")} | ${segsToPlainText(r.segs)}`);
    }
  }

  const minNew = newNos.length ? Math.min(...newNos) : null;
  const maxNew = newNos.length ? Math.max(...newNos) : null;
  const minOld = oldNos.length ? Math.min(...oldNos) : null;
  const maxOld = oldNos.length ? Math.max(...oldNos) : null;

  const unifiedKeys = new Set();
  const splitKeys = new Set();
  for (const r of codeRows) {
    if (mode === "split") splitKeys.add(r.key);
    else unifiedKeys.add(r.key);
  }
  if (mode === "split") {
    for (const u of diff.unified_rows ?? []) {
      if (u.kind !== "line") continue;
      const matchNew =
        effectiveSide !== "before" &&
        minNew != null &&
        u.new_no != null &&
        u.new_no >= minNew &&
        u.new_no <= maxNew;
      const matchOld =
        effectiveSide !== "after" &&
        minOld != null &&
        u.old_no != null &&
        u.old_no >= minOld &&
        u.old_no <= maxOld &&
        (effectiveSide === "before" || u.new_no == null);
      if (matchNew || matchOld) unifiedKeys.add(u.key);
    }
  } else {
    for (const s of diff.split_rows ?? []) {
      if (s.kind !== "pair") continue;
      const rNo = s.right && !s.right.pad ? s.right.line_no : null;
      const lNo = s.left && !s.left.pad ? s.left.line_no : null;
      const matchNew = minNew != null && rNo != null && rNo >= minNew && rNo <= maxNew;
      const matchOld =
        minOld != null && lNo != null && lNo >= minOld && lNo <= maxOld && rNo == null;
      if (matchNew || matchOld) splitKeys.add(s.key);
    }
  }

  const chunk = chunkIdx != null ? diff.chunks?.[chunkIdx] ?? null : null;
  const breadcrumb = chunk?.breadcrumb ?? null;
  const fileName = diff.path.split("/").pop();
  let shortLabel = "lines";
  let shortRef = fileName;
  let lineSpec = diff.path;

  if (minNew != null && effectiveSide !== "before") {
    const rangeStr = minNew === maxNew ? `${minNew}` : `${minNew}-${maxNew}`;
    const uiRange = minNew === maxNew ? `L${minNew}` : `L${minNew}–${maxNew}`;
    shortLabel = uiRange;
    shortRef = `${fileName}:${uiRange}`;
    lineSpec = `${diff.path}:${rangeStr}`;
  } else if (minOld != null) {
    const rangeStr = minOld === maxOld ? `${minOld}` : `${minOld}-${maxOld}`;
    const uiRange = minOld === maxOld ? `L${minOld}` : `L${minOld}–${maxOld}`;
    const nearCur = chunk ? Math.max(1, (chunk.a_start ?? 0) + 1) : null;
    shortLabel = `${uiRange} (before)`;
    shortRef = `${fileName}:${uiRange} (before)`;
    lineSpec =
      nearCur != null
        ? `${diff.path} (before L${rangeStr}, near current L${nearCur})`
        : `${diff.path} (before L${rangeStr})`;
  }

  return {
    kind: "lines",
    path: diff.path,
    mode,
    side: effectiveSide,
    startIdx: lo,
    endIdx: hi,
    anchorIdx: anchorIdx ?? lo,
    chunkIdx,
    breadcrumb,
    shortLabel,
    shortRef,
    lineSpec,
    snippet: capSnippetLines(snippetLines),
    unifiedKeys,
    splitKeys,
  };
}

export function resolveActiveChunkTarget(diff, activeChunk = 0) {
  if (!diff) return null;
  const fileName = diff.path.split("/").pop();
  const chunks = diff.chunks ?? [];

  if (!diff.binary && chunks.length > 0) {
    const idx = Math.max(0, Math.min(activeChunk, chunks.length - 1));
    const c = chunks[idx];
    const snippetLines = [];
    const unifiedKeys = new Set();
    const splitKeys = new Set();

    for (const r of diff.unified_rows ?? []) {
      if (r.kind === "line" && r.chunk_idx === idx) {
        unifiedKeys.add(r.key);
        const pfx = diffRowPrefix(r.marker, r.row_bg);
        const ln = r.new_no ?? r.old_no ?? "";
        snippetLines.push(`${pfx} ${String(ln).padStart(4, " ")} | ${segsToPlainText(r.segs)}`);
      }
    }
    for (const s of diff.split_rows ?? []) {
      if (s.kind === "pair" && s.chunk_idx === idx) {
        splitKeys.add(s.key);
      }
    }

    let lineSpec = diff.path;
    let shortRef = `${fileName} · Hunk ${idx + 1}/${chunks.length}`;
    if (c.a_end > c.a_start) {
      const s = c.a_start + 1;
      const e = c.a_end;
      lineSpec = s === e ? `${diff.path}:${s}` : `${diff.path}:${s}-${e}`;
      shortRef = `${fileName}:${s === e ? `L${s}` : `L${s}–${e}`} (Hunk ${idx + 1}/${chunks.length})`;
    } else if (c.b_end > c.b_start) {
      const s = c.b_start + 1;
      const e = c.b_end;
      const nearCur = Math.max(1, (c.a_start ?? 0) + 1);
      lineSpec = `${diff.path} (deleted before L${s === e ? s : `${s}-${e}`}, near current L${nearCur})`;
    }

    return {
      kind: "chunk",
      path: diff.path,
      side: "both",
      chunkIdx: idx,
      breadcrumb: c.breadcrumb ?? null,
      shortLabel: `Hunk ${idx + 1}/${chunks.length}`,
      shortRef,
      lineSpec,
      snippet: capSnippetLines(snippetLines),
      unifiedKeys,
      splitKeys,
    };
  }

  return {
    kind: "file",
    path: diff.path,
    side: "both",
    chunkIdx: null,
    breadcrumb: null,
    shortLabel: "File",
    shortRef: fileName,
    lineSpec: diff.path,
    snippet: "",
    unifiedKeys: new Set(),
    splitKeys: new Set(),
  };
}

export function formatAiReviewPrompt(items, meta = {}) {
  if (!Array.isArray(items) || items.length === 0) return "";
  const { scope = "all", commitHash = null } = meta;
  const scopeDesc = (it) => {
    const s = it.scope ?? scope;
    const ch = it.commitHash ?? commitHash;
    if (s === "commits" || s === "commit") {
      return ch ? `commit ${String(ch).slice(0, 7)}` : "commit diff";
    }
    if (s === "staged") return "staged diff";
    if (s === "unstaged") return "unstaged diff";
    return "working-tree diff";
  };

  if (items.length === 1) {
    const it = items[0];
    const ctx = [scopeDesc(it)];
    if (it.breadcrumb) ctx.push(`@ ${it.breadcrumb}`);
    const out = [`Review request on \`${it.lineSpec}\` (${ctx.join(", ")}):`];
    if (it.snippet) out.push("```diff", it.snippet, "```");
    out.push(it.note);
    return out.join("\n");
  }

  const out = [
    `Please address the following ${items.length} code review comments in this repository:`,
  ];
  items.forEach((it, idx) => {
    const ctx = [scopeDesc(it)];
    if (it.breadcrumb) ctx.push(`@ ${it.breadcrumb}`);
    out.push("", `### ${idx + 1}. \`${it.lineSpec}\` (${ctx.join(", ")})`);
    if (it.snippet) out.push("```diff", it.snippet, "```");
    out.push(`Instruction: ${it.note}`);
  });
  return out.join("\n");
}

export default class OmniDiffMod extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.repoMenuFocus = cx.focus_handle();
    this.repoMenuIdx = 0;
    this.repoMenuScroll = ScrollHandle.new();
    this.historyFocus = cx.focus_handle();
    this.historyRequest = 0;
    this.historyOpen = false;
    this.history = [];
    this.diffScroll = VirtualListScrollHandle.new();

    this.size = { width: props()?.overlay ? 1800 : 460, height: 860 };
    this.sidebarCollapsed = false;
    this.scope = "all"; // "all" | "unstaged" | "staged" | "commits"
    this.viewPref = "auto"; // "auto" | "unified" | "split"
    // How much omnidiff paints inside a changed line, from the layout block's
    // props: { "preset": "minimal" | "full" | "auto" }. Minimal by default.
    this.preset = { full: "full", auto: "default" }[props()?.preset] ?? "minimal";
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

    this.lineSelection = null;
    this.lastViewportMouse = null;
    this.askOpen = false;
    this.askTyping = false;
    this.askSending = false;
    this.askMessage = "";
    this.aiQueue = [];
    this.aiQueueSeq = 0;
    this.preferredAgent = null;
    this.knownAgentLaunchers = [];
    this.knownAgentsMachineKey = null;
    this.loadingKnownAgents = false;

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

    this.askInput = InputState.new({
      placeholder: "Ask AI about marked lines or hunk… (Enter = send, Shift+Enter = queue)",
    });
    this.askInput.on("change", (_e, cx) => {
      const prev = Boolean(this.askMessage.trim());
      this.askMessage = this.askInput.value();
      if (prev !== Boolean(this.askMessage.trim())) cx.notify();
    });
    this.askInput.on("submit", (ev, cx) => {
      if (ev?.shift) {
        this.enqueueAiPrompt(cx);
      } else {
        this.sendAiPrompt(cx, Boolean(ev?.secondary));
      }
    });
    this.askInput.on("focus", (_e, cx) => {
      this.askTyping = true;
      cx.notify();
    });
    this.askInput.on("blur", (_e, cx) => {
      this.askTyping = false;
      cx.notify();
    });

    this.repos = [];
    try {
      this.stackedH = shared("omnidiff.stackedH") || null;
    } catch {
      this.stackedH = null;
    }
    this.binPath = !BIN.startsWith("@") ? BIN : `${home()}/.local/bin/herdr-omnidiff`;

    // Start once a window exists. After an app restart the panel can be built
    // before the window is up (window() is null then), so render() retries.
    this.started = false;
    this.binPromise = null;
    if (window()) this.start(cx);
  }

  start(cx) {
    if (this.started) return;
    this.started = true;
    try {
      const panels = shared("workspace.panels");
      if (Array.isArray(panels) && !panels.includes("changes")) {
        setShared("workspace.panels", [...panels, "changes"]);
      }
    } catch {}

    this.binPromise = this.resolveBin();
    this.listenCommands(cx);
    this.followRoot(cx);
    cx.timer.every(30000, (cx) => this.scanWorkspace(cx));
    this.refreshStatus(cx);
    cx.timer.every(10000, (cx) => {
      if (!this.busy && this.pendingOps === 0 && !this.loadingStatus) {
        this.refreshStatus(cx, true, { timerPoll: true });
      }
    });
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

  // ── Folder mode ─────────────────────────────────────────────────────────
  // The terminal's folder may hold several repositories and worktrees. `api scan`
  // lists all checkouts with --all; the picker switches the panel between them.

  scanRoot() {
    const { cwd, on } = currentLocation();
    return { cwd: (cwd || "").replace(/\/+$/, ""), on };
  }

  rootKey() {
    const { cwd, on } = this.scanRoot();
    return `${on ?? ""}:${cwd}`;
  }

  availableRepos() {
    return this.repos.filter((r) => r.cwd);
  }

  changedRepos() {
    return this.availableRepos().filter(r => r.count > 0);
  }

  // The repo the terminal itself is in.
  ownRepo() {
    const { cwd } = this.scanRoot();
    // The closest one: a worktree under .claude/worktrees/ is inside its main repo's folder too.
    return (
      this.availableRepos()
        .filter((r) => cwd === r.cwd || cwd.startsWith(r.cwd + "/"))
        .sort((x, y) => y.cwd.length - x.cwd.length)[0] ?? null
    );
  }

  showPicker() {
    const rows = this.availableRepos();
    if (!rows.length) return false;
    return !(rows.length === 1 && this.ownRepo() === rows[0]);
  }

  folderHint() {
    if (!this.notARepo()) return this.error;
    if (this.scanError) return "Scan failed";
    if (this.scannedRootKey !== this.rootKey()) return "Scanning…";
    return this.availableRepos().length ? "Choose a repository above" : "No repositories found here";
  }

  notARepo() {
    return !this.workspaceRepo && /not a git repository/.test(this.error ?? "");
  }

  location() {
    const loc = currentLocation();
    return this.workspaceRepo ? { cwd: this.workspaceRepo.cwd, on: loc.on } : loc;
  }

  followRoot(cx) {
    const key = this.rootKey();
    if (key === this.watchRootKey) return;
    this.watchRootKey = key;
    this.showAllRepos = false;
    this.scope = "all";
    this.selectedCommit = null;
    this.workspaceRepo = null;
    this.repos = [];
    this.scannedRootKey = null;
    this.repoMenuOpen = false;
    this.scanWorkspace(cx);
  }

  scanWorkspace(cx) {
    const root = this.scanRoot();
    if (!root.cwd) return;
    if (this.scanning) {
      // The folder may have changed under a running scan: go again after it.
      this.rescanWanted = true;
      return;
    }
    this.rescanWanted = false;
    const key = this.rootKey();
    this.scanning = true;
    cx.spawn(async (cx) => {
      try {
        const rows = await this.api("scan", ["--all"], root);
        if (key !== this.rootKey()) return;
        this.repos = Array.isArray(rows) ? rows : [];
        this.scannedRootKey = key;
        this.scanError = false;
        const repos = this.availableRepos();
        if (this.workspaceRepo) {
          const selected = repos.find(r => r.cwd === this.workspaceRepo.cwd);
          if (selected) this.workspaceRepo = selected;
          else if (!this.busy && !this.pendingOps && !this.repos.some(r => r.error)) {
            this.workspaceRepo = null;
            this.scope = "all";
            this.repoMenuOpen = false;
            this.refreshStatus(cx);
          }
        } else {
          this.selectFolderDefault(cx);
        }
      } catch (_) {
        this.scanError = true;
      } finally {
        this.scanning = false;
        if (this.rescanWanted) this.scanWorkspace(cx);
        cx.notify();
      }
    });
  }

  selectFolderDefault(cx) {
    if (!this.notARepo() || this.loadingStatus || this.repoMenuOpen || this.ownRepo()) return;
    const last = shared(`omnidiff.lastRepo:${this.rootKey()}`);
    const repos = this.availableRepos();
    const pick = repos.find(r => r.cwd === last) ??
      this.repoMenuEntries().find(e => e.repo)?.repo ??
      (repos.length === 1 ? repos[0] : null);
    if (pick) this.chooseRepo(pick, cx, false, false);
  }

  chooseRepo(repo, cx, recent = false, remember = true) {
    if (!repo.cwd || this.busy || this.pendingOps || this.loadingDiff || this.loadingStatus) return;
    if (this.commitMessage || this.askOpen || this.aiQueue.length) {
      this.banner = "Finish your draft before switching repositories";
      cx.notify();
      return;
    }
    this.repoMenuOpen = false;
    this.showAllRepos = false;
    if (remember) setShared(`omnidiff.lastRepo:${this.rootKey()}`, repo.cwd);
    this.workspaceRepo = repo;
    this.scope = recent ? "commits" : "all";
    this.lineSelection = null;
    this.expandedFolds.clear();
    this.selectedCommit = null;
    this.reviewCommit = null;
    this.commitFiles = [];
    this.diff = null;
    this.selectedPath = null;
    this.reqSeq++;
    this.refreshStatus(cx);
    cx.notify();
  }

  groupedRepos(repos) {
    const groups = new Map();
    for (const r of repos) {
      const key = r.primary || repoLabel(r);
      if (!groups.has(key)) groups.set(key, { main: null, worktrees: [] });
      const g = groups.get(key);
      if (r.kind === "Worktree") g.worktrees.push(r);
      else if (!g.main) g.main = r;
      else g.worktrees.push(r);
    }
    const out = [];
    for (const [key, g] of groups) {
      out.push(g.main ? { repo: g.main, depth: 0 } : { heading: key });
      for (const w of g.worktrees) out.push({ repo: w, depth: 1 });
    }
    return out;
  }

  repoMenuEntries(now = Date.now() / 1000) {
    const all = this.availableRepos();
    const changed = this.changedRepos();
    const recent = all.filter(r => r.count === 0 && r.latest &&
      r.latest.timestamp <= now && now - r.latest.timestamp < 3600)
      .sort((a, b) => b.latest.timestamp - a.latest.timestamp);
    const entries = [];
    if (changed.length) entries.push({ heading: "●  Open changes · " + changed.length, section: "open" },
      ...this.groupedRepos(changed));
    if (recent.length) entries.push({ heading: "◷  Recently committed · 1h", section: "recent" },
      ...recent.map(repo => ({ repo, recent: true })));
    if (!entries.length) entries.push({ heading: "No open changes or commits in the last hour" });
    entries.push({ toggle: true, heading: (this.showAllRepos ? "▾" : "▸") + "  All repositories · " + all.length });
    if (this.showAllRepos) entries.push(...this.groupedRepos(all));
    return entries;
  }

  pickRepoEntry(entry, cx) {
    if (entry.toggle) {
      this.repoMenuIdx = this.repoMenuRows().findIndex(row => row.toggle);
      this.showAllRepos = !this.showAllRepos;
      cx.notify();
      return;
    }
    this.setRepoMenu(false, cx);
    this.chooseRepo(entry.repo, cx, entry.recent);
  }

  repoMenuRows(entries = this.repoMenuEntries()) {
    return entries.filter(e => e.repo || e.toggle);
  }

  setRepoMenu(open, cx) {
    if (open === this.repoMenuOpen) return;
    this.repoMenuOpen = open;
    if (open) {
      const entries = this.repoMenuEntries();
      const rows = this.repoMenuRows(entries);
      const current = this.workspaceRepo ?? this.ownRepo();
      this.repoMenuIdx = Math.max(0, rows.findIndex(e => e.repo?.cwd === current?.cwd));
      this.repoMenuScroll.scroll_to_item(Math.max(0, entries.indexOf(rows[this.repoMenuIdx])));
      this.scanWorkspace(cx);
      this.repoMenuFocus.focus();
    } else {
      this.handle.focus();
    }
    cx.notify();
  }

  repoMenuKey(e, cx) {
    const entries = this.repoMenuEntries();
    const rows = this.repoMenuRows(entries);
    cx.stop_propagation();
    if (!rows.length) return;
    if (e.key === "down" || e.key === "j") this.repoMenuIdx = (this.repoMenuIdx + 1) % rows.length;
    else if (e.key === "up" || e.key === "k") this.repoMenuIdx = (this.repoMenuIdx - 1 + rows.length) % rows.length;
    else if (e.key === "enter") {
      const pick = rows[this.repoMenuIdx];
      if (pick) this.pickRepoEntry(pick, cx);
      return;
    } else if (e.key === "escape") {
      this.setRepoMenu(false, cx);
      return;
    } else if (e.key === "r") this.scanWorkspace(cx);
    else return;
    if (e.key !== "r") this.repoMenuScroll.scroll_to_item(entries.indexOf(rows[this.repoMenuIdx]));
    cx.notify();
  }

  repoMenuList(t) {
    const entries = this.repoMenuEntries();
    const rows = this.repoMenuRows(entries);
    const current = this.workspaceRepo ?? this.ownRepo();
    const highlighted = rows[this.repoMenuIdx];
    const rowH = 28;
    const maxHeight = Math.min(rowH * 12, Math.max(rowH * 3, this.size.height - 110));
    const list = entries.map((e, i) => {
      if (e.heading) {
        const color = e.section === "open" ? t.ansi3 : e.section === "recent" ? t.ansi4 : t.muted;
        return h_flex().id("repo-h-" + i).h(rowH).flex_none().px(10).items_center()
          .when(e.toggle, el => el.cursor_pointer().hover(s => s.bg(t.hover))
            .when(e === highlighted, x => x.bg(t.hover))
            .on_click((_e, cx) => this.pickRepoEntry(e, cx)))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(color).child(e.heading));
      }
      const r = e.repo;
      const isCurrent = r.cwd === current?.cwd;
      const name = e.depth ? repoLabel(r).split("/").pop() : repoLabel(r);
      const label = e.recent ? commitAge(r.latest) : r.count ? r.count + (r.count === 1 ? " file" : " files") : "Clean";
      return v_flex().id("repo-" + i + "-" + r.cwd).flex_none().pl(e.depth ? 26 : 10).pr(10)
        .rounded(5).bg(e === highlighted ? t.hover : isCurrent ? t.selected : "#00000000")
        .cursor_pointer().hover(s => s.bg(t.hover)).tooltip(r.cwd)
        .on_click((_e, cx) => this.pickRepoEntry(e, cx))
        .child(h_flex().h(rowH).gap(8).items_center()
          .when(e.depth > 0, el => el.child(div().flex_none().text_size(11).text_color(t.dim).child("└")))
          .child(div().flex_shrink_0().max_w(160).truncate().text_size(13).text_color(t.foreground).child(name))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(r.branch || ""))
          .child(div().flex_none().text_size(11).text_color(e.recent ? t.ansi4 : r.count ? t.ansi3 : t.dim).child(label))
          .child(div().flex_none().w(12).text_size(11.5).text_color(t.accent).child(isCurrent ? "✓" : "")))
        .when(e.recent, el => el.child(div().pb(6).truncate().text_size(11.5).text_color(t.muted)
          .child(r.latest.subject || r.latest.short)));
    });
    const unavailable = this.repos.filter(r => r.error).length;
    const footer = h_flex().h(26).flex_none().px(10).gap(8).items_center().border_t(1).border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(
        this.scanError ? "Scan failed" :
          `${this.changedRepos().length} with changes` + (unavailable ? ` · ${unavailable} unavailable` : "")))
      .child(div().id("rescan").flex_none().text_size(11).text_color(t.accent).cursor_pointer()
        .on_click((_e, cx) => this.scanWorkspace(cx)).child(this.scanning ? "Scanning…" : "Refresh"));
    return v_flex().id("repo-menu").p(4).gap(1)
      .w(Math.max(260, Math.min(460, this.size.width - 24)))
      .bg(t.surface).border_1().border_color(t.border).rounded(8).shadow_lg()
      .track_focus(this.repoMenuFocus)
      .on_key_down((e, cx) => this.repoMenuKey(e, cx))
      .child(v_flex().relative().flex_none()
        .child(v_flex().id("repo-menu-rows").gap(1).min_h(0).max_h(maxHeight)
          .overflow_y_scroll().track_scroll(this.repoMenuScroll).children(list))
        .child(Scrollbar.vertical("repo-menu-rows").absolute().inset_0()))
      .child(footer);
  }

  // The header's "repo › branch" chip. With somewhere else to go it opens the
  // repo menu; otherwise it is the branch alone, as it always was.
  repoChip(t, { maxW, row }) {
    const branch = this.status?.branch ?? "";
    const current = this.workspaceRepo ?? this.ownRepo();
    if (!this.showPicker()) {
      if (!branch) return null;
      return div().px(6).py(1).rounded(4).border_1().border_color(t.border)
        .text_size(10.5).text_color(t.muted).truncate().max_w(maxW).child(branch);
    }
    const others = this.changedRepos().filter((r) => r.cwd !== current?.cwd).length;
    const repoName = current ? (current.kind === "Worktree" ? current.primary : repoLabel(current)) : "Choose repository";
    const wt = current?.kind === "Worktree" ? repoLabel(current).split("/").pop() : null;
    const trigger = h_flex().id("repo-chip").h(row ? 24 : 22).px(7).gap(5).items_center()
      .min_w(0).max_w(maxW).rounded(5).border_1()
      .border_color(this.repoMenuOpen ? t.accent : t.border)
      .bg(this.repoMenuOpen ? t.selected : "#00000000")
      .cursor_pointer().hover((st) => st.bg(t.hover))
      .tooltip(current ? `${current.cwd}${branch ? " · " + branch : ""}  (g)` : "Choose a repository (g)")
      .child(div().flex_shrink_0().max_w(160).truncate().text_size(11.5).text_color(t.foreground).child(repoName))
      .when(Boolean(wt), (el) => el.child(div().flex_shrink_0().max_w(90).truncate().text_size(10.5).text_color(t.accent).child(wt)))
      .when(Boolean(branch), (el) => el
        .child(div().flex_none().text_size(11).text_color(t.dim).child("›"))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(branch)))
      .when(others > 0, (el) => el.child(div().flex_none().text_size(10.5).text_color(t.accent).child(`+${others}`)))
      .child(div().flex_none().text_size(9).text_color(t.muted).child("▾"));
    return Popover.new("repo-popover")
      .anchor("top_left")
      .open(this.repoMenuOpen)
      .on_open_change((open, cx) => this.setRepoMenu(open, cx))
      .track_focus(this.repoMenuFocus)
      .trigger(trigger)
      .content(this.repoMenuList(t));
  }

  async api(sub, args = [], loc = null) {
    if (!this.binPromise) this.binPromise = this.resolveBin();
    const bin = await this.binPromise;
    if (!bin) this.binPromise = null; // look again next time
    if (!bin) {
      throw new Error("herdr-omnidiff binary not found (~/.local/bin/herdr-omnidiff)");
    }
    const { cwd, on } = loc ?? this.location();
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
        } else if (cmd === "repo_menu") {
          if (this.showPicker()) this.setRepoMenu(!this.repoMenuOpen, cx);
        } else if (cmd === "toggle_view") {
          this.cycleViewMode(cx);
        } else if (cmd === "toggle_wrap") {
          this.toggleWrapLines(cx);
        } else if (cmd === "ask_ai") {
          this.openAskComposer(cx);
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

  // Narrow layout stacks the file list above the diff. Its height fits the files
  // (at least 160 px, at most 45 % of the panel, leaving 160 px for the diff),
  // and the handle below it lets the user drag it; double-click goes back to auto.
  stackedListHeight(count) {
    const total = Math.max(240, this.size.height || 0);
    const max = Math.max(140, total - 160);
    if (this.stackedH) return Math.max(90, Math.min(max, this.stackedH));
    const natural = 31 + 30 + count * 28 + 8;
    return Math.max(Math.min(160, max), Math.min(natural, Math.round(total * 0.45), max));
  }

  stackHandle(t, count) {
    return div()
      .id("stack-resize")
      .w_full()
      .h(6)
      .flex_none()
      .cursor_row_resize()
      .bg(this.stackDrag ? t.accent : t.background)
      .hover((st) => st.bg(t.border))
      .on_mouse_down("left", (e, cx) => {
        this.stackDrag = { y: e.position.y, h: this.stackedListHeight(count) };
        cx.stop_propagation();
        cx.notify();
      })
      .on_click((e, cx) => {
        if (e.click_count === 2) {
          this.stackedH = null;
          setShared("omnidiff.stackedH", null);
          cx.notify();
        }
      });
  }

  isWide() {
    return this.size.width >= 760;
  }

  sidebarWidth() {
    if (!this.isWide() || this.sidebarCollapsed) return 0;
    return this.size.width >= 980 ? 298 : 284;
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
      const colW = Math.floor(Math.max(220, paneW - 1) / 2);
      const stickyW = gutterW + 18;
      const codeViewportW = Math.max(80, colW - stickyW);
      const maxChars = d.max_split_chars ?? 40;
      const codeContentW = Math.max(codeViewportW, Math.ceil(maxChars * CHAR_PX) + 44);
      const maxScrollX = this.wrapLines ? 0 : Math.max(0, codeContentW - codeViewportW);
      const wrapCols = Math.max(18, Math.floor((codeViewportW - 18) / WRAP_CHAR_PX));
      return { mode, paneW, gutterW, codeViewportW, codeContentW, maxScrollX, wrapCols };
    }

    const stickyW = gutterW * 2 + 18;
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
    const loc = this.location();
    if (!loc.cwd) return;
    try {
      const st = await this.api("status", ["--commits", "1"], loc);
      if (JSON.stringify(loc) !== this.contextKey) return;
      this.status = st;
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
    const loc = this.location();
    const locKey = JSON.stringify(loc);
    const switchedContext = locKey !== this.contextKey;
    if (switchedContext) {
      this.contextKey = locKey;
      this.reqSeq++;
      this.loadingDiff = false;
      this.historyOpen = false;
      this.history = [];
      this.reviewCommit = null;
      this.status = null;
      this.diff = null;
      this.selectedPath = null;
      this.selectedCommit = null;
      this.commitFiles = [];
      this.expandedFolds.clear();
      this.lineSelection = null;
      this.aiQueue = [];
      this.askOpen = false;
      this.preferredAgent = null;
      this.knownAgentLaunchers = [];
      this.knownAgentsMachineKey = null;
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
        const st = await this.api("status", ["--commits", "1"], loc);
        if (
          JSON.stringify(this.location()) !== locKey ||
          this.busy ||
          this.pendingOps > 0 ||
          mutSeq !== this.mutationSeq
        ) {
          return;
        }
        this.status = st;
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
        if (JSON.stringify(this.location()) === locKey) {
          this.error = String(e?.message ?? e);
          this.status = null;
          this.diff = null;
        }
      } finally {
        this.loadingStatus = false;
        this.selectFolderDefault(cx);
        cx.notify();
      }
    });
  }

  async selectCommit(hash, cx, silent = false) {
    const seq = ++this.reqSeq;
    this.loadingDiff = true;
    this.commitFiles = [];
    this.expandedFolds.clear();
    this.banner = null;
    this.reviewCommit = this.history.find(c => c.hash === hash) ??
      this.status?.commits?.find(c => c.hash === hash);
    this.selectedCommit = hash;
    this.selectedPath = null;
    this.diff = null;
    this.lineSelection = null;
    if (!silent) cx.notify();
    try {
      const res = await this.api("commit-files", ["--hash", hash]);
      if (seq !== this.reqSeq || this.scope !== "commits") return;
      this.loadingDiff = false;
      this.commitFiles = res.files ?? [];
      if (this.commitFiles.length > 0) {
        this.selectedPath = this.commitFiles[0].path;
        await this.loadDiff(this.selectedPath, cx, false);
      }
    } catch (e) {
      if (seq !== this.reqSeq) return;
      this.loadingDiff = false;
      this.banner = `Commit load error: ${e?.message ?? e}`;
    }
    cx.notify();
  }

  async loadDiff(path, cx, keepScroll = false) {
    const files = this.activeFiles();
    const entry = files.find((f) => f.path === path);
    if (!entry && this.scope !== "commits") {
      this.diff = null;
      this.lineSelection = null;
      return;
    }
    const seq = ++this.reqSeq;
    const silentReload = keepScroll && this.diff?.path === path;
    if (!silentReload) {
      this.loadingDiff = true;
      if (this.lineSelection?.path !== path) {
        this.lineSelection = null;
      }
    }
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
      if (this.lineSelection?.path === d.path) {
        const reResolved = resolveSelectionDetails(
          d,
          this.lineSelection.mode,
          this.lineSelection.startIdx,
          this.lineSelection.endIdx,
          this.lineSelection.side,
          this.lineSelection.anchorIdx
        );
        this.lineSelection =
          reResolved && reResolved.lineSpec === this.lineSelection.lineSpec
            ? reResolved
            : null;
      } else {
        this.lineSelection = null;
      }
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
    this.lineSelection = null;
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
    this.reqSeq++;
    this.loadingDiff = false;
    this.selectedCommit = null;
    this.reviewCommit = null;
    this.commitFiles = [];
    this.selectedPath = null;
    this.diff = null;
    this.lineSelection = null;
    this.expandedFolds.clear();
    this.banner = null;
    cx.spawn(async (cx) => {
      const list = this.activeFiles();
      if (list.length > 0) {
        this.selectedPath = (
          (nextScope === "all" ? list.find((f) => f.unstaged_part) : null) ?? list[0]
        ).path;
        await this.loadDiff(this.selectedPath, cx, false);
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
    const baseKey = normalizeRowKey(key);
    const mouse =
      this.lastViewportMouse && Date.now() - this.lastViewportMouse.at < 800
        ? this.lastViewportMouse
        : null;
    const shiftHeld = Boolean(mouse?.shift);

    if (baseKey.startsWith("elide:")) {
      this.handle.focus();
      const foldId = baseKey.slice("elide:".length);
      this.expandedFolds.add(foldId);
      if (this.selectedPath) {
        cx.spawn(async (cx) => {
          await this.loadDiff(this.selectedPath, cx, true);
        });
      }
      return;
    }

    if (baseKey.startsWith("chunk:")) {
      this.lineSelection = null;
      if (this.askOpen) this.askInput.focus();
      else this.handle.focus();
      const idx = Number(baseKey.slice("chunk:".length));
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

    const parts = baseKey.split(":");
    if ((parts[0] === "u" || parts[0] === "s") && parts.length >= 2) {
      const idx = Number(parts[1]);
      if (!Number.isNaN(idx)) {
        this.activeChunk = idx;
      }
    }

    if (this.diff && !this.diff.binary) {
      const mode = this.effectiveViewMode();
      const rawRows = mode === "split" ? this.diff.split_rows ?? [] : this.diff.unified_rows ?? [];
      const clickedIdx = rawRows.findIndex((r) => r.key === baseKey);
      if (clickedIdx >= 0) {
        const row = rawRows[clickedIdx];
        if (row.chunk_idx != null) this.activeChunk = row.chunk_idx;

        let clickedSide = "both";
        if (mode === "split" && typeof mouse?.x === "number") {
          const halfW = this.diffPaneWidth() / 2;
          const wantSide = mouse.x < halfW ? "before" : "after";
          if (wantSide === "before" && row.left && !row.left.pad) {
            clickedSide = "before";
          } else if (wantSide === "after" && row.right && !row.right.pad) {
            clickedSide = "after";
          }
        }

        if (shiftHeld && this.lineSelection && this.lineSelection.path === this.diff.path) {
          let anchor = this.lineSelection.anchorIdx ?? this.lineSelection.startIdx;
          if (this.lineSelection.mode !== mode) {
            const matchSet =
              mode === "split" ? this.lineSelection.splitKeys : this.lineSelection.unifiedKeys;
            const mapped = rawRows.findIndex((r) => matchSet?.has(r.key));
            anchor = mapped >= 0 ? mapped : clickedIdx;
          }
          const rangeSide = this.lineSelection.side === clickedSide ? clickedSide : "both";
          this.lineSelection = resolveSelectionDetails(
            this.diff,
            mode,
            anchor,
            clickedIdx,
            rangeSide,
            anchor
          );
          this.openAskComposer(cx);
          return;
        }

        const sameSingle =
          !this.askOpen &&
          this.lineSelection &&
          this.lineSelection.path === this.diff.path &&
          this.lineSelection.mode === mode &&
          this.lineSelection.startIdx === clickedIdx &&
          this.lineSelection.endIdx === clickedIdx &&
          this.lineSelection.side === clickedSide;

        this.lineSelection = sameSingle
          ? null
          : resolveSelectionDetails(this.diff, mode, clickedIdx, clickedIdx, clickedSide, clickedIdx);

        if (this.askOpen) this.askInput.focus();
        else this.handle.focus();
        cx.notify();
        return;
      }
    }

    if (this.askOpen) this.askInput.focus();
    else this.handle.focus();
    cx.notify();
  }

  handleRowRightClick(key, cx) {
    this.handle.focus();
    const baseKey = normalizeRowKey(key);
    if (baseKey.startsWith("chunk:")) {
      const idx = Number(baseKey.slice("chunk:".length));
      if (!Number.isNaN(idx)) this.activeChunk = idx;
    } else {
      const parts = baseKey.split(":");
      if ((parts[0] === "u" || parts[0] === "s") && parts.length >= 2) {
        const idx = Number(parts[1]);
        if (!Number.isNaN(idx)) this.activeChunk = idx;
      }
    }
    // Right-clicking a chunk toggles its ✓ Reviewed state for rapid agent code review
    if (this.diff?.chunks?.length && this.scope !== "commits") {
      this.toggleChunkReview(cx);
    } else {
      cx.notify();
    }
  }

  rowMarkState(baseKey, mode) {
    const path = this.diff?.path;
    if (!path || !baseKey) return null;
    if (this.lineSelection && this.lineSelection.path === path) {
      const set =
        mode === "split" ? this.lineSelection.splitKeys : this.lineSelection.unifiedKeys;
      if (set?.has(baseKey)) {
        return { state: "selected", side: this.lineSelection.side ?? "both" };
      }
    }
    if (this.aiQueue.length > 0) {
      for (let i = 0; i < this.aiQueue.length; i++) {
        const it = this.aiQueue[i];
        if (it.path !== path) continue;
        const set = mode === "split" ? it.splitKeys : it.unifiedKeys;
        if (set?.has(baseKey)) {
          return { state: "queued", side: it.side ?? "both" };
        }
      }
    }
    return null;
  }

  spaceAgents() {
    const all = agents() ?? [];
    if (!all.length) return [];
    const activeSpace = spaces().find((s) => s.active);
    const f = focused();
    const list = activeSpace ? all.filter((a) => a.space === activeSpace.id) : [...all];
    const score = (a) => {
      const isFocused = f?.terminal === a.address || f?.agent === a.address || a.focused;
      const sameTab = Boolean(f?.tab && a.tab === f.tab);
      const ready = a.status === "idle" || a.status === "done";
      if (isFocused && ready) return 70;
      if (sameTab && ready) return 60;
      if (ready) return 50;
      if (isFocused && a.status === "working") return 40;
      if (sameTab && a.status === "working") return 30;
      if (a.status === "working") return 20;
      return 10;
    };
    return [...list].sort((a, b) => score(b) - score(a) || (b.seq ?? 0) - (a.seq ?? 0));
  }

  ensureKnownAgents(cx) {
    if (!window()) return;
    const { on } = this.location();
    const mKey = on ?? "__local__";
    if (this.knownAgentsMachineKey === mKey || this.loadingKnownAgents) return;
    this.loadingKnownAgents = true;
    cx.spawn(async (cx) => {
      try {
        const list = await knownAgents(on ? { on } : undefined);
        if ((this.location().on ?? "__local__") === mKey) {
          this.knownAgentLaunchers = (list ?? []).filter(
            (p) => p.installed && Array.isArray(p.run) && p.run.length > 0
          );
          this.knownAgentsMachineKey = mKey;
        }
      } catch {
      } finally {
        this.loadingKnownAgents = false;
        cx.notify();
      }
    });
  }

  targetAgentChoices() {
    const live = this.spaceAgents().map((a) => {
      const shortAddr = String(a.address || "").split("/").pop();
      const progName = a.program?.name || a.app || "Agent";
      return {
        id: a.address,
        kind: "live",
        agent: a,
        label: `${progName} · ${shortAddr}`,
        compactLabel: shortAddr || progName,
        status: a.status,
        program: a.program ?? null,
      };
    });

    const launchers =
      this.knownAgentLaunchers.length > 0
        ? this.knownAgentLaunchers.map((p) => ({
            id: `__new__:${p.key}`,
            kind: "new",
            launcher: p,
            label: `+ New ${p.name}`,
            compactLabel: `+ ${p.name}`,
            status: null,
            program: p,
          }))
        : [
            {
              id: "__new__",
              kind: "new",
              launcher: null,
              label: "+ New agent tab",
              compactLabel: "+ New agent",
              status: null,
              program: null,
            },
          ];

    return [...live, ...launchers];
  }

  resolvedTargetChoice() {
    const choices = this.targetAgentChoices();
    if (!choices.length) return null;
    if (this.preferredAgent) {
      const exact = choices.find((c) => c.id === this.preferredAgent);
      if (exact) return exact;
      if (this.preferredAgent.startsWith("__new__")) {
        const anyNew = choices.find((c) => c.kind === "new");
        if (anyNew) return anyNew;
      }
    }
    return choices[0];
  }

  cycleTargetAgent(cx) {
    this.ensureKnownAgents(cx);
    const choices = this.targetAgentChoices();
    if (!choices.length) return;
    const cur = this.resolvedTargetChoice();
    const idx = cur ? choices.findIndex((c) => c.id === cur.id) : -1;
    const next = choices[(idx + 1) % choices.length];
    this.preferredAgent = next.id;
    if (this.askOpen) this.askInput.focus();
    else this.handle.focus();
    cx.notify();
  }

  openAskComposer(cx) {
    const wasOpen = this.askOpen;
    this.askOpen = true;
    this.ensureKnownAgents(cx);
    this.askInput.focus();
    if (!wasOpen && window()) {
      cx.timer.after(20, () => {
        if (this.askOpen) this.askInput.focus();
      });
    }
    cx.notify();
  }

  currentAskTarget() {
    if (this.lineSelection && this.lineSelection.path === this.diff?.path) {
      return this.lineSelection;
    }
    if (this.diff) {
      return resolveActiveChunkTarget(this.diff, this.activeChunk);
    }
    return null;
  }

  buildDraftQueueItem(noteText) {
    const target = this.currentAskTarget();
    if (!target) return null;
    return {
      id: ++this.aiQueueSeq,
      path: target.path,
      scope: this.scope,
      commitHash: this.scope === "commits" ? this.selectedCommit : null,
      side: target.side ?? "both",
      breadcrumb: target.breadcrumb ?? null,
      shortLabel: target.shortLabel,
      shortRef: target.shortRef,
      lineSpec: target.lineSpec,
      snippet: target.snippet,
      note: noteText,
      unifiedKeys: new Set(target.unifiedKeys ?? []),
      splitKeys: new Set(target.splitKeys ?? []),
    };
  }

  enqueueAiPrompt(cx) {
    const note = this.askMessage.trim();
    if (!note) {
      this.banner = "Type a review comment first, then press + Queue (or Shift+Enter)";
      this.askInput.focus();
      cx.notify();
      return;
    }
    const item = this.buildDraftQueueItem(note);
    if (!item) {
      this.banner = "Select a file or diff lines first";
      cx.notify();
      return;
    }
    this.aiQueue.push(item);
    this.askMessage = "";
    this.askInput.set_value("");
    this.lineSelection = null;
    this.banner = null;
    this.askInput.focus();
    cx.notify();
  }

  removeQueuedAiItem(id, cx) {
    this.aiQueue = this.aiQueue.filter((it) => it.id !== id);
    if (this.askOpen) this.askInput.focus();
    else this.handle.focus();
    cx.notify();
  }

  sendAiPrompt(cx, focusAfter = false) {
    if (this.askSending) return;
    const draft = this.askMessage.trim();
    let draftItem = null;
    if (draft) {
      draftItem = this.buildDraftQueueItem(draft);
      if (!draftItem && this.aiQueue.length === 0) {
        this.banner = "Select a file or diff lines first";
        cx.notify();
        return;
      }
    }

    const items = [...this.aiQueue, ...(draftItem ? [draftItem] : [])];
    if (!items.length) {
      this.banner = "Type an instruction for AI first";
      this.askInput.focus();
      cx.notify();
      return;
    }

    const prompt = formatAiReviewPrompt(items, {
      scope: this.scope,
      commitHash: this.selectedCommit,
    });
    const choice = this.resolvedTargetChoice();

    if (choice?.kind === "live" && choice.agent) {
      const target = choice.agent;
      if (target.status === "blocked") {
        this.banner = `${choice.label} is blocked on a prompt/permission — resolve it or click agent pill to switch`;
        notify({
          title: `${choice.label} needs your attention`,
          body: "Cannot send while agent is blocked on a question or permission. Click to inspect it, or switch target agent.",
          level: "warning",
          action: { name: "agent.focus", args: { terminal: target.address } },
        });
        cx.notify();
        return;
      }

      this.askSending = true;
      cx.notify();
      cx.spawn(async (cx) => {
        try {
          const res = await hc(["send", "--", target.address, prompt]);
          if (res.code !== 0) {
            let msg = (res.stderr || res.stdout || "").trim();
            try {
              const parsed = JSON.parse(msg);
              if (parsed?.error?.message) msg = parsed.error.message;
              else if (typeof parsed?.error === "string") msg = parsed.error;
            } catch {}
            msg = msg || `hc send exited ${res.code}`;
            this.banner = `Send failed: ${msg}`;
            notify({
              title: `Failed to send to ${choice.label}`,
              body: msg,
              level: "error",
            });
            return;
          }

          const summary =
            items.length === 1 ? items[0].shortRef : `${items.length} review comments`;
          this.askMessage = "";
          this.askInput.set_value("");
          this.aiQueue = [];
          this.lineSelection = null;
          this.askOpen = false;
          this.askTyping = false;
          this.banner = `Sent ${summary} → ${choice.label}`;

          notify({
            title: `Sent to ${choice.label}`,
            body: `${summary} · click to jump to agent`,
            level: "success",
            action: { name: "agent.focus", args: { terminal: target.address } },
          });

          if (focusAfter) {
            const oid = props()?.overlay;
            if (oid) closeOverlay(oid);
            run("agent.focus", { terminal: target.address });
          } else {
            this.handle.focus();
          }
        } catch (e) {
          this.banner = `Send error: ${e?.message ?? e}`;
        } finally {
          this.askSending = false;
          cx.notify();
        }
      });
      return;
    }

    this.askSending = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const loc = this.location();
        let launcher = choice?.launcher ?? this.knownAgentLaunchers[0] ?? null;
        if (!launcher) {
          try {
            const list = await knownAgents(loc.on ? { on: loc.on } : undefined);
            const installed = (list ?? []).filter(
              (p) => p.installed && Array.isArray(p.run) && p.run.length > 0
            );
            this.knownAgentLaunchers = installed;
            this.knownAgentsMachineKey = loc.on ?? "__local__";
            launcher = installed[0] ?? null;
          } catch {}
        }

        if (!launcher) {
          this.banner = "No installed AI coding agent found in Herdr";
          notify({
            title: "No AI agent installed",
            body: "Start an agent in this space or install Claude Code, Codex, Gemini, or Pi.",
            level: "error",
          });
          return;
        }

        const activeSpace = spaces().find((s) => s.active);
        const folder = this.status?.root || loc.cwd || activeSpace?.folder || undefined;
        const tabName =
          items.length === 1 && items[0].path
            ? `review ${items[0].path.split("/").pop()}`
            : `review (${items.length})`;

        run("tab.new", {
          ...(activeSpace?.id ? { space: activeSpace.id } : {}),
          ...(folder ? { folder } : {}),
          name: tabName,
          argv: launcher.run,
          task: prompt,
        });

        this.askMessage = "";
        this.askInput.set_value("");
        this.aiQueue = [];
        this.lineSelection = null;
        this.askOpen = false;
        this.askTyping = false;
        this.banner = `Started ${launcher.name} (${tabName})`;

        const oid = props()?.overlay;
        if (oid) closeOverlay(oid);
        else this.handle.focus();
      } catch (e) {
        this.banner = `Launch failed: ${e?.message ?? e}`;
      } finally {
        this.askSending = false;
        cx.notify();
      }
    });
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
    if (this.scope === "commits") return;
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
    const loc = this.location();
    const st = await this.api("status", ["--commits", "1"], loc);
    this.status = st;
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
    if (this.scope === "commits") return;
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
        const pal = buildPalette(theme(), settings().dark !== false);
        const args = [
          "--scope",
          apiScope,
          "--preset",
          this.preset,
          "--palette",
          JSON.stringify(pal.tui),
        ];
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
    if (this.typing || this.askTyping) {
      if (e.key === "escape") {
        const wasAsk = this.askTyping;
        this.typing = false;
        this.askTyping = false;
        if (wasAsk) this.askOpen = false;
        this.handle.focus();
        cx.stop_propagation();
        cx.notify();
      }
      return;
    }
    const mod = e.modifiers?.control || e.modifiers?.alt || e.modifiers?.platform;
    if (mod) return;

    switch (e.key) {
      case "g":
        if (this.showPicker()) {
          this.setRepoMenu(true, cx);
          cx.stop_propagation();
        }
        break;
      case "a":
      case "c":
        if (this.diff || this.aiQueue.length > 0) {
          this.openAskComposer(cx);
          cx.stop_propagation();
        }
        break;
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
        this.scanWorkspace(cx);
        cx.stop_propagation();
        break;
      case "escape": {
        if (this.askOpen) {
          this.askOpen = false;
          this.askTyping = false;
          cx.stop_propagation();
          cx.notify();
          break;
        }
        if (this.lineSelection) {
          this.lineSelection = null;
          cx.stop_propagation();
          cx.notify();
          break;
        }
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

  renderSegments(segs, t, pal, rowBg = null, continuation = false) {
    const lang = this.diff?.language || "";
    const isProse = isProseFile(lang, this.diff?.path || this.selectedPath);
    const state = { inComment: false, seenNonSpace: Boolean(continuation) };
    const out = [];

    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      const op = seg.op;
      let bg = null;
      if (op === "i") bg = pal.segI;
      else if (op === "d") bg = pal.segD;
      else if (op === "u") {
        bg = rowBg === "d" ? pal.segD : rowBg === "i" ? pal.segI : pal.segU;
      } else if (op === "m") {
        bg = pal.segM;
      }

      if (op === "m") {
        if (/\S/.test(seg.t || "")) state.seenNonSpace = true;
        out.push(
          div()
            .flex_none()
            .whitespace_nowrap()
            .rounded(2)
            .bg(bg)
            .text_color(t.muted)
            .child(seg.t)
        );
        continue;
      }

      const runs = tokenizeSyntaxSegment(seg.t || "", t, lang, isProse, state, Boolean(bg));
      if (bg && runs.length <= 1) {
        const fg = runs[0]?.fg || t.foreground;
        out.push(
          div()
            .flex_none()
            .whitespace_nowrap()
            .rounded(2)
            .bg(bg)
            .text_color(fg)
            .child(seg.t)
        );
      } else if (bg) {
        out.push(
          h_flex()
            .flex_none()
            .items_center()
            .rounded(2)
            .bg(bg)
            .children(
              runs.map((r) =>
                div().flex_none().whitespace_nowrap().text_color(r.fg).child(r.t)
              )
            )
        );
      } else {
        for (let k = 0; k < runs.length; k++) {
          out.push(
            div()
              .flex_none()
              .whitespace_nowrap()
              .text_color(runs[k].fg)
              .child(runs[k].t)
          );
        }
      }
    }

    return out;
  }

  rowBgColor(tag, pal) {
    if (tag === "i") return pal.rowI;
    if (tag === "d") return pal.rowD;
    if (tag === "u") return pal.rowU;
    if (tag === "m") return pal.rowM;
    return null;
  }

  markerColor(marker, t, pal) {
    if (marker === "+") return pal?.addText || t.ansi2;
    if (marker === "-") return pal?.delText || t.ansi1;
    if (marker === "~") return pal?.updText || t.accent || t.ansi4;
    if (marker === "⇄") return pal?.moveText || t.ansi5 || t.ansi4;
    return t.dim;
  }

  renderChunkBanner(row, t, pal, mode = "unified") {
    const active = row.chunk_idx === this.activeChunk;
    const parsed = parseChunkHeaderText(row.text);
    const railCol = active ? pal.chunkActiveRail : pal.chunkRail;
    const borderCol = active ? pal.chunkActiveBorder : pal.chunkBorder;
    const splitHeader =
      mode === "split" &&
      this.diffPaneWidth() >= 680 &&
      Boolean(parsed.beforeRange && parsed.afterRange);

    const makeHunkBadge = () =>
      div()
        .flex_none()
        .h(15)
        .px(6)
        .rounded(4)
        .flex()
        .items_center()
        .text_size(10)
        .font_bold()
        .whitespace_nowrap()
        .when(active, (el) => el.bg(pal.chunkActiveRail).text_color(pal.chunkActiveInk))
        .when(!active, (el) =>
          el
            .bg(pal.chunkBadgeBg)
            .border_1()
            .border_color(pal.chunkBorder)
            .text_color(pal.chunkBadgeText)
        )
        .child(active ? `▸ ${parsed.hunkLabel}` : parsed.hunkLabel);

    const makeBreadcrumb = () =>
      div()
        .min_w(0)
        .h(15)
        .px(5)
        .rounded(3)
        .flex()
        .items_center()
        .bg(pal.chunkScopeBg)
        .truncate()
        .text_size(10)
        .text_color(t.foreground)
        .child(`@ ${row.breadcrumb}`);

    const appendStatusPills = (bar) =>
      bar
        .when(Boolean(row.move_hint), (el) =>
          el.child(
            div()
              .flex_none()
              .h(15)
              .px(5)
              .rounded(3)
              .flex()
              .items_center()
              .bg(t.surface)
              .text_size(9.5)
              .whitespace_nowrap()
              .text_color(pal.moveText)
              .child(row.move_hint)
          )
        )
        .when(this.scope === "all" && Boolean(row.staged), (el) =>
          el.child(
            div()
              .flex_none()
              .h(15)
              .px(5)
              .rounded(3)
              .flex()
              .items_center()
              .bg(pal.stagedBg)
              .text_size(9.5)
              .font_semibold()
              .whitespace_nowrap()
              .text_color(pal.addText)
              .child("✓ Staged")
          )
        )
        .when(Boolean(row.reviewed), (el) =>
          el.child(
            div()
              .flex_none()
              .h(15)
              .px(5)
              .rounded(3)
              .flex()
              .items_center()
              .bg(pal.reviewedBg)
              .text_size(9.5)
              .font_semibold()
              .whitespace_nowrap()
              .text_color(t.ansi6 || t.accent)
              .child("✓ Reviewed")
          )
        );

    const outer = h_flex()
      .w_full()
      .h(ROW_H)
      .flex_none()
      .items_stretch()
      .overflow_hidden()
      .cursor_pointer()
      .bg(active ? pal.chunkActiveBg : pal.chunkBg)
      .border_t_1()
      .border_b_1()
      .border_color(borderCol)
      .hover((s) => s.bg(active ? pal.chunkActiveBg : pal.chunkHoverBg));

    if (splitHeader) {
      return outer
        .child(
          h_flex()
            .flex_1()
            .min_w(0)
            .h_full()
            .items_stretch()
            .overflow_hidden()
            .child(div().w(3).h_full().flex_none().bg(railCol))
            .child(
              h_flex()
                .flex_1()
                .min_w(0)
                .h_full()
                .px(7)
                .gap(6)
                .items_center()
                .overflow_hidden()
                .child(makeHunkBadge())
                .child(
                  div()
                    .flex_none()
                    .text_size(10.5)
                    .font_semibold()
                    .whitespace_nowrap()
                    .text_color(active ? t.foreground : pal.chunkRangeText)
                    .child(parsed.beforeRange)
                )
                .when(parsed.delLines > 0, (el) =>
                  el.child(
                    div()
                      .flex_none()
                      .text_size(10)
                      .font_bold()
                      .whitespace_nowrap()
                      .text_color(pal.delText)
                      .child(`-${parsed.delLines}`)
                  )
                )
                .when(Boolean(row.breadcrumb), (el) => el.child(makeBreadcrumb()))
            )
        )
        .child(div().w(1).h_full().flex_none().bg(borderCol))
        .child(
          h_flex()
            .flex_1()
            .min_w(0)
            .h_full()
            .items_stretch()
            .overflow_hidden()
            .child(div().w(3).h_full().flex_none().bg(railCol))
            .child(
              appendStatusPills(
                h_flex()
                  .flex_1()
                  .min_w(0)
                  .h_full()
                  .px(7)
                  .gap(6)
                  .items_center()
                  .overflow_hidden()
                  .child(
                    div()
                      .flex_none()
                      .text_size(10)
                      .font_bold()
                      .whitespace_nowrap()
                      .text_color(active ? t.foreground : pal.chunkBadgeText)
                      .child(active ? `▸ ${parsed.hunkLabel}` : parsed.hunkLabel)
                  )
                  .child(
                    div()
                      .flex_none()
                      .text_size(10.5)
                      .font_semibold()
                      .whitespace_nowrap()
                      .text_color(active ? t.foreground : pal.chunkRangeText)
                      .child(parsed.afterRange)
                  )
                  .when(parsed.addLines > 0, (el) =>
                    el.child(
                      div()
                        .flex_none()
                        .text_size(10)
                        .font_bold()
                        .whitespace_nowrap()
                        .text_color(pal.addText)
                        .child(`+${parsed.addLines}`)
                    )
                  )
                  .child(div().flex_1().min_w(4))
              )
            )
        );
    }

    return outer
      .child(div().w(3).h_full().flex_none().bg(railCol))
      .child(
        appendStatusPills(
          h_flex()
            .flex_1()
            .min_w(0)
            .h_full()
            .px(8)
            .gap(7)
            .items_center()
            .overflow_hidden()
            .child(makeHunkBadge())
            .when(Boolean(parsed.rangeLabel), (el) =>
              el.child(
                div()
                  .flex_none()
                  .text_size(10.5)
                  .font_semibold()
                  .whitespace_nowrap()
                  .text_color(active ? t.foreground : pal.chunkRangeText)
                  .child(parsed.rangeLabel)
              )
            )
            .when(parsed.delLines > 0, (el) =>
              el.child(
                div()
                  .flex_none()
                  .text_size(10)
                  .font_bold()
                  .whitespace_nowrap()
                  .text_color(pal.delText)
                  .child(`-${parsed.delLines}`)
              )
            )
            .when(parsed.addLines > 0, (el) =>
              el.child(
                div()
                  .flex_none()
                  .text_size(10)
                  .font_bold()
                  .whitespace_nowrap()
                  .text_color(pal.addText)
                  .child(`+${parsed.addLines}`)
              )
            )
            .when(Boolean(row.breadcrumb), (el) => el.child(makeBreadcrumb()))
            .child(div().flex_1().min_w(4))
        )
      );
  }

  renderElideBanner(row, t, pal) {
    const label = String(row.text ?? "unchanged lines").replace(/^…\s*|\s*…$/g, "");
    return h_flex()
      .w_full()
      .h(ROW_H)
      .flex_none()
      .px(10)
      .gap(10)
      .items_center()
      .overflow_hidden()
      .cursor_pointer()
      .bg(pal?.foldBg || t.chrome)
      .text_color(t.muted)
      .text_size(10)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .child(div().flex_1().h(1).bg(pal?.foldRule || t.border))
      .child(div().flex_none().whitespace_nowrap().child(`↕ ${label}`))
      .child(div().flex_1().h(1).bg(pal?.foldRule || t.border));
  }

  renderUnifiedRow(row, t, pal, gutterW, scrollX = 0, nextRow = null) {
    if (row.kind === "chunk") return this.renderChunkBanner(row, t, pal, "unified");
    if (row.kind === "elide") return this.renderElideBanner(row, t, pal);

    const inChunk = row.chunk_idx != null;
    const active = inChunk && row.chunk_idx === this.activeChunk;
    const isHunkEnd =
      inChunk && (!nextRow || nextRow.chunk_idx !== row.chunk_idx) && nextRow?.kind !== "chunk";
    const mark = this.rowMarkState(normalizeRowKey(row.key), "unified");
    const diffBg = this.rowBgColor(row.row_bg, pal);
    const bg =
      mark?.state === "selected"
        ? diffBg
          ? mixHex(diffBg, pal.askText, 0.22)
          : pal.askRowBg
        : mark?.state === "queued"
          ? diffBg
            ? mixHex(diffBg, pal.moveText, 0.16)
            : pal.queuedRowBg
          : diffBg;
    const railCol =
      mark?.state === "selected"
        ? pal.askText
        : mark?.state === "queued"
          ? pal.moveText
          : active
            ? pal.chunkActiveRail
            : inChunk
              ? pal.chunkRail
              : "#00000000";
    const numCol =
      mark?.state === "selected"
        ? pal.askText
        : mark?.state === "queued"
          ? pal.moveText
          : inChunk
            ? active
              ? t.muted
              : mixHex(t.dim, t.muted, 0.45)
            : t.dim;
    const marker = row.marker ?? " ";
    return h_flex()
      .w_full()
      .h(ROW_H)
      .flex_none()
      .items_stretch()
      .overflow_hidden()
      .when(Boolean(bg), (el) => el.bg(bg))
      .when(isHunkEnd, (el) =>
        el.border_b_1().border_color(active ? pal.chunkActiveEndBorder : pal.chunkEndBorder)
      )
      .child(div().w(3).h_full().flex_none().bg(railCol))
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .h_full()
          .items_center()
          .overflow_hidden()
          .child(
            div()
              .w(gutterW)
              .flex_none()
              .px(3)
              .text_right()
              .whitespace_nowrap()
              .text_color(numCol)
              .when(Boolean(mark), (el) => el.font_semibold())
              .child(row.old_no != null ? String(row.old_no) : "")
          )
          .child(
            div()
              .w(gutterW)
              .flex_none()
              .px(3)
              .text_right()
              .whitespace_nowrap()
              .text_color(numCol)
              .when(Boolean(mark), (el) => el.font_semibold())
              .child(row.new_no != null ? String(row.new_no) : "")
          )
          .child(
            div()
              .w(15)
              .flex_none()
              .text_center()
              .text_color(this.markerColor(marker, t, pal))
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
                  .children(
                    this.renderSegments(
                      row.segs ?? [],
                      t,
                      pal,
                      row.row_bg,
                      Boolean(row.continuation)
                    )
                  )
              )
          )
      );
  }

  renderSplitSide(
    cell,
    t,
    pal,
    gutterW,
    scrollX = 0,
    markState = null,
    railCol = "#00000000",
    inChunk = false,
    active = false
  ) {
    if (!cell) {
      return h_flex()
        .flex_1()
        .min_w(0)
        .h_full()
        .items_stretch()
        .bg(pal.emptySplit)
        .child(div().w(3).h_full().flex_none().bg(railCol));
    }
    const diffBg = this.rowBgColor(cell.row_bg, pal);
    const bg =
      markState === "selected" && !cell.pad
        ? diffBg
          ? mixHex(diffBg, pal.askText, 0.22)
          : pal.askRowBg
        : markState === "queued" && !cell.pad
          ? diffBg
            ? mixHex(diffBg, pal.moveText, 0.16)
            : pal.queuedRowBg
          : diffBg;
    if (cell.pad) {
      return h_flex()
        .flex_1()
        .min_w(0)
        .h_full()
        .items_stretch()
        .when(Boolean(diffBg), (el) => el.bg(diffBg))
        .child(div().w(3).h_full().flex_none().bg(railCol));
    }
    const numCol =
      markState === "selected"
        ? pal.askText
        : markState === "queued"
          ? pal.moveText
          : inChunk
            ? active
              ? t.muted
              : mixHex(t.dim, t.muted, 0.45)
            : t.dim;
    return h_flex()
      .flex_1()
      .min_w(0)
      .h_full()
      .items_center()
      .overflow_hidden()
      .when(Boolean(bg), (el) => el.bg(bg))
      .child(div().w(3).h_full().flex_none().bg(railCol))
      .child(
        div()
          .w(gutterW)
          .flex_none()
          .px(3)
          .text_right()
          .whitespace_nowrap()
          .text_color(numCol)
          .when(Boolean(markState), (el) => el.font_semibold())
          .child(cell.line_no != null ? String(cell.line_no) : "")
      )
      .child(
        div()
          .w(15)
          .flex_none()
          .text_center()
          .text_color(this.markerColor(cell.marker, t, pal))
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
              .children(
                this.renderSegments(
                  cell.segs ?? [],
                  t,
                  pal,
                  cell.row_bg,
                  Boolean(cell.continuation)
                )
              )
          )
      );
  }

  renderSplitRow(row, t, pal, gutterW, scrollX = 0, nextRow = null) {
    if (row.kind === "chunk") return this.renderChunkBanner(row, t, pal, "split");
    if (row.kind === "elide") return this.renderElideBanner(row, t, pal);

    const inChunk = row.chunk_idx != null;
    const active = inChunk && row.chunk_idx === this.activeChunk;
    const isHunkEnd =
      inChunk && (!nextRow || nextRow.chunk_idx !== row.chunk_idx) && nextRow?.kind !== "chunk";
    const mark = this.rowMarkState(normalizeRowKey(row.key), "split");
    const leftMark =
      mark && (mark.side === "both" || mark.side === "before") ? mark.state : null;
    const rightMark =
      mark && (mark.side === "both" || mark.side === "after") ? mark.state : null;
    const baseRail = active ? pal.chunkActiveRail : inChunk ? pal.chunkRail : "#00000000";
    const leftRail =
      leftMark === "selected" ? pal.askText : leftMark === "queued" ? pal.moveText : baseRail;
    const rightRail =
      rightMark === "selected" ? pal.askText : rightMark === "queued" ? pal.moveText : baseRail;
    const dividerCol = inChunk ? (active ? pal.chunkActiveBorder : pal.chunkBorder) : t.border;
    return h_flex()
      .w_full()
      .h(ROW_H)
      .flex_none()
      .items_stretch()
      .overflow_hidden()
      .when(isHunkEnd, (el) =>
        el.border_b_1().border_color(active ? pal.chunkActiveEndBorder : pal.chunkEndBorder)
      )
      .child(
        this.renderSplitSide(row.left, t, pal, gutterW, scrollX, leftMark, leftRail, inChunk, active)
      )
      .child(div().w(1).h_full().flex_none().bg(dividerCol))
      .child(
        this.renderSplitSide(
          row.right,
          t,
          pal,
          gutterW,
          scrollX,
          rightMark,
          rightRail,
          inChunk,
          active
        )
      );
  }

  renderBinaryView(d, t, pal) {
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
                      ? pal.addText
                      : m.status === "removed"
                        ? pal.delText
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
      const { active = false, width = null, keepFocus = false } = opts;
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
        .bg(active ? mixHex(t.surface, color || t.accent, 0.20) : t.surface)
        .text_color(color ?? t.foreground)
        .text_size(11)
        .whitespace_nowrap()
        .tooltip(tip)
        .hover((s) => s.bg(t.hover))
        .on_mouse_down("left", stop)
        .on_click((_e, cx) => {
          if (!keepFocus) this.handle.focus();
          handler(cx);
        })
        .when(Boolean(icon), (el) =>
          el.child(svg(`${ICONS}/${icon}.svg`).size(11.5).text_color(color ?? t.foreground))
        )
        .when(!iconOnly, (el) => el.child(label));
    };

    const hasLineSel = this.lineSelection?.path === d.path;
    const askBtnLabel = hasLineSel
      ? `Ask ${this.lineSelection.shortLabel.replace(" (before)", "")}`
      : "Ask AI";
    const askBtnTip = hasLineSel
      ? `Ask AI about ${this.lineSelection.lineSpec} (a)`
      : "Ask AI about active hunk — or click / Shift+Click diff lines first (a)";
    const askBtn = actionBtn(
      "hunk-ask-ai",
      askBtnLabel,
      "ask",
      pal.askText,
      askBtnTip,
      (cx) => this.openAskComposer(cx),
      { active: this.askOpen || hasLineSel, keepFocus: true }
    );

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
                .text_color(pal.updText)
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
                  x.child(div().whitespace_nowrap().text_color(pal.addText).child(`+${d.counts.insertions}`))
                )
                .when(d.counts.deletions > 0, (x) =>
                  x.child(div().whitespace_nowrap().text_color(pal.delText).child(`−${d.counts.deletions}`))
                )
                .when(d.counts.updates > 0, (x) =>
                  x.child(div().whitespace_nowrap().text_color(pal.updText).child(`~${d.counts.updates}`))
                )
                .when(d.counts.moves > 0, (x) =>
                  x.child(div().whitespace_nowrap().text_color(pal.moveText).child(`⇄${d.counts.moves}`))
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
            .child(askBtn)
            .when(Boolean(cur?.move_info?.target_chunk != null), (mEl) =>
              mEl.child(
                actionBtn(
                  "hunk-jump-move",
                  compactActions ? "⇄" : "Move",
                  null,
                  pal.moveText,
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
                      pal.addText,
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
                    pal.delText,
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
      .when(chunks.length === 0, (el) =>
        el.child(
          h_flex()
            .gap(5)
            .flex_none()
            .items_center()
            .child(askBtn)
            .when(
              editable && !isStaged && (!fileEntry || Boolean(fileEntry.unstaged_part)),
              (stEl) =>
                stEl.child(
                  actionBtn(
                    "file-stage-toolbar",
                    compactActions ? "Stage" : "Stage File",
                    "stage",
                    pal.addText,
                    "Stage file to Git index (s / S)",
                    (cx) => this.stageFile(d.path, cx)
                  )
                )
            )
            .when(
              editable &&
                (isStaged ||
                  (this.scope === "all" &&
                    Boolean(fileEntry?.staged_part) &&
                    !fileEntry?.unstaged_part)),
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
        )
      );
  }

  renderFileRow(f, t, pal) {
    const selected = this.selectedPath === f.path;
    const parts = f.path.split("/");
    const name = parts.pop();
    const statusColor =
      f.status === "A" || f.status === "?"
        ? pal.addText
        : f.status === "D" || f.status === "U"
          ? pal.delText
          : f.status === "R"
            ? pal.updText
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
            el.child(div().mr(4).text_size(10).text_color(pal.addText).child("✓"))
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
        el.child(div().flex_none().text_size(10.5).text_color(pal.addText).child(`+${f.add}`))
      )
      .when(f.del > 0, (el) =>
        el.child(div().flex_none().text_size(10.5).text_color(pal.delText).child(`−${f.del}`))
      )
      .when(this.scope !== "commits", (el) =>
        el
          .when(this.scope !== "staged" && f.unstaged_part, (x) =>
            x.child(
              miniBtn(`st-${f.path}`, "stage", "Stage file (S)", pal.addText, (_e, cx) =>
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

  setHistory(open, cx) {
    if (this.historyOpen === open) return;
    this.historyOpen = open;
    if (open) {
      this.historyFocus.focus();
      const request = ++this.historyRequest;
      this.history = [];
      this.historyMessage = "Loading commits…";
      cx.spawn(async (cx) => {
        try {
          const st = await this.api("status", ["--commits", "30"]);
          if (!this.historyOpen || request !== this.historyRequest) return;
          this.history = st.commits ?? [];
          this.historyMessage = "No commits yet";
        } catch (e) {
          if (request === this.historyRequest) this.historyMessage = String(e.message ?? e);
        }
        cx.notify();
      });
    } else {
      this.handle.focus();
    }
    cx.notify();
  }

  review(hash, cx) {
    this.setHistory(false, cx);
    cx.spawn(async (cx) => {
      this.scope = "commits";
      await this.selectCommit(hash, cx);
    });
  }

  historyMenu(t) {
    if (!this.status) return div().px(5).text_size(10.5).text_color(t.dim).child("Commits ▾");
    const active = this.scope === "commits";
    const trigger = div().id("scope-commits").flex_none().px(5).py(4).rounded(5)
      .cursor_pointer().hover(s => s.bg(t.hover)).text_size(10.5).whitespace_nowrap()
      .bg(active ? t.selected : "#00000000").text_color(active ? t.ansi4 : t.muted)
      .child((active && this.selectedCommit ? this.selectedCommit.slice(0, 7) : "Commits") + " ▾");
    const menu = v_flex().id("history-list").p(5).gap(1)
      .w(Math.max(250, Math.min(430, this.size.width - 24)))
      .max_h(Math.min(310, Math.max(100, this.size.height - 140))).overflow_y_scrollbar()
      .bg(t.surface).border_1().border_color(t.border).rounded(8).shadow_lg()
      .track_focus(this.historyFocus)
      .on_key_down((e, cx) => {
        if (e.key === "escape") this.setHistory(false, cx);
        cx.stop_propagation();
      })
      .when(!this.history.length, el => el.child(div().p(8).text_size(12).child(this.historyMessage || "")))
      .children(this.history.map(c =>
        h_flex().id("cm-" + c.hash).h(27).flex_none().px(7).gap(6).items_center()
          .rounded(5).cursor_pointer().tooltip(c.author + " · " + c.subject)
          .when(this.selectedCommit === c.hash, x => x.bg(t.selected))
          .hover(s => s.bg(t.hover)).on_click((_e, cx) => this.review(c.hash, cx))
          .child(div().flex_none().text_size(11).text_color(t.ansi4).child(c.short))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).child(c.subject))
          .child(div().flex_none().text_size(10.5).text_color(t.dim).child(commitAge(c)))
      ));
    return Popover.new("commit-popover").anchor("top_left").open(this.historyOpen)
      .on_open_change((open, cx) => this.setHistory(open, cx))
      .track_focus(this.historyFocus).trigger(trigger).content(menu);
  }

  renderSidebarOrList(t, pal, fullHeight) {
    const files = this.activeFiles();
    const commit = this.reviewCommit;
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
                      .text_color(pal.addText)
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
                .text_color(pal.addText)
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

    const sidebarW = this.sidebarWidth();

    return v_flex()
      .when(fullHeight, (el) =>
        el.w(sidebarW).flex_none().h_full().border_r(1).border_color(t.border)
      )
      .when(!fullHeight, (el) =>
        el
          .w_full()
          .flex_none()
          .h(!files.length && this.scope !== "commits" ? 32 : this.stackedListHeight(files.length))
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
          .child(this.historyMenu(t))
      )
      .when(Boolean(batchRow), (el) => el.child(batchRow))
      .when(this.scope === "commits" && Boolean(commit), el => el.child(
        v_flex().flex_none().px(9).py(5).gap(2).border_b(1).border_color(t.border)
          .child(div().truncate().text_size(12).tooltip(commit.subject).child(commit.subject))
          .child(div().truncate().text_size(11).text_color(t.ansi4)
            .child(`Read only · ${commit.author} · ${commitAge(commit)}`))
      ))
      .child(
        v_flex()
          .id("omnidiff-files")
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .p(5)
          .children(files.map((f) => this.renderFileRow(f, t, pal)))
          .when(!files.length && (fullHeight || this.scope === "commits"), (el) =>
            el.child(
              div()
                .p(10)
                .text_size(11.5)
                .text_color(t.dim)
                .child(
                  this.folderHint() ||
                    (this.loadingStatus
                      ? "Scanning repository…"
                      : this.scope === "staged"
                        ? "Nothing staged in index"
                        : this.scope === "commits" ? (this.loadingDiff ? "Loading commit…" : "No files in this commit")
                        : this.scope === "unstaged" ? "Nothing unstaged" : "Working tree clean")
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
    const scopes = ["all", "unstaged", "staged"];
    const scopeLabel =
      this.scope === "all"
        ? `All (${this.status?.all?.length ?? 0})`
        : this.scope === "unstaged"
          ? `Unstaged (${this.status?.unstaged?.length ?? 0})`
          : this.scope === "staged"
            ? `Staged (${this.status?.staged?.length ?? 0})`
            : "← All";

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
          .tooltip("Cycle working tree scopes (All / Unstaged / Staged)")
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", stop)
          .on_click((_e, cx) => {
            const next = scopes[(scopes.indexOf(this.scope) + 1) % scopes.length];
            this.switchScope(next, cx);
          })
          .child(scopeLabel)
      )
      .child(this.historyMenu(t))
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
      const latest = this.status?.commits?.[0];
      const clean = this.status && !this.status.all?.length &&
        !this.status.staged?.length && !this.status.unstaged?.length;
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
                  this.folderHint() ||
                    (this.loadingDiff
                      ? "Computing AST diff…"
                      : this.activeFiles().length
                        ? "Select a file to inspect"
                        : this.scope === "commits" ? "No files in this commit"
                        : clean ? "Working tree clean" : "No changes in this scope")
                )
            )
            .when(Boolean(clean && latest && this.scope !== "commits"), el => el.child(
              v_flex().w_full().max_w(340).p(12).gap(6).rounded(8)
                .border_1().border_color(t.border).bg(t.surface)
                .child(div().text_size(11).text_color(t.ansi4).child("Latest commit · " + commitAge(latest)))
                .child(div().truncate().tooltip(latest.subject).text_size(13).child(latest.subject))
                .child(div().truncate().text_size(11).text_color(t.muted).child(latest.short + " · " + latest.author))
                .child(div().id("review-latest").rounded(5).px(9).py(5).bg(t.selected)
                  .text_color(t.accent).text_size(12).cursor_pointer().hover(s => s.bg(t.hover))
                  .on_click((_e, cx) => this.review(latest.hash, cx)).child("Review commit"))
            ))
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
        .child(this.renderBinaryView(d, t, pal));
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
          .on_mouse_down("left", (e, _cx) => {
            this.lastViewportMouse = {
              shift: Boolean(e.modifiers?.shift),
              x: typeof e.local_position?.x === "number" ? e.local_position.x : null,
              at: Date.now(),
            };
          })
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
                  .map((row, offset) => {
                    const nextRow = rows[range.start + offset + 1] ?? null;
                    return mode === "split"
                      ? this.renderSplitRow(row, t, pal, gutterW, effectiveScrollX, nextRow)
                      : this.renderUnifiedRow(row, t, pal, gutterW, effectiveScrollX, nextRow);
                  })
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

  // About how wide the header must be for the title, the whole repo chip and
  // the buttons to share one line (chip text at ~6.5 px a character).
  oneLineHeaderWidth(undoCount) {
    const current = this.workspaceRepo ?? this.ownRepo();
    const wt = current?.kind === "Worktree" ? repoLabel(current).split("/").pop() : "";
    const repo = current ? (current.kind === "Worktree" ? current.primary : repoLabel(current)) : "Choose repository";
    const chars = repo.length + wt.length + (this.status?.branch ?? "").length;
    const chip = 70 + chars * 6.5;
    return 130 + chip + 250 + (undoCount > 0 ? 90 : 0);
  }

  renderHeader(t, pal) {
    const overlayId = props()?.overlay;
    const mode = this.effectiveViewMode();
    const narrowHeader = this.size.width < 440;
    const ultraNarrow = this.size.width < 360;
    const undoCount = this.scope === "commits" ? 0 : this.status?.undo_count ?? 0;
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

    // With the repo chooser the header takes two lines: the title and
    // "repo › branch" first, the buttons under it. Without it, one line as before.
    // In a wide panel it all fits on one line; two only when the chip and the buttons would collide.
    const twoLines = this.showPicker() && this.size.width < this.oneLineHeaderWidth(undoCount);
    const chip = this.repoChip(t, {
      maxW: this.showPicker() ? Math.max(140, this.size.width - (twoLines ? 150 : 400)) : narrowHeader ? 84 : 140,
      row: false,
    });
    const title = h_flex()
      .h(40)
      .flex_none()
      .px(narrowHeader ? 9 : 12)
      .gap(narrowHeader ? 4 : 6)
      .items_center()
      .overflow_hidden()
      .border_b(1)
      .border_color(t.border)
      .bg(t.chrome)
      .child(svg(`${ICONS}/omnidiff.svg`).size(15).flex_none().text_color(t.accent))
      .when(!ultraNarrow, (el) =>
        el.child(div().flex_none().font_semibold().whitespace_nowrap().child("OmniDiff"))
      )
      .when(Boolean(chip), (el) => el.child(chip))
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
      );
    const presetName = this.preset === "minimal" ? "Minimal" : this.preset === "full" ? "Full" : "Auto";
    const buttons = h_flex()
      .flex_none()
      .gap(narrowHeader ? 4 : 6)
      .items_center()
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
          .tooltip(
            "How much is painted inside a changed line. Minimal: only the tokens that carry meaning. " +
              "Full: also brackets, separators and re-indents. Auto: omnidiff's own saved setting. Click to cycle."
          )
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", stop)
          .on_click((_e, cx) => {
            this.handle.focus();
            this.cyclePreset(cx);
          })
          .child(presetName)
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
        iconBtn("btn-refresh", "refresh", "Refresh status (r)", (cx) => {
          this.refreshStatus(cx);
          this.scanWorkspace(cx);
        })
      )
      .when(Boolean(overlayId), (el) =>
        el.child(
          iconBtn("btn-close-overlay", "close", "Close window (Esc)", () =>
            closeOverlay(overlayId)
          )
        )
      );
    if (!twoLines) return title.child(div().flex_1().min_w(0)).child(buttons);
    // Two lines share one block: tight rows, buttons left-aligned under the logo.
    return v_flex()
      .flex_none()
      .pt(4)
      .pb(6)
      .gap(2)
      .border_b(1)
      .border_color(t.border)
      .bg(t.chrome)
      .child(title.h(32).border_b(0))
      .child(
        h_flex()
          .h(28)
          .flex_none()
          .px(narrowHeader ? 6 : 9)
          .items_center()
          .child(buttons)
      );
  }


  renderAiComposer(t, pal) {
    const hasSel = Boolean(this.lineSelection);
    const hasQueue = this.aiQueue.length > 0;
    if (!this.askOpen && !hasSel && !hasQueue) return null;

    const stop = (_e, cx) => cx.stop_propagation();
    const narrow = this.size.width < 520;
    const font = this.codeFont();
    const askInkRgb = parseHexRgb(pal.askText);
    const askBtnFg =
      askInkRgb && 0.299 * askInkRgb[0] + 0.587 * askInkRgb[1] + 0.114 * askInkRgb[2] > 150
        ? "#11131a"
        : "#ffffff";

    // Compact 1-row selection strip when lines are single-clicked without opening prompt input yet
    if (!this.askOpen && hasSel && !hasQueue) {
      return h_flex()
        .id("omnidiff-ask-strip")
        .h(28)
        .flex_none()
        .px(10)
        .gap(7)
        .items_center()
        .bg(t.chrome)
        .border_t(1)
        .border_color(t.border)
        .on_mouse_down("left", stop)
        .child(svg(`${ICONS}/ask.svg`).size(12).flex_none().text_color(pal.askText))
        .child(
          div()
            .px(6)
            .py(1)
            .flex_none()
            .rounded(4)
            .bg(pal.askBg)
            .font_family(font)
            .text_size(10.5)
            .font_semibold()
            .whitespace_nowrap()
            .text_color(pal.askText)
            .child(this.lineSelection.shortRef)
        )
        .child(
          div()
            .flex_1()
            .min_w(0)
            .truncate()
            .text_size(10.5)
            .text_color(t.dim)
            .child(
              narrow
                ? "Marked"
                : "Shift+Click another row to mark range · press a to ask AI"
            )
        )
        .child(
          h_flex()
            .id("ask-strip-open")
            .h(21)
            .px(8)
            .gap(4)
            .flex_none()
            .items_center()
            .rounded(5)
            .cursor_pointer()
            .bg(pal.askText)
            .text_color(askBtnFg)
            .text_size(10.5)
            .font_semibold()
            .whitespace_nowrap()
            .hover((s) => s.opacity(0.9))
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => this.openAskComposer(cx))
            .child("Ask AI (a)")
        )
        .child(
          div()
            .id("ask-strip-clear")
            .size(20)
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .rounded(4)
            .cursor_pointer()
            .text_size(12)
            .text_color(t.dim)
            .tooltip("Clear marked lines (Esc)")
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => {
              this.lineSelection = null;
              this.handle.focus();
              cx.notify();
            })
            .child("×")
        );
    }

    const target = this.currentAskTarget();
    const choice = this.resolvedTargetChoice();
    const hasDraft = Boolean(this.askMessage.trim());
    const totalCount = this.aiQueue.length + (hasDraft && target ? 1 : 0);
    const canSend = totalCount > 0 && !this.askSending;
    const canQueue = hasDraft && Boolean(target) && !this.askSending;

    const statusColor =
      choice?.status === "blocked"
        ? t.blocked || pal.delText
        : choice?.status === "working"
          ? t.working || t.ansi3
          : choice?.status === "done"
            ? t.done || pal.addText
            : choice?.kind === "live"
              ? t.idle || pal.addText
              : pal.askText;
    const progGlyph = choice?.program ? programIcon(choice.program, 11, t.muted) : null;

    return v_flex()
      .id("omnidiff-ask-tray")
      .flex_none()
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .on_mouse_down("left", stop)
      .child(
        h_flex()
          .h(27)
          .px(9)
          .gap(6)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(svg(`${ICONS}/ask.svg`).size(12).flex_none().text_color(pal.askText))
          .when(Boolean(target), (el) =>
            el.child(
              h_flex()
                .px(6)
                .h(19)
                .gap(4)
                .min_w(0)
                .items_center()
                .rounded(4)
                .bg(pal.askBg)
                .font_family(font)
                .text_size(10.5)
                .text_color(pal.askText)
                .child(div().truncate().max_w(narrow ? 150 : 280).child(target.shortRef))
                .when(hasSel, (xEl) =>
                  xEl.child(
                    div()
                      .id("ask-target-unmark")
                      .cursor_pointer()
                      .text_size(11)
                      .text_color(pal.askText)
                      .tooltip("Unmark lines (target whole hunk instead)")
                      .on_mouse_down("left", stop)
                      .on_click((_e, cx) => {
                        this.lineSelection = null;
                        if (this.askOpen) this.askInput.focus();
                        cx.notify();
                      })
                      .child("×")
                  )
                )
            )
          )
          .when(!target && hasQueue, (el) =>
            el.child(
              div()
                .text_size(10.5)
                .text_color(t.muted)
                .child("Batch review queue")
            )
          )
          .child(div().flex_1().min_w(0))
          .when(Boolean(choice), (el) =>
            el.child(
              h_flex()
                .id("ask-agent-cycle")
                .h(20)
                .px(6)
                .gap(4.5)
                .flex_none()
                .items_center()
                .rounded(4)
                .cursor_pointer()
                .bg(t.surface)
                .border_1()
                .border_color(choice.status === "blocked" ? statusColor : t.border)
                .text_size(10.5)
                .whitespace_nowrap()
                .text_color(t.foreground)
                .tooltip(
                  choice.kind === "live"
                    ? `Target agent: ${choice.label} (${choice.status}) — click to switch agent or + New tab`
                    : `${choice.label} — click to cycle available agents`
                )
                .hover((s) => s.bg(t.hover))
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => this.cycleTargetAgent(cx))
                .child(div().size(6).flex_none().rounded(3).bg(statusColor))
                .when(Boolean(progGlyph), (g) => g.child(progGlyph))
                .child(narrow ? choice.compactLabel : choice.label)
            )
          )
          .child(
            div()
              .id("ask-tray-close")
              .size(20)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .rounded(4)
              .cursor_pointer()
              .text_size(12)
              .text_color(t.dim)
              .tooltip(this.askOpen ? "Close prompt bar (Esc)" : "Clear queued comments")
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => {
                if (this.askOpen) {
                  this.askOpen = false;
                  this.askTyping = false;
                } else {
                  this.aiQueue = [];
                }
                this.handle.focus();
                cx.notify();
              })
              .child("×")
          )
      )
      .when(hasQueue, (el) =>
        el.child(
          h_flex()
            .id("omnidiff-ask-queue-row")
            .h(26)
            .px(9)
            .gap(5)
            .items_center()
            .overflow_x_scrollbar()
            .bg(t.surface)
            .border_b(1)
            .border_color(t.border)
            .child(
              div()
                .flex_none()
                .text_size(10)
                .font_semibold()
                .whitespace_nowrap()
                .text_color(pal.moveText)
                .child(`Queued (${this.aiQueue.length}):`)
            )
            .children(
              this.aiQueue.map((it) =>
                h_flex()
                  .id(`ask-q-pill-${it.id}`)
                  .h(19)
                  .px(6)
                  .gap(4)
                  .flex_none()
                  .items_center()
                  .rounded(4)
                  .bg(pal.queuedBadgeBg)
                  .text_size(10)
                  .whitespace_nowrap()
                  .text_color(t.foreground)
                  .tooltip(`${it.lineSpec}\n${it.note}`)
                  .child(
                    div()
                      .font_family(font)
                      .text_color(pal.moveText)
                      .child(it.shortRef)
                  )
                  .child(
                    div()
                      .text_color(t.muted)
                      .child(it.note.length > 22 ? `${it.note.slice(0, 21)}…` : it.note)
                  )
                  .child(
                    div()
                      .id(`ask-q-rm-${it.id}`)
                      .cursor_pointer()
                      .text_color(t.dim)
                      .hover((s) => s.text_color(t.foreground))
                      .on_mouse_down("left", stop)
                      .on_click((_e, cx) => this.removeQueuedAiItem(it.id, cx))
                      .child("×")
                  )
              )
            )
            .when(this.aiQueue.length > 1, (cEl) =>
              cEl.child(
                div()
                  .id("ask-q-clear-all")
                  .px(5)
                  .flex_none()
                  .cursor_pointer()
                  .text_size(10)
                  .whitespace_nowrap()
                  .text_color(t.dim)
                  .hover((s) => s.text_color(pal.delText))
                  .on_mouse_down("left", stop)
                  .on_click((_e, cx) => {
                    this.aiQueue = [];
                    if (this.askOpen) this.askInput.focus();
                    else this.handle.focus();
                    cx.notify();
                  })
                  .child("Clear all")
              )
            )
        )
      )
      .when(this.askOpen, (el) =>
        el.child(
          h_flex()
            .p(7)
            .gap(6)
            .items_center()
            .child(
              div()
                .id("omnidiff-ask-box")
                .flex_1()
                .min_w(0)
                .h(29)
                .px(9)
                .flex()
                .items_center()
                .rounded(6)
                .bg(t.background)
                .border_1()
                .border_color(this.askTyping ? pal.askText : t.border)
                .cursor_text()
                .on_mouse_down("left", stop)
                .child(
                  Input.new(this.askInput)
                    .h_full()
                    .text_size(12)
                    .text_color(t.foreground)
                )
            )
            .child(
              div()
                .id("ask-queue-btn")
                .h(29)
                .px(narrow ? 7 : 9)
                .flex_none()
                .flex()
                .items_center()
                .rounded(6)
                .border_1()
                .border_color(canQueue ? pal.moveText : t.border)
                .bg(t.surface)
                .text_color(canQueue ? pal.moveText : t.dim)
                .text_size(11)
                .whitespace_nowrap()
                .tooltip("Add to multi-comment review queue (Shift+Enter)")
                .when(canQueue, (qEl) => qEl.cursor_pointer().hover((s) => s.bg(t.hover)))
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => {
                  if (canQueue) this.enqueueAiPrompt(cx);
                })
                .child(narrow ? "+Q" : "+ Queue")
            )
            .child(
              div()
                .id("ask-send-btn")
                .h(29)
                .px(narrow ? 9 : 12)
                .flex_none()
                .flex()
                .items_center()
                .rounded(6)
                .bg(canSend ? pal.askText : t.raised)
                .text_color(canSend ? askBtnFg : t.dim)
                .text_size(11.5)
                .font_semibold()
                .whitespace_nowrap()
                .tooltip("Send directly to target AI agent (Enter · Cmd+Enter to also focus agent)")
                .when(canSend, (sEl) => sEl.cursor_pointer().hover((s) => s.opacity(0.92)))
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => {
                  if (canSend) this.sendAiPrompt(cx, false);
                })
                .child(
                  this.askSending
                    ? "Sending…"
                    : totalCount > 1
                      ? `Send (${totalCount})`
                      : "Send"
                )
            )
        )
      )
      .when(!this.askOpen && hasQueue, (el) =>
        el.child(
          h_flex()
            .px(9)
            .py(5)
            .gap(6)
            .justify_between()
            .items_center()
            .child(
              div()
                .id("ask-reopen-btn")
                .px(8)
                .h(24)
                .flex()
                .items_center()
                .rounded(5)
                .cursor_pointer()
                .bg(t.surface)
                .border_1()
                .border_color(t.border)
                .text_size(11)
                .text_color(t.foreground)
                .hover((s) => s.bg(t.hover))
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => this.openAskComposer(cx))
                .child("+ Add another comment (a)")
            )
            .child(
              div()
                .id("ask-send-queued-btn")
                .px(11)
                .h(24)
                .flex()
                .items_center()
                .rounded(5)
                .cursor_pointer()
                .bg(pal.askText)
                .text_color(askBtnFg)
                .text_size(11)
                .font_semibold()
                .hover((s) => s.opacity(0.92))
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => this.sendAiPrompt(cx, false))
                .child(
                  this.askSending
                    ? "Sending…"
                    : `Send ${this.aiQueue.length} queued`
                )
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
    if (window() && !this.started) this.start(cx);
    if (window()) this.followRoot(cx);
    if (window() && JSON.stringify(this.location()) !== this.contextKey && !this.loadingStatus) {
      this.refreshStatus(cx, true);
    }

    const t = theme();
    const pal = buildPalette(t, settings().dark !== false);
    const wide = this.isWide();

    const aiComposer = this.renderAiComposer(t, pal);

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
      .on_window_mouse_move((e, cx) => {
        if (!this.stackDrag) return;
        if (e.pressed_button !== "left") {
          this.stackDrag = null;
          setShared("omnidiff.stackedH", this.stackedH ?? null);
          cx.notify();
          return;
        }
        this.stackedH = Math.round(this.stackDrag.h + (e.position.y - this.stackDrag.y));
        cx.notify();
      })
      .child(this.renderHeader(t, pal))

      .child(
        (wide ? h_flex().items_stretch() : v_flex())
          .id("omnidiff-body")
          .flex_1()
          .min_w(0)
          .min_h(0)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .when(!this.sidebarCollapsed, (el) =>
            el.child(this.renderSidebarOrList(t, pal, wide))
          )
          .when(!wide && !this.sidebarCollapsed && (this.activeFiles().length > 0 || this.scope === "commits"), (el) =>
            el.child(this.stackHandle(t, this.activeFiles().length))
          )
          .child(this.renderDiffPane(t, pal))
      )
      .when(Boolean(aiComposer), (el) => el.child(aiComposer))
      .when(this.scope === "commits" && Boolean(this.banner), (el) =>
        el.child(
          h_flex()
            .px(10)
            .py(4)
            .flex_none()
            .justify_between()
            .items_center()
            .bg(t.raised)
            .border_t(1)
            .border_color(t.border)
            .child(div().text_size(11).text_color(t.muted).truncate().child(this.banner))
            .child(
              div()
                .id("dismiss-commits-banner")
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
      .when(Boolean(this.status) && this.scope !== "commits", (el) => el.child(this.renderFooter(t)));
  }
}
