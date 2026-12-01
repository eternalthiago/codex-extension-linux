import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

// The .deb package installs to /usr/bin; a manual install lives in ~/.local/bin
const SCRIPT = GLib.find_program_in_path('codex-usage') ??
    GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'codex-usage']);
const POLL_SECONDS = 120;
// Alert settings, chosen from the menu and kept across restarts
const SETTINGS_FILE = GLib.build_filenamev([GLib.get_user_config_dir(), 'codex-usage.json']);
const DEFAULTS = {alerts: true, thresholds: [80, 90]};
const THRESHOLD_CHOICES = [50, 70, 80, 90, 95];
// Alerts already sent, per limit and period (reset time): survives Shell restarts
const ALERTS_FILE = GLib.build_filenamev([GLib.get_user_cache_dir(), 'codex-usage-alerts.json']);
const LIMITS = {session: '5-hour session', weekly: 'Weekly limit'};

function loadSettings() {
    try {
        const [, bytes] = GLib.file_get_contents(SETTINGS_FILE);
        const saved = JSON.parse(new TextDecoder().decode(bytes));
        return {
            alerts: saved.alerts ?? DEFAULTS.alerts,
            thresholds: Array.isArray(saved.thresholds) ? saved.thresholds : [...DEFAULTS.thresholds],
        };
    } catch {
        return {...DEFAULTS, thresholds: [...DEFAULTS.thresholds]};
    }
}

function saveSettings(settings) {
    try {
        GLib.file_set_contents(SETTINGS_FILE, JSON.stringify(settings));
    } catch (e) {
        logError(e);
    }
}

// The reset time can carry sub-second noise that changes on every poll, so a
// period is identified by its reset time rounded to the minute
function periodKey(iso) {
    const dt = iso ? GLib.DateTime.new_from_iso8601(iso, null) : null;
    return dt ? String(Math.round(dt.to_unix() / 60)) : null;
}

function loadAlerts() {
    try {
        const [, bytes] = GLib.file_get_contents(ALERTS_FILE);
        return JSON.parse(new TextDecoder().decode(bytes));
    } catch {
        return {};
    }
}

function saveAlerts(alerts) {
    try {
        GLib.file_set_contents(ALERTS_FILE, JSON.stringify(alerts));
    } catch (e) {
        logError(e);
    }
}

function run() {
    return new Promise((resolve, reject) => {
        const proc = Gio.Subprocess.new([SCRIPT],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        proc.communicate_utf8_async(null, null, (p, res) => {
            try {
                resolve(p.communicate_utf8_finish(res)[1]);
            } catch (e) {
                reject(e);
            }
        });
    });
}

function color(pct) {
    if (pct >= 90)
        return 'color: #ff6b6b;';
    if (pct >= 80)
        return 'color: #ffb347;';
    return '';
}

function resetText(iso) {
    if (!iso)
        return '';
    const dt = GLib.DateTime.new_from_iso8601(iso, null)?.to_local();
    if (!dt)
        return '';
    const mins = Math.max(0, Math.round(dt.difference(GLib.DateTime.new_now_local()) / 60e6));
    const left = mins < 60 ? `${mins} min` : mins < 48 * 60
        ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${Math.round(mins / 1440)} days`;
    return `resets ${dt.format('%b %d %H:%M')} (in ${left})`;
}

const Indicator = GObject.registerClass(
class Indicator extends PanelMenu.Button {
    _init() {
        super._init(0.0, 'Codex Usage');

        const box = new St.BoxLayout({style_class: 'panel-status-menu-box'});
        this._session = new St.Label({text: '5h …', y_align: Clutter.ActorAlign.CENTER});
        this._sep = new St.Label({text: ' · ', y_align: Clutter.ActorAlign.CENTER});
        this._weekly = new St.Label({text: '7d …', y_align: Clutter.ActorAlign.CENTER});
        for (const l of [this._session, this._sep, this._weekly]) {
            l.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            box.add_child(l);
        }
        this.add_child(box);

        this._sessionItem = new PopupMenu.PopupMenuItem('Session (5 h)', {reactive: false});
        this._weeklyItem = new PopupMenu.PopupMenuItem('Weekly', {reactive: false});
        this.menu.addMenuItem(this._sessionItem);
        this.menu.addMenuItem(this._weeklyItem);
        this._staleItem = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._staleItem.visible = false;
        this.menu.addMenuItem(this._staleItem);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const refresh = new PopupMenu.PopupMenuItem('Refresh');
        refresh.connect('activate', () => this.refresh());
        this.menu.addMenuItem(refresh);

        this._settings = loadSettings();
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const notify = new PopupMenu.PopupSwitchMenuItem('Usage alerts', this._settings.alerts);
        notify.connect('toggled', (_item, state) => {
            this._settings.alerts = state;
            saveSettings(this._settings);
            if (state)
                this.refresh();
        });
        this.menu.addMenuItem(notify);
        const levels = new PopupMenu.PopupSubMenuMenuItem('Alert at');
        for (const t of THRESHOLD_CHOICES) {
            const sw = new PopupMenu.PopupSwitchMenuItem(`${t}%`, this._settings.thresholds.includes(t));
            sw.connect('toggled', (_item, state) => {
                const chosen = new Set(this._settings.thresholds);
                if (state)
                    chosen.add(t);
                else
                    chosen.delete(t);
                this._settings.thresholds = [...chosen].sort((a, b) => a - b);
                saveSettings(this._settings);
            });
            levels.menu.addMenuItem(sw);
        }
        this.menu.addMenuItem(levels);

        this.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                this.refresh();
        });

        this.refresh();
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, POLL_SECONDS, () => {
            this.refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    async refresh() {
        let st;
        try {
            st = JSON.parse(await run());
        } catch (e) {
            st = {error: String(e)};
        }
        if (st.error && st.session === undefined) {
            this._session.text = 'Codex —';
            this._sep.visible = this._weekly.visible = false;
            this._session.style = '';
            this.opacity = 255;
            this._staleItem.visible = false;
            this._sessionItem.label.text = st.error;
            this._weeklyItem.label.text = '';
            return;
        }
        this._sep.visible = this._weekly.visible = true;
        // Old value (expired login / no network): shown dimmed, with the reason
        this.opacity = st.stale ? 140 : 255;
        this._session.text = `5h ${st.session ?? '—'}%`;
        this._weekly.text = `7d ${st.weekly ?? '—'}%`;
        this._session.style = color(st.session ?? 0);
        this._weekly.style = color(st.weekly ?? 0);
        this._sessionItem.label.text = `Session (5 h): ${st.session ?? '—'}% · ${resetText(st.session_resets_at)}`;
        this._weeklyItem.label.text = `Weekly: ${st.weekly ?? '—'}% · ${resetText(st.weekly_resets_at)}`;
        if (!st.stale)
            this._checkAlerts(st);
        this._staleItem.visible = Boolean(st.stale);
        if (st.stale) {
            const when = GLib.DateTime.new_from_unix_local(st.fetched_at ?? 0).format('%b %d %H:%M');
            this._staleItem.label.text = `Last Codex activity: ${when}. ${st.error ?? "Use Codex to refresh."}`;
        }
    }

    _checkAlerts(st) {
        if (!this._settings.alerts)
            return;
        const alerts = loadAlerts();
        let changed = false;
        for (const [key, name] of Object.entries(LIMITS)) {
            const pct = st[key];
            const iso = st[`${key}_resets_at`];
            const period = periodKey(iso);
            if (pct === null || pct === undefined || !period)
                continue;
            // Alerts sent so far, per period. Older periods are kept for a while
            // so a value that flips between two periods cannot repeat an alert.
            // (The old format, one period per limit, is converted.)
            if (alerts[key]?.period !== undefined) {
                const old = alerts[key];
                alerts[key] = {[periodKey(old.period) ?? '0']: old.sent ?? []};
                changed = true;
            }
            alerts[key] ??= {};
            if (!alerts[key][period]) {
                alerts[key][period] = [];
                changed = true;
            }
            const sent = alerts[key][period];
            // Only the highest threshold crossed and not yet alerted
            const hit = this._settings.thresholds.filter(t => pct >= t && !sent.includes(t));
            if (hit.length === 0)
                continue;
            const top = Math.max(...hit);
            sent.push(...hit);
            const newest = Object.keys(alerts[key]).sort((a, b) => b - a).slice(0, 4);
            for (const k of Object.keys(alerts[key])) {
                if (!newest.includes(k))
                    delete alerts[key][k];
            }
            changed = true;
            this._notify(`${name}: ${pct}% used`,
                `${resetText(iso).replace(/^r/, 'R')}.`, top >= 90);
        }
        if (changed)
            saveAlerts(alerts);
    }

    _notify(title, body, urgent) {
        const source = MessageTray.getSystemSource();
        const notification = new MessageTray.Notification({
            source, title, body,
            iconName: urgent ? 'dialog-warning-symbolic' : 'dialog-information-symbolic',
            urgency: urgent ? MessageTray.Urgency.CRITICAL : MessageTray.Urgency.NORMAL,
        });
        source.addNotification(notification);
    }

    destroy() {
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = null;
        }
        super.destroy();
    }
});

export default class CodexUsageExtension extends Extension {
    enable() {
        this._indicator = new Indicator();
        // position 0 of the right box = next to the headset indicator
        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, 'right');
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
