// Copyright 2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// Who leaves the mosaic, who comes back, and which transient stays in front

// The mosaic keeps the windows that got there first, so the latest arrival is the one to leave.
export function pickEvictee(members) {
    let best = null;
    for (const m of members) {
        if (m.protected)
            continue;
        if (!best || m.addedTime > best.addedTime || (m.addedTime === best.addedTime && m.id > best.id))
            best = m;
    }
    return best ? best.id : null;
}

// When the mosaic's own space shrinks (an edge tile takes a side), the windows used least lately go.
export function pickLeastRecent(members) {
    const rank = m => m.mruRank ?? Infinity;
    let best = null;
    for (const m of members) {
        if (m.protected)
            continue;
        if (!best || rank(m) > rank(best))
            best = m;
    }
    return best ? best.id : null;
}

// A mosaic squeezed down to one window or none hands the opposite half to the most recent window
// that can fill it.
export function pickOppositeTile(candidates) {
    const rank = c => c.mruRank ?? Infinity;
    const best = [...candidates].filter(c => c.tileable).sort((a, b) => rank(a) - rank(b))[0];
    return best ? best.id : null;
}

export function areaShrank(previous, current) {
    if (!previous) return false;
    return current.width < previous.width || current.height < previous.height;
}

export function rejoinOrder(transients) {
    const rank = t => t.mruRank ?? Infinity;
    return [...transients].sort((a, b) => rank(a) - rank(b)).map(t => t.id);
}

// A dialog of the foreground transient takes focus without sending its parent to the stash.
export function nextForeground(current, focused, transientIds, relatedTo) {
    if (focused === null)
        return null;
    if (transientIds.has(focused))
        return focused;
    if (current !== null && relatedTo(focused) === current)
        return current;
    return null;
}
