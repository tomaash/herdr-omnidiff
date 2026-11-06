#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_HOME="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"

if [[ "${1:-}" == "--uninstall" || "${1:-}" == "uninstall" ]]; then
  if [[ -x "$HOME/.local/bin/herdr-omnidiff" ]]; then
    "$HOME/.local/bin/herdr-omnidiff" uninstall --app-home "$APP_HOME"
  elif [[ -x "$DIR/target/release/herdr-omnidiff" ]]; then
    "$DIR/target/release/herdr-omnidiff" uninstall --app-home "$APP_HOME"
  else
    cargo run --release --manifest-path "$DIR/Cargo.toml" -- uninstall --app-home "$APP_HOME"
  fi
  echo "Uninstalled herdr-omnidiff from $APP_HOME"
  exit 0
fi

echo "Building native Rust engine (herdr-omnidiff --release)…"
cargo build --release --manifest-path "$DIR/Cargo.toml"

echo "Installing binary, mod, layout clone, and shortcut…"
"$DIR/target/release/herdr-omnidiff" install --repo "$DIR" --app-home "$APP_HOME"

if command -v herdr-app >/dev/null 2>&1; then
  echo "Verifying mod with herdr-app check…"
  herdr-app check "$APP_HOME/mods/omnidiff"
fi

echo "Done! OmniDiff is installed at $APP_HOME/mods/omnidiff"
