# Relay Switches — Cinnamon-Applet

[English](README.md)

Applet für die Leiste, das HTTP-Relaisboards schaltet (Steckdosen,
Kaffeemaschine, Drucker, …). Ein Klick öffnet ein Menü mit den konfigurierten
Schaltern und liest den echten Zustand vom Board zurück.

![Menü](screenshot.png)

## Funktionen

- Beliebig viele Schalter mit eigenem Namen, Symbol, Hosts und Pfaden.
- Mehrere Hosts pro Schalter werden gemeinsam geschaltet, z. B. eine
  Steckdosenleiste auf zwei Boards.
- Gruppen fassen mehrere Schalter zu einem zusätzlichen Schalter zusammen.
- Echter Status: der Status-Pfad wird gelesen, statt den Zustand zu raten –
  ein Schalter, der außerhalb des Applets umgelegt wurde (Web-UI, anderes
  Gerät, `relayctl`), wird also korrekt angezeigt.
- Symbol in der Leiste, optional Zähler (`2/4`) oder die Namen der aktiven Schalter.
- Regelmäßige Statusabfrage (pausiert bei gesperrtem Bildschirm), optional
  Benachrichtigung, wenn ein Gerät nicht antwortet.
- CLI `relayctl` für Scripts, Hotkeys und Cron; sie liest die exportierte
  Konfiguration und läuft ohne Cinnamon.
- Oberfläche auf Deutsch und Englisch.

## Sprachen

Die Oberfläche gibt es auf Deutsch und Englisch. Englisch ist die
Quellsprache, Deutsch kommt aus `po/de.po`; die Sprache folgt der
Desktop-Locale, im Applet gibt es keinen Umschalter.

Für eine weitere Sprache `po/de.po` nach `po/<sprache>.po` kopieren, die
`msgstr`-Werte übersetzen und die `msgfmt`-Schleife aus der Installation erneut
ausführen (`xgettext`/`msgmerge` erzeugen die String-Liste nach Änderungen neu).

## Installation

In Cinnamon: **Systemeinstellungen → Applets → Herunterladen** → *Relay
Switches*, danach im Tab **Verwalten** hinzufügen.

Aus dem Quellcode (die Applet-Dateien liegen im Wurzelverzeichnis des Repositorys):

```bash
git clone https://github.com/ravelzh/relay-switches-cinnamon-applet.git
cd relay-switches-cinnamon-applet

./install.sh                    # Applet-Dateien, relayctl, deutsche Übersetzung
./install.sh --panel --reload   # ... und in die Leiste hängen, neu laden
sudo ./install.sh --for raveloffice --all    # anderes Profil
```

Oder von Hand:

```bash
install -d ~/.local/share/cinnamon/applets/relay-switches@ravel
install -m 644 metadata.json applet.js settings-schema.json icon.png \
        ~/.local/share/cinnamon/applets/relay-switches@ravel/
install -d ~/.local/share/locale/de/LC_MESSAGES
msgfmt -o ~/.local/share/locale/de/LC_MESSAGES/relay-switches@ravel.mo po/de.po
install -Dm 755 relayctl ~/.local/bin/relayctl
```

Applet (oder Cinnamon) neu laden:

```bash
gdbus call --session --dest org.Cinnamon --object-path /org/Cinnamon \
  --method org.Cinnamon.ReloadXlet 'relay-switches@ravel' 'APPLET'
```

Danach das Applet hinzufügen: Rechtsklick auf die Leiste → **Applets** →
**Relay Switches**.

## Konfiguration

Rechtsklick auf das Applet → **Konfigurieren**. Nach einer frischen Installation
ist die Schalterliste leer, die Schalter werden dort eingetragen.

| Seite | Optionen |
| --- | --- |
| Schalter | Name, Symbol, Host(s), Ein-/Aus-/Status-Pfad pro Schalter; Gruppen |
| Leiste | Text neben dem Symbol, Leisten-Symbol, Symbol wenn etwas an ist, Aktion bei Mittelklick |
| Verhalten | Abfrageintervall, Benachrichtigungen, „Alle einschalten“/„Alle ausschalten“ im Menü, HTTP-Zeitlimit |

Ein Schalter braucht einen Namen und mindestens einen Host. Die Pfade sind mit
`/relay?state=1`, `/relay?state=0` und `/relay` vorbelegt, bei üblichen
Relaisboards muss also nur der Host eingetragen werden:

| Name | Symbol | Host(s) | Ein | Aus | Status |
| --- | --- | --- | --- | --- | --- |
| Kaffee | coffee-symbolic | 192.168.1.50 | /relay?state=1 | /relay?state=0 | /relay |

Mehrere Hosts werden mit Komma, Semikolon oder Leerzeichen getrennt; erlaubt sind
IP-Adressen oder `http://`/`https://`-URLs (`http://board.local:8080`). Gruppen
sind Zeilen auf derselben Seite und verweisen mit Komma/Semikolon getrennt auf
Schalternamen, z. B. *Media* = `TV, Verstärker`.

![Einstellungen](settings.png)

## Status-Format

Die Antwort des Status-Pfads darf JSON sein (`{"on": true}`), ein reiner Wert
(`true`, `false`, `1`, `0`, `on`, `off`) oder ein JSON-Objekt mit einem der
Schlüssel `on`, `state`, `relay`, `power`, `status`.

Ein Schalter mit mehreren Hosts ist nur an, wenn alle Hosts „an“ melden;
antwortet einer nicht, gilt der Schalter als *offline*. Schalten lässt er sich
trotzdem.

## CLI

`relayctl` liest die Konfiguration, die das Applet beim Laden und bei jeder
Konfigurationsänderung automatisch nach
`~/.config/cinnamon/spices/relay-switches@ravel/switches.json` exportiert. Die
CLI selbst braucht weder Cinnamon noch zusätzliche Pakete und fragt mehrere
Hosts/Schalter parallel ab:

```bash
relayctl list
relayctl status
relayctl on Kaffee
relayctl off Media
relayctl toggle Drucker
relayctl all-on
relayctl all-off
```

Optionen: `-c <Pfad>` (Konfigurationsdatei), `-t <Sekunden>` (HTTP-Zeitlimit,
Standard 5), `-q` (ohne Ausgabe).

Namen werden zuerst exakt, dann als eindeutiger Teilstring gesucht.
Gruppennamen werden auf ihre Mitglieder aufgelöst. `toggle` bricht bei einem
nicht erreichbaren Gerät mit Exit-Code `1` ab, statt es blind einzuschalten.
Rückgabewert ist `1`, wenn ein Gerät nicht erreichbar war. Die Ausgabe ist
englisch, das Applet selbst folgt der Desktop-Locale.

Wurde das Applet aus dem Store installiert, liegt `relayctl` im Applet-Verzeichnis
und braucht das Ausführungsrecht:

```bash
chmod +x ~/.local/share/cinnamon/applets/relay-switches@ravel/relayctl
~/.local/share/cinnamon/applets/relay-switches@ravel/relayctl status
```

## Deinstallation

```bash
rm -rf ~/.local/share/cinnamon/applets/relay-switches@ravel \
       ~/.config/cinnamon/spices/relay-switches@ravel \
       ~/.local/share/locale/*/LC_MESSAGES/relay-switches@ravel.mo
rm -f ~/.local/bin/relayctl            # nur wenn die CLI installiert wurde
```

## Hinweise

- Benötigt Cinnamon 5.8 oder neuer.
- HTTP-Anfragen laufen asynchron im Cinnamon-Prozess über `libsoup` (Soup 3.0) —
  keine `curl`-Subprozesse pro Abfrage.
- Fragt standardmäßig alle 60 s ab und pausiert bei gesperrtem Bildschirm; beim
  Öffnen des Menüs wird immer direkt vom Board aktualisiert.
- Optionale Drittintegration: existiert ein lokaler Status-Snapshot unter
  `~/.cache/cinnamon-statusd/status.json` (Verzeichnis vorhanden und Datei
  aktuell), nutzt die periodische Aktualisierung diesen Snapshot statt eigener
  HTTP-Abfragen. Alles vom Benutzer Ausgelöste (Menü öffnen, „Status
  aktualisieren“, Schalten) fragt immer direkt die Boards ab.
- Symbolische Symbolnamen enden auf `-symbolic` und folgen der Leistenfarbe.
- Nach Änderungen an den Applet-Dateien das Applet (`ReloadXlet`) oder Cinnamon
  neu laden (Alt+F2, `r`, Enter).

## Lizenz

GPL-3.0
