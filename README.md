# jusmouse

Mouse buttons for keyboard keys on GNOME (Wayland).

- **Back thumb button** opens on-screen keys at the cursor, as a ring or a small keyboard. Click it again to close them.
- **Click a key** to press it once. **Hold a key** to hold it down (key repeat, push-to-talk).
- **Other buttons** send any key or shortcut, with separate tap and hold actions. By default the wheel click copies and the front thumb button pastes.

The focused window keeps keyboard focus while you use the ring, so keys go where your text cursor is.

## Parts

| Part | Language | Job |
|---|---|---|
| `jusmouse` daemon | Rust | Grabs the mouse, remaps buttons, passes all other input through a virtual mouse, tells the extension to open or close the ring. |
| GNOME extension | JavaScript | `extension.js` is a small loader. `ring.js` draws the ring and sends its keys. GNOME only loads JavaScript extensions. |

The daemon is needed because GNOME does not tell extensions about clicks on other windows.

## Requirements

- GNOME Shell 48 to 50, on Wayland.
- Your user in the `input` group: `sudo usermod -aG input $USER`, then log out and in.
- Rust (to build).

## Install

```sh
./install.sh
```

Then log out and back in once, so GNOME loads the extension.

## Configure

All settings are in `~/.config/jusmouse/settings.json`. See `settings.example.json` for every option. Changes apply by themselves: buttons on the next mouse movement, on-screen keys the next time they open.

### Buttons (top level)

| Setting | Meaning |
|---|---|
| `device` | Mouse name. List names with `jusmouse --list-devices`. |
| `holdMs` | A click shorter than this is a tap. Longer is a hold. Default 300. |
| `debug` | Log every button press. View with `journalctl --user -fu jusmouse`. Use this to find which button is which. |
| `buttons` | One entry per button, by evdev name: `BTN_SIDE` (back thumb), `BTN_EXTRA` (front thumb), `BTN_MIDDLE` (wheel click). |

Each button entry uses one of these. Buttons not listed work as normal.

| Field | Does |
|---|---|
| `"ring": true` | Opens or closes the on-screen keys. |
| `"press": [keys]` | Holds the keys down while the button is held. |
| `"tap": [keys]` | Sends the keys on a short click. |
| `"hold": [keys]` | Sends the keys after a long press. |

Key names are evdev names: `KEY_LEFTCTRL`, `KEY_SPACE`, `KEY_INSERT`, `KEY_LEFTMETA` (Super).

```json
"buttons": {
  "BTN_SIDE": {"ring": true},
  "BTN_MIDDLE": {"tap": ["KEY_LEFTCTRL", "KEY_INSERT"], "hold": ["KEY_LEFTMETA"]},
  "BTN_EXTRA": {"tap": ["KEY_LEFTSHIFT", "KEY_INSERT"], "hold": ["KEY_LEFTMETA"]}
}
```

### On-screen keys (`ring` section)

| Setting | Meaning |
|---|---|
| `layout` | `"ring"` (round keys in a circle) or `"keyboard"` (square keys placed like on a keyboard). |
| `labelStyle` | `"icons"` (picture only), `"iconsAndText"` (picture with the name below) or `"text"` (name only). Keys with no picture always show the name. |
| `follow` | `true`: the keys follow the pointer when it moves away. `false`: they stay where they opened. |
| `followGap` | How far, in pixels, the pointer can go past the keys before they follow. Default 100. |
| `followDelay` | `0`: drag the keys along at once. More than 0: wait until the pointer rests this many ms, then glide. |
| `followDuration` | Length of the glide, in ms. |
| `radius`, `keySize` | Ring size, in pixels. |
| `keyUnit`, `keyGap` | Keyboard key size and spacing, in pixels. |
| `debug` | Log key presses to the GNOME Shell journal. |
| `items` | The keys. See below. |

To add a key, add an item to `items`. To hide one without deleting it, add `"show": false`. The ring grows to fit its keys.

Each item has a `label` and one of:

- `keys`: names of keys held down together. Any key works. Names are X keysym names: `space`, `Return`, `BackSpace`, `Delete`, `Tab`, `Escape`, `Left`, `Right`, `Up`, `Down`, `Home`, `End`, `Page_Up`, `Page_Down`, `F1` to `F12`, `Control_L`, `Shift_L`, `Alt_L`, letters such as `a`. The full list is in `/usr/include/xkbcommon/xkbcommon-keysyms.h` (drop the `XKB_KEY_` prefix). Add `"keysByApp": {"<app id>": [keys]}` to send other keys when that app has focus. For example, Select all sends Ctrl+Shift+A in Ghostty (`com.mitchellh.ghostty`) and Ctrl+A elsewhere.
- `command`: a program to run on click. Add `"holdToTalk": true` for a toggle command like Handy's: press starts, release after a hold stops, a quick click leaves it running.
- `action`: `super` (click toggles the overview, double-click opens the app grid), `apps` (app grid), `screenshot` (GNOME's screenshot tool, with the keys hidden while it is open) or `close`.

A key's picture is `"icon"` (an icon theme name, such as `edit-copy-symbolic`) or `"symbol"` (a character, such as `⌫`). `labelStyle` decides if the picture, the `label`, or both show.

In the keyboard layout, `"kb": [x, y, width]` places a key, in key units. For example, `[1.25, 2, 3.5]` is a 3.5-wide key in the third row. Items with no `kb` go in an extra row.

Notes:

- Use `"action": "super"` for Super, not `"keys": ["Super_L"]`. GNOME cancels a Super press when a mouse click happens while it is down.
- On-screen keys stay inside GNOME. Apps that read the keyboard device directly, like Handy, do not see them. Use Handy's command, not Ctrl+Space.
- Clicking the keys does not take focus from GNOME's own search fields. While open, the keys count as GNOME's on-screen keyboard.

## Copy and paste in terminals

The default copy and paste buttons send Ctrl+Insert and Shift+Insert. These work in Chrome and most GTK apps. In Ghostty, add this line so Shift+Insert pastes the clipboard:

```
keybind = shift+insert=paste_from_clipboard
```

## Editing the ring code

GNOME on Wayland loads extension code only at login. To avoid that, `extension.js` reloads `ring.js` whenever the file changes, the next time the ring opens. Copy a changed `ring.js` into `~/.local/share/gnome-shell/extensions/jusmouse@sigkappel.github.io/` and reopen the ring. Changes to `extension.js` or `metadata.json` still need a logout.

Set `"debug": true` in the `ring` section to log presses and releases: `journalctl --user -f -o cat /usr/bin/gnome-shell | grep jusmouse`.

## Troubleshooting

- **Mouse stops working:** run `systemctl --user stop jusmouse`. Use the touchpad or keyboard if needed.
- **Wheel click does nothing:** check the extension is enabled with `gnome-extensions info jusmouse@sigkappel.github.io`. Check the log with `journalctl --user -u jusmouse`.
- **Extension log:** `journalctl --user -f /usr/bin/gnome-shell | grep jusmouse`.

## License

GPL-3.0-or-later. See `LICENSE`.
