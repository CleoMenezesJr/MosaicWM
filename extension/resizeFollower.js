// Copyright 2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// Keeps a resizing window drawn at its slot until the client's buffer catches up

import * as constants from './constants.js';

const settled = (frame, target) =>
    Math.abs(frame.width - target.width) <= constants.EASE_TARGET_TOLERANCE_PX &&
    Math.abs(frame.height - target.height) <= constants.EASE_TARGET_TOLERANCE_PX;

// The actor spans the buffer, shadow included. Scaling from its corner slides the frame by the
// shadow times the scale change, so an ack that swaps the buffer makes the frame jump.
export function pinFrameCorner(window, actor) {
    const frame = window.get_frame_rect();
    const buffer = window.get_buffer_rect();
    if (buffer.width <= 0 || buffer.height <= 0) return;
    actor.set_pivot_point((frame.x - buffer.x) / buffer.width, (frame.y - buffer.y) / buffer.height);
}

export function visibleFrameOrigin(window, actor) {
    const frame = window.get_frame_rect();
    const buffer = window.get_buffer_rect();
    const [px, py] = actor.get_pivot_point();
    const [width, height] = actor.get_size();
    return {
        x: actor.x + px * width * (1 - actor.scale_x) + actor.translation_x + (frame.x - buffer.x) * actor.scale_x,
        y: actor.y + py * height * (1 - actor.scale_y) + actor.translation_y + (frame.y - buffer.y) * actor.scale_y,
    };
}

// A Wayland client commits the new size when it can, sometimes well over a second
// later, so easing the scale to 1 reveals the old buffer at its old size once the ease
// ends. Scaling to slot/frame instead keeps the slot filled, and each reallocation re-aims.
export function followResize(window, actor, target, { duration, mode, registry }) {
    let allocId = 0;
    let timeoutId = null;
    let last = window.get_frame_rect();

    const aim = d => {
        const frame = window.get_frame_rect();
        if (frame.width <= 0 || frame.height <= 0) return;
        const done = settled(frame, target);
        const sx = done ? 1 : target.width / frame.width;
        const sy = done ? 1 : target.height / frame.height;
        actor.ease({
            scale_x: sx,
            scale_y: sy,
            duration: d,
            mode,
            onStopped: isFinished => {
                if (!isFinished || actor.is_destroyed()) return;
                actor.set_scale(sx, sy);
            },
        });
        if (done) detach();
    };

    const detach = () => {
        if (allocId && !actor.is_destroyed()) actor.disconnect(allocId);
        allocId = 0;
        if (timeoutId !== null) registry?.remove(timeoutId);
        timeoutId = null;
    };

    // The actor resizes alongside the buffer in one frame, so the scale is rebased to hold what's
    // on screen steady before easing on toward the slot.
    allocId = actor.connect('notify::allocation', () => {
        if (actor.is_destroyed()) return;
        const frame = window.get_frame_rect();
        if (frame.width <= 0 || frame.height <= 0) return;
        if (frame.width === last.width && frame.height === last.height) return;
        actor.remove_transition('scale-x');
        actor.remove_transition('scale-y');
        pinFrameCorner(window, actor);
        actor.set_scale(last.width * actor.scale_x / frame.width, last.height * actor.scale_y / frame.height);
        last = frame;
        aim(duration);
    });
    timeoutId = registry?.add(constants.RESIZE_CLAMP_MAX_WAIT_MS, () => {
        timeoutId = null;
        detach();
        if (!actor.is_destroyed()) actor.set_scale(1, 1);
        return false;
    }, 'resizeFollower_release') ?? null;

    aim(duration);
    // Keeping the scale where the follower left it pins the window to a stale slot, since
    // nothing rebases it once the follower releases.
    const cancel = ({ resetScale = false } = {}) => {
        detach();
        if (!resetScale || actor.is_destroyed()) return;
        actor.remove_transition('scale-x');
        actor.remove_transition('scale-y');
        actor.set_scale(1, 1);
    };
    return { cancel };
}
