#!/usr/bin/env bash
# Installiert das Cinnamon-Applet "Relay Switches" (relay-switches@ravel).
#
#   ./install.sh                    fuer den aktuellen Benutzer
#   ./install.sh --panel            + in die obere Leiste haengen
#   ./install.sh --reload           Applet / Cinnamon am Ende neu laden
#   ./install.sh --all              beides
#   sudo ./install.sh --for raveloffice --all
#                                   fuer einen anderen Benutzer (braucht sudo)
#   ./install.sh --no-cli           relayctl nicht nach ~/.local/bin legen
set -euo pipefail

UUID="relay-switches@ravel"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

ADD_PANEL=0
RELOAD=0
WITH_CLI=1
TARGET_USER=""

while [ $# -gt 0 ]; do
    case "$1" in
        --panel)   ADD_PANEL=1 ;;
        --reload)  RELOAD=1 ;;
        --all)     ADD_PANEL=1; RELOAD=1 ;;
        --no-cli)  WITH_CLI=0 ;;
        --for)
            [ $# -ge 2 ] && [ -n "${2:-}" ] || { echo "Option --for erwartet einen Benutzernamen." >&2; exit 1; }
            TARGET_USER="$2"
            shift
            ;;
        -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
        *) echo "Unbekannte Option: $1" >&2; exit 1 ;;
    esac
    shift
done

if [ -n "$TARGET_USER" ] && [ "$TARGET_USER" != "$(id -un)" ]; then
    if [[ ! "$TARGET_USER" =~ ^[a-z_][a-z0-9_-]*[$]?$ ]]; then
        echo "Ungueltiger Benutzername: $TARGET_USER" >&2
        exit 1
    fi
    if [ "$(id -u)" -ne 0 ]; then
        echo "Fuer einen anderen Benutzer bitte mit sudo starten:" >&2
        echo "  sudo $0 --for $TARGET_USER --all" >&2
        exit 1
    fi
    PASSWD_ENTRY="$(getent passwd "$TARGET_USER" || true)"
    [ -n "$PASSWD_ENTRY" ] || { echo "Unbekannter Benutzer: $TARGET_USER" >&2; exit 1; }
    TARGET_HOME="$(echo "$PASSWD_ENTRY" | cut -d: -f6)"
    AS_TARGET=(sudo -u "$TARGET_USER" -H)

    target_pid="$(pgrep -u "$TARGET_USER" -x cinnamon | head -1 || true)"
    if [ -n "$target_pid" ]; then
        TARGET_BUS="$(tr '\0' '\n' < "/proc/$target_pid/environ" | sed -n 's/^DBUS_SESSION_BUS_ADDRESS=//p')"
    else
        TARGET_BUS=""
    fi
else
    TARGET_USER="$(id -un)"
    TARGET_HOME="$HOME"
    AS_TARGET=()
    TARGET_BUS="${DBUS_SESSION_BUS_ADDRESS:-}"
fi

[ -d "$TARGET_HOME" ] || { echo "Home von $TARGET_USER nicht gefunden" >&2; exit 1; }

DEST="$TARGET_HOME/.local/share/cinnamon/applets/$UUID"
LOCALE_DIR="$TARGET_HOME/.local/share/locale"

run_as_target() {
    if [ "${#AS_TARGET[@]}" -gt 0 ]; then
        "${AS_TARGET[@]}" "$@"
    else
        "$@"
    fi
}

copy_as_target() {
    local mode="$1" src="$2" dst="$3"
    run_as_target install -d "$(dirname "$dst")"
    run_as_target sh -c 'tmp="$1.new.$$"; cat > "$tmp" && chmod "$2" "$tmp" && mv -f "$tmp" "$1"' _ "$dst" "$mode" < "$src"
}

# --- Applet-Dateien (als Zielbenutzer, vermeidet Root-Symlink-Races) --------
run_as_target install -d "$DEST"
for file in metadata.json applet.js settings-schema.json icon.png icon.svg; do
    [ -f "$SRC/$file" ] && copy_as_target 644 "$SRC/$file" "$DEST/$file"
done
echo "Applet installiert fuer $TARGET_USER: $DEST"

# --- CLI relayctl -----------------------------------------------------------
if [ "$WITH_CLI" = 1 ] && [ -f "$SRC/relayctl" ]; then
    copy_as_target 755 "$SRC/relayctl" "$TARGET_HOME/.local/bin/relayctl"
    echo "CLI installiert: $TARGET_HOME/.local/bin/relayctl"
fi

# --- Uebersetzung -----------------------------------------------------------
if [ -d "$SRC/po" ]; then
    for po in "$SRC"/po/*.po; do
        [ -f "$po" ] || continue
        lang="$(basename "$po" .po)"
        out="$LOCALE_DIR/$lang/LC_MESSAGES/$UUID.mo"
        tmp_mo="$(mktemp)"
        msgfmt -o "$tmp_mo" "$po"
        chmod 644 "$tmp_mo"
        copy_as_target 644 "$tmp_mo" "$out"
        rm -f "$tmp_mo"
        echo "Uebersetzung installiert: $out"
    done
fi

# --- in die Leiste haengen --------------------------------------------------
PANEL_CHANGED=0
if [ "$ADD_PANEL" = 1 ]; then
    if [ -z "$TARGET_BUS" ]; then
        echo "Keine laufende Cinnamon-Sitzung von $TARGET_USER - Panel-Eintrag bitte"
        echo "nach dem Anmelden manuell setzen (Rechtsklick Leiste -> Applets)."
    else
        run_as_target env DBUS_SESSION_BUS_ADDRESS="$TARGET_BUS" \
            python3 - "$UUID" <<'PY'
import sys
from gi.repository import Gio

uuid = sys.argv[1]
settings = Gio.Settings.new("org.cinnamon")
entries = list(settings.get_strv("enabled-applets"))

if any(len(e.split(":")) >= 4 and e.split(":")[3] == uuid for e in entries):
    print("Applet haengt bereits in der Leiste.")
else:
    ids = []
    for entry in entries:
        parts = entry.split(":")
        if len(parts) >= 5:
            try:
                ids.append(int(parts[4]))
            except ValueError:
                pass
    instance = (max(ids) + 1) if ids else 0
    entries.append(f"panel1:right:12:{uuid}:{instance}")
    settings.set_strv("enabled-applets", entries)
    Gio.Settings.sync()
    print("Applet in die obere Leiste gehaengt (rechts, Position 12).")
PY
        PANEL_CHANGED=1
    fi
fi

# --- Cinnamon / Applet neu laden --------------------------------------------
if [ "$RELOAD" = 1 ]; then
    if [ -z "$TARGET_BUS" ]; then
        echo "Cinnamon von $TARGET_USER laeuft nicht - nichts zu laden."
    else
        if [ "$PANEL_CHANGED" = 0 ] && run_as_target env DBUS_SESSION_BUS_ADDRESS="$TARGET_BUS" \
            gdbus call --session --dest org.Cinnamon --object-path /org/Cinnamon \
            --method org.Cinnamon.ReloadXlet "$UUID" "APPLET" >/dev/null 2>&1; then
            echo "Applet $UUID fuer $TARGET_USER neu geladen."
        elif run_as_target env DBUS_SESSION_BUS_ADDRESS="$TARGET_BUS" \
            gdbus call --session --dest org.Cinnamon --object-path /org/Cinnamon \
            --method org.Cinnamon.Eval 'global.reexec_self()' >/dev/null 2>&1; then
            echo "Cinnamon von $TARGET_USER wird neu geladen ..."
        else
            echo "Warnung: Cinnamon konnte nicht per D-Bus neu geladen werden." >&2
        fi
    fi
else
    echo
    echo "Cinnamon neu laden (falls noetig): Alt+F2 druecken, 'r' eingeben, Enter."
fi
