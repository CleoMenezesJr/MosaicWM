// Copyright 2025-2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// GNOME settings override for window management

import * as Logger from './logger.js';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const RECORD_KEY = 'overridden-settings';

// The shell doesn't disable extensions at logout, so the next session finds our own values in place.
// The person's go to a record that outlives the session, null standing for a key they never set.
export class SettingsOverrider {
    #store;
    #originals;
    #takenBeforeRecord;

    constructor(store, takenBeforeRecord = false) {
        this.#store = store;
        this.#takenBeforeRecord = takenBeforeRecord && store.get_user_value(RECORD_KEY) === null;
        this.#originals = new Map(Object.entries(store.get_value(RECORD_KEY).deepUnpack()));
    }

    add(settings, key, value) {
        const id = `${settings.schema_id}:${key}`;
        const current = settings.get_value(key);
        let [original, ours] = this.#originals.get(id) ?? [null, null];

        // Anything but what we wrote was chosen after we recorded it, and the newer choice wins.
        if (!ours?.equal(current)) {
            const leftover = this.#takenBeforeRecord && current.equal(value);
            original = leftover ? null : settings.get_user_value(key);
        }
        this.#originals.set(id, [original, value]);
        this.#saveRecord();

        settings.set_value(key, value);
        Logger.log(`Overriding ${id}`);
    }

    #saveRecord() {
        this.#store.set_value(RECORD_KEY, new GLib.Variant('a{s(mvv)}', Object.fromEntries(this.#originals)));
    }

    clear() {
        for (const [id, [original, ours]] of this.#originals) {
            const [schemaId, key] = id.split(':');
            // The record can outlive a GNOME upgrade, and a missing schema or key aborts the shell.
            const schema = Gio.SettingsSchemaSource.get_default().lookup(schemaId, true);
            if (!schema?.has_key(key)) continue;

            const settings = new Gio.Settings({ schema_id: schemaId });
            if (!settings.get_value(key).equal(ours)) continue;
            if (original) settings.set_value(key, original);
            else settings.reset(key);
            Logger.log(`Restored ${id}`);
        }

        this.#originals.clear();
        this.#saveRecord();

        // Sync dconf before process exit (e.g. uninstall).
        Gio.Settings.sync();
    }

    destroy() {
        this.clear();
        this.#store = null;
    }
}
