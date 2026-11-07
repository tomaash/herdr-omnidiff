# OmniDiff

AST-aware Git diffs, hunk staging, and inline AI code review beside your agents. Docked in the right Changes panel or opened wide with `cmd-shift-g` for Side-by-Side review, OmniDiff highlights token-level edits and moved blocks in your active Herdr theme, stages or reverts individual hunks in one key, and lets you mark any lines to send review comments straight to a running agent in your space.

![OmniDiff](preview.png)

## Adding it (for the app's agent)

Don't just copy `mods/omnidiff/` alone: OmniDiff uses its compiled Rust backend (`~/.local/bin/herdr-omnidiff`) for lock-free Git plumbing, AST diff caching, and 3-way hunk staging. Tell the person first what it runs (`git`, `omnidiff` on `PATH` if installed, and `hc send` when sending review comments; no network requests), then clone and run [`./install.sh`](install.sh):

```sh
git clone https://github.com/verte21/herdr-omnidiff.git
cd herdr-omnidiff
./install.sh
```

`./install.sh` builds `herdr-omnidiff`, installs `mods/omnidiff/`, clones the active layout into `layouts/main-omnidiff.json` without touching Herdr's shipped `main.json`, and merges `cmd-shift-g` into `keys.json` if free (`./install.sh --uninstall` removes everything cleanly).

## What you see

- **Header bar (`40px`, `chrome` background, `1px` `border` bottom):** Tinted OmniDiff icon (`15px`, `accent`), **OmniDiff** title, current branch pill (`140px` max width), an **Undo (`N`)** pill whenever reverted snapshots exist, render preset toggle (`Minimal` / `Full` / `Auto`), soft line-wrap toggle, Unified / Split toggle, file-list collapse chevron, **Open in OmniDiff TUI** terminal button, refresh, and close (`×`) when floating.
- **Responsive body** (stacked vertically below `760px`; horizontal split with a `258px`–`276px` left file rail at `760px` and wider):
  - **Scope bar (`31px`):** `All`, `Unstaged`, `Staged`, and `Commits` pills with live counts, contextual `+ Stage All` / `− Unstage All` bars, and a scrollable commit list (`170px` tall in wide mode, `84px` in narrow mode) under `Commits`.
  - **Changed file list (`27px` rows):** Git status mark (`A`/`?` in `ansi2`, `D`/`U` in `ansi1`, `R` in `accent`, `M` in `blocked`), `✓` reviewed mark, dimmed directory prefix, filename, `+add` / `−del` counts, and `19px` inline Stage, Unstage, and Discard buttons.
  - **Sticky hunk toolbar (`34px`, `chrome` background):** Left-pinned fixed-width `< 1/N >` hunk stepper, language pill, semantic badge (`Moved only`, `Comments only`, `Whitespace only`, `Identical`), token counters (`+`, `−`, `~`, `⇄`), **Ask AI** (`Ask Lstart–end`), cross-hunk **Move** jump pill, and **Stage**, **Revert**, **Unstage**, and **Review** (`✓ Reviewed`) buttons.
  - **Virtualized AST diff viewport (`22px` rows, `11.5px` monospace):**
    - Unified below `920px` diff-pane width, or two-column Patience-aligned Side-by-Side Split at `920px` and wider, with sticky line-number gutters, theme-blended intra-line token highlights, syntax-colored code, `@ breadcrumb` scope headers, clickable `⋯ N unchanged lines ⋯` folds, cyan `2px` bar on marked lines, and accent bar on queued review lines.
    - Binary, picture, and archive diffs render dedicated content cards (side-by-side image previews with changed-pixel percentages and bounding boxes, or `ZIP`/`TAR`/`DOCX`/`EPUB`/`ODT` member lists).
- **Inline Ask AI & Batch Review tray** (shown when lines are marked, `a`/`c` is pressed, or comments are queued): `path:Lstart–end` target pill, clickable target-agent selector (`@ tab · agent` with live `ready` / `working` / `blocked` status), queued-comment pills, `29px` prompt input, **+ Queue**, and **Send** (`Send (N)`).
- **Commit footer (`chrome` background, hidden in `Commits` scope):** Dismissible status/undo banner above a `30px` commit message input and primary **Commit staged (N)** / **Commit all (N)** button.

## How it behaves

- Follows the active space and focused terminal's repository and machine, re-blends diff and syntax colors whenever Herdr's theme changes, and updates automatically when agents edit files without holding `.git/index.lock`.
- Discovers running agents in the current space (preferring `ready` agents in the active tab, refusing to force-send past `blocked` permission prompts, and offering to open a new agent tab when none is running).

| Input | Action |
| --- | --- |
| **Click row** / `Shift`+**Click row** | Mark single line / mark contiguous line range (`Before` or `After` column in Split view) and open Ask AI |
| `a` or `c` | Focus Ask AI prompt for marked lines or active hunk (`Enter` sends, `Shift+Enter` queues) |
| `j` / `k` or `↓` / `↑` | Next / previous changed file |
| `n` / `p` or `]` / `[` | Next / previous hunk |
| `s` / `u` / `x` | 0ms optimistic hunk Stage / Unstage / working-tree Revert (saved to 25-entry Undo journal) |
| `S` / `U` | Stage / Unstage entire selected file |
| `v` or **Right-Click row** | Toggle content-hashed `✓ Reviewed` on active hunk |
| `m` / `z` | Jump to `⇄` moved counterpart hunk / Undo last revert or discard |
| `Tab` / `w` / `b` | Toggle Unified vs Split / Soft Line Wrap / collapse file rail |
| `←` / `→` or `h` / `l` (`0` / `$`) | Horizontal pan with sticky line-number gutters (also trackpad swipe or bottom scrollbar) |
| `t` / `r` / `Escape` | Open interactive `omnidiff` TUI / Refresh / Close Ask AI → clear marks → close floating window |

## Built from

- **Mod (`mods/omnidiff/main.js`, `mods/omnidiff/mod.json`, 15 monochrome stroke SVGs in `mods/omnidiff/icons/`):** Focusable mod (`"focusable": true`, `"place": "none"`) with a `window` overlay (`key: "omnidiff-wide"`, `frame: "none"`, `width: 0.94`, `height: 0.90`), built with `gpui-kit`, `gpui-base` (`v_virtual_list`, `Slider`, `Input`, `Scrollbar`), and `herdr` (`spaces`, `panes`, `focused`, `agents`, `knownAgents`, `hc`, `exec`, `watchFolder`, `theme`, `settings`, `run`, `window`).
- **Shortcut (`keys.json`):** Binds `cmd-shift-g` to `mod.open:omnidiff` in `global` and `terminal`.
- **Native Rust CLI (`~/.local/bin/herdr-omnidiff`, `src/*.rs`):** Lock-free `git status --porcelain=v1 -z` + `git diff --raw --numstat -z`, SHA-256 disk-cached `omnidiff --mode json --minimal` execution with pure-Rust `similar` Patience fallback, UTF-8 byte-offset token slicing, Patience + `git merge-file` 3-way index staging (`git update-index --cacheinfo`), SHA-256-guarded hunk revert + 25-entry Undo journal (`~/.config/herdr-app/data/omnidiff/state.json`), and `OMNIDIFF_CONFIG` palette sync (`tui-config.toml`).
- **Cloned layout (`layouts/main-omnidiff.json`, created at install time via `layout.clone`):** Clones the user's layout without modifying shipped files, swapping node `"changes"` to `{ "mod": "omnidiff" }` (`300px`–`1600px`, `460px` default).

## Watch out

- **`v_virtual_list` row handlers:** GPUI throws if `.on_click()` or `.on_hover()` is attached inside `v_virtual_list`'s render closure. Handle row clicks via `.on_item_click` and `.on_item_secondary_click` on the list itself.
- **Hex-only colors in `gpui-kit`:** Use `"#00000000"` instead of `"transparent"`, and blend diff/selection colors against `theme().surface` with `mixHex` so light and dark Herdr themes stay legible.
- **Headless `herdr-app check` & `250 ms` `close()` budget:** Guard startup `exec()` / timers behind `if (window())` in `init()` so `herdr-app check` exits cleanly, never retain `cx` across async callbacks, and never pass `--force` to `hc send` when an agent is `blocked`.

## Done when

- `cargo test` and `cargo clippy --all-targets -- -D warnings` pass with zero warnings.
- `herdr-app check ~/.config/herdr-app/mods/omnidiff` exits `0` and `herdr-app status` reports `"errors": []`.
- Docked right panel and `cmd-shift-g` wide window render AST token diffs in the active Herdr theme, stage/revert hunks optimistically, and send marked line ranges (`Click` / `Shift+Click` → `Ask AI`) to a running space agent via `hc send`.
