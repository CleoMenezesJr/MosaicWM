// Copyright 2025-2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { snapshotOf } from './sizeChangeEffect.js';

const CloneOnlyEffect = GObject.registerClass({
    GTypeName: 'MosaicCloneOnlyEffect',
}, class CloneOnlyEffect extends Clutter.Effect {
    vfunc_paint(...args) {
        if (this.get_actor()?.is_in_clone_paint())
            super.vfunc_paint(...args);
    }
});

export function isSwitchAnimating() {
    return !!Main.wm._workspaceAnimation?._switchData;
}

// Clutter.Clone paints its source without the source's own transform, and the switch keeps its
// clones for the whole slide, so they follow the window on every frame: a stash, an ease or the
// shell's size-change effect then plays out inside the slide instead of freezing where it was.
export function followWindows(group) {
    const carried = new Map();
    const sync = () => {
        for (const { windowActor, clone } of group._windowRecords) {
            copyTransform(group, windowActor, clone);
            carrySizeChangeSnapshot(windowActor, clone, carried);
        }
        for (const [snapshot, entry] of carried)
            followSnapshot(group, snapshot, entry);
    };
    sync();
    // Timelines advance before before-update, so this reads the values the frame will paint.
    global.stage.connectObject('before-update', sync, group);
    group.connect('destroy', () => releaseSnapshots(carried));
}

// Writing an unchanged value still queues a redraw, which would keep frames coming for as long
// as a swipe gesture holds the switch still.
function copyTransform(group, actor, clone) {
    const x = actor.x - group._monitor.x;
    const y = actor.y - group._monitor.y;
    if (clone.x !== x || clone.y !== y)
        clone.set_position(x, y);
    const [px, py] = actor.get_pivot_point();
    const [cpx, cpy] = clone.get_pivot_point();
    if (cpx !== px || cpy !== py)
        clone.set_pivot_point(px, py);
    if (clone.scale_x !== actor.scale_x || clone.scale_y !== actor.scale_y)
        clone.set_scale(actor.scale_x, actor.scale_y);
    if (clone.rotation_angle_z !== actor.rotation_angle_z)
        clone.rotation_angle_z = actor.rotation_angle_z;
    if (clone.translation_x !== actor.translation_x || clone.translation_y !== actor.translation_y)
        clone.set_translation(actor.translation_x, actor.translation_y, 0);
}

// The shell's size-change effect is two layers, and following only the window would show it
// stretched, with the snapshot left behind in screen space while the workspace slides away.
// Reparenting the snapshot would stop its fade (remove_child stops transitions), so it stays put,
// paints only through a clone in the slide, and keeps driving the effect.
function carrySizeChangeSnapshot(actor, clone, carried) {
    const snapshot = snapshotOf(actor);
    // Until size-changed the snapshot isn't on stage and the frozen window still shows the old frame.
    if (!snapshot?.get_parent() || !clone.visible || carried.has(snapshot)) return;
    const follower = new Clutter.Clone({ source: snapshot });
    const effect = new CloneOnlyEffect();
    snapshot.add_effect(effect);
    carried.set(snapshot, { follower, effect, clone });
    snapshot.connectObject('destroy', () => {
        follower.destroy();
        carried.delete(snapshot);
    }, follower);
}

function followSnapshot(group, snapshot, { follower, clone }) {
    if (follower.get_parent() !== group) group.add_child(follower);
    if (clone.get_parent() === group && clone.get_next_sibling() !== follower)
        group.set_child_above_sibling(follower, clone);
    copyTransform(group, snapshot, follower);
    // A clone paints its source at the clone's own opacity, not the source's.
    if (follower.opacity !== snapshot.opacity)
        follower.opacity = snapshot.opacity;
}

function releaseSnapshots(carried) {
    for (const [snapshot, { effect }] of carried)
        snapshot.remove_effect(effect);
    carried.clear();
}
