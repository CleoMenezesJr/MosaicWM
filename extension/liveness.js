// Copyright 2025-2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later

// get_compositor_private() can return a non-null actor already destroyed mid-signal,
// and libmutter segfaults when you then call get_frame_rect/move_resize_frame on it.
export function isWindowAlive(window) {
    if (!window) return false;
    const actor = window.get_compositor_private();
    return !!actor && !actor.is_destroyed();
}

// workspace.index() fails once the workspace disappears, so match by identity through the manager's
// list instead of asking for the index directly.
export function isWorkspaceAlive(workspace, workspaceManager = global.workspace_manager) {
    if (!workspace) return false;
    for (let i = 0; i < workspaceManager.get_n_workspaces(); i++) {
        if (workspaceManager.get_workspace_by_index(i) === workspace) return true;
    }
    return false;
}

// Prefer the recorded workspace object over its index: dynamic workspaces shift indexes as
// they are inserted and pruned. Falls back to the stored index when the object is gone.
export function originWorkspaceIndex(storedIndex, workspaceRef, workspaceManager = global.workspace_manager) {
    return isWorkspaceAlive(workspaceRef, workspaceManager) ? workspaceRef.index() : storedIndex;
}
