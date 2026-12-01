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
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const DOUBLE_CLICK_US = 400 * 1000;
const HOLD_US = 300 * 1000; // matches Handy's default hold threshold
const FOLLOW_MS = 16;
const STILL_PX = 3; // pointer moves smaller than this count as resting
const SETTLE_PX = 6; // after a follow, the pointer ends this far inside the limit

// Each item has a label and one of:
//   keys:    keyval names, held down together while the mouse button is held.
//            Any key works: names are X keysym names without the XK_ prefix
//            (space, Return, Left, Home, Page_Up, F5, Control_L, a, ...).
//            (keysByApp: {"<app id>": [...]} overrides them for one app)
//   command: argv run on click (add holdToTalk: true for push-to-talk)
//   action:  built in: super, apps, screenshot, close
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
        {label: 'Enter', symbol: '⏎', keys: ['Return'], kb: [3.75, 1, 2.25]},
        {label: 'Tab', symbol: '⇥', keys: ['Tab'], kb: [0, 1, 1.5]},
        // Ctrl+Insert and Shift+Insert work in both browsers and terminals.
        {label: 'Copy', icon: 'edit-copy-symbolic', keys: ['Control_L', 'Insert'], kb: [1.5, 1, 1]},
        {label: 'Paste', icon: 'edit-paste-symbolic', keys: ['Shift_L', 'Insert'], kb: [2.5, 1, 1]},
        {label: 'Esc', keys: ['Escape'], kb: [0, 0, 1]},
        // Ghostty uses Ctrl+Shift+A; in Chrome that opens tab search.
        {label: 'Select all', icon: 'edit-select-all-symbolic', keys: ['Control_L', 'a'],
            keysByApp: {'com.mitchellh.ghostty': ['Control_L', 'Shift_L', 'a']}, kb: [1, 0, 1]},
        // A simulated Super press from a click is cancelled by GNOME.
        {label: 'Super', icon: 'view-app-grid-symbolic', action: 'super', kb: [0, 2, 1.25]},
        {label: 'Handy', icon: 'audio-input-microphone-symbolic', command: ['handy', '--toggle-transcription'], holdToTalk: true, kb: [4.75, 2, 1.25]},
        {label: '@', keys: ['at'], kb: [6.25, 0, 1]},
        {label: '/', keys: ['slash'], kb: [7.25, 0, 1]},
        {label: 'Screenshot', icon: 'camera-photo-symbolic', action: 'screenshot', kb: [8.25, 0, 1]},
        {label: 'Up', symbol: '↑', keys: ['Up'], kb: [7.25, 1, 1]},
        {label: 'Left', symbol: '←', keys: ['Left'], kb: [6.25, 2, 1]},
        {label: 'Down', symbol: '↓', keys: ['Down'], kb: [7.25, 2, 1]},
        {label: 'Right', symbol: '→', keys: ['Right'], kb: [8.25, 2, 1]},
    ],
    closeKb: [2, 0, 1], // keyboard: where the ✕ key goes
};

// Fill in keyboard positions for items from an older ring.json that has none.
const DEFAULT_KB = {
    ...Object.fromEntries(DEFAULTS.items.map(i => [i.label, i.kb])),
    'Del': [5, 0, 1], '⌫': [3, 0, 2], '⌦': [5, 0, 1], '⏎': [3.75, 1, 2.25], '⇥': [0, 1, 1.5], // older labels
};

function style(state, round) {
    const radius = round ? '999px' : '8px';
    const base = `border-radius: ${radius}; font-weight: bold; font-size: 13px;`;
    switch (state) {
    case 'hover':
        return `${base} background-color: rgba(60,60,70,0.95); color: #ffffff; border: 1px solid rgba(255,255,255,0.4);`;
    case 'active':
        return `${base} background-color: #3584e4; color: #ffffff; border: 1px solid #99c1f1;`;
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
    }

    hide() {
        if (!this._actor)
            return;
        this._stopFollow();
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
            box.contains = actor => orig.call(box, actor) || Boolean(this._actor?.contains(actor));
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

    // ---- UI ----

    _setStyle(key) {
        let state = key.hover ? 'hover' : 'normal';
        if (key._isClose)
            state = key.hover ? 'closeHover' : 'close';
        else if (this._held.has(key) || key._flash)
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
        if (this._gliding || !this._cfg.follow)
            return;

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
