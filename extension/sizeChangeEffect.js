// Copyright 2025-2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later

import Clutter from 'gi://Clutter';

// The shell's maximize/unmaximize effect (windowManager.js _prepareAnimationInfo) keeps its state
// in actor.__animationInfo: a snapshot of the old frame that fades out over the window while the
// window grows out of a stretched scale. Nothing else exposes it.

const adopted = new WeakMap();

export function snapshotOf(actor) {
    return actor.__animationInfo?.clone ?? adopted.get(actor) ?? null;
}

// Our ease stops the window half of the effect, and the shell's cleanup would then destroy the
// snapshot and leave the stretched content bare. Without the info that cleanup leaves the snapshot
// alone, so it keeps fading, now toward our target.
export function adoptSnapshot(actor, targetRect, duration) {
    const info = actor.__animationInfo;
    if (!info || info.frozen) return;
    delete actor.__animationInfo;
    const snapshot = info.clone;
    adopted.set(actor, snapshot);
    snapshot.remove_all_transitions();
    snapshot.ease({
        x: targetRect.x,
        y: targetRect.y,
        scale_x: targetRect.width / info.oldRect.width,
        scale_y: targetRect.height / info.oldRect.height,
        opacity: 0,
        duration,
        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        onStopped: () => {
            if (adopted.get(actor) === snapshot) adopted.delete(actor);
            snapshot.destroy();
        },
    });
}
