# OmniDiff

OmniDiff replaces Herdr's plain line-based `changes` panel with an AST-aware, content-aware Git diff and hunk-staging workbench powered by [`ivankovic/omnidiff`](https://github.com/ivankovic/omnidiff) and a native Rust backend (`herdr-omnidiff`). It docks in the right workspace panel (`460px` default, resizable `300px`–`1600px`) and opens on demand via `cmd-shift-g` as a wide (`94%` width × `90%` height) draggable Side-by-Side window over any layout, with sticky-gutter horizontal scrolling, soft line wrapping (`w`), and live Herdr theme synchronization.

![OmniDiff](preview.png)

## What you see

- **Header bar (`40px` high, `theme().chrome` background, `1px` bottom border):** Displays the tinted `omnidiff.svg` icon (`15px`, `theme().accent`), **OmniDiff** title, current branch pill (`max-width: 140px`), an **Undo (`N`)** pill whenever discarded snapshots exist in the journal, a render preset button (`Minimal` by default, cycling `Minimal` / `Full` / `Auto preset`), a soft line-wrap toggle (`wrap.svg`), a view-mode toggle (`split.svg` / `unified.svg`), a sidebar collapse chevron (`chevron-left.svg` / `chevron-right.svg`), an **Open in OmniDiff TUI** terminal launcher (`terminal.svg`), refresh (`refresh.svg`), and an overlay close button (`close.svg`) when floating.
- **Responsive body (`width < 760px` stacked vertically; `width >= 760px` split horizontally with a `258px`–`276px` left file rail):**
  - **Scope bar (`31px` high):** Four scope pills (`All`, `Unstaged`, `Staged`, `Commits`) with live counts, plus contextual `+ Stage All` / `− Unstage All` batch bars and a scrollable commit history list (`170px` tall in wide mode, `84px` in narrow mode) when `Commits` is active.
  - **Changed file list:** `27px` rows showing status (`A`/`?`, `D`/`U`, `R`, `M`), `✓` reviewed badge, dimmed directory prefix, filename, `+add` / `−del` counters, and inline `19px` quick-action buttons (`Stage`, `Unstage`, `Discard`).
  - **Sticky hunk toolbar (`34px` high, `theme().chrome`):** Left-pinned fixed-width `< 1/N >` hunk stepper (`counterW` sized by digit count so chevron targets never shift), language badge (`Rust`, `TypeScript`, etc.), semantic summary pill (`Moved only`, `Comments only`, `Whitespace only`, `Identical`), token operation counters (`+`, `−`, `~`, `⇄`), cross-hunk `Move` jump pill, and fixed-slot `Stage`, `Revert`, `Unstage`, and `Review` (`✓ Reviewed`) buttons.
  - **Virtualized AST diff viewport (`22px` row height, monospace `settings().font` at `11.5px`):**
    - Below `920px` diff-pane width (or when `Unified` is selected): sticky dual line-number columns (`34px`–`42px` each), semantic operation marker (`+`, `-`, `~`, `⇄`), and theme-blended intra-line token highlights (`buildPalette(theme(), settings().dark !== false)`) with syntax-colored tokens, `2px` left `theme().accent` bar on the active hunk, `@ reference_line` scope breadcrumbs, and clickable `⋯ N unchanged lines ⋯` folds.
    - At `920px` diff-pane width and wider (or when `Split` is selected): lockstep two-column Patience-aligned Side-by-Side rows separated by a `1px` `theme().border` rule with sticky gutters, synchronized horizontal panning + interactive bottom `Slider` scrollbar, or `↪` soft line wrapping (`w`).
    - Binary, picture, and archive diffs render dedicated content cards: side-by-side before/after image previews with changed-pixel percentages and bounding regions, or container (`ZIP`/`TAR`/`DOCX`/`EPUB`/`ODT`) member diff lists.
- **Commit footer (`theme().chrome`, `1px` top border, hidden in `Commits` scope):** Dismissible status/undo banner above a `30px` commit message `Input` and primary `Commit staged (N)` / `Commit all (N)` button (`theme().solid` on `theme().solid_foreground`).

## How it behaves

- **Live workspace, theme & agent awareness:** Follows the active space and focused terminal's `cwd` and `machine` (`spaces()`, `panes()`, `focused()`), re-derives diff tints and code syntax colors from `theme()` and `settings().dark` on every theme switch, and uses lock-free `git` reads (`--no-optional-locks -c core.fsmonitor=false -c diff.autoRefreshIndex=false`) paired with filtered/debounced `watchFolder(root)` so agent edits update automatically without `.git/index.lock` contention.
- **Clicks and mouse interactions:**
  - Clicking a file loads its AST diff; clicking any row in the virtualized diff list focuses that hunk; clicking a `⋯ N unchanged lines ⋯` row expands that fold; clicking an already-focused `⇄ moved` chunk header jumps to its moved counterpart; right-clicking any row toggles `✓ Reviewed`.
  - Trackpad horizontal swipe, `Shift` + mouse wheel, or dragging the bottom `Slider` pans long lines with sticky line-number gutters.
  - Header controls call `cx.stop_propagation()` on `on_mouse_down("left", ...)` so dragging empty header space moves the floating window (`kind: "window"`).
- **Keyboard shortcuts (when focused outside the commit input):**
  - `j` / `k` or `↓` / `↑`: next / previous changed file.
  - `n` / `p` or `]` / `[`: next / previous hunk.
  - `s` / `u` / `x`: 0ms optimistic hunk Stage / Unstage (`git hash-object` + `git update-index` with Patience/3-way index mapping) or Revert in the working tree (SHA-256 optimistic concurrency check + 25-entry Undo journal).
  - `S` / `U`: Stage or Unstage the entire selected file.
  - `v` / `m` / `z`: Toggle `✓ Reviewed` on active hunk, jump between `⇄ moved` hunks, or Undo last discard/revert.
  - `Tab` / `w` / `b`: Toggle Unified vs Side-by-Side Split, toggle Soft Line Wrap, or collapse/expand the file list.
  - `←` / `→` or `h` / `l` (`0` / `$`): Pan horizontally across wide lines.
  - `t`: Launch interactive `omnidiff` TUI in a split terminal pane (`terminal.open` right) or new tab (`tab.new`), forwarding the active Herdr palette via `OMNIDIFF_CONFIG`.
  - `r` / `Escape`: Refresh status, or blur commit input / close floating overlay window.

## Built from

- **External program & file access disclosure:** Runs `~/.local/bin/herdr-omnidiff` via `exec` (which invokes `git` in the active repo and `omnidiff` if installed on `PATH`), watches the active repo via `watchFolder`, and stores mod-private state/cache/TUI palette files solely under `~/.config/herdr-app/data/omnidiff/`. Does **not** make any network requests.
- **Native Rust engine (`~/.local/bin/herdr-omnidiff`):** Single-pass `git status --porcelain=v1 -z` + `git diff --raw --numstat -z`, disk-cached `omnidiff --mode json --minimal` execution with pure-Rust `similar` Patience fallback, UTF-8 byte-offset token slicing, Patience/3-way index blob staging (`git merge-file` + `git update-index --cacheinfo`), SHA-256-guarded hunk revert + 25-entry Undo journal (`data/omnidiff/state.json`), and `OMNIDIFF_CONFIG` custom palette writer (`data/omnidiff/tui-config.toml`).
- **Mod (`mods/omnidiff/main.js` + `mods/omnidiff/mod.json`):** Focusable mod (`"focusable": true`, `"place": "none"`) with `window` overlay (`key: "omnidiff-wide"`, `frame: "none"`, `width: 0.94`, `height: 0.9`), using `gpui-kit`, `gpui-base` (`v_virtual_list`, `Slider`, `Input`, `Scrollbar`), and `herdr`.
- **Layout (`layouts/main-omnidiff.json`):** Cloned via `layout.clone` from `main` (leaving Herdr's shipped `main.json` untouched), swapping node `"changes"` to `{ "mod": "omnidiff" }` inside `"panel-body"` with `"panel"` resizable from `300px` to `1600px` (`460px` default) and inheriting the active layout's theme via `app.theme`.
- **Icons (`mods/omnidiff/icons/*.svg`):** 14 self-contained monochrome stroke SVGs (`omnidiff`, `split`, `unified`, `wrap`, `check`, `stage`, `unstage`, `revert`, `undo`, `terminal`, `refresh`, `chevron-left`, `chevron-right`, `close`).

## Watch out

- **`v_virtual_list` row handlers:** GPUI throws if `.on_click()` or `.on_hover()` is registered on elements inside `v_virtual_list`'s render closure. Handle row clicks/right-clicks via `.on_item_click` and `.on_item_secondary_click` on the list, and keep buttons in the non-virtual hunk toolbar.
- **Color literals in `gpui-kit`:** `gpui-kit` accepts `#rgb`, `#rrggbb`, or `#rrggbbaa` hex strings only — use `"#00000000"` instead of `"transparent"`, and mix theme hex colors with `mixHex` rather than stacking muddy yellow alpha tints.
- **Headless `herdr-app check` & `View.close(cx)` budget:** Guard startup `exec()` / `cx.timer` behind `if (window())` in `init()` so `herdr-app check` exits immediately, and invoke scratch cleanup directly inside `async close(_cx)` within Herdr's `250 ms` shutdown budget without retaining `cx` across callbacks.

## Done when

- `cargo test` and `cargo clippy --all-targets -- -D warnings` pass cleanly.
- `herdr-app check ~/.config/herdr-app/mods/omnidiff` exits `0` and `herdr-app status` reports `"errors": []`.
- Docked right panel renders Unified AST token diffs in the user's active Herdr theme, and `cmd-shift-g` opens a `94% × 90%` Side-by-Side window with sticky gutters, horizontal scroll / `w` wrap, and 0ms optimistic hunk staging.
