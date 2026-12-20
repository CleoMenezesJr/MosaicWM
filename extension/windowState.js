// Copyright 2025-2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// Centralized window state management using WeakMap

const windowStates = new WeakMap();

export function get(window, property) {
    const state = windowStates.get(window);
    return state ? state[property] : undefined;
}

export function set(window, property, value) {
    let state = windowStates.get(window);
    if (!state) {
        state = {};
        windowStates.set(window, state);
    }
    state[property] = value;
}

export function has(window, property) {
    const state = windowStates.get(window);
    return state ? property in state : false;
}

export function remove(window, property) {
    const state = windowStates.get(window);
    if (state) {
        delete state[property];
    }
}

export function clear(window) {
    windowStates.delete(window);
}

// Outside the mosaic on its own workspace; every tiling query skips it like an excluded window.
export const TRANSIENT = 'transient';
// Where the user last had it floating, so it comes back there out of the stash.
export const TRANSIENT_FLOAT_RECT = 'transientFloatRect';
