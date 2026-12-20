// Copyright 2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// Darkens the windows a resize release would send out of the mosaic

import Clutter from 'gi://Clutter';
import * as constants from './constants.js';

const DIM_EFFECT = 'mosaic-eviction-dim';

// An effect, not opacity: the entrance fade and the strip own the actor's opacity.
export class EvictionHint {
    constructor() {
        this._dimmed = new Set();
    }

    show(windows) {
        const actors = new Set(windows.map(w => w.get_compositor_private()).filter(Boolean));
        for (const actor of [...this._dimmed]) {
            if (!actors.has(actor)) this._undim(actor);
        }
        for (const actor of actors) {
            if (!this._dimmed.has(actor)) this._dim(actor);
        }
    }

    clear() {
        for (const actor of [...this._dimmed]) this._undim(actor);
    }

    _dim(actor) {
        const effect = new Clutter.BrightnessContrastEffect();
        effect.set_brightness(constants.RESIZE_EVICTION_DIM_BRIGHTNESS);
        actor.add_effect_with_name(DIM_EFFECT, effect);
        this._dimmed.add(actor);
    }

    _undim(actor) {
        this._dimmed.delete(actor);
        if (!actor.is_destroyed?.()) actor.remove_effect_by_name(DIM_EFFECT);
    }
}
