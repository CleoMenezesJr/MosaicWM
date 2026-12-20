// Copyright 2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// Experimental: a transient that opens over the mosaic looks like it replaced the windows under
// it. A short hint shows they're still there. The variant comes from the transient-cover-hint key
// so the candidates can be compared side by side.

import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as constants from './constants.js';
import * as Logger from './logger.js';
import { isWindowAlive } from './liveness.js';
import { getAnimationsEnabled } from './timing.js';

const FROST_EFFECT = 'mosaic-cover-frost';

const overlaps = (a, b) =>
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

export class CoverHint {
    constructor(ext) {
        this._ext = ext;
        this._settings = ext.getSettings('org.gnome.shell.extensions.mosaic-wm');
        this._pending = new Map();
        this._outlines = [];
        this._pulsing = new Set();
    }

    // Waits out the shell's open effect; a hint layered on top of it reads as one muddled motion.
    schedule(window) {
        const variant = this._settings.get_string('transient-cover-hint');
        // Every variant is motion; with animations off the shell squeezes it to nothing anyway.
        if (variant === 'none' || !getAnimationsEnabled() || this._pending.has(window)) return;
        const id = this._ext._timeoutRegistry.add(constants.TRANSIENT_COVER_HINT_DELAY_MS, () => {
            this._pending.delete(window);
            this._show(window, variant);
            return false;
        }, 'coverHint');
        this._pending.set(window, id);
    }

    _members(window) {
        const workspace = window.get_workspace();
        if (!workspace) return [];
        const windowing = this._ext.windowingManager;
        return windowing.getMosaicOccupants(workspace, window.get_monitor()).filter(w => w !== window);
    }

    _coveredMosaic(window) {
        const frame = window.get_frame_rect();
        const members = this._members(window);
        if (members.length === 0 || !this._coversMosaic(frame, members)) return [];
        return members.filter(w => overlaps(w.get_frame_rect(), frame));
    }

    // Comparing areas isn't enough: a transient as big as the mosaic but narrower than it still
    // leaves members in sight on both sides, and those already say the mosaic is there.
    _coversMosaic(frame, members) {
        const rects = members.map(w => w.get_frame_rect());
        const left = Math.min(...rects.map(r => r.x));
        const top = Math.min(...rects.map(r => r.y));
        const right = Math.max(...rects.map(r => r.x + r.width));
        const bottom = Math.max(...rects.map(r => r.y + r.height));
        return frame.x <= left && frame.y <= top &&
            frame.x + frame.width >= right && frame.y + frame.height >= bottom;
    }

    _show(window, variant) {
        if (!isWindowAlive(window) || Main.overview.visible) return;
        if (!this._ext.transientManager?.isForeground(window)) return;
        const covered = this._coveredMosaic(window);
        if (covered.length === 0) return;
        const actor = window.get_compositor_private();
        if (!actor) return;
        Logger.log(`[TRANSIENT] cover hint ${variant} for ${window.get_id()} over ${covered.map(w => w.get_id()).join(',')}`);
        if (variant === 'outline') this._outline(covered);
        else if (variant === 'fade') this._pulse(actor, null);
        else if (variant === 'frost') this._pulse(actor, this._frost(actor));
    }

    _outline(covered) {
        this._clearOutlines();
        for (const w of covered) {
            const f = w.get_frame_rect();
            const box = new St.Widget({ style_class: 'mosaic-cover-hint', opacity: 0, x: f.x, y: f.y, width: f.width, height: f.height });
            Main.uiGroup.add_child(box);
            this._outlines.push(box);
        }
        const step = constants.TRANSIENT_COVER_HINT_STEP_MS;
        for (const box of this._outlines) {
            box.ease({
                opacity: 255, duration: step, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => box.ease({
                    opacity: 0, delay: constants.TRANSIENT_COVER_HINT_HOLD_MS, duration: step * 2,
                    mode: Clutter.AnimationMode.EASE_IN_QUAD,
                    onStopped: () => this._dropOutline(box),
                }),
            });
        }
    }

    _frost(actor) {
        actor.remove_effect_by_name(FROST_EFFECT);
        const effect = new Shell.BlurEffect({ mode: Shell.BlurMode.ACTOR, radius: 0 });
        actor.add_effect_with_name(FROST_EFFECT, effect);
        return effect;
    }

    // One dip and back. Anything that stops the actor's transitions midway (the strip taking the
    // window, a retile) must still leave it opaque and unblurred.
    _pulse(actor, frost) {
        const step = constants.TRANSIENT_COVER_HINT_STEP_MS;
        const restore = () => {
            this._pulsing.delete(actor);
            if (actor.is_destroyed?.()) return;
            actor.opacity = 255;
            actor.remove_effect_by_name(FROST_EFFECT);
        };
        this._pulsing.add(actor);
        const low = frost ? constants.TRANSIENT_COVER_FROST_OPACITY : constants.TRANSIENT_COVER_FADE_OPACITY;
        if (frost)
            actor.ease_property(`@effects.${FROST_EFFECT}.radius`, constants.TRANSIENT_COVER_FROST_RADIUS, { duration: step, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
        actor.ease({
            opacity: low, duration: step, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: finished => {
                if (!finished) {
                    restore();
                    return;
                }
                if (frost)
                    actor.ease_property(`@effects.${FROST_EFFECT}.radius`, 0, { delay: constants.TRANSIENT_COVER_HINT_HOLD_MS, duration: step * 2, mode: Clutter.AnimationMode.EASE_IN_QUAD });
                actor.ease({
                    opacity: 255, delay: constants.TRANSIENT_COVER_HINT_HOLD_MS, duration: step * 2,
                    mode: Clutter.AnimationMode.EASE_IN_QUAD,
                    onStopped: restore,
                });
            },
        });
    }

    _dropOutline(box) {
        this._outlines = this._outlines.filter(b => b !== box);
        box.destroy();
    }

    _clearOutlines() {
        for (const box of this._outlines) box.destroy();
        this._outlines = [];
    }

    destroy() {
        for (const id of this._pending.values()) this._ext._timeoutRegistry?.remove(id);
        this._pending.clear();
        this._clearOutlines();
        for (const actor of this._pulsing) {
            actor.opacity = 255;
            actor.remove_effect_by_name(FROST_EFFECT);
        }
        this._pulsing.clear();
        this._settings = null;
    }
}
