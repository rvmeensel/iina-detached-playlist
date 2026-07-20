#!/bin/bash
#
# Installs "Detached Playlist" into IINA as a development plugin by symlinking
# this folder into IINA's plugins directory with the `.iinaplugin-dev` extension.
# IINA resolves the symlink and reads the plugin live from here, so edits to
# main.js / ui/playlist.html are picked up on reload (no repackaging).
#
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"

# Default IINA bundle id (stable / nightly release builds).
BUNDLE_ID="${IINA_BUNDLE_ID:-com.colliderli.iina}"
PLUGINS_DIR="$HOME/Library/Application Support/$BUNDLE_ID/plugins"
LINK="$PLUGINS_DIR/detached-playlist.iinaplugin-dev"

if [ ! -d "$HOME/Library/Application Support/$BUNDLE_ID" ]; then
  echo "warning: '$HOME/Library/Application Support/$BUNDLE_ID' does not exist yet."
  echo "         Launch IINA at least once, or set IINA_BUNDLE_ID to your build's id, e.g.:"
  echo "         IINA_BUNDLE_ID=com.colliderli.iina.debug $0"
fi

mkdir -p "$PLUGINS_DIR"
rm -f "$LINK"
ln -s "$SRC" "$LINK"

echo "Linked:"
echo "  $LINK"
echo "   -> $SRC"
echo
echo "Next:"
echo "  1. Restart IINA."
echo "  2. Open Settings -> Plugins and ENABLE \"Detached Playlist\""
echo "     (newly installed plugins start disabled)."
echo "  3. Play something, then use the menu  Plugin -> Detached Playlist Window"
echo "     (or the shortcut Option-Command-P) to toggle the floating window."
