# herdr-omnidiff

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Herdr Mod](https://img.shields.io/badge/Herdr-Mod%20%26%20Layout-7aa2f7)](https://herdr.dev)
[![Powered by OmniDiff](https://img.shields.io/badge/diff%20engine-omnidiff%20%2B%20Patience-9ece6a)](https://github.com/ivankovic/omnidiff)

An AST-aware, content-aware Git diff, code-review, and hunk-staging mod for **[Herdr](https://herdr.dev)**, powered by **[`ivankovic/omnidiff`](https://github.com/ivankovic/omnidiff)** and a native Rust backend (`herdr-omnidiff`).

`herdr-omnidiff` replaces Herdr's default line-based `changes` panel inside a cloned personal layout (`main-omnidiff`) and binds **`cmd-shift-g`** to a wide (`94% × 90%`) Side-by-Side review window over any layout—combining Tree-sitter structural token diffs, inline line-marking + direct AI agent prompts, moved-code cross-jumping, picture/archive diff cards, 0ms optimistic hunk staging, an Undo journal, and live Herdr theme synchronization.

![OmniDiff Preview](preview.png)

---

## Features

### Structural & Content-Aware Diffing
- **Tree-sitter AST Token Diffs (`--minimal` preset by default)**: Highlights only the syntactic tokens that changed (`insert`, `delete`, `update`, `move`) rather than painting whole rewritten lines, with one-click cycling between `Minimal`, `Full`, and `Auto` presets. The starting preset can be set in the layout block: `{ "mod": "omnidiff", "props": { "preset": "full" } }`.
- **Moved-Block Detection (`⇄`) & Scope Breadcrumbs**: Cross-links moved hunks so pressing `m` (or clicking the `Move` badge) jumps straight between source and destination, with enclosing function/struct/class `@ breadcrumb` headers.
- **Semantic Change Badges**: Flags changes that are `Moved only`, `Whitespace only`, `Comments only`, or `Identical` at a glance.
- **Rich Binary & Archive Cards**:
  - **Pictures (`PNG`, `JPEG`, `WebP`, `GIF`, etc.)**: Side-by-side before/after previews, changed-pixel counts/percentages, and bounding-box regions.
  - **Containers (`ZIP`, `TAR`, `DOCX`, `EPUB`, `ODT`)**: Structured member-by-member diff summaries.
  - **1-Click Interactive TUI (`t`)**: Opens [`omnidiff`](https://github.com/ivankovic/omnidiff) directly in a split Herdr terminal pane or tab (including Kitty terminal graphics image diff modes).
- **Automatic Pure-Rust Fallback**: Falls back transparently to built-in [`similar`](https://crates.io/crates/similar) Patience line + intra-line diffing when `omnidiff` is not installed or when a generated/minified file exceeds `omnidiff`'s residual cap.

### Fast Hunk Acceptance, Rejection & Direct AI Code Review
- **Mark Lines & Ask AI Directly (`Click` / `Shift+Click` / `a`)**:
  - **Single-Line, Line-Range, or Whole-Hunk Targeting**: Click any diff row to mark a line, `Shift+Click` another row to mark a contiguous range (aware of `Before` vs `After` columns in Side-by-Side Split view), or press `a` / `c` to target the active hunk.
  - **Live Herdr Agent Delivery**: Automatically discovers running AI coding agents in your active Herdr space (`agents()`) and sends a structured diff snippet + exact `path:start-end` coordinates via `hc send` (never force-sending past `blocked` permission prompts), or launches a new agent tab (`tab.new`) if none is running.
  - **PR-Style Batch Review Queue (`+ Queue` / `Shift+Enter`)**: Queue review comments across multiple line ranges and files, then send the entire batch to your agent in one structured prompt.
- **0ms Optimistic Hunk Stage / Unstage (`s` / `u`)**: Stages or unstages individual hunks directly in the Git index (`git hash-object` + `git update-index` with Patience + `git merge-file` 3-way index mapping) across `All`, `Unstaged`, and `Staged` scopes—handling adjacent hunks, partially staged files, untracked files, renames, and deletions cleanly.
- **Safe Working-Tree Hunk Revert & Undo Journal (`x` / `z`)**: Reverts individual hunks or discards whole files with SHA-256 optimistic concurrency checks so concurrent AI agent edits are never clobbered, backed by a persistent **25-entry Undo stack**.
- **Content-Hashed Review Checkmarks (`v` / Right-Click)**: Mark hunks or files `✓ Reviewed`; if an agent modifies that hunk again later, its signature changes and the checkmark automatically clears.
- **Inline Commit Bar**: Commit staged changes (or stage-all + commit in one step) directly from the footer.

### Responsive Ergonomics & Live Theme Sync
- **Dual Docked + Wide Floating Modes**:
  - **Docked Workspace Panel**: Sits in the right `Changes` slot of `main-omnidiff` (`460px` default, resizable `300px`–`1600px`), automatically switching from Unified to lockstep Side-by-Side Split once the diff pane reaches `920px`.
  - **Wide Shortcut Window (`cmd-shift-g`)**: Opens a draggable `94% × 90%` Side-by-Side review window over any layout.
- **Zero-Clip Long Lines**: Sticky line-number gutters with synchronized horizontal trackpad/wheel scrolling, a draggable bottom scrollbar, keyboard panning (`←`/`→`, `h`/`l`, `0`/`$`), and a 1-click / `w` **Soft Line Wrap** toggle.
- **Folder Mode (several repos & worktrees)**: Open a terminal in a folder that holds several repositories—or a repo with agent worktrees (`.claude/worktrees/*`, `_worktrees/*`, anywhere `git worktree list` knows)—and a `repo › branch` chooser in the header groups open changes and recently committed work. Expand **All repositories** to browse the rest.
- **Native Herdr Theme Synchronization**:
  - Inherits your active Herdr layout theme on install and reacts live to `app.theme` switches (Tokyo Night, Catppuccin, Paper, Atom One, etc.).
  - Blends row/span diff highlights and code syntax token colors directly against Herdr's `theme()` and `settings().dark`.
  - Generates a matching `[custom_palette]` (`OMNIDIFF_CONFIG`) whenever launching the interactive `omnidiff` TUI—without modifying your `~/.config/omnidiff/config.toml`.

### Folder Mode

OmniDiff follows the focused terminal. Click the `repo › branch ▾` chip or press `g` to switch checkouts. The `+N` badge counts other checkouts with open changes. In a parent folder the same dropdown stays in the header. OmniDiff uses your last explicit selection, then the first checkout with open changes, then the most recently committed checkout. If several inactive checkouts remain, use the dropdown to choose one. Use ↑/↓ and Enter to pick a row, or Esc to close the popover.

- **Open changes** groups repositories and worktrees with uncommitted files. Select one to review its working tree.
- **Recently committed** shows clean checkouts whose HEAD was committed in the last hour, newest first. Select one to review that commit. The time comes from Git’s committer timestamp, so a checkout or pull alone does not reset the clock.
- **All repositories** expands to include every discovered checkout, even those without a first commit. Select one to see its working tree.

OmniDiff looks in the enclosing repository, up to three directory levels below the terminal, and in linked Git worktrees wherever they live. It skips hidden folders, symlinks, `node_modules`, `target`, `dist`, `build`, `vendor` and `Pods` during directory traversal. Scans run every 30 seconds and on refresh (`r`). Finish any commit message or AI draft before switching checkouts.

Run `herdr-omnidiff api scan --cwd <dir> [--depth N]` for changed checkouts as JSON. Add `--all` for clean checkouts and their latest commit metadata.

### Reviewing commits

On a clean working tree, **Review commit** opens the latest commit regardless of its age. Use **Commits ▾** after **Staged** to choose among the last 30 commits. The selected hash replaces the dropdown label. File changes are read-only and Ask AI stays available. A new commit or edit updates the working tree counts while you keep reviewing the selected commit. Click **All**, **Unstaged** or **Staged** to return to live changes.

---

## Architecture

```mermaid
flowchart LR
  subgraph Herdr["Herdr Desktop (gpui-kit / mods/omnidiff)"]
    UI["OmniDiffMod (View)<br/>Virtual List + Sticky Toolbar + Theme Mixer"]
  end
  subgraph Engine["~/.local/bin/herdr-omnidiff (Native Rust)"]
    API["CLI API<br/>status · scan · diff · stage-chunk · revert-chunk · undo"]
    CACHE["SHA-256 AST Diff Cache &<br/>25-Entry Undo Journal"]
  end
  subgraph Tools["Local Developer Toolchain"]
    GIT["git plumbing<br/>(lock-free status, hash-object, update-index)"]
    OD["omnidiff --mode json<br/>(+ pure-Rust Patience fallback)"]
  end

  UI -- "exec() JSON" --> API
  API --> CACHE
  API --> GIT
  API --> OD
```

All heavy lifting—Git plumbing, blob materialization, `omnidiff --mode json` execution, UTF-8 byte-offset slicing, Patience Side-by-Side alignment, and index patch math—runs in compiled Rust (`~/.local/bin/herdr-omnidiff`). `mods/omnidiff/main.js` stays a stateless GPUI virtual-list presenter with zero background polling loops or timer animations.

---

## Requirements

- **[Herdr](https://herdr.dev)** (`herdr-app` on `PATH`, installed automatically by the macOS/Linux Herdr app)
- **`git`** (`2.25+`)
- **Rust toolchain** (`cargo` / `rustc 1.92+`) to build the native `herdr-omnidiff` binary
- **[`omnidiff`](https://github.com/ivankovic/omnidiff)** (`0.3.0+`, optional but strongly recommended for AST, picture, and archive diffs):
  ```bash
  # macOS / Linux via Homebrew
  brew install ivankovic/omnidiff/omnidiff

  # Or the official installer (falls back to a prebuilt binary in ~/.local/bin
  # when Homebrew can't build it, e.g. with an older Xcode)
  curl -fsSL https://ivankovic.github.io/omnidiff/install.sh | sh

  # Or from source via Cargo
  cargo install --locked omnidiff
  ```

---

## Installation

Clone this repository and run the installer:

```bash
git clone https://github.com/verte21/herdr-omnidiff.git
cd herdr-omnidiff
./install.sh
```

### What `./install.sh` Does (Safely & Non-Destructively)
1. Compiles `target/release/herdr-omnidiff` and installs it atomically to `~/.local/bin/herdr-omnidiff`.
2. Installs `mods/omnidiff/` into `${HERDR_APP_HOME:-~/.config/herdr-app}/mods/omnidiff` and validates it with `herdr-app check`.
3. Clones your active layout into `layouts/main-omnidiff.json` via `layout.clone` (leaving Herdr's shipped `layouts/main.json` and shipped `mods/changes` completely untouched), swaps the `changes` block to `omnidiff`, switches to `main-omnidiff`, and syncs your active theme via `app.theme`.
4. Binds `cmd-shift-g` → `mod.open:omnidiff` in `keys.json` **only** if `cmd-shift-g` is currently unbound.

> **Using Remote SSH Spaces?** Herdr runs `exec()` commands on the space's target machine. If you inspect repositories inside a remote SSH space (`hc machine ls`), build/copy `herdr-omnidiff` to `~/.local/bin/herdr-omnidiff` on that remote host as well.

### Uninstall

```bash
./install.sh --uninstall
```

Switches Herdr back to your previous layout (or `main`), removes `~/.config/herdr-app/mods/omnidiff`, `layouts/main-omnidiff.json`, `data/omnidiff/`, and removes the `cmd-shift-g` shortcut if it still points to `mod.open:omnidiff`.

---

## Keyboard & Mouse Reference

### Global Shortcut
| Shortcut | Action |
| --- | --- |
| `cmd-shift-g` | Open / close the wide (`94% × 90%`) floating OmniDiff Side-by-Side window |

### Inside OmniDiff (when panel or window is focused)
| Key / Gesture | Action |
| --- | --- |
| `j` / `k` or `↓` / `↑` | Next / previous changed file |
| `n` / `p` or `]` / `[` (or `Alt+↓` / `Alt+↑`) | Next / previous hunk (pinned `< 1/N >` stepper) |
| `s` / `S` | Stage active hunk / Stage entire file |
| `u` / `U` | Unstage active hunk / Unstage entire file |
| **Click diff row** / `Shift` + **Click** | Mark single line / mark contiguous line range & open Ask AI composer |
| `a` or `c` | Open **Ask AI** prompt bar for marked line(s) or active hunk (`Enter` = send, `Shift+Enter` = queue) |
| `x` | Revert active hunk in working tree (saved to Undo journal) |
| `z` | Undo most recent hunk revert or file discard (up to 25 snapshots) |
| `v` or **Right-Click row** | Toggle `✓ Reviewed` on active hunk |
| `m` | Jump to moved (`⇄`) counterpart hunk |
| `Tab` | Cycle Unified / Side-by-Side Split view |
| `w` | Toggle Soft Line Wrap vs horizontal scrolling |
| `←` / `→` or `h` / `l` (`Shift` for fast pan) | Scroll code horizontally (`0` / `Home` = start, `$` / `End` = end) |
| **2-finger swipe** or `Shift` + **Wheel** | Smooth horizontal pan with sticky line-number gutters |
| `b` | Collapse / expand file list sidebar |
| `t` | Open current file or repo review in interactive `omnidiff` TUI |
| `r` | Refresh Git status |
| `g` | Open the `repo › branch` chooser (Folder Mode) |
| `Esc` | Close Ask AI bar, clear marked lines, blur commit input, or close floating OmniDiff window |

---

## Files & Privacy

`herdr-omnidiff` runs **100% locally** and makes **zero network requests** (AI review prompts are delivered locally via `hc send` or `tab.new` to the coding agent you run inside Herdr).

| Path | Purpose |
| --- | --- |
| `~/.local/bin/herdr-omnidiff` | Native Rust diff/staging CLI backend |
| `~/.config/herdr-app/mods/omnidiff/` | GPUI mod (`main.js`, `mod.json`, 15 vector icons) |
| `~/.config/herdr-app/layouts/main-omnidiff.json` | Personal cloned layout routing the `changes` panel to `omnidiff` |
| `~/.config/herdr-app/data/omnidiff/` | Mod-private review state, 25-entry Undo journal, AST diff cache, and generated `tui-config.toml` |

Herdr's shipped files (`layouts/main.json`, `mods/changes`, `icons/`, `frame/`, `*.d.ts`, `Herdr.app`) and your personal `~/.config/omnidiff/config.toml` are never modified.

---

## Development & Verification

```bash
# Run unit & Git-plumbing integration tests
cargo test

# Lint Rust backend
cargo clippy --all-targets -- -D warnings

# Reinstall & run Herdr's headless GPUI mod verifier
./install.sh
herdr-app check ~/.config/herdr-app/mods/omnidiff
herdr-app status
```

Repository layout:
- `src/` — Rust backend (`main.rs`, `git.rs`, `diff_engine.rs`, `actions.rs`, `state.rs`, `installer.rs`, `types.rs`, `tests.rs`)
- `mods/omnidiff/` — Herdr GPUI mod (`main.js`, `mod.json`, `icons/*.svg`)
- `keys.json` & `RECIPE.md` — Herdr community mod sharing manifest and rebuild recipe (`herdr-mod`)

---

## License, Attribution & Upstream Compliance

- **`herdr-omnidiff` (this repository)**: Licensed under the **[MIT License](LICENSE)**.
- **[Herdr](https://github.com/herdrdev/herdr)**: Licensed under the **Apache License 2.0**. `herdr-omnidiff` follows Herdr's mod & layout guidelines (`layout.clone`, isolated `mods/omnidiff/` assets, bounded `View.close` cleanup, `cx` lifecycle rules, and zero modifications to shipped Herdr files).
- **[OmniDiff (`ivankovic/omnidiff`)](https://github.com/ivankovic/omnidiff)** by Marko Ivanković: External CLI tool licensed under **`AGPL-3.0-only`** (with an optional paid commercial license via `LICENSE-COMMERCIAL` / GitHub Sponsors for organizations that cannot use AGPL software internally). `herdr-omnidiff` does **not** copy, link against, or redistribute any `omnidiff` source code or binaries; it invokes the user's own locally installed `omnidiff` executable as a separate CLI process over JSON `stdout` (and falls back to MIT/Apache-2.0 `similar` Patience diffing when `omnidiff` is absent).

*`herdr-omnidiff` is an independent community integration and is not affiliated with or endorsed by Herdr or Marko Ivanković.*
