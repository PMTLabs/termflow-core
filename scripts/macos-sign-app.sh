#!/bin/bash
# ─────────────────────────────────────────────────────────────────────────────
# macos-sign-app.sh — sign a built TermFlow.app as a whole bundle, inside-out.
#
# Without this, a plain `tauri build` leaves only the linker's ad-hoc signature
# on the main Mach-O: Info.plist is not bound and the identifier is a per-build
# hash. macOS privacy (TCC: Local Network, Accessibility, ...) then has no
# stable identity to prompt for or to attach a grant to.
#
# Identity comes from TERMFLOW_MACOS_SIGN_IDENTITY (a keychain identity name, as
# `security find-identity -v -p codesigning` lists it: a Developer ID or a fixed
# self-signed certificate). When unset, the bundle is still signed as a whole,
# ad-hoc (`-`): Info.plist bound and a stable identifier, but grants will not
# survive a rebuild. The script says so loudly.
#
# Order: nested Mach-O files in Contents/MacOS (termflow-mcp-server,
# termflow-fabric, ...), then Helpers/TermFlow Host.app (own identifier and
# entitlements), then the outer app. Never --deep for signing.
#
# Usage: scripts/macos-sign-app.sh <path-to-TermFlow.app>
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

[ "$#" -eq 1 ] || { echo "Usage: $0 <path-to-.app>" >&2; exit 2; }
APP="${1%/}"
[ -d "$APP/Contents" ] || { echo "❌ Not an app bundle: $APP" >&2; exit 1; }

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_ENTITLEMENTS="$ROOT_DIR/src-tauri/macos/app.entitlements"
HOST_ENTITLEMENTS="$ROOT_DIR/src-tauri/pty-host/macos/host.entitlements"
HOST_ID="app.termflow.desktop.pty-host"
HELPER="$APP/Contents/Helpers/TermFlow Host.app"

IDENTITY="${TERMFLOW_MACOS_SIGN_IDENTITY:-}"
if [ -z "$IDENTITY" ]; then
  IDENTITY="-"
  cat >&2 <<'WARN'
⚠️ ─────────────────────────────────────────────────────────────────────────
⚠️  TERMFLOW_MACOS_SIGN_IDENTITY is not set: signing the bundle AD-HOC.
⚠️  The bundle is sealed and Info.plist is bound, but macOS privacy grants
⚠️  (Local Network, Accessibility, Screen Recording) are tied to this exact
⚠️  build and are lost on the next rebuild. Set TERMFLOW_MACOS_SIGN_IDENTITY to
⚠️  a Developer ID or a fixed self-signed code-signing certificate name.
⚠️ ─────────────────────────────────────────────────────────────────────────
WARN
fi

# Apple's timestamp service only accepts Apple-issued (Developer ID) certificates.
# TERMFLOW_MACOS_SIGN_TIMESTAMP=1 forces a secure timestamp (notarization needs it).
case "${TERMFLOW_MACOS_SIGN_TIMESTAMP:-}:$IDENTITY" in
  1:*|*:"Developer ID Application:"*) TIMESTAMP=(--timestamp) ;;
  *) TIMESTAMP=(--timestamp=none) ;;
esac
SIGN=(codesign --force --options runtime "${TIMESTAMP[@]}" --sign "$IDENTITY")

MAIN_EXE="$(plutil -extract CFBundleExecutable raw -o - "$APP/Contents/Info.plist")"
echo "=== Signing $APP with identity: $IDENTITY ==="

while IFS= read -r -d '' nested; do
  [ "$nested" != "$APP/Contents/MacOS/$MAIN_EXE" ] || continue
  if file -b "$nested" | grep -q 'Mach-O'; then
    "${SIGN[@]}" --entitlements "$APP_ENTITLEMENTS" "$nested"
  fi
done < <(find "$APP/Contents/MacOS" -type f -print0)

if [ -d "$HELPER" ]; then
  "${SIGN[@]}" --identifier "$HOST_ID" --entitlements "$HOST_ENTITLEMENTS" "$HELPER"
fi

"${SIGN[@]}" --entitlements "$APP_ENTITLEMENTS" "$APP"

codesign --verify --deep --strict "$APP"
details="$(codesign -dv --verbose=2 "$APP" 2>&1)"
grep -E '^(Identifier|Signature|TeamIdentifier|Info.plist)' <<< "$details" || true
if ! grep -q '^Info.plist entries=' <<< "$details"; then
  echo "❌ Info.plist is not bound to the signature of $APP" >&2
  exit 1
fi
for plist in "$APP/Contents/Info.plist" "$HELPER/Contents/Info.plist"; do
  [ -f "$plist" ] || continue
  plutil -extract NSLocalNetworkUsageDescription raw -o - "$plist" >/dev/null 2>&1 \
    || { echo "❌ NSLocalNetworkUsageDescription missing from $plist" >&2; exit 1; }
done
echo "✅ Signed and verified: $APP"
