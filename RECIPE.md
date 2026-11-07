# OmniDiff

OmniDiff replaces Herdr's plain line-based `changes` panel with an AST-aware, content-aware Git diff and hunk acceptance workbench powered by `ivankovic/omnidiff` and a native Rust backend (`herdr-omnidiff`). It docks seamlessly in the right workspace panel (`460px` default, resizable `300px`–`1600px`) and opens on demand via `cmd-shift-g` as a wide (`94%` width × `90%` height) draggable Side-by-Side window over any layout, with sticky-gutter horizontal scrolling and soft line wrapping (`w`).

![OmniDiff](preview.png)

## What you see

- **Header bar (`40px` high, `theme().chrome` background, `1px` bottom border):** Displays the tinted `omnidiff.svg` icon (`15px`, `theme().accent`), **OmniDiff** title, current branch pill (`max-width: 130px`), an **Undo (`N`)** pill whenever discarded snapshots exist in the journal, a render preset button (`Minimal` default, cycling `Minimal` / `Full` / `Auto preset`), a view-mode toggle (`split.svg` / `unified.svg`), a sidebar collapse chevron when `width >= 720px`, an **Open in OmniDiff TUI** terminal launcher (`terminal.svg`), refresh (`refresh.svg`), and an overlay close button (`close.svg`) when floating.
- **Responsive body (`width < 720px` stacked vertically; `width >= 720px` split horizontally with a `268px` left file rail):**
  - **Scope bar (`31px` high):** Four scope pills (`All`, `Unstaged`, `Staged`, `Commits`) with live counts, plus contextual `+ Stage All` / `− Unstage All` batch bars and a scrollable 25-commit history list (`170px` tall in wide mode, `84px` in narrow mode) when `Commits` is active.
  - **Changed file list:** `27px` rows showing status (`A`/`?` in `ansi2`, `D`/`U` in `ansi1`, `R` in `ansi4`, `M` in `ansi3`), `✓` reviewed badge, dimmed directory prefix, filename, `+add` / `−del` counters, and inline `19px` quick-action buttons (`Stage`, `Unstage`, `Discard`).
  - **Sticky hunk toolbar (`32px` high, `theme().chrome`):** Language badge (`Rust`, `TypeScript`, etc.), semantic summary pill (`Moved only`, `Comments only`, `Whitespace only`, `Identical`), token operation counters (`+`, `−`, `~`, `⇄`), hunk stepper (`1/N` with prev/next chevrons), cross-hunk `Move` jump pill, `Stage`, `Revert`, `Unstage`, and `Review` (`✓ Reviewed`) buttons.
  - **Virtualized AST diff viewport (`22px` row height, monospace `settings().font_family` at `11.5px`):**
    - Below `720px` (or when `Unified` is selected): dual line-number columns (`42px` each), semantic operation marker (`+`, `-`, `⇄`), and intra-line token highlights (`ansi2` + `3a` alpha for insertions/after-updates, `ansi1` + `3a` for deletions/before-updates, `ansi4` + `28` for moved code) with `2px` left `theme().accent` bar on the active hunk, `@ reference_line` scope breadcrumbs, and clickable `⋯ N unchanged lines ⋯` folds.
    - At `720px` and wider (or when `Split` is selected): lockstep two-column Patience-aligned Side-by-Side rows separated by a `1px` `theme().border` rule, shading empty counterpart cells in `theme().chrome` (`88` alpha).
    - Binary, picture, and archive diffs render dedicated content cards: side-by-side before/after image previews with changed-pixel percentages and bounding regions, or container (`ZIP`/`TAR`/`DOCX`/`EPUB`/`ODT`) member diff lists.
- **Commit footer (`theme().chrome`, `1px` top border, hidden in `Commits` scope):** Dismissible status/undo banner above a `30px` commit message `Input` and primary `Commit staged (N)` / `Commit all (N)` button (`theme().solid` on `theme().solid_foreground`).

## How it behaves

- **Live workspace & agent awareness:** Follows the active space and focused terminal's `cwd` and `machine` (`spaces()`, `panes()`, `focused()`). Uses lock-free `git` reads (`--no-optional-locks -c core.fsmonitor=false -c diff.autoRefreshIndex=false`) paired with `watchFolder(root)` so repository changes made by agents update the panel automatically without triggering `.git/index.lock` feedback loops.
- **Clicks and mouse interactions:**
  - Clicking a file loads its AST diff and scrolls to chunk `1`.
  - Clicking any row in the virtualized diff list focuses that hunk; clicking a `⋯ N unchanged lines ⋯` row expands that fold in place; clicking an already-focused `⇄ moved` chunk header jumps directly to its moved counterpart.
  - Right-clicking any diff row toggles `✓ Reviewed` on that hunk (`on_item_secondary_click`).
  - Header controls call `cx.stop_propagation()` on `on_mouse_down("left", ...)` so dragging empty header space moves the floating window (`kind: "window"`).
- **Keyboard shortcuts (when focused outside the commit input):**
  - `j` / `k` or `↓` / `↑`: next / previous changed file.
  - `n` / `p` or `]` / `[`: next / previous hunk (centers hunk in viewport).
  - `s` / `u` / `x`: Stage hunk (`git apply --cached --unidiff-zero`), Unstage hunk (`git apply --cached -R`), or Revert hunk in the working tree (guarded by SHA-256 optimistic concurrency check and saved to the 25-entry Undo journal).
  - `S` / `U`: Stage or Unstage the entire selected file.
  - `v`: Toggle `✓ Reviewed` on the active hunk (persisted by content signature; automatically invalidated when an agent edits those lines again).
  - `m`: Jump between `⇄ moved` source and destination hunks.
  - `z`: Pop and restore the most recent working-tree snapshot from the Undo journal.
  - `Tab`: Toggle Unified / Side-by-Side diff layout.
  - `t`: Launch interactive `omnidiff` TUI (with Kitty graphics support) in a split terminal pane (`terminal.open` right) or new tab (`tab.new`).
  - `r`: Refresh repository status; `Escape`: blur commit input or close the floating overlay window.

## Built from

- **Native Rust engine (`herdr-omnidiff` installed at `~/.local/bin/herdr-omnidiff`):**
  - Runs `git` status/numstat/log queries in parallel (`std::thread::scope`), materializes index/commit blobs into scratch files preserving extensions for Tree-sitter grammar detection, executes `omnidiff --mode json` (`0.3.0+`) with a pure-Rust `similar` Patience fallback, converts UTF-8 byte-offset hunk ranges (`start_column`..`end_column`) into tab-expanded `TextSegment` arrays, builds zero-context patches piped via `stdin` to `git apply --cached --recount --unidiff-zero`, and manages `data/omnidiff/state.json` (review signatures + 25-entry Undo journal) and `data/omnidiff/media/` image previews.
- **Mod (`mods/omnidiff/main.js` + `mods/omnidiff/mod.json`):**
  - Focusable mod (`"focusable": true`, `"place": "none"`) with a `window` overlay (`key: "omnidiff-wide"`, `frame: "none"`, `width: 0.94`, `height: 0.9`).
  - Uses `gpui-kit` (`View`, `div`, `svg`, `image`), `gpui-base` (`v_flex`, `h_flex`, `InputState`, `Input`, `Scrollbar`, `v_virtual_list`, `VirtualListScrollHandle`), and `herdr` (`spaces`, `panes`, `focused`, `exec`, `watchFolder`, `theme`, `settings`, `window`, `props`, `run`, `closeOverlay`, `notify`, `shared`, `setShared`, `nextCommand`, `appHome`, `home`).
  - Ensures `"changes"` is present in `shared("workspace.panels")` so `workspace-chrome`'s top-right **Changes** toggle button shows the docked panel.
- **Layout (`layouts/main-omnidiff.json`):**
  - Cloned from `main` (`cloned_from: { name: "main", version: "1" }`), keeping all shipped chrome (`rail`, `workspace-chrome`, `tabs`, `pane-header`, `notes`, `ports`, `browser-panel`) while swapping node `"changes"` to `{ "mod": "omnidiff" }` inside `"panel-body"` and making `"work-body"` / `"panel"` (`460px`, min `300`, max `1100`) resizable.
- **Icons (`mods/omnidiff/icons/*.svg`):** 13 monochrome vector icons (`omnidiff`, `split`, `unified`, `check`, `stage`, `unstage`, `revert`, `undo`, `terminal`, `refresh`, `chevron-left`, `chevron-right`, `close`).

## Watch out

- **`v_virtual_list` row handlers:** GPUI throws if `.on_click()` or `.on_hover()` is registered on elements returned inside `v_virtual_list`'s render closure. Keep row elements free of event listeners; handle row clicks and right-clicks exclusively via `.on_item_click((key, cx) => ...)` and `.on_item_secondary_click((key, e, cx) => ...)` on the list, and keep action buttons in the sticky non-virtual hunk toolbar above the list.
- **Color literals in `gpui-kit`:** `gpui-kit` accepts `#rgb`, `#rrggbb`, or `#rrggbbaa` hex strings only — bare CSS names like `"transparent"` throw at render time. Always use `"#00000000"` for transparent borders/backgrounds and normalize theme colors (`hex.slice(0, 7) + alpha`) before appending alpha bytes.
- **`omnidiff` UTF-8 byte columns & headless guard:** `omnidiff --mode json` reports `start_column` / `end_column` in UTF-8 bytes (`0`-indexed, exclusive end) rather than UTF-16 code units, and tabs must be expanded after byte slicing. Also guard startup `exec()` / timers behind `if (window())` in `init()` so headless `herdr-app check` exits immediately.
- **`View.close(cx)` budget:** Cleanup inside `async close(_cx)` must invoke `exec` directly without awaiting promises started in `init()`, staying well inside Herdr's `250 ms` shutdown budget.
- **Setup assumptions:** Requires `git` and Rust (`cargo`) to build `herdr-omnidiff`. Uses `omnidiff` (`/opt/homebrew/bin/omnidiff` or on `PATH`) for AST/picture/container diffs and automatically falls back to built-in Patience line/char diffing if `omnidiff` is absent or a file exceeds `omnidiff`'s residual limit.

## Done when

- `cargo test` passes unit and integration tests (UTF-8/tab byte slicing, move cross-linking, fold expansion, single-hunk `git apply --cached` stage/unstage, SHA-256 optimistic-locked hunk revert + Undo restoration, and layout/key installer roundtrip).
- `herdr-app check ~/.config/herdr-app/mods/omnidiff` exits `0`.
- `herdr-app status` reports `"layout": "main-omnidiff"` and `"errors": []`.
- Docked right panel (`< 720px`) renders Unified AST token diffs cleanly, and floating `mod.open:omnidiff` (`1040px` wide, `cmd-shift-g`) switches automatically into lockstep Side-by-Side Split mode, confirmed via `herdr-app shot`.
