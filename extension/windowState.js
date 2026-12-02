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

export function getState(window) {
    return windowStates.get(window);
}

export function clear(window) {
    windowStates.delete(window);
}

export const IS_MINIATURE = 'isMiniature';
export const MINIATURE_SCALE = 'miniatureScale';
export const PRE_MINIATURE_SIZE = 'preMiniatureSize';
export const MINIATURE_TARGET_POS = 'miniatureTargetPos';
export const MINIATURE_EXT_LEFT = 'miniatureExtLeft';
export const MINIATURE_EXT_TOP = 'miniatureExtTop';
export const MINIATURE_SCREENSHOT_PAUSE = 'miniatureScreenshotPause';
export const ANIMATING_MINIATURE = 'animatingMiniature';
export const MINIATURE_OVERLAY = 'miniatureOverlay';
export const MINIATURE_ANIM_KIND = 'miniatureAnimKind';
// Set after the layout shrinks a descriptor and before createMiniature claims the window. Anything
// that places windows must leave these alone: their descriptor already holds the mini's size, so a
// move_resize_frame would shrink the real frame and the scale would stack atop it.
export const PENDING_MINIATURE = 'pendingMiniature';
// Enlarge asked for; every pass grows the window in its preferred shape as far as the held
// arrangement lets the others make room, until the user resizes it or enlarges another window.
export const ENLARGED = 'enlarged';
