//! jusmouse: grabs a mouse, remaps chosen buttons, and toggles the
//! jusmouse GNOME Shell extension over D-Bus. All other mouse events
//! pass through a virtual mouse unchanged.

use anyhow::{anyhow, bail, Context, Result};
use evdev::uinput::{VirtualDevice, VirtualDeviceBuilder};
use evdev::{AttributeSet, Device, EventType, InputEvent, Key};
use serde::Deserialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::str::FromStr;
use std::time::{Duration, Instant};

const DBUS_DEST: &str = "org.gnome.Shell";
const DBUS_PATH: &str = "/io/github/sigkappel/JusMouse";
const DBUS_IFACE: &str = "io.github.sigkappel.JusMouse";

// ---------- config ----------

#[derive(Deserialize, Clone, Default, Debug)]
#[serde(default, deny_unknown_fields)]
struct ButtonCfg {
    /// Press opens or closes the on-screen keys.
    ring: bool,
    /// Keys held down for as long as the button is held.
    press: Vec<String>,
    /// Keys sent on a short click.
    tap: Vec<String>,
    /// Keys sent when the button is held past `holdMs` (sent on release).
    hold: Vec<String>,
}

/// ~/.config/jusmouse/settings.json. The daemon reads the top level; the
/// GNOME extension reads the "ring" section.
#[derive(Deserialize, Debug)]
#[serde(default, rename_all = "camelCase")]
struct Config {
    /// Device name, as shown by `jusmouse --list-devices`.
    device: String,
    /// A click shorter than this is a tap; longer is a hold.
    hold_ms: u64,
    /// Print every button event to stderr.
    debug: bool,
    /// Keyed by evdev button name, e.g. BTN_MIDDLE, BTN_SIDE, BTN_EXTRA.
    buttons: HashMap<String, ButtonCfg>,
    /// Read by the GNOME extension, not the daemon.
    #[allow(dead_code)]
    ring: serde_json::Value,
}

impl Default for Config {
    fn default() -> Self {
        let copy_or_super = ButtonCfg {
            tap: vec!["KEY_LEFTCTRL".into(), "KEY_INSERT".into()],
            hold: vec!["KEY_LEFTMETA".into()],
            ..Default::default()
        };
        let paste_or_super = ButtonCfg {
            tap: vec!["KEY_LEFTSHIFT".into(), "KEY_INSERT".into()],
            hold: vec!["KEY_LEFTMETA".into()],
            ..Default::default()
        };
        let buttons = HashMap::from([
            ("BTN_SIDE".into(), ButtonCfg { ring: true, ..Default::default() }),
            ("BTN_MIDDLE".into(), copy_or_super),
            ("BTN_EXTRA".into(), paste_or_super),
        ]);
        Config { device: String::new(), hold_ms: 300, debug: false, buttons, ring: serde_json::Value::Null }
    }
}

enum Action {
    Ring,
    Press(Vec<Key>),
    TapHold { tap: Vec<Key>, hold: Vec<Key> },
}

fn parse_keys(names: &[String]) -> Result<Vec<Key>> {
    names
        .iter()
        .map(|n| Key::from_str(n).map_err(|_| anyhow!("unknown key name {n:?} (use names like KEY_LEFTCTRL)")))
        .collect()
}

fn build_actions(cfg: &Config) -> Result<HashMap<u16, Action>> {
    let mut out = HashMap::new();
    for (name, b) in &cfg.buttons {
        let btn = Key::from_str(name).map_err(|_| anyhow!("unknown button name {name:?} (use BTN_SIDE etc.)"))?;
        let action = if b.ring {
            Action::Ring
        } else if !b.press.is_empty() {
            Action::Press(parse_keys(&b.press)?)
        } else if !b.tap.is_empty() || !b.hold.is_empty() {
            Action::TapHold { tap: parse_keys(&b.tap)?, hold: parse_keys(&b.hold)? }
        } else {
            continue; // empty entry = pass through
        };
        out.insert(btn.code(), action);
    }
    Ok(out)
}

fn config_path() -> PathBuf {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".config"));
    base.join("jusmouse").join("settings.json")
}

fn config_mtime() -> Option<std::time::SystemTime> {
    std::fs::metadata(config_path()).and_then(|m| m.modified()).ok()
}

fn load_config() -> Result<Config> {
    let path = config_path();
    match std::fs::read_to_string(&path) {
        Ok(s) => serde_json::from_str(&s).with_context(|| format!("parsing {}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Config::default()),
        Err(e) => Err(e).with_context(|| format!("reading {}", path.display())),
    }
}

// ---------- devices ----------

fn is_mouse(d: &Device) -> bool {
    d.supported_keys().map_or(false, |k| k.contains(Key::BTN_LEFT))
        && d.supported_relative_axes().is_some()
}

fn is_ours(d: &Device) -> bool {
    d.name().map_or(false, |n| n.starts_with("jusmouse "))
}

fn list_devices() {
    for (path, d) in evdev::enumerate() {
        if is_mouse(&d) && !is_ours(&d) {
            println!("{}\t{}", path.display(), d.name().unwrap_or("?"));
        }
    }
}

fn find_device(name: &str) -> Result<Device> {
    let mut mice: Vec<Device> = evdev::enumerate().map(|(_, d)| d).filter(|d| is_mouse(d) && !is_ours(d)).collect();
    if name.is_empty() {
        bail!("no device set in {}; run `jusmouse --list-devices`", config_path().display());
    }
    mice.retain(|d| d.name() == Some(name));
    mice.pop().ok_or_else(|| anyhow!("mouse {name:?} not found"))
}

fn build_keyboard() -> Result<VirtualDevice> {
    let mut keys = AttributeSet::<Key>::new();
    for code in 1..=248u16 {
        keys.insert(Key::new(code));
    }
    Ok(VirtualDeviceBuilder::new()?.name("jusmouse virtual keyboard").with_keys(&keys)?.build()?)
}

fn build_mouse(src: &Device) -> Result<VirtualDevice> {
    let keys = src.supported_keys().context("mouse has no buttons")?;
    let rel = src.supported_relative_axes().context("mouse has no axes")?;
    Ok(VirtualDeviceBuilder::new()?
        .name("jusmouse virtual mouse")
        .with_keys(keys)?
        .with_relative_axes(rel)?
        .build()?)
}

fn key_ev(k: Key, value: i32) -> InputEvent {
    InputEvent::new(EventType::KEY, k.code(), value)
}

fn press_keys(kbd: &mut VirtualDevice, keys: &[Key]) -> Result<()> {
    for k in keys {
        kbd.emit(&[key_ev(*k, 1)])?;
    }
    Ok(())
}

fn release_keys(kbd: &mut VirtualDevice, keys: &[Key]) -> Result<()> {
    for k in keys.iter().rev() {
        kbd.emit(&[key_ev(*k, 0)])?;
    }
    Ok(())
}

fn tap_keys(kbd: &mut VirtualDevice, keys: &[Key]) -> Result<()> {
    press_keys(kbd, keys)?;
    release_keys(kbd, keys)
}

// ---------- ring D-Bus client ----------

#[derive(Default)]
struct Ring {
    conn: Option<zbus::blocking::Connection>,
}

impl Ring {
    fn toggle(&mut self) {
        if self.conn.is_none() {
            match zbus::blocking::Connection::session() {
                Ok(c) => self.conn = Some(c),
                Err(e) => return eprintln!("jusmouse: no session bus: {e}"),
            }
        }
        let conn = self.conn.as_ref().unwrap();
        if let Err(e) = conn.call_method(Some(DBUS_DEST), DBUS_PATH, Some(DBUS_IFACE), "Toggle", &()) {
            eprintln!("jusmouse: ring toggle failed (is the GNOME extension enabled?): {e}");
            if matches!(e, zbus::Error::InputOutput(_)) {
                self.conn = None;
            }
        }
    }
}

/// Open or close the GNOME overview (what a Super key tap does).
/// A simulated Super press from a mouse click does not work: GNOME cancels
/// the overlay key when a mouse button event arrives while Super is down.
fn toggle_overview() -> Result<()> {
    let conn = zbus::blocking::Connection::session()?;
    let props = zbus::blocking::fdo::PropertiesProxy::builder(&conn)
        .destination("org.gnome.Shell")?
        .path("/org/gnome/Shell")?
        .build()?;
    let iface = zbus::names::InterfaceName::try_from("org.gnome.Shell")?;
    let active: bool = props.get(iface.clone(), "OverviewActive")?.try_into()?;
    props.set(iface, "OverviewActive", zbus::zvariant::Value::from(!active))?;
    Ok(())
}

// ---------- main loop ----------

/// Current settings, reloaded when settings.json changes.
struct Settings {
    cfg: Config,
    actions: HashMap<u16, Action>,
    mtime: Option<std::time::SystemTime>,
    checked: Instant,
}

impl Settings {
    fn load() -> Result<Self> {
        let mtime = config_mtime();
        let cfg = load_config()?;
        let actions = build_actions(&cfg)?;
        Ok(Settings { cfg, actions, mtime, checked: Instant::now() })
    }

    /// Reload if the file changed (checked at most once a second). Returns
    /// true if the device name changed, so the caller must find it again.
    /// A broken file is reported and the old settings are kept.
    fn refresh(&mut self) -> bool {
        if self.checked.elapsed() < Duration::from_secs(1) {
            return false;
        }
        self.checked = Instant::now();
        let mtime = config_mtime();
        if mtime == self.mtime {
            return false;
        }
        self.mtime = mtime;
        match Settings::load() {
            Ok(new) => {
                eprintln!("jusmouse: reloaded {}", config_path().display());
                let device_changed = new.cfg.device != self.cfg.device;
                self.cfg = new.cfg;
                self.actions = new.actions;
                device_changed
            }
            Err(e) => {
                eprintln!("jusmouse: keeping old settings: {e:#}");
                false
            }
        }
    }
}

/// Runs until the mouse is lost (Err) or the device setting changes (Ok).
fn run(mut dev: Device, set: &mut Settings, kbd: &mut VirtualDevice, ring: &mut Ring) -> Result<()> {
    let mut vmouse = build_mouse(&dev)?;
    dev.grab().context("grabbing mouse")?;
    eprintln!("jusmouse: grabbed {:?}", dev.name().unwrap_or("?"));

    let mut down_at: HashMap<u16, Instant> = HashMap::new();
    let mut frame: Vec<InputEvent> = Vec::with_capacity(8);

    loop {
        let events: Vec<InputEvent> = dev.fetch_events().context("reading mouse")?.collect();
        if set.refresh() {
            return Ok(());
        }
        let hold = Duration::from_millis(set.cfg.hold_ms);
        for ev in events {
            match ev.event_type() {
                EventType::SYNCHRONIZATION => {
                    if !frame.is_empty() {
                        vmouse.emit(&frame)?;
                        frame.clear();
                    }
                }
                EventType::RELATIVE => frame.push(ev),
                EventType::KEY => {
                    let code = ev.code();
                    if set.cfg.debug {
                        eprintln!("jusmouse: {:?} value={}", Key::new(code), ev.value());
                    }
                    let Some(action) = set.actions.get(&code) else {
                        frame.push(ev);
                        continue;
                    };
                    let pressed = ev.value() == 1;
                    let released = ev.value() == 0;
                    match action {
                        Action::Ring if pressed => ring.toggle(),
                        Action::Ring => {}
                        Action::Press(keys) if pressed => press_keys(kbd, keys)?,
                        Action::Press(keys) if released => release_keys(kbd, keys)?,
                        Action::Press(_) => {}
                        // No hold action: fire the tap at once, with no delay.
                        Action::TapHold { tap, hold: h } if h.is_empty() => {
                            if pressed {
                                tap_keys(kbd, tap)?;
                            }
                        }
                        Action::TapHold { tap, hold: h } => {
                            if pressed {
                                down_at.insert(code, Instant::now());
                            } else if released {
                                let long = down_at.remove(&code).map_or(false, |t| t.elapsed() >= hold);
                                let keys = if long || tap.is_empty() { h } else { tap };
                                tap_keys(kbd, keys)?;
                            }
                        }
                    }
                }
                _ => {} // MSC_SCAN etc. are not needed downstream
            }
        }
        if !frame.is_empty() {
            vmouse.emit(&frame)?;
            frame.clear();
        }
    }
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--list-devices") => return Ok(list_devices()),
        Some("--config-path") => return Ok(println!("{}", config_path().display())),
        Some("--toggle") => return Ok(Ring::default().toggle()),
        Some("--overview") => return toggle_overview(),
        Some("-h" | "--help") => {
            println!(
                "jusmouse [--list-devices | --config-path | --toggle | --overview]\nSettings: {}",
                config_path().display()
            );
            return Ok(());
        }
        Some(other) => bail!("unknown argument {other:?}"),
        None => {}
    }

    let mut set = Settings::load()?;
    let mut kbd = build_keyboard().context("creating virtual keyboard (are you in the `input` group?)")?;
    let mut ring = Ring::default();
    let mut last_err = String::new();

    loop {
        set.refresh();
        match find_device(&set.cfg.device).and_then(|d| run(d, &mut set, &mut kbd, &mut ring)) {
            Ok(()) => continue, // device setting changed: find it again now
            Err(e) => {
                let msg = format!("{e:#}");
                if msg != last_err {
                    eprintln!("jusmouse: {msg}; retrying");
                    last_err = msg;
                }
            }
        }
        std::thread::sleep(Duration::from_secs(2));
    }
}
