// OmniDiff for Herdr — Thin GPUI presenter backed by the native Rust `herdr-omnidiff` engine.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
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

export default class OmniDiffMod extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.diffScroll = VirtualListScrollHandle.new();

    this.size = { width: props()?.overlay ? 1040 : 460, height: 700 };
    this.sidebarCollapsed = false;
    this.scope = "all"; // "all" | "unstaged" | "staged" | "commits"
    this.viewPref = "auto"; // "auto" | "unified" | "split"
    this.preset = "default"; // "default" | "minimal" | "full"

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
        if (!this.busy && !this.loadingStatus) this.refreshStatus(cx, true);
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
        } else if (cmd === "close") {
          const oid = props()?.overlay;
          if (oid) closeOverlay(oid);
        }
        cx.notify();
      }
    });
  }

  watchRepo(root, on, cx) {
    if (on || !root || this.watchedRoot === root) return;
    this.watchedRoot = root;
    cx.spawn(async (cx) => {
      try {
        while (this.watchedRoot === root) {
          await watchFolder(root);
          if (this.watchedRoot === root && !this.busy) {
            this.refreshStatus(cx, true);
          }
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

  effectiveViewMode() {
    if (this.viewPref === "split" || this.viewPref === "unified") return this.viewPref;
    return this.size.width >= 720 ? "split" : "unified";
  }

  isWide() {
    return this.size.width >= 720;
  }

  refreshStatus(cx, quiet = false) {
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
      this.error = null;
      this.banner = null;
      this.watchedRoot = null;
    }
    if (!loc.cwd) {
      this.error = "No active workspace folder";
      cx.notify();
      return;
    }

    if (!quiet) this.loadingStatus = true;
    cx.spawn(async (cx) => {
      try {
        const st = await this.api("status", ["--commits", "25"], loc);
        if (JSON.stringify(currentLocation()) !== locKey) return;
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
          if (this.selectedPath && !list.some((f) => f.path === this.selectedPath)) {
            this.selectedPath = null;
            this.diff = null;
          }
          if (!this.selectedPath && list.length > 0) {
            this.selectedPath = list[0].path;
          }
          if (this.selectedPath) {
            await this.loadDiff(this.selectedPath, cx, true);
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
    this.loadingDiff = true;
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
      if (!keepScroll) {
        this.activeChunk = 0;
        if (d.chunks?.length) {
          const row =
            this.effectiveViewMode() === "split"
              ? d.chunks[0].split_row
              : d.chunks[0].unified_row;
          this.diffScroll.scroll_to_item(Math.max(0, row), "top");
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
        const first = this.status?.commits?.[0]?.hash;
        if (first) await this.selectCommit(first, cx, true);
      } else {
        const list = this.activeFiles();
        if (list.length > 0) {
          this.selectedPath = list[0].path;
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
    const c = chunks[idx];
    const row = this.effectiveViewMode() === "split" ? c.split_row : c.unified_row;
    this.diffScroll.scroll_to_item(row, "center");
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

  runMutation(label, sub, args, cx) {
    if (this.busy) return;
    this.busy = true;
    this.banner = null;
    cx.spawn(async (cx) => {
      try {
        const res = await this.api(sub, args);
        if (label) this.banner = label;
        await this.refreshAfterMutation(cx);
        return res;
      } catch (e) {
        this.banner = String(e?.message ?? e);
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
    cx.notify();
  }

  async refreshAfterMutation(cx) {
    const loc = currentLocation();
    const st = await this.api("status", ["--commits", "25"], loc);
    this.status = st;
    if (this.scope !== "commits") {
      const list = this.activeFiles();
      if (this.selectedPath && !list.some((f) => f.path === this.selectedPath)) {
        this.selectedPath = list[0]?.path ?? null;
      }
      if (this.selectedPath) {
        await this.loadDiff(this.selectedPath, cx, true);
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
    const c = this.currentChunk();
    if (!c || !c.patchable || !this.diff || this.scope === "staged" || this.scope === "commits") return;
    const scope = this.scope === "unstaged" ? "unstaged" : "all";
    this.runMutation(
      `Staged hunk ${c.index + 1} in ${this.diff.path}`,
      "stage-chunk",
      [
        "--scope",
        scope,
        "--path",
        this.diff.path,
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
      ],
      cx
    );
  }

  unstageActiveChunk(cx) {
    const c = this.currentChunk();
    if (!c || !c.patchable || !this.diff || this.scope !== "staged") return;
    const args = [
      "--path",
      this.diff.path,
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
    this.runMutation(`Unstaged hunk ${c.index + 1}`, "unstage-chunk", args, cx);
  }

  revertActiveChunk(cx) {
    const c = this.currentChunk();
    if (!c || !c.patchable || !this.diff || this.scope === "staged" || this.scope === "commits") return;
    const scope = this.scope === "unstaged" ? "unstaged" : "all";
    const args = [
      "--scope",
      scope,
      "--path",
      this.diff.path,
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
      cx
    );
  }

  toggleChunkReview(cx) {
    const c = this.currentChunk();
    if (!c || !this.diff) return;
    this.runMutation(
      null,
      "review-toggle",
      ["--path", this.diff.path, "--chunk-sig", c.signature],
      cx
    );
  }

  toggleFileReview(path, fileSig, cx) {
    const args = ["--path", path];
    if (fileSig) args.push("--file-sig", fileSig);
    this.runMutation(null, "review-toggle", args, cx);
  }

  stageFile(path, cx) {
    this.runMutation(`Staged ${path}`, "stage-file", ["--path", path], cx);
  }

  unstageFile(path, cx) {
    this.runMutation(`Unstaged ${path}`, "unstage-file", ["--path", path], cx);
  }

  discardFile(path, cx) {
    const scope = this.scope === "unstaged" ? "unstaged" : "all";
    this.runMutation(
      `Discarded ${path} · Press Undo (z) to restore`,
      "discard-file",
      ["--scope", scope, "--path", path],
      cx
    );
  }

  undoLast(cx) {
    if (!this.status?.undo_count) return;
    this.runMutation("Restored previous snapshot from Undo journal", "undo", [], cx);
  }

  commit(cx) {
    const msg = this.commitMessage.trim();
    if (!msg || this.busy || !this.status) return;
    const hasStaged = (this.status.staged?.length ?? 0) > 0;
    const hasAny = (this.status.all?.length ?? 0) > 0;
    if (!hasStaged && !hasAny) return;

    this.busy = true;
    this.banner = null;
    cx.spawn(async (cx) => {
      try {
        const args = ["--message", msg];
        if (!hasStaged) args.push("--stage-all");
        await this.api("commit", args);
        this.commitMessage = "";
        this.commitInput.set_value("");
        this.banner = "Committed changes";
        await this.refreshAfterMutation(cx);
      } catch (e) {
        this.banner = `Commit failed: ${e?.message ?? e}`;
      } finally {
        this.busy = false;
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
        this.stageActiveChunk(cx);
        cx.stop_propagation();
        break;
      case "S":
        if (this.selectedPath) this.stageFile(this.selectedPath, cx);
        cx.stop_propagation();
        break;
      case "u":
        this.unstageActiveChunk(cx);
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

  renderSegments(segs, t) {
    return segs.map((seg) => {
      if (!seg.op) {
        return div().flex_none().whitespace_nowrap().child(seg.t);
      }
      const bg =
        seg.op === "i"
          ? withAlpha(t.ansi2, "3a")
          : seg.op === "d"
            ? withAlpha(t.ansi1, "3a")
            : seg.op === "u"
              ? withAlpha(t.ansi3, "40")
              : withAlpha(t.ansi4, "28");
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

  rowBgColor(tag, t) {
    if (tag === "i") return withAlpha(t.ansi2, "14");
    if (tag === "d") return withAlpha(t.ansi1, "14");
    if (tag === "u") return withAlpha(t.ansi3, "12");
    if (tag === "m") return withAlpha(t.ansi4, "12");
    return null;
  }

  markerColor(marker, t) {
    if (marker === "+") return t.ansi2;
    if (marker === "-") return t.ansi1;
    if (marker === "~") return t.ansi3;
    if (marker === "⇄") return t.ansi4;
    return t.dim;
  }

  renderChunkBanner(row, t) {
    const active = row.chunk_idx === this.activeChunk;
    return h_flex()
      .w_full()
      .h(ROW_H)
      .flex_none()
      .px(10)
      .gap(8)
      .items_center()
      .bg(active ? t.selected : t.raised)
      .border_l(2)
      .border_color(active ? t.accent : t.border)
      .child(
        div()
          .flex_none()
          .text_size(10.5)
          .font_semibold()
          .text_color(active ? t.foreground : t.muted)
          .child(row.text ?? "")
      )
      .when(Boolean(row.breadcrumb), (el) =>
        el.child(
          div()
            .flex_none()
            .text_size(10.5)
            .text_color(t.ansi4)
            .child(`@ ${row.breadcrumb}`)
        )
      )
      .when(Boolean(row.move_hint), (el) =>
        el.child(
          div()
            .px(5)
            .rounded(3)
            .bg(t.surface)
            .text_size(10)
            .text_color(t.ansi6)
            .child(row.move_hint)
        )
      )
      .when(Boolean(row.reviewed), (el) =>
        el.child(
          div()
            .px(5)
            .rounded(3)
            .bg(withAlpha(t.ansi2, "28"))
            .text_size(10)
            .text_color(t.ansi2)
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

  renderUnifiedRow(row, t) {
    if (row.kind === "chunk") return this.renderChunkBanner(row, t);
    if (row.kind === "elide") return this.renderElideBanner(row, t);

    const active = row.chunk_idx != null && row.chunk_idx === this.activeChunk;
    const bg = this.rowBgColor(row.row_bg, t);
    const marker = row.marker ?? " ";
    return h_flex()
      .w_full()
      .h(ROW_H)
      .flex_none()
      .items_center()
      .when(Boolean(bg), (el) => el.bg(bg))
      .border_l(2)
      .border_color(active ? t.accent : "#00000000")
      .child(
        div()
          .w(42)
          .flex_none()
          .px(4)
          .text_right()
          .whitespace_nowrap()
          .text_color(t.dim)
          .child(row.old_no != null ? String(row.old_no) : "")
      )
      .child(
        div()
          .w(42)
          .flex_none()
          .px(4)
          .text_right()
          .whitespace_nowrap()
          .text_color(t.dim)
          .child(row.new_no != null ? String(row.new_no) : "")
      )
      .child(
        div()
          .w(16)
          .flex_none()
          .text_center()
          .text_color(this.markerColor(marker, t))
          .child(marker)
      )
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .items_center()
          .children(this.renderSegments(row.segs ?? [], t))
      );
  }

  renderSplitSide(cell, t) {
    if (!cell) {
      return h_flex().flex_1().min_w(0).h(ROW_H).bg(withAlpha(t.chrome, "88"));
    }
    const bg = this.rowBgColor(cell.row_bg, t);
    return h_flex()
      .flex_1()
      .min_w(0)
      .h(ROW_H)
      .items_center()
      .overflow_hidden()
      .when(Boolean(bg), (el) => el.bg(bg))
      .child(
        div()
          .w(42)
          .flex_none()
          .px(4)
          .text_right()
          .whitespace_nowrap()
          .text_color(t.dim)
          .child(String(cell.line_no))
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
        h_flex()
          .flex_1()
          .min_w(0)
          .items_center()
          .children(this.renderSegments(cell.segs ?? [], t))
      );
  }

  renderSplitRow(row, t) {
    if (row.kind === "chunk") return this.renderChunkBanner(row, t);
    if (row.kind === "elide") return this.renderElideBanner(row, t);

    const active = row.chunk_idx != null && row.chunk_idx === this.activeChunk;
    return h_flex()
      .w_full()
      .h(ROW_H)
      .flex_none()
      .items_center()
      .border_l(2)
      .border_color(active ? t.accent : "#00000000")
      .child(this.renderSplitSide(row.left, t))
      .child(div().w(1).h(ROW_H).flex_none().bg(t.border))
      .child(this.renderSplitSide(row.right, t));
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

  renderHunkToolbar(t) {
    const d = this.diff;
    if (!d) return null;
    const chunks = d.chunks ?? [];
    const cur = this.currentChunk();
    const canMutate = this.scope !== "commits" && !this.busy;
    const isStaged = this.scope === "staged";
    const summaryLabel = d.summary ? SUMMARY_LABELS[d.summary] ?? d.summary : null;

    const actionBtn = (id, label, icon, color, tip, handler, active = false) =>
      h_flex()
        .id(id)
        .h(22)
        .px(7)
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
        .tooltip(tip)
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => handler(cx))
        .when(Boolean(icon), (el) =>
          el.child(svg(`${ICONS}/${icon}.svg`).size(11).text_color(color ?? t.foreground))
        )
        .child(label);

    return h_flex()
      .h(32)
      .flex_none()
      .px(10)
      .gap(6)
      .items_center()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .overflow_x_scrollbar()
      .when(Boolean(d.language), (el) =>
        el.child(
          div()
            .px(5)
            .py(1)
            .rounded(4)
            .bg(t.raised)
            .text_size(10)
            .text_color(t.muted)
            .child(d.language)
        )
      )
      .when(Boolean(summaryLabel), (el) =>
        el.child(
          div()
            .px(5)
            .py(1)
            .rounded(4)
            .bg(withAlpha(t.ansi4, "24"))
            .text_size(10)
            .text_color(t.ansi4)
            .child(summaryLabel)
        )
      )
      .when(d.counts.updates > 0 || d.counts.moves > 0, (el) =>
        el.child(
          h_flex()
            .gap(5)
            .items_center()
            .text_size(10.5)
            .when(d.counts.insertions > 0, (x) =>
              x.child(div().text_color(t.ansi2).child(`+${d.counts.insertions}`))
            )
            .when(d.counts.deletions > 0, (x) =>
              x.child(div().text_color(t.ansi1).child(`−${d.counts.deletions}`))
            )
            .when(d.counts.updates > 0, (x) =>
              x.child(div().text_color(t.ansi3).child(`~${d.counts.updates}`))
            )
            .when(d.counts.moves > 0, (x) =>
              x.child(div().text_color(t.ansi4).child(`⇄${d.counts.moves}`))
            )
        )
      )
      .child(div().flex_1())
      .when(chunks.length > 0, (el) =>
        el
          .child(
            h_flex()
              .gap(2)
              .items_center()
              .child(
                div()
                  .id("hunk-prev")
                  .size(20)
                  .flex()
                  .items_center()
                  .justify_center()
                  .rounded(4)
                  .cursor_pointer()
                  .text_color(t.muted)
                  .tooltip("Previous hunk (p)")
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => this.stepChunk(-1, cx))
                  .child(svg(`${ICONS}/chevron-left.svg`).size(12).text_color(t.muted))
              )
              .child(
                div()
                  .px(4)
                  .text_size(11)
                  .text_color(t.muted)
                  .child(`${Math.min(this.activeChunk + 1, chunks.length)}/${chunks.length}`)
              )
              .child(
                div()
                  .id("hunk-next")
                  .size(20)
                  .flex()
                  .items_center()
                  .justify_center()
                  .rounded(4)
                  .cursor_pointer()
                  .text_color(t.muted)
                  .tooltip("Next hunk (n)")
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => this.stepChunk(1, cx))
                  .child(svg(`${ICONS}/chevron-right.svg`).size(12).text_color(t.muted))
              )
          )
          .when(Boolean(cur?.move_info?.target_chunk != null), (mEl) =>
            mEl.child(
              actionBtn(
                "hunk-jump-move",
                "Move",
                null,
                t.ansi6,
                "Jump to moved counterpart (m)",
                (cx) => this.jumpToChunk(cur.move_info.target_chunk, cx)
              )
            )
          )
          .when(canMutate && !isStaged && Boolean(cur?.patchable), (sEl) =>
            sEl
              .child(
                actionBtn(
                  "hunk-stage",
                  "Stage",
                  "stage",
                  t.ansi2,
                  "Accept / stage this hunk to Git index (s)",
                  (cx) => this.stageActiveChunk(cx)
                )
              )
              .child(
                actionBtn(
                  "hunk-revert",
                  "Revert",
                  "revert",
                  t.ansi1,
                  "Reject / revert this hunk in working tree (x · reversible via Undo)",
                  (cx) => this.revertActiveChunk(cx)
                )
              )
          )
          .when(canMutate && isStaged && Boolean(cur?.patchable), (uEl) =>
            uEl.child(
              actionBtn(
                "hunk-unstage",
                "Unstage",
                "unstage",
                t.ansi3,
                "Unstage this hunk from index (u)",
                (cx) => this.unstageActiveChunk(cx)
              )
            )
          )
          .when(canMutate, (rEl) =>
            rEl.child(
              actionBtn(
                "hunk-review",
                cur?.reviewed ? "Reviewed" : "Review",
                "check",
                cur?.reviewed ? t.ansi2 : t.muted,
                "Mark hunk reviewed (v or right-click row)",
                (cx) => this.toggleChunkReview(cx),
                Boolean(cur?.reviewed)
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
        .px(7)
        .gap(4)
        .flex_none()
        .items_center()
        .rounded(5)
        .cursor_pointer()
        .bg(active ? t.selected : "#00000000")
        .text_color(active ? t.foreground : t.muted)
        .text_size(11)
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.switchScope(id, cx))
        .child(label)
        .when(count != null, (el) =>
          el.child(div().text_size(10).text_color(t.dim).child(String(count)))
        );
    };

    const batchRow =
      this.scope === "unstaged" && (st?.unstaged?.length ?? 0) > 0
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
        : this.scope === "staged" && (st?.staged?.length ?? 0) > 0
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

    return v_flex()
      .when(fullHeight, (el) =>
        el.w(268).flex_none().h_full().border_r(1).border_color(t.border)
      )
      .when(!fullHeight, (el) =>
        el
          .w_full()
          .flex_none()
          .h(Math.min(210, Math.max(76, files.length * 28 + 44)))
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

  renderDiffPane(t) {
    const d = this.diff;
    const mode = this.effectiveViewMode();
    const font = settings().font_family ?? "JetBrains Mono";

    if (!d) {
      return v_flex()
        .flex_1()
        .h_full()
        .min_w(0)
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
        );
    }

    const toolbar = this.renderHunkToolbar(t);
    if (d.binary) {
      return v_flex()
        .flex_1()
        .h_full()
        .min_w(0)
        .min_h(0)
        .when(Boolean(toolbar), (el) => el.child(toolbar))
        .child(this.renderBinaryView(d, t));
    }

    const rows = mode === "split" ? d.split_rows ?? [] : d.unified_rows ?? [];
    const minPx =
      mode === "split"
        ? 640
        : Math.max(320, (d.max_unified_chars ?? 60) * 7.2 + 120);

    return v_flex()
      .flex_1()
      .h_full()
      .min_w(0)
      .min_h(0)
      .when(Boolean(toolbar), (el) => el.child(toolbar))
      .child(
        div()
          .flex_1()
          .min_h(0)
          .relative()
          .font_family(font)
          .text_size(11.5)
          .child(
            div()
              .id("omnidiff-scroll-x")
              .size_full()
              .overflow_x_scrollbar()
              .child(
                div()
                  .w_full()
                  .min_w(minPx)
                  .h_full()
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
                              ? this.renderSplitRow(row, t)
                              : this.renderUnifiedRow(row, t)
                          )
                    )
                      .size_full()
                      .track_scroll(this.diffScroll)
                      .on_item_click((key, cx) => this.handleRowClick(key, cx))
                      .on_item_secondary_click((key, _e, cx) =>
                        this.handleRowRightClick(key, cx)
                      )
                  )
              )
          )
          .child(
            Scrollbar.vertical("omnidiff-rows")
              .viewport_from_layout()
              .absolute()
              .inset_0()
          )
      );
  }

  renderHeader(t) {
    const overlayId = props()?.overlay;
    const mode = this.effectiveViewMode();
    const wide = this.isWide();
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
        .on_click((_e, cx) => onClick(cx))
        .child(
          svg(`${ICONS}/${icon}.svg`)
            .size(13.5)
            .text_color(active ? t.foreground : t.muted)
        );

    return h_flex()
      .h(40)
      .flex_none()
      .px(12)
      .gap(6)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .bg(t.chrome)
      .child(svg(`${ICONS}/omnidiff.svg`).size(15).text_color(t.accent))
      .child(div().font_semibold().child("OmniDiff"))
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
            .max_w(130)
            .child(this.status.branch)
        )
      )
      .when(!this.status?.omnidiff_bin && Boolean(this.status), (el) =>
        el.child(
          div()
            .px(5)
            .py(1)
            .rounded(4)
            .bg(withAlpha(t.ansi3, "24"))
            .text_size(10)
            .text_color(t.ansi3)
            .child("fallback")
        )
      )
      .child(div().flex_1())
      .when(undoCount > 0, (el) =>
        el.child(
          h_flex()
            .id("btn-undo")
            .h(24)
            .px(7)
            .gap(4)
            .items_center()
            .rounded(5)
            .cursor_pointer()
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .text_size(11)
            .text_color(t.foreground)
            .tooltip(
              `Undo: ${this.status?.undo_top?.label ?? "last discard"} (z)`
            )
            .hover((s) => s.bg(t.hover))
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => this.undoLast(cx))
            .child(svg(`${ICONS}/undo.svg`).size(12).text_color(t.foreground))
            .child(`Undo (${undoCount})`)
        )
      )
      .child(
        div()
          .id("btn-preset")
          .h(24)
          .px(7)
          .flex()
          .items_center()
          .rounded(5)
          .cursor_pointer()
          .bg(t.surface)
          .border_1()
          .border_color(t.border)
          .text_size(10.5)
          .text_color(t.muted)
          .tooltip("Cycle OmniDiff render preset (Default / Minimal / Full)")
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", stop)
          .on_click((_e, cx) => this.cyclePreset(cx))
          .child(
            this.preset === "minimal"
              ? "Minimal"
              : this.preset === "full"
                ? "Full"
                : "Auto preset"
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
      .when(wide, (el) =>
        el.child(
          iconBtn(
            "btn-toggle-files",
            this.sidebarCollapsed ? "chevron-right" : "chevron-left",
            this.sidebarCollapsed ? "Show file list" : "Collapse file list",
            (cx) => {
              this.sidebarCollapsed = !this.sidebarCollapsed;
              cx.notify();
            }
          )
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
      .child(this.renderHeader(t))
      .child(
        (wide ? h_flex().items_stretch() : v_flex())
          .id("omnidiff-body")
          .flex_1()
          .min_w(0)
          .min_h(0)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .when(!wide || !this.sidebarCollapsed, (el) =>
            el.child(this.renderSidebarOrList(t, wide))
          )
          .child(this.renderDiffPane(t))
      )
      .when(this.scope !== "commits", (el) => el.child(this.renderFooter(t)));
  }
}
