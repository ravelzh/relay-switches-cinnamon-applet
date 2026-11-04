#!/usr/bin/env bash
# Installiert das Cinnamon-Applet "Relay Switches" (relay-switches@ravel).
#
#   ./install.sh                    fuer den aktuellen Benutzer
#   ./install.sh --panel            + in die obere Leiste haengen
#   ./install.sh --reload           Cinnamon am Ende neu laden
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
        --for)     TARGET_USER="${2:-}"; shift ;;
        -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
        *) echo "Unbekannte Option: $1" >&2; exit 1 ;;
    esac
    shift
done

if [ -n "$TARGET_USER" ] && [ "$TARGET_USER" != "$(id -un)" ]; then
    if [ "$(id -u)" -ne 0 ]; then
        echo "Fuer einen anderen Benutzer bitte mit sudo starten:" >&2
        echo "  sudo $0 --for $TARGET_USER --all" >&2
        exit 1
    fi
    TARGET_HOME="$(getent passwd "$TARGET_USER" | cut -d: -f6)"
    TARGET_GROUP="$(id -gn "$TARGET_USER")"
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
    TARGET_GROUP="$(id -gn)"
    AS_TARGET=()
    TARGET_BUS="${DBUS_SESSION_BUS_ADDRESS:-}"
fi

[ -d "$TARGET_HOME" ] || { echo "Home von $TARGET_USER nicht gefunden" >&2; exit 1; }

DEST="$TARGET_HOME/.local/share/cinnamon/applets/$UUID"
LOCALE_DIR="$TARGET_HOME/.local/share/locale"

# --- Applet-Dateien ---------------------------------------------------------
if [ "${#AS_TARGET[@]}" -gt 0 ]; then
    "${AS_TARGET[@]}" mkdir -p "$DEST"
else
    install -d "$DEST"
fi

for file in metadata.json applet.js settings-schema.json icon.png icon.svg; do
    [ -f "$SRC/$file" ] || continue
    if [ "${#AS_TARGET[@]}" -gt 0 ]; then
        install -o "$TARGET_USER" -g "$TARGET_GROUP" -m 644 "$SRC/$file" "$DEST/$file"
    else
        install -m 644 "$SRC/$file" "$DEST/$file"
    fi
done
echo "Applet installiert fuer $TARGET_USER: $DEST"

# --- CLI relayctl -----------------------------------------------------------
if [ "$WITH_CLI" = 1 ] && [ -f "$SRC/relayctl" ]; then
    if [ "${#AS_TARGET[@]}" -gt 0 ]; then
        "${AS_TARGET[@]}" mkdir -p "$TARGET_HOME/.local/bin"
        install -o "$TARGET_USER" -g "$TARGET_GROUP" -m 755 "$SRC/relayctl" \
            "$TARGET_HOME/.local/bin/relayctl"
    else
        install -D -m 755 "$SRC/relayctl" "$TARGET_HOME/.local/bin/relayctl"
    fi
    echo "CLI installiert: $TARGET_HOME/.local/bin/relayctl"
fi

# --- Uebersetzung -----------------------------------------------------------
if [ -d "$SRC/po" ]; then
    for po in "$SRC"/po/*.po; do
        [ -f "$po" ] || continue
        lang="$(basename "$po" .po)"
        out="$LOCALE_DIR/$lang/LC_MESSAGES/$UUID.mo"
        if [ "${#AS_TARGET[@]}" -gt 0 ]; then
            "${AS_TARGET[@]}" mkdir -p "$LOCALE_DIR/$lang/LC_MESSAGES"
        else
            install -d "$LOCALE_DIR/$lang/LC_MESSAGES"
        fi
        msgfmt -o "$out" "$po"
        if [ "${#AS_TARGET[@]}" -gt 0 ]; then
            chown "$TARGET_USER:$TARGET_GROUP" "$out"
        fi
        echo "Uebersetzung installiert: $out"
    done
fi

# --- in die Leiste haengen --------------------------------------------------
if [ "$ADD_PANEL" = 1 ]; then
    if [ -z "$TARGET_BUS" ]; then
        echo "Keine laufende Cinnamon-Sitzung von $TARGET_USER - Panel-Eintrag bitte"
        echo "nach dem Anmelden manuell setzen (Rechtsklick Leiste -> Applets)."
    else
        "${AS_TARGET[@]}" env DBUS_SESSION_BUS_ADDRESS="$TARGET_BUS" \
            python3 - "$UUID" <<'PY'
import ast
import subprocess
import sys

uuid = sys.argv[1]
current = subprocess.check_output(["gsettings", "get", "org.cinnamon", "enabled-applets"]).decode()
entries = ast.literal_eval(current)

if any(uuid in entry for entry in entries):
    print("Applet haengt bereits in der Leiste.")
else:
    ids = [int(entry.split(":")[4]) for entry in entries if entry.count(":") >= 4]
    instance = (max(ids) + 1) if ids else 0
    entries.append("panel1:right:12:%s:%d" % (uuid, instance))
    subprocess.check_call([
        "gsettings", "set", "org.cinnamon", "enabled-applets",
        "[" + ", ".join("'%s'" % entry for entry in entries) + "]",
    ])
    print("Applet in die obere Leiste gehaengt (rechts, Position 12).")
PY
    fi
fi

# --- Cinnamon neu laden -----------------------------------------------------
if [ "$RELOAD" = 1 ]; then
    if [ -z "$TARGET_BUS" ]; then
        echo "Cinnamon von $TARGET_USER laeuft nicht - nichts zu laden."
    else
        "${AS_TARGET[@]}" env DBUS_SESSION_BUS_ADDRESS="$TARGET_BUS" dbus-send --session \
            --dest org.Cinnamon --object-path /org/Cinnamon \
            --type=method_call org.Cinnamon.Eval string:'global.reexec_self()' >/dev/null 2>&1 || true
        echo "Cinnamon von $TARGET_USER wird neu geladen ..."
    fi
else
    echo
    echo "Cinnamon neu laden (falls noetig): Alt+F2 druecken, 'r' eingeben, Enter."
fi
