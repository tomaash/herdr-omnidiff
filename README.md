# herdr-omnidiff

An AST-aware, content-aware Git diff & hunk-staging replacement mod for [Herdr](https://herdr.dev), powered by [`ivankovic/omnidiff`](https://github.com/ivankovic/omnidiff) and a native compiled Rust backend (`herdr-omnidiff`).

![OmniDiff Preview](preview.png)

## Highlights

- **Zero-lag Native Rust Engine + Thin GPUI Presenter**: All Git plumbing, parallel `git` status/numstat/log queries, `omnidiff --mode json` execution, UTF-8 byte-span slicing, Patience Side-by-Side alignment, and zero-context patch construction run in native Rust (`~/.local/bin/herdr-omnidiff`). `mods/omnidiff/main.js` stays a lightweight stateless GPUI virtual-list presenter.
- **Structural & Content-Aware Diffing via `omnidiff`**:
  - Tree-sitter AST token spans (`insert`, `delete`, `update`, `move`) with moved-block (`⇄`) cross-hunk jumping (`m`) and enclosing function/class `@ reference_line` breadcrumbs.
  - Semantic summary badges (`Moved only`, `Whitespace only`, `Comments only`, `Identical`).
  - Native Picture diff cards (side-by-side before/after previews, changed pixel percentages, bounding boxes) and Container diff cards (`ZIP`, `TAR`, `DOCX`, `EPUB`, `ODT`).
  - Automatic pure-Rust Patience fallback when `omnidiff` is unavailable or `large_residual` triggers.
- **Full Change Acceptance, Rejection & Agent Review Workflow**:
  - **Hunk-level Stage / Unstage** (`s` / `u`): Applies individual hunks directly to the Git index (`git hash-object` + `git update-index` with Patience/3-way index mapping) across both `All` and `Unstaged`/`Staged` scopes — including adjacent hunks, partially-staged files, untracked files, deletions, and renames.
  - **Hunk-level Revert & File Discard with Undo Journal** (`x` / `z`): Reverts hunks in the working tree with SHA-256 optimistic concurrency protection so concurrent agent edits are never clobbered, backed by a persistent 25-entry Undo stack.
  - **Agent Code Review Checkmarks** (`v` or right-click row): Mark hunks/files `✓ Reviewed`, keyed by content hash so subsequent agent edits automatically re-flag modified hunks.
  - **1-Click Interactive OmniDiff TUI** (`t`): Opens full interactive `omnidiff` (with Kitty terminal image diff modes) in a split terminal pane or new tab.
- **Dual Docked + Wide Floating Side-by-Side Modes**:
  - Replaces `changes` in `layouts/main-omnidiff.json` (`460px` default right panel, resizable up to `1600px`; switches from Unified to Side-by-Side automatically once the diff pane has `>= 920px` of width).
  - Global `cmd-shift-g` opens a wide (`94%` window width × `90%` height) draggable Side-by-Side window over any layout.
  - Sticky-gutter synchronized horizontal scrolling (2-finger trackpad swipe, `Shift` + wheel, draggable bottom scrollbar, `←`/`→` or `h`/`l` keys) plus 1-click / `w` Soft Line Wrap so code context is never clipped.

## Requirements

- [Herdr](https://herdr.dev) (`herdr-app`)
- Rust toolchain (`cargo`)
- [`omnidiff`](https://github.com/ivankovic/omnidiff) (`brew install ivankovic/tap/omnidiff` or `cargo install omnidiff`)

## Install

```bash
./install.sh
```

What `./install.sh` does:
1. Builds `target/release/herdr-omnidiff` and installs it to `~/.local/bin/herdr-omnidiff`.
2. Installs `mods/omnidiff` into `${HERDR_APP_HOME:-~/.config/herdr-app}/mods/omnidiff` and verifies it with `herdr-app check`.
3. Clones Herdr's `main` layout into `layouts/main-omnidiff.json` (leaving Herdr's shipped `main.json` untouched) and switches to it.
4. Binds `cmd-shift-g` to `mod.open:omnidiff` in `keys.json` if `cmd-shift-g` is currently unbound.

### Uninstall

```bash
./install.sh --uninstall
```

Switches back to `main`, removes `mods/omnidiff`, `layouts/main-omnidiff.json`, and the `cmd-shift-g` binding.

## Keyboard Shortcuts (when OmniDiff has focus)

| Key | Action |
| --- | --- |
| `j` / `k` or `↓` / `↑` | Next / previous file |
| `n` / `p` or `]` / `[` | Next / previous hunk |
| `s` / `S` | Stage active hunk / Stage entire file |
| `u` / `U` | Unstage active hunk / Unstage entire file |
| `x` | Revert active hunk in working tree (saved to Undo journal) |
| `z` | Undo last hunk revert or file discard |
| `v` / Right-click | Toggle `✓ Reviewed` on active hunk |
| `m` | Jump to moved (`⇄`) counterpart hunk |
| `Tab` | Toggle Unified / Side-by-Side Split view |
| `w` | Toggle Soft Line Wrap vs horizontal scroll |
| `←` / `→` or `h` / `l` | Pan diff horizontally (`0` / `$` for start / end of line) |
| `b` | Collapse / expand file list |
| `t` | Open current diff or repo review in interactive `omnidiff` TUI |
| `r` | Refresh Git status |
| `Esc` | Blur commit input or close floating OmniDiff window |
