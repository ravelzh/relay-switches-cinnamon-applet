/* Relay Switches – Cinnamon applet
 *
 * Switches HTTP relay boards that are controlled by a URL such as
 * "/relay?state=0" or "/relay?state=1".
 *
 * Configuration: right-click the applet → "Configure"
 *   - any number of switches (name, icon, hosts, on/off/status path)
 *   - several hosts per switch are switched together
 *   - groups combine several switches into one additional switch
 *
 * Status: GET <status path>. Responses such as {"on": true}, true/false,
 * 1/0 or on/off are understood. Unreachable devices are marked "offline".
 *
 * Status source: if an optional local collector (cinnamon-statusd, see
 * ~/.cache/cinnamon-statusd/status.json) is running, its snapshot is used for
 * periodic refreshes - no network requests from the applet. User actions
 * (open menu, manual refresh, switching) always query the boards directly.
 */

if (!imports.gi.versions.Soup)
    imports.gi.versions.Soup = "3.0";

const Applet = imports.ui.applet;
const PopupMenu = imports.ui.popupMenu;
const Settings = imports.ui.settings;
const St = imports.gi.St;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Soup = imports.gi.Soup;
const Main = imports.ui.main;
const Util = imports.misc.util;
const ScreenSaver = imports.misc.screenSaver;
const Gettext = imports.gettext;

const UUID = "relay-switches@ravel";
const DECODER = new TextDecoder("utf-8");
const ENCODER = new TextEncoder();

/* Optional local status collector (~/.cache/cinnamon-statusd/status.json).
 * Missing or stale file => the applet queries the boards directly via Soup. */
const STATUS_DIR = GLib.get_home_dir() + "/.cache/cinnamon-statusd";
const STATUS_JSON = STATUS_DIR + "/status.json";

Gettext.bindtextdomain(UUID, GLib.get_user_data_dir() + "/locale");

function _(text) {
    return Gettext.dgettext(UUID, text);
}

function ngettext(text, plural, count) {
    return Gettext.dngettext(UUID, text, plural, count);
}

/* Shorten a string to max Unicode codepoints, including the ellipsis */
function shorten(text, max) {
    const chars = Array.from(String(text));
    if (chars.length <= max) return chars.join("");
    return chars.slice(0, max - 1).join("").trim() + "…";
}


class RelaySwitchesApplet extends Applet.TextIconApplet {

    constructor(orientation, panelHeight, instanceId) {
        super(orientation, panelHeight, instanceId);

        this.setAllowedLayout(Applet.AllowedLayout.BOTH);

        /* Configuration – replaced by the settings values below */
        this.switchesConfig = [];
        this.groupsConfig = [];
        this.panelDisplay = "count";
        this.panelIcon = "network-server-symbolic";
        this.panelIconOn = "";
        this.middleClick = "refresh";
        this.pollInterval = 60;
        this.timeout = 5;
        this.notifyErrors = true;
        this.showAllItems = true;

        /* Runtime state */
        this._switches = [];
        this._groups = [];
        this._state = Object.create(null); // name → { on, known, offline, busy, querying, seq }
        this._items = Object.create(null); // name → PopupSwitchIconMenuItem
        this._groupItems = Object.create(null);
        this._headerItem = null;
        this._pollSource = 0;
        this._lastAutoRefresh = 0;
        this._lastForceRefresh = 0;
        this._currentIcon = null;
        this._lastLabel = null;
        this._lastTooltip = null;
        this._lastExportedJson = null;
        this._removed = false;
        this._statusCache = null;
        this._statusCacheAt = 0;
        this._statusFile = Gio.File.new_for_path(STATUS_JSON);
        this._statusMonitor = null;
        this._statusMonitorId = 0;

        this._cancellable = new Gio.Cancellable();
        this._httpSession = new Soup.Session({ timeout: this.timeout });

        this.menuManager = new PopupMenu.PopupMenuManager(this);
        this.menu = new Applet.AppletPopupMenu(this, orientation);
        this.menuManager.addMenu(this.menu);

        /* Pause polling while screen is locked; refresh once on unlock */
        this._screenSaver = null;
        this._screenSaverSignalId = 0;
        try {
            this._screenSaver = new ScreenSaver.ScreenSaverProxy();
            this._screenSaverSignalId = this._screenSaver.connectSignal(
                "ActiveChanged", (proxy, sender, params) => {
                    if (this._removed) return;
                    if (params[0]) {
                        this._stopPoll();
                    } else {
                        this._schedulePoll();
                        this._refreshAll(false);
                    }
                });
        } catch (e) {
            this._screenSaver = null;
        }

        /* Opening the menu must show the real state - even when flipped elsewhere */
        this._menuOpenSignalId = this.menu.connect("open-state-changed", (menu, isOpen) => {
            if (isOpen) this._refreshAll(true);
        });

        this._initSettings(instanceId);

        this._onConfigChanged();
        this._watchStatusFile();
        this._schedulePoll();
    }

    /* ---------------------------------------------------------------- Settings */

    _initSettings(instanceId) {
        this.settings = new Settings.AppletSettings(this, UUID, instanceId);

        this.settings.bind("switches", "switchesConfig", () => this._onConfigChanged());
        this.settings.bind("groups", "groupsConfig", () => this._onConfigChanged());
        this.settings.bind("show-all-items", "showAllItems", () => this._onMenuLayoutChanged());

        this.settings.bind("panel-display", "panelDisplay", () => this._updatePanel());
        this.settings.bind("panel-icon", "panelIcon", () => this._updatePanel());
        this.settings.bind("panel-icon-on", "panelIconOn", () => this._updatePanel());
        this.settings.bind("middle-click", "middleClick", null);

        this.settings.bind("poll-interval", "pollInterval", () => this._schedulePoll());
        this.settings.bind("timeout", "timeout", () => {
            if (this._httpSession)
                this._httpSession.timeout = Math.max(1, Number(this.timeout) || 5);
        });
        this.settings.bind("notify-errors", "notifyErrors", null);

        if (this._httpSession)
            this._httpSession.timeout = Math.max(1, Number(this.timeout) || 5);
    }

    /* ---------------------------------------------------------- Configuration */

    _onMenuLayoutChanged() {
        if (this._removed) return;
        this._buildMenu();
    }

    _onConfigChanged() {
        if (this._removed) return;

        let rows = Array.isArray(this.switchesConfig) ? this.switchesConfig : [];
        let groupRows = Array.isArray(this.groupsConfig) ? this.groupsConfig : [];

        this._switches = rows
            .map((row, index) => this._normalizeSwitch(row, index))
            .filter(sw => sw.hosts.length > 0);

        /* Names must be unique: they are the key for state and groups */
        let seenSwitches = Object.create(null);
        this._switches.forEach(sw => {
            let base = sw.name;
            let n = 2;
            while (seenSwitches[sw.name]) sw.name = base + " (" + (n++) + ")";
            seenSwitches[sw.name] = true;
        });

        this._groups = groupRows
            .map((row, index) => this._normalizeGroup(row, index))
            .filter(gr => gr.members.length > 0);

        let seenGroups = Object.create(null);
        this._groups.forEach(gr => {
            let base = gr.name;
            let n = 2;
            while (seenGroups[gr.name]) gr.name = base + " (" + (n++) + ")";
            seenGroups[gr.name] = true;
        });

        /* Drop state of switches that no longer exist */
        let states = Object.create(null);
        this._switches.forEach(sw => {
            states[sw.name] = this._state[sw.name] ||
                { on: false, known: false, offline: false, busy: false, querying: false, seq: 0 };
        });
        this._state = states;

        this._buildMenu();
        this._exportConfig();
        this._updatePanel();
        this._refreshAll(true);
    }

    _normalizeSwitch(row, index) {
        row = row || {};
        let name = String(row.name === undefined ? "" : row.name).trim();
        if (!name) name = _("Switch %d").format(index + 1);

        let hosts = String(row.hosts === undefined ? "" : row.hosts)
            .split(/[\s,;]+/)
            .map(host => host.trim())
            .filter(host => host.length > 0);

        return {
            name: name,
            icon: this._cleanIcon(row.icon) || "network-server-symbolic",
            hosts: hosts,
            onPath: this._normPath(row.on_path, "/relay?state=1"),
            offPath: this._normPath(row.off_path, "/relay?state=0"),
            statusPath: this._normPath(row.status_path, "/relay"),
        };
    }

    _normalizeGroup(row, index) {
        row = row || {};
        let name = String(row.name === undefined ? "" : row.name).trim();
        if (!name) name = _("Group %d").format(index + 1);

        let members = String(row.members === undefined ? "" : row.members)
            .split(/[,;]+/)
            .map(member => member.trim())
            .filter(member => member.length > 0);

        return {
            name: name,
            icon: this._cleanIcon(row.icon) || "network-server-symbolic",
            members: members,
        };
    }

    _cleanIcon(icon) {
        if (icon === undefined || icon === null) return "";
        return String(icon).trim();
    }

    /* Empty path → default */
    _normPath(value, fallback) {
        if (value === undefined || value === null) return fallback;
        let path = String(value).trim();
        if (path === "") return fallback;
        return path;
    }

    /* ------------------------------------------------------------------- HTTP */

    _url(host, path) {
        let base;
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) {
            if (!/^https?:\/\//i.test(host)) return null;
            base = host;
        } else {
            base = "http://" + host;
        }
        base = base.replace(/\/+$/, "");
        if (!path) return base;
        if (path.charAt(0) !== "/") path = "/" + path;
        return base + path;
    }

    _httpGet(url, callback) {
        if (!url || this._removed || !this._httpSession) {
            callback(false, "");
            return;
        }

        let msg;
        try {
            msg = Soup.Message.new("GET", url);
        } catch (e) {
            msg = null;
        }
        if (!msg) {
            callback(false, "");
            return;
        }

        let uri = msg.get_uri();
        if (uri && uri.get_user()) {
            msg.connect("authenticate", (m, auth, retrying) => {
                if (!retrying) {
                    auth.authenticate(uri.get_user(), uri.get_password() || "");
                    return true;
                }
                return false;
            });
        }

        this._httpSession.send_and_read_async(
            msg,
            GLib.PRIORITY_DEFAULT,
            this._cancellable,
            (session, res) => {
                let ok = false;
                let out = "";
                try {
                    let bytes = session.send_and_read_finish(res);
                    let status = msg.get_status();
                    ok = status >= 200 && status < 300;
                    let data = bytes ? bytes.get_data() : null;
                    if (data && data.length > 65536)
                        data = data.subarray(0, 65536);
                    out = data ? DECODER.decode(data) : "";
                } catch (e) {
                    ok = false;
                }

                if (this._removed) return;
                try {
                    callback(ok, out);
                } catch (e) {
                    global.logError("relay-switches: " + e);
                }
            });
    }

    _parseStateText(text) {
        let value = String(text).trim().toLowerCase();
        if (["1", "on", "true", "yes", "an", "ein"].indexOf(value) >= 0) return true;
        if (["0", "off", "false", "no", "aus"].indexOf(value) >= 0) return false;
        return null;
    }

    _parseState(body) {
        if (!body) return null;
        let text = String(body).trim();
        if (!text) return null;

        let data;
        try {
            data = JSON.parse(text);
        } catch (e) {
            return this._parseStateText(text);
        }

        if (typeof data === "boolean") return data;
        if (typeof data === "number") return data !== 0;

        if (data && typeof data === "object") {
            let keys = ["on", "state", "relay", "power", "status"];
            for (let i = 0; i < keys.length; i++) {
                if (!(keys[i] in data)) continue;
                let value = data[keys[i]];
                if (typeof value === "boolean") return value;
                if (typeof value === "number") return value !== 0;
                if (typeof value === "string") return this._parseStateText(value);
            }
        }

        return null;
    }

    /* ------------------------------------------------------- Status cache */

    /* Read a snapshot of the optional status file (memoized for 5 s). */
    _statusSnapshot() {
        let now = Date.now();
        if (this._statusCacheAt > 0 && (now - this._statusCacheAt) < 5000) {
            return this._statusCache;
        }

        let data = null;
        if (GLib.file_test(STATUS_JSON, GLib.FileTest.IS_REGULAR)) {
            try {
                let [ok, contents] = GLib.file_get_contents(STATUS_JSON);
                if (ok && contents) {
                    data = JSON.parse(DECODER.decode(contents));
                }
            } catch (e) {
                data = null;
            }
        }

        this._statusCache = data;
        this._statusCacheAt = now;
        return data;
    }

    _cachedState(sw) {
        let data = this._statusSnapshot();
        if (!data || !data.relays) return null;

        let entry = data.relays[sw.name];
        if (!entry || typeof entry.ts !== "number") return null;

        let interval = Math.max(5, Number(data.interval) || 15);
        let maxAge = Math.min(180, Math.max(30, Math.round(interval * 3)));
        let now = Math.floor(Date.now() / 1000);
        if ((now - entry.ts) > maxAge) return null;
        if (typeof data.ts === "number" && (now - data.ts) > maxAge) return null;

        return {
            on: entry.on === true,
            offline: entry.offline === true,
            cached: true
        };
    }

    /* Only watch status.json if its parent directory actually exists (avoids
     * GLib's 4-second missing-directory polling timer). */
    _watchStatusFile() {
        if (!GLib.file_test(STATUS_DIR, GLib.FileTest.IS_DIR)) {
            this._statusMonitor = null;
            return;
        }
        try {
            let file = this._statusFile || Gio.File.new_for_path(STATUS_JSON);
            this._statusMonitor = file.monitor_file(Gio.FileMonitorFlags.NONE, null);
            this._statusMonitorId = this._statusMonitor.connect(
                "changed", (monitor, changedFile, otherFile, eventType) => {
                    if (this._removed) return;
                    if (eventType !== Gio.FileMonitorEvent.CHANGES_DONE_HINT &&
                        eventType !== Gio.FileMonitorEvent.CREATED) {
                        return;
                    }
                    if (this._screenSaver && this._screenSaver.screenSaverActive)
                        return;
                    this._statusCacheAt = 0;
                    this._statusCache = null;
                    this._refreshAll(false);
                });
        } catch (e) {
            this._statusMonitor = null;
        }
    }

    _querySwitch(sw, fresh, callback) {
        if (!fresh) {
            let cached = this._cachedState(sw);
            if (cached) {
                callback(cached);
                return;
            }
        }

        let total = sw.hosts.length;
        if (total === 0) {
            callback({ on: false, offline: true });
            return;
        }

        let done = 0;
        let values = [];

        sw.hosts.forEach(host => {
            this._httpGet(this._url(host, sw.statusPath), (ok, body) => {
                values.push(ok ? this._parseState(body) : null);

                if (++done < total) return;

                callback({
                    on: values.every(value => value === true),
                    offline: values.some(value => value === null)
                });
            });
        });
    }

    _setHosts(sw, on, callback) {
        let total = sw.hosts.length;
        if (total === 0) {
            callback(0, 0);
            return;
        }

        let done = 0;
        let failed = 0;
        let path = on ? sw.onPath : sw.offPath;

        sw.hosts.forEach(host => {
            this._httpGet(this._url(host, path), ok => {
                if (!ok) failed++;
                if (++done === total) callback(failed, total);
            });
        });
    }

    /* ------------------------------------------------------------------- Menu */

    _iconType(name) {
        return /-symbolic(\.svg)?$/.test(name) ? St.IconType.SYMBOLIC : St.IconType.FULLCOLOR;
    }

    _buildMenu() {
        this.menu.removeAll();
        this._items = Object.create(null);
        this._groupItems = Object.create(null);
        this._headerItem = null;

        this._headerItem = new PopupMenu.PopupMenuItem("", { reactive: false });
        this._headerItem.actor.style = "padding-top: 4px; padding-bottom: 2px;";
        this._headerItem.label.style = "font-weight: bold; font-size: 0.92em;";
        this.menu.addMenuItem(this._headerItem);

        let switchSection = new PopupMenu.PopupMenuSection();
        this._switches.forEach(sw => {
            let item = new PopupMenu.PopupSwitchIconMenuItem(
                sw.name, false, sw.icon, this._iconType(sw.icon));
            item.connect("toggled", (actor, value) => this._onSwitchToggled(sw, value));
            this._items[sw.name] = item;
            switchSection.addMenuItem(item);
        });
        this.menu.addMenuItem(switchSection);

        if (this._groups.length > 0) {
            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            let groupSection = new PopupMenu.PopupMenuSection();
            this._groups.forEach(gr => {
                let item = new PopupMenu.PopupSwitchIconMenuItem(
                    gr.name, false, gr.icon, this._iconType(gr.icon));
                item.connect("toggled", (actor, value) => this._onGroupToggled(gr, value));
                this._groupItems[gr.name] = item;
                groupSection.addMenuItem(item);
            });
            this.menu.addMenuItem(groupSection);
        }

        if (this.showAllItems && this._switches.length > 1) {
            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

            let allOn = new PopupMenu.PopupIconMenuItem(
                _("All on"), "media-playback-start", St.IconType.SYMBOLIC);
            allOn.connect("activate", () => this._setAll(true));
            this.menu.addMenuItem(allOn);

            let allOff = new PopupMenu.PopupIconMenuItem(
                _("All off"), "media-playback-stop", St.IconType.SYMBOLIC);
            allOff.connect("activate", () => this._setAll(false));
            this.menu.addMenuItem(allOff);
        }

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        let refreshItem = new PopupMenu.PopupIconMenuItem(
            _("Refresh status"), "view-refresh", St.IconType.SYMBOLIC);
        refreshItem.connect("activate", () => this._refreshAll(true));
        this.menu.addMenuItem(refreshItem);

        let configItem = new PopupMenu.PopupIconMenuItem(
            _("Settings"), "preferences-system", St.IconType.SYMBOLIC);
        configItem.connect("activate", () => {
            if (typeof this.configureApplet === "function") {
                this.configureApplet();
            } else {
                Util.spawn(["cinnamon-settings", "applets", UUID]);
            }
        });
        this.menu.addMenuItem(configItem);

        this._renderAll();
    }

    _stateOf(name) {
        if (!this._state[name]) {
            this._state[name] = {
                on: false, known: false, offline: false,
                busy: false, querying: false, seq: 0
            };
        }
        return this._state[name];
    }

    _renderAll() {
        this._switches.forEach(sw => this._renderItem(sw));
        this._groups.forEach(gr => this._renderGroup(gr));
        this._renderHeader();
    }

    _renderItem(sw) {
        let item = this._items[sw.name];
        if (!item) return;

        let st = this._stateOf(sw.name);
        if (!st.busy) item.setToggleState(!!st.on);

        if (st.busy) {
            item.setStatus("…");
        } else if (st.offline) {
            item.setStatus(_("offline"));
        } else {
            item.setStatus("");
        }
    }

    _groupState(gr) {
        let allOn = gr.members.length > 0;
        let offline = false;

        gr.members.forEach(name => {
            let st = this._stateOf(name);
            if (st.offline || !st.known) offline = true;
            if (!st.on) allOn = false;
        });

        return { on: allOn, offline: offline };
    }

    _renderGroup(gr) {
        let item = this._groupItems[gr.name];
        if (!item) return;

        let gs = this._groupState(gr);
        item.setToggleState(gs.on);
        item.setStatus(gs.offline ? _("offline") : "");
    }

    _renderHeader() {
        if (!this._headerItem) return;

        let on = 0;
        let offline = 0;
        this._switches.forEach(sw => {
            let st = this._stateOf(sw.name);
            if (st.on) on++;
            if (st.offline) offline++;
        });

        let text = _("Relays") + " · " + _("%d of %d on").format(on, this._switches.length);
        if (offline > 0) {
            text += " · " +
                ngettext("%d device offline", "%d devices offline", offline).format(offline);
        }
        this._headerItem.label.set_text(text);
    }

    /* ---------------------------------------------------------------- Actions */

    _onSwitchToggled(sw, value) {
        let st = this._stateOf(sw.name);
        if (st.busy) {
            if (this._items[sw.name])
                this._items[sw.name].setToggleState(!!st.on);
            return;
        }
        this._applySwitch(sw, value);
    }

    _onGroupToggled(gr, value) {
        let started = 0;
        let seen = Object.create(null);
        gr.members.forEach(name => {
            if (seen[name]) return;
            seen[name] = true;
            let sw = this._switches.find(candidate => candidate.name === name);
            if (!sw) return;
            if (this._stateOf(sw.name).busy) return;
            started++;
            this._applySwitch(sw, value);
        });
        if (started === 0)
            this._renderGroup(gr);
    }

    _applySwitch(sw, on, callback, suppressNotify) {
        let st = this._stateOf(sw.name);
        const seq = ++st.seq;
        st.busy = true;
        st.querying = false;
        this._renderItem(sw);
        this._renderGroupFor(sw.name);

        this._setHosts(sw, on, (failed, total) => {
            if (this._removed) return;
            /* Read the real state from the board afterwards - never from cache */
            this._querySwitch(sw, true, result => {
                if (this._removed) return;

                st.busy = false;
                if (st.seq === seq) {
                    st.known = !result.offline;
                    st.offline = result.offline;
                    st.on = result.on;
                }

                this._renderItem(sw);
                this._renderGroupFor(sw.name);
                this._renderHeader();
                this._updatePanel();

                if (!suppressNotify && failed > 0 && this.notifyErrors) {
                    Main.notify(_("Relay unreachable"),
                        ngettext("%s: %d of %d device did not respond.",
                                 "%s: %d of %d devices did not respond.", total)
                            .format(sw.name, failed, total));
                }

                if (callback) callback(failed, total);
            });
        });
    }

    _renderGroupFor(switchName) {
        this._groups.forEach(gr => {
            if (gr.members.indexOf(switchName) >= 0) this._renderGroup(gr);
        });
    }

    _setAll(on) {
        const targets = this._switches.filter(sw => !this._stateOf(sw.name).busy);
        if (targets.length === 0) return;

        let pending = targets.length;
        const failedNames = [];

        targets.forEach(sw => {
            this._applySwitch(sw, on, failed => {
                if (failed > 0) failedNames.push(sw.name);
                if (--pending === 0 && failedNames.length > 0 && this.notifyErrors) {
                    Main.notify(_("Relay unreachable"),
                        _("Unreachable: %s").format(failedNames.join(", ")));
                }
            }, true);
        });
    }

    _refreshAll(force) {
        if (this._removed) return;

        let now = GLib.get_monotonic_time();
        if (force) {
            if ((now - this._lastForceRefresh) < 300000) return;
            this._lastForceRefresh = now;
        } else {
            if ((now - this._lastAutoRefresh) < 400000) return;
            this._lastAutoRefresh = now;
        }

        const targets = this._switches.filter(sw => {
            let st = this._stateOf(sw.name);
            return !st.busy && (!st.querying || force);
        });
        if (targets.length === 0) return;

        let pending = targets.length;
        targets.forEach(sw => {
            let st = this._stateOf(sw.name);
            const reqSeq = ++st.seq;
            st.querying = true;

            this._querySwitch(sw, !!force, result => {
                st.querying = false;
                if (this._removed) return;

                if (!st.busy && st.seq === reqSeq) {
                    st.known = !result.offline;
                    st.offline = result.offline;
                    st.on = result.on;
                    this._renderItem(sw);
                    this._renderGroupFor(sw.name);
                }

                if (--pending === 0) {
                    this._renderHeader();
                    this._updatePanel();
                }
            });
        });
    }

    _stopPoll() {
        if (this._pollSource) {
            GLib.source_remove(this._pollSource);
            this._pollSource = 0;
        }
    }

    _schedulePoll() {
        this._stopPoll();

        let interval = Number(this.pollInterval) || 0;
        if (interval <= 0 || this._removed) return;
        if (this._screenSaver && this._screenSaver.screenSaverActive) return;

        this._pollSource = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, Math.max(5, Math.round(interval)), () => {
                if (this._removed) return GLib.SOURCE_REMOVE;
                this._refreshAll(false);
                return GLib.SOURCE_CONTINUE;
            });
    }

    /* ------------------------------------------------------------------ Panel */

    _updatePanel() {
        if (this._removed || !this._switches) return;

        let total = this._switches.length;
        let active = [];
        let offline = 0;
        let lines = [_("Relay control")];

        this._switches.forEach(sw => {
            let st = this._stateOf(sw.name);
            let status;
            if (st.offline) {
                offline++;
                status = _("offline");
            } else if (!st.known) {
                status = _("unknown");
            } else {
                status = st.on ? _("on") : _("off");
            }
            if (st.on) active.push(sw.name);
            lines.push(sw.name + ": " + status);
        });

        let label = "";
        if (active.length > 0) {
            if (this.panelDisplay === "count") {
                label = active.length + "/" + total;
            } else if (this.panelDisplay === "names") {
                label = shorten(active.join(", "), 42);
            }
        }
        if (label !== this._lastLabel) {
            this._lastLabel = label;
            this.set_applet_label(label);
        }

        if (offline > 0) {
            lines.push("", ngettext("%d device offline", "%d devices offline", offline)
                .format(offline));
        }
        let tooltip = lines.join("\n");
        if (tooltip !== this._lastTooltip) {
            this._lastTooltip = tooltip;
            this.set_applet_tooltip(tooltip);
        }

        let icon = (active.length > 0 && this.panelIconOn) ? this.panelIconOn : this.panelIcon;
        this._setPanelIcon(icon || "network-server-symbolic");
    }

    _setPanelIcon(icon) {
        if (!icon || icon === this._currentIcon) return;
        this._currentIcon = icon;

        try {
            if (icon.charAt(0) === "/" || icon.indexOf("file://") === 0) {
                let path = icon.indexOf("file://") === 0
                    ? Gio.File.new_for_uri(icon).get_path() : icon;
                if (/-symbolic(\.svg)?$/.test(path)) {
                    this.set_applet_icon_symbolic_path(path);
                } else {
                    this.set_applet_icon_path(path);
                }
            } else if (/-symbolic$/.test(icon)) {
                this.set_applet_icon_symbolic_name(icon);
            } else {
                this.set_applet_icon_name(icon);
            }
        } catch (e) {
            global.logError("relay-switches: cannot set icon '" + icon + "': " + e);
        }
    }

    /* -------------------------------------------------------------- Applet API */

    on_applet_clicked(event) {
        this.menu.toggle();
    }

    on_applet_middle_clicked(event) {
        switch (this.middleClick) {
            case "all-on":
                this._setAll(true);
                break;
            case "all-off":
                this._setAll(false);
                break;
            case "refresh":
                this._refreshAll(true);
                break;
            case "menu":
                this.menu.toggle();
                break;
            default:
                break;
        }
    }

    on_applet_removed_from_panel() {
        this._removed = true;
        this._cancellable.cancel();
        this._stopPoll();

        if (this._httpSession) {
            try {
                this._httpSession.abort();
            } catch (e) {}
            this._httpSession = null;
        }

        if (this._screenSaver && this._screenSaverSignalId) {
            try {
                this._screenSaver.disconnectSignal(this._screenSaverSignalId);
            } catch (e) {}
            this._screenSaverSignalId = 0;
        }
        this._screenSaver = null;

        if (this._statusMonitor) {
            if (this._statusMonitorId) {
                try {
                    this._statusMonitor.disconnect(this._statusMonitorId);
                } catch (e) {}
                this._statusMonitorId = 0;
            }
            try {
                this._statusMonitor.cancel();
            } catch (e) {}
            this._statusMonitor = null;
        }

        if (this._menuOpenSignalId && this.menu) {
            try {
                this.menu.disconnect(this._menuOpenSignalId);
            } catch (e) {}
            this._menuOpenSignalId = 0;
        }

        if (this.menu) {
            this.menu.destroy();
            this.menu = null;
        }

        if (this.settings) this.settings.finalize();
    }

    /* Export the configuration asynchronously for the CLI (relayctl) */
    _exportConfig() {
        try {
            let dir = GLib.get_user_config_dir() + "/cinnamon/spices/" + UUID;
            let data = {
                switches: this._switches.map(sw => ({
                    name: sw.name,
                    icon: sw.icon,
                    hosts: sw.hosts,
                    on_path: sw.onPath,
                    off_path: sw.offPath,
                    status_path: sw.statusPath,
                })),
                groups: this._groups.map(gr => ({
                    name: gr.name,
                    icon: gr.icon,
                    members: gr.members,
                })),
            };
            let json = JSON.stringify(data, null, 2);
            if (json === this._lastExportedJson) return;
            this._lastExportedJson = json;

            GLib.mkdir_with_parents(dir, 0o755);
            let file = Gio.File.new_for_path(dir + "/switches.json");
            file.replace_contents_bytes_async(
                new GLib.Bytes(ENCODER.encode(json)),
                null,
                false,
                Gio.FileCreateFlags.REPLACE_DESTINATION,
                this._cancellable,
                (obj, res) => {
                    try {
                        obj.replace_contents_finish(res);
                    } catch (e) {
                        if (!this._removed)
                            global.logWarning("relay-switches: cannot export configuration: " + e);
                    }
                });
        } catch (e) {
            global.logWarning("relay-switches: cannot export configuration: " + e);
        }
    }
}

function main(metadata, orientation, panelHeight, instanceId) {
    return new RelaySwitchesApplet(orientation, panelHeight, instanceId);
}
