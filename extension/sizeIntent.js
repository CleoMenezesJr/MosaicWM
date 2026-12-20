// Copyright 2025-2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// Decides how one window enters the allocator, apart from its GObject.

// A window is trusted to shrink on its own when this extension placed it or when it is the
// pass's own subject; a fresh client may still be mid-placement, so its frame is held.
export function hasReliableSize({ isReference, preferred, opening, constrained }) {
    return isReference || preferred || opening || constrained;
}

export function isFixedParticipant({ id, resizingWindowId, allowsResize, pinned, reliable }) {
    return id === resizingWindowId || (!allowsResize && !pinned) || !reliable;
}
