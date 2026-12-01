// jusmouse loader. Exposes the D-Bus interface the daemon calls, and loads
// the ring from ring.js. When ring.js changes on disk, the next Show loads
// the new version, so ring changes need no logout. Keep this file small:
// changes here still need a logout on Wayland.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const DBUS_PATH = '/io/github/sigkappel/JusMouse';
const DBUS_IFACE = `
<node>
  <interface name="io.github.sigkappel.JusMouse">
    <method name="Toggle"/>
    <method name="Show"/>
    <method name="Hide"/>
    <property name="Visible" type="b" access="read"/>
  </interface>
</node>`;

export default class JusMouseExtension extends Extension {
    enable() {
        const seat = Clutter.get_default_backend().get_default_seat();
        this._vkbd = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        this._ring = null;
        this._ringVersion = null;
        this._loading = false;

        this._dbus = Gio.DBusExportedObject.wrapJSObject(DBUS_IFACE, this);
        this._dbus.export(Gio.DBus.session, DBUS_PATH);
    }

    disable() {
        this._dbus?.unexport();
        this._dbus = null;
        this._ring?.destroy();
        this._ring = null;
        this._vkbd = null;
    }

    // ---- D-Bus methods ----

    Toggle() {
        if (this._ring?.visible)
            this.Hide();
        else
            this.Show();
    }

    Show() {
        if (this._loading || this._ring?.visible)
            return;
        this._loading = true;
        this._loadRing()
            .then(() => {
                this._ring.show();
                this._notifyVisible();
            })
            .catch(e => console.error(`jusmouse: could not load ring.js: ${e}\n${e.stack}`))
            .finally(() => {
                this._loading = false;
            });
    }

    Hide() {
        this._ring?.hide();
        this._notifyVisible();
    }

    get Visible() {
        return Boolean(this._ring?.visible);
    }

    // ---- loading ----

    // Import ring.js again only when its modification time changes. The time
    // goes in the URL, so GJS treats each version as a new module.
    async _loadRing() {
        const file = this.dir.get_child('ring.js');
        const info = file.query_info('time::modified,time::modified-usec', Gio.FileQueryInfoFlags.NONE, null);
        const version = String(info.get_modification_date_time().to_unix_usec());
        if (this._ring && version === this._ringVersion)
            return;
        const module = await import(`${file.get_uri()}?v=${version}`);
        this._ring?.destroy();
        this._ring = new module.Ring(this._vkbd);
        this._ringVersion = version;
        console.log(`jusmouse: loaded ring.js version ${version}`);
    }

    _notifyVisible() {
        this._dbus?.emit_property_changed('Visible', new GLib.Variant('b', this.Visible));
    }
}
