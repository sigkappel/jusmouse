// jusmouse ring: everything the user sees and clicks.
// extension.js reloads this file whenever it changes on disk, the next time
// the ring opens. So changes here need no logout. Keep all ring logic and
// styling here; keep extension.js small.
//
// Clicking a key presses it once; holding a key holds it down.
// The focused window keeps keyboard focus, so keys go to it.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const DOUBLE_CLICK_US = 400 * 1000;
const HOLD_US = 300 * 1000; // matches Handy's default hold threshold
const FOLLOW_MS = 16;
const STILL_PX = 3; // pointer moves smaller than this count as resting
const SETTLE_PX = 6; // after a follow, the pointer ends this far inside the limit
const ACTIVE_POLL_MS = 500; // how often to check activeWhen streams
const ACTIVE_GRACE_US = 2500 * 1000; // after a click, trust the click this long

// Each item has a label and one of:
//   keys:    keyval names, held down together while the mouse button is held.
//            Any key works: names are X keysym names without the XK_ prefix
//            (space, Return, Left, Home, Page_Up, F5, Control_L, a, ...).
//            (keysByApp: {"<app id>": [...]} overrides them for one app)
//   command: argv run on click (add holdToTalk: true for push-to-talk)
//            activeWhen: {"pipewire": "<node name>"} turns the key red while
//            that PipeWire stream exists, e.g. Handy's microphone while it
//            records ("alsa_capture.handy").
//   action:  built in: super, apps, screenshot, snippets, close
//            (snippets: a list of saved text; click a row to type it. The
//            list is in ~/.config/jusmouse/snippets.json.)
// Optional `icon` (icon theme name) or `symbol` (a character such as ⌫)
// is the key's picture. `labelStyle` picks picture, picture + label, or label.
// `show: false` hides an item without deleting it. `action` wins over `command`. Override in the "ring" section of
// ~/.config/jusmouse/settings.json.
// layout "ring": round keys in a circle.
// layout "keyboard": square keys placed like on a keyboard. Each item's
// `kb: [x, y, width]` is in key units (1 = one normal key). Items with no
// `kb` go in an extra row at the bottom.
const DEFAULTS = {
    layout: 'ring',
    radius: 92, // ring: circle radius, px
    keySize: 58, // ring: key diameter, px
    keyUnit: 50, // keyboard: width and height of a 1-unit key, px
    keyGap: 6, // keyboard: space between keys, px
    follow: true, // false: the keys stay where they opened
    followGap: 100, // px the pointer may go past the keys before they follow
    followDelay: 0, // ms the pointer must rest before the keys glide over (0 = drag at once)
    followDuration: 250, // ms the glide takes
    debug: false, // log presses and releases to the GNOME Shell journal
    labelStyle: 'icons', // icons | iconsAndText | text
    items: [
        {label: 'Space', keys: ['space'], kb: [1.25, 2, 3.5]},
        {label: 'Backspace', symbol: '⌫', keys: ['BackSpace'], kb: [3, 0, 2]},
        {label: 'Delete', symbol: '⌦', keys: ['Delete'], kb: [5, 0, 1]},
        {label: 'Enter', symbol: '⏎', keys: ['Return'], kb: [5, 1, 2]},
        {label: 'Tab', keys: ['Tab'], kb: [0, 1, 1.5]},
        // Ghostty uses Ctrl+Shift+A; in Chrome that opens tab search.
        {label: 'Select all', keys: ['Control_L', 'a'],
            keysByApp: {'com.mitchellh.ghostty': ['Control_L', 'Shift_L', 'a']}, kb: [1.5, 1, 1.5]},
        // Ctrl+Insert and Shift+Insert work in both browsers and terminals.
        {label: 'Copy', icon: 'edit-copy-symbolic', keys: ['Control_L', 'Insert'], kb: [3, 1, 1]},
        {label: 'Paste', icon: 'edit-paste-symbolic', keys: ['Shift_L', 'Insert'], kb: [4, 1, 1]},
        {label: 'Esc', keys: ['Escape'], kb: [0, 0, 1]},
        // A simulated Super press from a click is cancelled by GNOME.
        {label: 'Super', icon: 'view-app-grid-symbolic', action: 'super', kb: [0, 2, 1.25]},
        {label: 'Handy', icon: 'audio-input-microphone-symbolic', command: ['handy', '--toggle-transcription'],
            activeWhen: {pipewire: 'alsa_capture.handy'}, kb: [4.75, 2, 1.25]},
        {label: '@', keys: ['at'], kb: [6.25, 0, 1]},
        {label: '/', keys: ['slash'], kb: [7.25, 0, 1]},
        {label: 'Screenshot', icon: 'camera-photo-symbolic', action: 'screenshot', kb: [8.25, 0, 1]},
        {label: 'Up', symbol: '↑', keys: ['Up'], kb: [7.25, 1, 1]},
        {label: 'Left', symbol: '←', keys: ['Left'], kb: [6.25, 2, 1]},
        {label: 'Down', symbol: '↓', keys: ['Down'], kb: [7.25, 2, 1]},
        {label: 'Right', symbol: '→', keys: ['Right'], kb: [8.25, 2, 1]},
        {label: 'Snippets', icon: 'view-pin-symbolic', action: 'snippets', kb: [8.25, 1, 1]},
    ],
    closeKb: [2, 0, 1], // keyboard: where the ✕ key goes
    // Snippets: "type" sends one key press per character, like a keyboard.
    // "paste" puts the text on the clipboard and sends the paste keys: faster
    // for long text, and it works for characters that are not on the keyboard.
    snippetMode: 'type',
    snippetTypeDelay: 6, // type mode: ms between key events
    // Paste mode: keys that paste the clipboard. Shift+Insert works in
    // Chrome, GTK apps and Ghostty (with its shift+insert keybind).
    snippetPasteKeys: ['Shift_L', 'Insert'],
    snippetPasteKeysByApp: {},
    snippetRestoreClipboard: true, // put the old clipboard back after a paste
    snippetCloseOnPaste: true, // close the list after a snippet is used
    snippetWidth: 320, // list width, px
    snippetMaxHeight: 420, // list height before it scrolls, px
};

// Fill in keyboard positions for items from an older ring.json that has none.
const DEFAULT_KB = {
    ...Object.fromEntries(DEFAULTS.items.map(i => [i.label, i.kb])),
    'Del': [5, 0, 1], '⌫': [3, 0, 2], '⌦': [5, 0, 1], '⏎': [5, 1, 2], '⇥': [0, 1, 1.5], // older labels
};

function style(state, round) {
    const radius = round ? '999px' : '8px';
    const base = `border-radius: ${radius}; font-weight: bold; font-size: 13px;`;
    switch (state) {
    case 'hover':
        return `${base} background-color: rgba(60,60,70,0.95); color: #ffffff; border: 1px solid rgba(255,255,255,0.4);`;
    case 'active':
        return `${base} background-color: #3584e4; color: #ffffff; border: 1px solid #99c1f1;`;
    case 'recording':
        return `${base} background-color: #c01c28; color: #ffffff; border: 1px solid #f66151;`;
    case 'recordingHover':
        return `${base} background-color: #e01b24; color: #ffffff; border: 1px solid #ffffff;`;
    case 'close':
        return `${base} background-color: rgba(30,30,34,0.7); color: #bbbbbb; font-size: 12px;`;
    case 'closeHover':
        return `${base} background-color: rgba(192,28,40,0.85); color: #ffffff; font-size: 12px;`;
    default:
        return `${base} background-color: rgba(30,30,34,0.92); color: #f2f2f2; border: 1px solid rgba(255,255,255,0.18);`;
    }
}

// The "ring" section of ~/.config/jusmouse/settings.json, which the
// daemon shares for its button settings.
function loadConfig() {
    const path = GLib.build_filenamev([GLib.get_user_config_dir(), 'jusmouse', 'settings.json']);
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        if (ok)
            return {...DEFAULTS, ...JSON.parse(new TextDecoder().decode(bytes)).ring};
    } catch (e) {
        if (!e.matches?.(GLib.FileError, GLib.FileError.NOENT))
            console.warn(`jusmouse: bad ${path}: ${e.message}`);
    }
    return DEFAULTS;
}

// Saved snippets: ~/.config/jusmouse/snippets.json, a list of
// {"text": "...", "enter": true}. Only `text` is needed.
// A plain string also works as an entry.
function snippetsPath() {
    return GLib.build_filenamev([GLib.get_user_config_dir(), 'jusmouse', 'snippets.json']);
}

function loadSnippets() {
    try {
        const [ok, bytes] = GLib.file_get_contents(snippetsPath());
        if (!ok)
            return [];
        const list = JSON.parse(new TextDecoder().decode(bytes));
        if (!Array.isArray(list))
            throw new Error('not a list');
        return list
            .map(s => (typeof s === 'string' ? {text: s} : s))
            .filter(s => typeof s?.text === 'string');
    } catch (e) {
        if (!e.matches?.(GLib.FileError, GLib.FileError.NOENT))
            console.warn(`jusmouse: bad ${snippetsPath()}: ${e.message}`);
        return [];
    }
}

function saveSnippets(list) {
    const path = snippetsPath();
    GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
    GLib.file_set_contents(path, `${JSON.stringify(list, null, 2)}\n`);
}

// The row text: the first line of the text.
function snippetTitle(s) {
    const title = s.text.split('\n').find(l => l.trim()) || s.text;
    return s.enter ? `${title}  ⏎` : title;
}

function keyvalOf(name) {
    const kv = Clutter[`KEY_${name}`];
    if (kv === undefined)
        console.warn(`jusmouse: unknown keyval ${name}`);
    return kv;
}

function now() {
    return GLib.get_monotonic_time();
}

export class Ring {
    constructor(vkbd) {
        this._vkbd = vkbd;
        this._held = new Map(); // key actor -> function that ends its hold
        this._followId = 0;
        this._actor = null;
        this._cfg = DEFAULTS;
        this._lastSuper = 0;
        this._popup = null; // the snippets list, when open
        this._popupKey = null; // the key that opened it
        this._grab = null; // keyboard grab while the "New snippet" form is open
        this._watched = []; // keys with activeWhen: {key, node}
        this._activeNodes = new Map(); // PipeWire node name -> last seen state
        this._activePollId = 0;
        this._activePolling = false;
    }

    get visible() {
        return this._actor !== null;
    }

    show() {
        if (this._actor)
            return;
        this._cfg = loadConfig();
        this._actor = this._build(this._cfg);
        Main.layoutManager.addTopChrome(this._actor);
        this._actAsOnScreenKeyboard(true);
        this._startFollow();
        this._startActivePoll();
    }

    hide() {
        if (!this._actor)
            return;
        this._stopFollow();
        this._stopActivePoll();
        this._closeSnippets();
        this._releaseAll('hide');
        this._actAsOnScreenKeyboard(false);
        Main.layoutManager.removeChrome(this._actor);
        this._actor.destroy();
        this._actor = null;
    }

    destroy() {
        this.hide();
        this._vkbd = null;
    }

    // GNOME drops focus from an empty search field (overview, app launcher)
    // when you click anywhere else, except on its on-screen keyboard. It
    // checks with keyboardBox.contains(). While the ring is open, make that
    // check also say yes for the ring, so clicking a key keeps the focus.
    _actAsOnScreenKeyboard(on) {
        const box = Main.layoutManager.keyboardBox;
        if (on && !this._origContains) {
            const orig = box.contains;
            this._origContains = orig;
            box.contains = actor => orig.call(box, actor) ||
                Boolean(this._actor?.contains(actor)) || Boolean(this._popup?.contains(actor));
        } else if (!on && this._origContains) {
            delete box.contains; // back to the class method
            this._origContains = null;
        }
    }

    _log(msg) {
        if (this._cfg.debug)
            console.log(`jusmouse: ${msg}`);
    }

    // ---- holding ----

    _hold(key, onRelease) {
        this._held.set(key, onRelease);
        this._setStyle(key);
    }

    _release(key, why) {
        const onRelease = this._held.get(key);
        if (!onRelease)
            return;
        this._held.delete(key);
        this._setStyle(key);
        this._log(`release ${key._label} (${why})`);
        onRelease();
    }

    _releaseAll(why) {
        for (const key of [...this._held.keys()])
            this._release(key, why);
    }

    _pressKeys(key, keyvals) {
        if (this._held.has(key))
            return;
        this._log(`press ${key._label}`);
        for (const kv of keyvals)
            this._vkbd.notify_keyval(now(), kv, Clutter.KeyState.PRESSED);
        this._hold(key, () => {
            for (const kv of [...keyvals].reverse())
                this._vkbd.notify_keyval(now(), kv, Clutter.KeyState.RELEASED);
        });
    }

    // Like Handy's own shortcut: press starts. Release after a hold stops.
    // A quick click leaves it running until the next click.
    _holdToTalk(key, argv) {
        if (this._held.has(key) || !this._spawn(argv))
            return;
        this._log(`press ${key._label} (start)`);
        const start = now();
        this._hold(key, () => {
            if (now() - start >= HOLD_US) {
                this._log(`${key._label}: held, stopping`);
                this._spawn(argv);
            }
        });
    }

    // ---- activeWhen: red while a PipeWire stream exists ----

    _startActivePoll() {
        if (this._watched.length === 0)
            return;
        this._pollActive();
        this._activePollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ACTIVE_POLL_MS, () => {
            this._pollActive();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopActivePoll() {
        if (this._activePollId) {
            GLib.source_remove(this._activePollId);
            this._activePollId = 0;
        }
    }

    _pollActive() {
        if (this._activePolling)
            return;
        this._activePolling = true;
        let proc;
        try {
            proc = Gio.Subprocess.new(['pw-dump'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            console.warn(`jusmouse: pw-dump failed: ${e.message}`);
            this._activePolling = false;
            this._stopActivePoll();
            return;
        }
        proc.communicate_utf8_async(null, null, (_p, res) => {
            this._activePolling = false;
            let out = '';
            try {
                [, out] = proc.communicate_utf8_finish(res);
            } catch (e) {
                return;
            }
            const t = now();
            for (const {key, node} of this._watched) {
                const active = out.includes(`"node.name": "${node}"`);
                this._activeNodes.set(node, active);
                if (t < (key._graceUntil ?? 0))
                    continue; // the app may still be starting or stopping
                if (key._active !== active) {
                    key._active = active;
                    if (this._actor)
                        this._setStyle(key);
                }
            }
        });
    }

    // After a click, show the expected state at once. The poll confirms it.
    _flipActive(key) {
        key._active = !key._active;
        key._graceUntil = now() + ACTIVE_GRACE_US;
        this._setStyle(key);
    }

    // ---- one-shot actions ----

    _flash(key) {
        key._flash = true;
        this._setStyle(key);
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
            key._flash = false;
            if (this._actor)
                this._setStyle(key);
            return GLib.SOURCE_REMOVE;
        });
    }

    // Like a Super tap: click toggles the overview, double-click opens the app grid.
    _super(key) {
        const t = now();
        if (t - this._lastSuper < DOUBLE_CLICK_US && Main.overview.visible) {
            Main.overview.showApps();
            this._lastSuper = 0;
        } else {
            Main.overview.toggle();
            this._lastSuper = t;
        }
        this._flash(key);
    }

    // Open GNOME's screenshot tool (Super+Shift+S) without the keys in the
    // picture: hide them, let the screen redraw, open the tool, and show
    // them again when it closes.
    _screenshot() {
        const actor = this._actor;
        const ui = Main.screenshotUI;
        actor.hide();
        const restore = () => {
            if (this._actor === actor)
                actor.show();
        };
        const id = ui.connect('closed', () => {
            ui.disconnect(id);
            restore();
        });
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
            ui.open().catch(e => {
                console.warn(`jusmouse: screenshot tool failed: ${e.message}`);
                ui.disconnect(id);
                restore();
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    _action(name, key) {
        if (name === 'super')
            this._super(key);
        else if (name === 'screenshot')
            this._screenshot();
        else if (name === 'snippets')
            this._toggleSnippets(key);
        else if (name === 'apps')
            Main.overview.showApps();
        else if (name === 'close')
            this.hide();
        else
            console.warn(`jusmouse: unknown action ${name}`);
    }

    _spawn(argv) {
        try {
            Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE);
            return true;
        } catch (e) {
            console.warn(`jusmouse: could not run ${argv.join(' ')}: ${e.message}`);
            return false;
        }
    }

    // ---- snippets ----

    _toggleSnippets(key) {
        if (this._popup)
            this._closeSnippets();
        else
            this._openSnippets(key);
    }

    // form: null for the plain list, {index: -1} for "New snippet", or
    // {index: i} to edit snippet i.
    _openSnippets(key, form = null) {
        this._closeSnippets();
        this._popupKey = key;
        key._on = true;
        this._setStyle(key);
        const entries = [];
        this._popup = this._buildSnippets(form, entries);
        Main.layoutManager.addTopChrome(this._popup);
        this._placeSnippets();
        if (form)
            this._grabForm(entries);
    }

    // The form needs the keyboard. Take it like a GNOME menu does, and give
    // it back to the window when the form closes.
    _grabForm(entries) {
        const popup = this._popup;
        this._grab = Main.pushModal(popup, {actionMode: Shell.ActionMode.POPUP});
        entries[0].grab_key_focus();

        popup.connect('captured-event', (_a, ev) => {
            const type = ev.type();
            if (type === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                this._refreshSnippets();
                return Clutter.EVENT_STOP;
            }
            if (type === Clutter.EventType.BUTTON_PRESS) {
                // A click outside the list cancels the form.
                const [x, y] = ev.get_coords();
                const target = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
                if (!popup.contains(target)) {
                    this._refreshSnippets();
                    return Clutter.EVENT_STOP;
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _closeSnippets() {
        if (this._popupKey) {
            this._popupKey._on = false;
            if (this._actor)
                this._setStyle(this._popupKey);
        }
        this._popupKey = null;
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        if (!this._popup)
            return;
        Main.layoutManager.removeChrome(this._popup);
        this._popup.destroy();
        this._popup = null;
    }

    // Rebuild the list (or show a form) after the current event, so no actor
    // is destroyed while it is still handling a click or a key.
    _refreshSnippets(form = null) {
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            const key = this._popupKey;
            if (key && this._actor)
                this._openSnippets(key, form);
            return GLib.SOURCE_REMOVE;
        });
    }

    // Beside the keys: on the right, or on the left if there is no room.
    _placeSnippets() {
        const popup = this._popup;
        const {w} = this._geom;
        const mon = global.display.get_monitor_geometry(global.display.get_current_monitor());
        const pw = this._cfg.snippetWidth;
        const [, ph] = popup.get_preferred_height(pw);
        const gap = 8;
        let x = this._actor.x + w + gap;
        if (x + pw > mon.x + mon.width)
            x = this._actor.x - pw - gap;
        x = Math.max(mon.x, Math.min(x, mon.x + mon.width - pw));
        const [, ky] = this._popupKey.get_transformed_position();
        const y = Math.max(mon.y, Math.min(ky - 8, mon.y + mon.height - ph));
        popup.set_position(Math.round(x), Math.round(y));
    }

    // A clickable box. It reacts on mouse press, like the keys. (St.Button
    // reacts on release, and does not get it while the form holds the
    // keyboard.) colors: [normal, hover] backgrounds.
    _makeClickable(child, style, colors, onClick) {
        const box = new St.Bin({reactive: true, track_hover: true, child});
        const restyle = () => box.set_style(`${style} background-color: ${box.hover ? colors[1] : colors[0]};`);
        box.connect('notify::hover', restyle);
        restyle();
        box.connect('button-press-event', (_a, ev) => {
            if (ev.get_button() === Clutter.BUTTON_PRIMARY)
                onClick();
            return Clutter.EVENT_STOP;
        });
        return box;
    }

    _makeButton(text, onClick, kind = 'normal') {
        const colors = {
            normal: ['rgba(255,255,255,0.08)', 'rgba(255,255,255,0.16)'],
            primary: ['#3584e4', '#4a90e8'],
            danger: ['rgba(192,28,40,0.55)', 'rgba(192,28,40,0.85)'],
        }[kind];
        const label = new St.Label({text, y_align: Clutter.ActorAlign.CENTER});
        const button = this._makeClickable(label,
            'border-radius: 6px; padding: 6px 12px; font-size: 12px; font-weight: bold; color: #ffffff;',
            colors, onClick);
        button._labelActor = label;
        return button;
    }

    // One list row: click the text to type it; click ✎ to edit it.
    _makeRow(text, {onClick, onEdit, dim = false} = {}) {
        const row = new St.BoxLayout({x_expand: true, style: 'spacing: 4px;'});
        const label = new St.Label({text, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const color = dim ? 'color: #9a9a9a;' : 'color: #f2f2f2;';
        const colors = ['rgba(255,255,255,0.04)', 'rgba(70,70,82,0.95)'];
        const main = this._makeClickable(label, `border-radius: 6px; padding: 7px 10px; font-size: 13px; ${color}`,
            colors, () => onClick?.());
        main.x_expand = true;
        row.add_child(main);
        if (onEdit) {
            const icon = new St.Icon({icon_name: 'document-edit-symbolic', icon_size: 14,
                x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
            row.add_child(this._makeClickable(icon, 'border-radius: 6px; padding: 7px 9px; color: #cfcfcf;',
                colors, onEdit));
        }
        return row;
    }

    _makeEntry(hint, text = '') {
        return new St.Entry({
            hint_text: hint,
            text,
            can_focus: true,
            x_expand: true,
            style: 'background-color: rgba(255,255,255,0.08); color: #ffffff; caret-color: #ffffff;' +
                ' border: 1px solid rgba(255,255,255,0.25); border-radius: 6px; padding: 6px 8px; font-size: 13px;',
        });
    }

    // The form for a new snippet (index -1) or for editing snippet `index`:
    // the text and "Press Enter after". Enter in the field saves.
    _buildForm(index, entries) {
        const list = loadSnippets();
        const old = index >= 0 ? list[index] : null;
        const form = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style: 'spacing: 6px; padding: 2px 0 6px 0;'});
        const text = this._makeEntry('Text or command', old?.text ?? '');
        entries.push(text);

        let enter = Boolean(old?.enter);
        const enterLabel = () => `${enter ? '☑' : '☐'}  Press Enter after`;
        const enterToggle = this._makeButton(enterLabel(), () => {
            enter = !enter;
            enterToggle._labelActor.text = enterLabel();
        });
        enterToggle.x_align = Clutter.ActorAlign.START;

        const save = () => {
            const value = text.get_text();
            if (!value.trim()) {
                text.grab_key_focus();
                return;
            }
            const current = loadSnippets();
            const snippet = {...(index >= 0 ? current[index] : {}), text: value};
            if (enter)
                snippet.enter = true;
            else
                delete snippet.enter;
            if (index >= 0 && index < current.length)
                current[index] = snippet;
            else
                current.push(snippet);
            saveSnippets(current);
            this._refreshSnippets();
        };
        text.clutter_text.connect('activate', save);

        const buttons = new St.BoxLayout({style: 'spacing: 6px;', x_expand: true});
        if (old) {
            buttons.add_child(this._makeButton('Delete', () => {
                const current = loadSnippets();
                current.splice(index, 1);
                saveSnippets(current);
                this._refreshSnippets();
            }, 'danger'));
        }
        buttons.add_child(new St.Widget({x_expand: true})); // pushes the next buttons right
        buttons.add_child(this._makeButton('Cancel', () => this._refreshSnippets()));
        buttons.add_child(this._makeButton('Save', save, 'primary'));

        form.add_child(new St.Label({
            text: old ? 'Edit snippet' : 'New snippet',
            style: 'color: #cfcfcf; font-size: 11px; font-weight: bold; padding: 0 2px;',
        }));
        form.add_child(text);
        form.add_child(enterToggle);
        form.add_child(buttons);
        return form;
    }

    _buildSnippets(form, entries) {
        const cfg = this._cfg;
        const list = loadSnippets();
        const panel = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            width: cfg.snippetWidth,
            style: 'background-color: rgba(30,30,34,0.96); border: 1px solid rgba(255,255,255,0.18);' +
                ' border-radius: 10px; padding: 6px; spacing: 4px;',
        });
        // Clicks in the gaps must not reach the window below.
        panel.connect('button-press-event', () => Clutter.EVENT_STOP);

        if (form) {
            panel.add_child(this._buildForm(form.index, entries));
            return panel; // only the form, so the list does not jump around
        }

        panel.add_child(this._makeRow('＋  New snippet', {onClick: () => this._refreshSnippets({index: -1})}));
        const rows = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style: 'spacing: 4px;', x_expand: true});
        if (list.length === 0)
            rows.add_child(this._makeRow('No snippets yet.', {dim: true}));
        list.forEach((s, i) => rows.add_child(this._makeRow(snippetTitle(s), {
            onClick: () => this._useSnippet(s),
            onEdit: () => this._refreshSnippets({index: i}),
        })));
        panel.add_child(new St.ScrollView({
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            style: `max-height: ${cfg.snippetMaxHeight}px;`,
            child: rows,
        }));
        return panel;
    }

    // Press the keys one after another, then release them in reverse, with
    // a short pause between steps. Apps can miss a modifier (Shift) when the
    // whole chord arrives at the same instant.
    _tapKeys(keyvals, done = null) {
        const steps = [
            ...keyvals.map(kv => [kv, Clutter.KeyState.PRESSED]),
            ...[...keyvals].reverse().map(kv => [kv, Clutter.KeyState.RELEASED]),
        ];
        let i = 0;
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 15, () => {
            if (!this._vkbd)
                return GLib.SOURCE_REMOVE;
            const [kv, state] = steps[i++];
            this._vkbd.notify_keyval(now(), kv, state);
            if (i < steps.length)
                return GLib.SOURCE_CONTINUE;
            done?.();
            return GLib.SOURCE_REMOVE;
        });
    }

    _useSnippet(s) {
        this._log(`snippet (${this._cfg.snippetMode}): ${snippetTitle(s)}`);
        if (this._cfg.snippetCloseOnPaste)
            this._closeSnippets();
        const enter = () => {
            if (s.enter)
                this._tapKeys([Clutter.KEY_Return]);
        };
        if (this._cfg.snippetMode === 'paste')
            this._pasteSnippet(s, enter);
        else
            this._typeText(s.text, enter);
    }

    // Type the text one key at a time, like a keyboard. Mutter adds Shift
    // (or AltGr) for characters that need it. A character that is not on
    // the keyboard layout is skipped; use snippetMode "paste" for those.
    _typeText(text, done) {
        const keyvals = [];
        for (const ch of text.replace(/\r\n?/g, '\n')) {
            if (ch === '\n')
                keyvals.push(Clutter.KEY_Return);
            else if (ch === '\t')
                keyvals.push(Clutter.KEY_Tab);
            else
                keyvals.push(Clutter.unicode_to_keysym(ch.codePointAt(0)));
        }
        let i = 0;
        let pressed = false;
        // Short wait first, so the click on the list is over.
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(1, this._cfg.snippetTypeDelay), () => {
                if (!this._vkbd)
                    return GLib.SOURCE_REMOVE;
                if (i >= keyvals.length) {
                    done?.();
                    return GLib.SOURCE_REMOVE;
                }
                this._vkbd.notify_keyval(now(), keyvals[i],
                    pressed ? Clutter.KeyState.RELEASED : Clutter.KeyState.PRESSED);
                if (pressed)
                    i++;
                pressed = !pressed;
                return GLib.SOURCE_CONTINUE;
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    // Put the text on the clipboard, send the paste keys, and later put the
    // old clipboard back.
    _pasteSnippet(s, done) {
        const cfg = this._cfg;
        const clip = St.Clipboard.get_default();
        const CLIP = St.ClipboardType.CLIPBOARD;
        const pasteKeys = this._keysFor({label: 'snippet paste', keys: cfg.snippetPasteKeys,
            keysByApp: cfg.snippetPasteKeysByApp});
        clip.get_text(CLIP, (_c, old) => {
            clip.set_text(CLIP, s.text);
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
                this._tapKeys(pasteKeys, () => {
                    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
                        done?.();
                        return GLib.SOURCE_REMOVE;
                    });
                });
                return GLib.SOURCE_REMOVE;
            });
            if (!cfg.snippetRestoreClipboard || old === null)
                return;
            // Wait for the app to read the clipboard. Restore only if the
            // user did not copy something new in the meantime.
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
                clip.get_text(CLIP, (_c2, cur) => {
                    if (cur === s.text)
                        clip.set_text(CLIP, old);
                });
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    // ---- UI ----

    _setStyle(key) {
        let state = key.hover ? 'hover' : 'normal';
        if (key._isClose)
            state = key.hover ? 'closeHover' : 'close';
        else if (key._active)
            state = key.hover ? 'recordingHover' : 'recording';
        else if (this._held.has(key) || key._flash || key._on)
            state = 'active';
        key.set_style(style(state, key._round));
    }

    // The key face, by labelStyle: the picture (icon or symbol), the picture
    // with the label below it, or the label only. Keys with no picture
    // always show the label.
    _makeFace(text, icon, symbol) {
        const align = {x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER};
        const labelStyle = this._cfg.labelStyle ?? 'icons';
        const hasPicture = Boolean(icon || symbol);
        const showPicture = hasPicture && labelStyle !== 'text';
        const showText = !hasPicture || labelStyle !== 'icons';
        const both = showPicture && showText;

        const picture = !showPicture ? null : icon
            ? new St.Icon({icon_name: icon, icon_size: both ? 16 : 18, ...align})
            : new St.Label({text: symbol, style: both ? 'font-size: 15px;' : 'font-size: 17px;', ...align});
        const label = !showText ? null
            : new St.Label({text, style: both ? 'font-size: 9px; font-weight: normal;' : '', ...align});
        if (!both)
            return picture ?? label;
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style: 'spacing: 2px;', ...align});
        box.add_child(picture);
        box.add_child(label);
        return box;
    }

    _makeKey(text, width, height, round, isClose = false, icon = null, symbol = null) {
        const child = isClose
            ? new St.Label({text, x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER})
            : this._makeFace(text, icon, symbol);
        const key = new St.Bin({
            reactive: true,
            track_hover: true,
            width: Math.round(width),
            height: Math.round(height),
            child,
        });
        key._label = text;
        key._round = round;
        key._isClose = isClose;
        key.connect('notify::hover', () => this._setStyle(key));
        this._setStyle(key);
        return key;
    }

    // App ID of the focused window, such as com.mitchellh.ghostty. Null in
    // the overview, where GNOME's own search field has the focus.
    _focusedApp() {
        if (Main.overview.visible)
            return null;
        const win = global.display.focus_window;
        return (win?.get_gtk_application_id() ?? win?.get_wm_class() ?? '').toLowerCase() || null;
    }

    // keysByApp: {"<app id>": [keys]} replaces `keys` when that app has focus.
    _keysFor(item) {
        const app = this._focusedApp();
        const byApp = item.keysByApp ?? {};
        const match = app && Object.keys(byApp).find(id => id.toLowerCase() === app);
        const names = match ? byApp[match] : (item.keys ?? []);
        this._log(`${item.label}: app=${app} keys=${names.join('+')}`);
        return names.map(keyvalOf).filter(kv => kv !== undefined);
    }

    _makeClose(width, height, round) {
        const close = this._makeKey('✕', width, height, round, true);
        close.connect('button-press-event', () => {
            this.hide();
            return Clutter.EVENT_STOP;
        });
        return close;
    }

    _build(cfg) {
        // Not reactive: clicks in the gaps fall through to the window below.
        // Items with show: false stay in the settings but are not drawn.
        cfg = {...cfg, items: cfg.items.filter(item => item.show !== false)};
        this._watched = [];
        const widget = cfg.layout === 'keyboard' ? this._buildKeyboard(cfg) : this._buildRing(cfg);
        const [px, py] = global.get_pointer();
        this._place(widget, px, py);
        return widget;
    }

    _buildRing(cfg) {
        const {keySize, items, followGap} = cfg;
        // Grow the circle when the keys would not fit around it.
        const radius = Math.max(cfg.radius, Math.ceil(items.length * (keySize + 6) / (2 * Math.PI)));
        const span = 2 * radius + keySize;
        const ring = new St.Widget({reactive: false, width: span, height: span});

        items.forEach((item, i) => {
            const angle = -Math.PI / 2 + (2 * Math.PI * i) / items.length;
            const key = this._makeKey(item.label, keySize, keySize, true, false, item.icon, item.symbol);
            key.set_position(
                Math.round(radius + radius * Math.cos(angle)),
                Math.round(radius + radius * Math.sin(angle)));
            this._wire(key, item);
            ring.add_child(key);
        });

        const closeSize = Math.round(keySize * 0.55);
        const close = this._makeClose(closeSize, closeSize, true);
        close.set_position(Math.round((span - closeSize) / 2), Math.round((span - closeSize) / 2));
        ring.add_child(close);

        // Follow limit: a circle at the outer edge of the keys, plus the gap.
        this._geom = {kind: 'ring', w: span, h: span, limit: radius + keySize / 2 + followGap};
        return ring;
    }

    _buildKeyboard(cfg) {
        const {keyUnit: u, keyGap: gap, items, followGap} = cfg;
        const step = u + gap;

        // Items with no position go in an extra row, left to right.
        const placed = items.map(item => ({item, kb: item.kb ?? DEFAULT_KB[item.label]}));
        const maxRow = Math.max(0, ...placed.filter(p => p.kb).map(p => p.kb[1]));
        let nextX = 0;
        for (const p of placed) {
            if (!p.kb) {
                p.kb = [nextX, maxRow + 1, 1];
                nextX += 1;
            }
        }

        const all = [...placed.map(p => p.kb), cfg.closeKb];
        const cols = Math.max(...all.map(([x, , w]) => x + w));
        const rows = Math.max(...all.map(([, y]) => y)) + 1;
        const width = cols * step - gap;
        const height = rows * step - gap;
        const board = new St.Widget({reactive: false, width, height});

        const put = (key, [x, y]) => {
            key.set_position(Math.round(x * step), Math.round(y * step));
            board.add_child(key);
        };
        for (const {item, kb} of placed) {
            const key = this._makeKey(item.label, kb[2] * step - gap, u, false, false, item.icon, item.symbol);
            this._wire(key, item);
            put(key, kb);
        }
        const [, , cw] = cfg.closeKb;
        put(this._makeClose(cw * step - gap, u, false), cfg.closeKb);

        // Follow limit: the board's rectangle, plus the gap on every side.
        this._geom = {kind: 'rect', w: width, h: height, limit: followGap};
        return board;
    }

    _wire(key, item) {
        const onPress = (fn) => key.connect('button-press-event', (_a, ev) => {
            if (ev.get_button() === Clutter.BUTTON_PRIMARY)
                fn();
            return Clutter.EVENT_STOP;
        });

        if (item.action) {
            onPress(() => this._action(item.action, key));
        } else if (item.command && item.activeWhen?.pipewire) {
            // A toggle (like Handy): red while its stream exists.
            const node = item.activeWhen.pipewire;
            key._active = this._activeNodes.get(node) ?? false;
            this._setStyle(key);
            this._watched.push({key, node});
            onPress(() => this._spawn(item.command) && this._flipActive(key));
        } else if (item.command && !item.holdToTalk) {
            onPress(() => this._spawn(item.command) && this._flash(key));
        } else {
            onPress(() => item.holdToTalk
                ? this._holdToTalk(key, item.command)
                : this._pressKeys(key, this._keysFor(item)));
            key.connect('button-release-event', (_a, ev) => {
                if (ev.get_button() === Clutter.BUTTON_PRIMARY)
                    this._release(key, 'button-release');
                return Clutter.EVENT_STOP;
            });
            // No release on leave-event: small hand movements fired it and
            // dropped held keys. _tick() catches releases made off the key.
        }
    }

    // Top-left position that centres the keys on (cx, cy), kept on the monitor.
    _clampPos(cx, cy) {
        const {w, h} = this._geom;
        const mon = global.display.get_monitor_geometry(global.display.get_current_monitor());
        const x = Math.min(Math.max(cx - w / 2, mon.x), mon.x + mon.width - w);
        const y = Math.min(Math.max(cy - h / 2, mon.y), mon.y + mon.height - h);
        return [Math.round(x), Math.round(y)];
    }

    _place(widget, cx, cy) {
        widget.set_position(...this._clampPos(cx, cy));
    }

    // ---- follow + release safety net ----

    _startFollow() {
        this._still = {x: NaN, y: NaN, since: 0};
        this._gliding = false;
        this._followId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FOLLOW_MS, () => {
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopFollow() {
        if (this._followId) {
            GLib.source_remove(this._followId);
            this._followId = 0;
        }
        this._actor?.remove_all_transitions();
        this._gliding = false;
    }

    // Where the keys' centre should go so the pointer sits just inside the
    // follow limit, beside the keys. Null if the pointer is already inside.
    _followTarget(px, py) {
        const {kind, w, h, limit} = this._geom;
        const cx = this._actor.x + w / 2;
        const cy = this._actor.y + h / 2;
        const dx = px - cx;
        const dy = py - cy;
        if (kind === 'ring') {
            const d = Math.hypot(dx, dy);
            if (d <= limit)
                return null;
            // Land a little inside the limit, so it does not trigger again.
            const k = (d - Math.max(0, limit - SETTLE_PX)) / d;
            return [cx + dx * k, cy + dy * k];
        }
        const over = (delta, half, pad) => Math.sign(delta) * Math.max(0, Math.abs(delta) - half - pad);
        if (over(dx, w / 2, limit) === 0 && over(dy, h / 2, limit) === 0)
            return null;
        const pad = Math.max(0, limit - SETTLE_PX);
        return [cx + over(dx, w / 2, pad), cy + over(dy, h / 2, pad)];
    }

    _tick() {
        if (!this._actor)
            return;
        const [px, py, mods] = global.get_pointer();
        if (this._held.size > 0) {
            // A release off the key never reaches the key. Catch it here.
            if (!(mods & Clutter.ModifierType.BUTTON1_MASK))
                this._releaseAll(`poll mods=0x${mods.toString(16)}`);
            return; // stay still while a key is held
        }
        if (this._gliding || !this._cfg.follow || this._popup)
            return; // the keys stay put while the snippets list is open

        const target = this._followTarget(px, py);
        const t = now();
        const moved = Math.abs(px - this._still.x) > STILL_PX || Math.abs(py - this._still.y) > STILL_PX;
        if (moved)
            this._still = {x: px, y: py, since: t};
        if (!target)
            return;

        const {followDelay, followDuration} = this._cfg;
        if (followDelay <= 0) {
            this._place(this._actor, ...target); // instant drag
            return;
        }
        // Wait until the pointer rests, with no mouse button down.
        const buttons = Clutter.ModifierType.BUTTON1_MASK | Clutter.ModifierType.BUTTON2_MASK |
            Clutter.ModifierType.BUTTON3_MASK;
        if (mods & buttons) {
            this._still.since = t;
            return;
        }
        if (t - this._still.since < followDelay * 1000)
            return;

        const [x, y] = this._clampPos(...target);
        if (x === this._actor.x && y === this._actor.y)
            return; // pinned at a screen edge
        this._log(`follow to ${x},${y}`);
        this._gliding = true;
        this._actor.ease({
            x,
            y,
            duration: followDuration,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onStopped: () => {
                this._gliding = false;
            },
        });
    }
}
