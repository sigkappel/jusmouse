#!/usr/bin/env bash
# Build and install jusmouse for the current user. No sudo needed if you
# are in the `input` group.
set -euo pipefail
cd "$(dirname "$0")"

UUID="jusmouse@sigkappel.github.io"
EXT_DIR="$HOME/.local/share/gnome-shell/extensions/$UUID"
CFG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/jusmouse"

if ! id -nG | grep -qw input; then
  echo "You are not in the 'input' group. Run: sudo usermod -aG input $USER  (then log out and in)" >&2
  exit 1
fi

cargo build --release
install -Dm755 target/release/jusmouse "$HOME/.local/bin/jusmouse"

mkdir -p "$EXT_DIR"
cp extension/metadata.json extension/extension.js extension/ring.js extension/stylesheet.css "$EXT_DIR/"

mkdir -p "$CFG_DIR"
[ -f "$CFG_DIR/settings.json" ] || cp settings.example.json "$CFG_DIR/settings.json"

install -Dm644 systemd/jusmouse.service "$HOME/.config/systemd/user/jusmouse.service"
systemctl --user daemon-reload
systemctl --user enable --now jusmouse.service
systemctl --user restart jusmouse.service

# Add the extension to the enabled list. GNOME loads it at next login.
current=$(gsettings get org.gnome.shell enabled-extensions)
if [[ "$current" != *"$UUID"* ]]; then
  if [[ "$current" == "@as []" || "$current" == "[]" ]]; then
    gsettings set org.gnome.shell enabled-extensions "['$UUID']"
  else
    gsettings set org.gnome.shell enabled-extensions "${current%]}, '$UUID']"
  fi
fi

echo "Installed. Log out and back in once so GNOME loads the extension."
echo "Settings: $CFG_DIR/settings.json (set \"device\" first; see jusmouse --list-devices). Changes apply by themselves."
