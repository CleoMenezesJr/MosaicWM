// Copyright 2025-2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// WindowHandler manages window lifecycle signals and state transitions.

import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Logger from './logger.js';
import * as constants from './constants.js';
import { TileZone } from './constants.js';
import * as WindowState from './windowState.js';
import { IS_MINIATURE } from './windowState.js';
import { moveWindowToWorkspace, consumeExpectedMove } from './workspaceMove.js';
import { ComputedLayouts, MosaicModel } from './mosaicModel.js';
import { MosaicConstraints } from './mosaicConstraint.js';
import { isWindowAlive, isWorkspaceAlive } from './liveness.js';
import { afterWorkspaceSwitch, afterAnimations, afterWindowClose, monotonicNow } from './timing.js';

export const WindowHandler = GObject.registerClass({
    GTypeName: 'MosaicWindowHandler',
}, class WindowHandler extends GObject.Object {
    _init(extension) {
        super._init();
        this._ext = extension;
        this._workspaceLocks = new WeakMap();
        this._driftChecksQueued = new Set();

        this._evaluationQueue = [];
        this._isEvaluatingQueue = false;

        this._windowSignals = new Map(); // Iterable, so teardown reaches every window; 'unmanaged' drops the entry
        this._readinessWaiters = new Set();
        this._focusVerdictWatches = new Map(); // window -> { ids, timeoutId, waiter }

        this._shiftLaunches = new Map(); // startup sequence id -> launched .desktop path
        this._windowTracker = Shell.WindowTracker.get_default();
        this._startupChangedId = this._windowTracker.connect('startup-sequence-changed',
            (tracker, sequence) => this._onStartupSequenceChanged(sequence));
    }

    destroy() {
        this._windowTracker.disconnect(this._startupChangedId);
        this._shiftLaunches.clear();
        for (const entry of this._evaluationQueue)
            WindowState.remove(entry.window, 'pendingInQueue');
        this._evaluationQueue = [];
        this._isEvaluatingQueue = false;
        for (const waiter of this._readinessWaiters) {
            for (const id of waiter.ids) waiter.window.disconnect(id);
        }
        this._readinessWaiters.clear();
        for (const [window, watch] of this._focusVerdictWatches) {
            for (const id of watch.ids) window.disconnect(id);
            watch.waiter?.(false);
        }
        this._focusVerdictWatches.clear();
    }

    // Some windows aren't identifiable at map time (wm_class can arrive seconds
    // late), so retry the gate whenever the relevant state changes.
    _awaitWindowReadiness(window, tryProceed) {
        this._awaitWindow(window, ['notify::wm-class', 'size-changed', 'notify::minimized'], tryProceed);
    }

    _awaitWindow(window, signals, tryProceed) {
        const waiter = { window, ids: [] };
        const finish = () => {
            for (const id of waiter.ids) window.disconnect(id);
            waiter.ids = [];
            this._readinessWaiters.delete(waiter);
        };
        const retry = () => {
            if (!isWindowAlive(window)) {
                finish();
                return;
            }
            if (tryProceed()) finish();
        };
        for (const signal of signals)
            waiter.ids.push(window.connect(signal, retry));
        waiter.ids.push(window.connect('unmanaged', finish));
        this._readinessWaiters.add(waiter);
        return finish;
    }

    // Claiming the entrance hides the actor and cancels Mutter's open animation,
    // betting the tile pass eases it in. Whoever the tile pass won't touch (disabled
    // workspace, sacred, opening alone) can't take that bet: the failsafe a full
    // second later would be their only way back to visible.
    // A sacred return is the window the user is looking at, mid unmaximize; it eases on from
    // where it's drawn instead of sliding in like a newcomer.
    shouldSkipSlideIn(window) {
        return WindowState.get(window, 'movedByOverflow') || this._ext._overflowInProgress
            || WindowState.get(window, 'expectedWorkspaceMove')?.reason === 'sacred-return'
            || !this._ext.isMosaicEnabledForWorkspace(window.get_workspace())
            || (this.windowingManager.isMaximizedOrFullscreen(window) && !this._canSettleMaximized(window))
            || this.windowingManager.isExcludedByPolicy(window)
            || !this._hasSiblings(window);
    }

    // A client restoring its own maximized state paints at monitor size before the
    // tile pass runs, so that paint has to be hidden first. The in-place settle
    // unmaximizes it; if it ends up isolated, the isolation path reveals it.
    _canSettleMaximized(window) {
        return window.is_maximized() && !window.is_fullscreen();
    }

    // Floating windows never enter the tile pass that would clear opacity=0;
    // reveal so the slide-in failsafe isn't their only path to visibility.
    revealPendingEntrance(window) {
        if (!WindowState.get(window, 'pendingFirstPlacement')) return;
        this._releaseEntrance(window);
        const actor = isWindowAlive(window) ? window.get_compositor_private() : null;
        if (actor && !actor.is_destroyed()) {
            actor.remove_transition('opacity');
            actor.opacity = 255;
        }
    }

    _releaseEntrance(window) {
        WindowState.remove(window, 'pendingFirstPlacement');
        WindowState.remove(window, 'entranceIntroduced');
        this.animationsManager.cancelPendingEntrance(window);
    }

    // Runs when the shell maps the window, before it picks the open effect. One that won't fit
    // never gets the mosaic's entrance, so it opens the way the shell opens any window.
    yieldEntranceIfTransient(window) {
        if (!window || !WindowState.get(window, 'pendingFirstPlacement')) return false;
        const workspace = window.get_workspace();
        if (!workspace || !this._ext.isMosaicEnabledForWorkspace(workspace)) return false;
        if (!this.tilingManager.retileWithAllocation(workspace, window.get_monitor(), window, { dryRun: true }).overflow)
            return false;
        Logger.log(`Window ${window.get_id()} opens as a transient; the shell plays its open effect`);
        this._releaseEntrance(window);
        return true;
    }

    // The overflow move parks a sacred arrival where no tile pass will touch it,
    // stranding its entrance claim. Replay it as a fade unless the destination
    // tile is already easing it: a maximized window has nowhere to slide from.
    _replayStrandedEntrance(window) {
        if (!WindowState.get(window, 'pendingFirstPlacement')) return;
        if (this.animationsManager.hasActiveOrPendingEntrance(window)) return;

        this.animationsManager.animateWindow(window, window.get_frame_rect(), {
            firstPlacement: true,
            slideInOffset: null,
        });
    }

    // Lock a workspace to prevent recursive or conflicting tiling triggers.
    // Reference-counted: overlapping tileWorkspaceWindows calls (e.g. drag-end
    // and resize-end firing close together) each hold their own depth, so the
    // workspace stays locked until every holder has unlocked.
    lockWorkspace(workspace) {
        if (!workspace) return;
        const depth = (this._workspaceLocks.get(workspace) ?? 0) + 1;
        this._workspaceLocks.set(workspace, depth);
        Logger.log(`Workspace ${workspace.index()} LOCKED for tiling (depth=${depth})`);
    }

    unlockWorkspace(workspace) {
        if (!workspace) return;
        const depth = (this._workspaceLocks.get(workspace) ?? 0) - 1;
        if (depth <= 0) {
            this._workspaceLocks.delete(workspace);
            Logger.log(`Workspace ${workspace.index()} UNLOCKED`);
        } else {
            this._workspaceLocks.set(workspace, depth);
            Logger.log(`Workspace ${workspace.index()} unlock (depth=${depth}, still locked)`);
        }
    }

    isWorkspaceLocked(workspace) {
        if (!workspace) return false;
        return (this._workspaceLocks.get(workspace) ?? 0) > 0;
    }

    get isEvaluatingQueue() {
        return this._isEvaluatingQueue;
    }

    get windowingManager() { return this._ext.windowingManager; }
    get tilingManager() { return this._ext.tilingManager; }
    get edgeTilingManager() { return this._ext.edgeTilingManager; }
    get animationsManager() { return this._ext.animationsManager; }
    get _timeoutRegistry() { return this._ext._timeoutRegistry; }

    connectWindowSignals(window) {
        if (!window || this._windowSignals.has(window)) return;

        Logger.log(`Connecting signals for window ${window.get_id()}`);
        const ids = [];

        ids.push(window.connect('unmanaged', (win) => {
            Logger.log(`Window ${win.get_id()} (unmanaged) - cleaning up`);
            this.animationsManager.removeAnimatingWindow(win.get_id());
            const ws = win.get_workspace();
            if (ws) this.onWindowRemoved(ws, win);
            this.disconnectWindowSignals(win);
        }));

        // Have two signals that fires when (un)maximize, so we coalesce it via idle.
        let pendingMaximizeCheck = false;
        ['notify::maximized-horizontally', 'notify::maximized-vertically'].forEach(signal => {
            ids.push(window.connect(signal, (win) => {
                if (pendingMaximizeCheck) return;
                pendingMaximizeCheck = true;
                this._timeoutRegistry.addIdle(() => {
                    pendingMaximizeCheck = false;
                    if (!isWindowAlive(win)) return GLib.SOURCE_REMOVE;

                    // Entering/exiting sacred state is owned by resizeHandler, normally
                    // driven by the WM size-change signal. This property notify is a
                    // backup for apps where that signal doesn't fire reliably; calling
                    // these twice for the same transition is safe (see resizeHandler.js).
                    if (this.windowingManager.isMaximizedOrFullscreen(win)) {
                        if (!WindowState.get(win, 'openedMaximized')) {
                            this._ext.resizeHandler.tryEnterSacred(win);
                        }
                    } else if (WindowState.get(win, 'openedMaximized')) {
                        Logger.log(`Window ${win.get_id()} born maximized - skipping sacred exit, treating as normal unmaximize`);
                        WindowState.remove(win, 'openedMaximized');
                        WindowState.remove(win, 'unmaximizing');
                        WindowState.remove(win, 'isEnteringSacred');
                        this._settleBornSacredExit(win, 'unmaximize');
                    } else {
                        this._ext.resizeHandler.tryExitSacred(win);
                    }
                    return GLib.SOURCE_REMOVE;
                });
            }));
        });

        // Detect Fullscreen changes, same backup pattern as maximize above.
        ids.push(window.connect('notify::fullscreen', (win) => {
            if (this.windowingManager.isMaximizedOrFullscreen(win)) {
                this.animationsManager.releaseSizeClaim(win);
                if (!WindowState.get(win, 'openedMaximized')) {
                    this._ext.resizeHandler.tryEnterSacred(win);
                }
            } else if (WindowState.get(win, 'openedMaximized')) {
                Logger.log(`Window ${win.get_id()} born fullscreen - skipping sacred exit, treating as normal`);
                WindowState.remove(win, 'openedMaximized');
                WindowState.remove(win, 'unmaximizing');
                WindowState.remove(win, 'isEnteringSacred');
                this._settleBornSacredExit(win, 'unfullscreen');
            } else {
                this._ext.resizeHandler.tryExitSacred(win);
            }
        }));

        ids.push(window.connect('size-changed', (win) => {
            this._learnFrame(win);
            this.handleExclusionStateChange(win);
        }));

        ids.push(window.connect('position-changed', (win) => {
            this._learnFrame(win);
        }));

        ids.push(window.connect('notify::above', (win) => this.handleExclusionStateChange(win)));
        ids.push(window.connect('notify::on-all-workspaces', (win) => this.handleExclusionStateChange(win)));
        ids.push(window.connect('notify::minimized', (win) => {
            // A minimized tile isn't on screen to hold its side; its partner takes the whole side.
            if (win.minimized && this.edgeTilingManager.isEdgeTiled(win)) this.edgeTilingManager.removeTile(win);
            if (this._ext.transientManager?.parkInsteadOfMinimize(win)) return;
            this.handleExclusionStateChange(win);
        }));
        ids.push(window.connect('notify::skip-taskbar', (win) => this.handleExclusionStateChange(win)));
        ids.push(window.connect('notify::window-type', (win) => this.handleExclusionStateChange(win)));
        ids.push(window.connect('notify::wm-class', (win) => this.handleExclusionStateChange(win)));

        this._windowSignals.set(window, ids);

        const currentExclusion = this.windowingManager.isExcluded(window);
        WindowState.set(window, 'previousExclusionState', currentExclusion);

        const currentWorkspace = window.get_workspace();
        if (currentWorkspace) {
            WindowState.set(window, 'previousWorkspace', currentWorkspace.index());
        }
    }

    disconnectAllWindowSignals() {
        for (const window of [...this._windowSignals.keys()]) this.disconnectWindowSignals(window);
    }

    disconnectWindowSignals(window) {
        const ids = this._windowSignals.get(window);
        if (ids) {
            ids.forEach(id => window.disconnect(id));
            this._windowSignals.delete(window);
            Logger.log(`Disconnected signals for window ${window.get_id()}`);
        }

        ComputedLayouts.delete(window);
        MosaicConstraints.detach(window);

        // previousExclusionState stays: window-removed lands after this on destroy
        // and still needs to know whether the window was tiled.
        WindowState.remove(window, 'previousWorkspace');
    }

    // transient_for has no notify and a dying window can report state it never had
    // while tiled, so removal goes by the last observed membership, not a live read.
    _wasExcluded(window) {
        return WindowState.get(window, 'previousExclusionState') ?? this.windowingManager.isExcluded(window);
    }

    _isFrameMonitorSized(win) {
        const ws = win.get_workspace();
        const mon = win.get_monitor();
        const wa = ws && mon !== null ? ws.get_work_area_for_monitor(mon) : null;
        const frame = win.get_frame_rect();
        return !!wa && frame.width >= wa.width && frame.height >= wa.height;
    }

    // These signals only fire once a change has landed, so the frame is what the window really
    // got, and taking it as the new intent is what keeps the model honest when a client refuses.
    // Miniatures are skipped since their frame is unscaled and would overwrite what the scale
    // is derived from.
    _learnFrame(win) {
        if (WindowState.get(win, IS_MINIATURE)) return;
        const inFlight = MosaicConstraints.regionInFlight(win);
        if (inFlight) {
            MosaicModel.learn(win, { ...inFlight });
            return;
        }
        const frame = win.get_frame_rect();
        if (!frame) return;
        if (this._isPositionDrift(win, frame)) {
            this._queueDriftCorrection(win);
            return;
        }
        MosaicModel.learn(win, { x: frame.x, y: frame.y, width: frame.width, height: frame.height });
    }

    // A client can offset its surface when it acks a resize, and Mutter applies that to a floating
    // window without running constraints, so the set_rect constraint never gets a say.
    _isPositionDrift(win, frame) {
        const region = MosaicModel.regionFor(win);
        if (!region) return false;
        const tol = constants.ANIMATION_DIFF_THRESHOLD;
        const sameSize = Math.abs(frame.width - region.width) <= tol && Math.abs(frame.height - region.height) <= tol;
        const moved = Math.abs(frame.x - region.x) > tol || Math.abs(frame.y - region.y) > tol;
        return sameSize && moved && !this._operationOwnsPosition(win) && !this._outsideMosaicSlot(win);
    }

    _operationOwnsPosition(win) {
        const tiling = this.tilingManager;
        if (Main.overview.visible || tiling.isDragging || tiling.isResizing || tiling.grabbedWindowId === win.get_id())
            return true;
        if (WindowState.get(win, WindowState.MINIATURE_ANIM_KIND) !== undefined)
            return true;
        return [WindowState.PENDING_MINIATURE, 'isEnteringSacred', 'unmaximizing', 'sacredRestore'].some(flag => WindowState.get(win, flag));
    }

    _outsideMosaicSlot(win) {
        if (this.windowingManager.isMaximizedOrFullscreen(win) || this.windowingManager.isExcluded(win))
            return true;
        if ((this.edgeTilingManager.getWindowState(win)?.zone ?? TileZone.NONE) !== TileZone.NONE)
            return true;
        // A move to another monitor or workspace keeps the old region until that side retiles.
        const group = MosaicModel.store.groupOfWindow(win.get_id());
        return !group || group.monitor !== win.get_monitor() || group.workspaceIndex !== win.get_workspace()?.index();
    }

    // Deferred so it never re-enters the move that fired the signal. One retry per region, since a
    // client that keeps offsetting would otherwise ping-pong; after that the frame wins as before.
    _queueDriftCorrection(win) {
        const id = win.get_id();
        if (this._driftChecksQueued.has(id)) return;
        this._driftChecksQueued.add(id);
        this._timeoutRegistry.addIdle(() => {
            this._driftChecksQueued.delete(id);
            if (!isWindowAlive(win)) return GLib.SOURCE_REMOVE;
            const frame = win.get_frame_rect();
            if (!this._isPositionDrift(win, frame)) return GLib.SOURCE_REMOVE;

            const region = MosaicModel.regionFor(win);
            const key = `${region.x},${region.y},${region.width},${region.height}`;
            if (WindowState.get(win, 'driftCorrectedRegion') === key) {
                Logger.log(`[DRIFT] ${win.get_id()} still off its region after a retry; keeping frame (${frame.x},${frame.y})`);
                MosaicModel.learn(win, { x: frame.x, y: frame.y, width: frame.width, height: frame.height });
                return GLib.SOURCE_REMOVE;
            }
            WindowState.set(win, 'driftCorrectedRegion', key);
            Logger.log(`[DRIFT] ${win.get_id()} landed at (${frame.x},${frame.y}) instead of (${region.x},${region.y}); recommitting`);
            MosaicConstraints.commitRegion(win, region);
            return GLib.SOURCE_REMOVE;
        }, 'windowHandler_driftCorrection');
    }

    // The state flips before the client commits the size that goes with it, so the frame
    // here can still be the maximized one. Tiling on it sends a configure the client's own
    // late commit then overrides, so wait for that commit.
    _settleBornSacredExit(win, label) {
        if (!this._isFrameMonitorSized(win)) {
            this._captureAndTile(win, label);
            return;
        }

        // Tiling moves the frame and fires size-changed again, so stop listening first.
        const stop = this._awaitWindow(win, ['size-changed'], () => {
            stop();
            this._captureAndTile(win, label);
            return true;
        });
    }

    _captureAndTile(win, label) {
        if (!isWindowAlive(win)) return;
        WindowState.remove(win, 'awaitingRestoredSize');

        const ws = win.get_workspace();
        const mon = win.get_monitor();
        // Only capture if nothing's recorded yet, so a later manual resize or
        // Smart Resize decision is never clobbered.
        if (!WindowState.get(win, 'preferredSize')) {
            const settled = win.get_frame_rect();
            const wa = ws && mon !== null ? ws.get_work_area_for_monitor(mon) : null;
            // A client that stays monitor-sized through the exit leaves a frame
            // indistinguishable from maximized. Use 95% of the work area instead so it
            // reads as "nearly full" rather than maximized.
            const isMonitorSized = wa && settled.width >= wa.width && settled.height >= wa.height;
            const size = isMonitorSized
                ? { width: Math.floor(wa.width * 0.95), height: Math.floor(wa.height * 0.95) }
                : { width: settled.width, height: settled.height };
            WindowState.set(win, 'preferredSize', size);
            Logger.log(`Captured preferredSize on ${label} for ${win.get_id()}: ${size.width}x${size.height}${isMonitorSized ? ' (95% fallback, no real shrink)' : ''}`);
        }

        if (ws) this.tilingManager.tileWorkspaceWindows(ws, win, mon);
    }

    handleExclusionStateChange(window) {
        const windowId = window.get_id();
        const workspace = window.get_workspace();
        const monitor = window.get_monitor();

        const isNowExcluded = this.windowingManager.isExcluded(window);

        const wasExcluded = WindowState.get(window, 'previousExclusionState') || false;
        WindowState.set(window, 'previousExclusionState', isNowExcluded);

        if (wasExcluded === isNowExcluded) {
            return;
        }

        // Still arriving: the readiness gate or the queue places it, a second include would race them.
        if (!isNowExcluded && WindowState.get(window, 'arrivalPending')) {
            return;
        }

        if (isNowExcluded) {
            Logger.log(`Window ${windowId} became excluded; retiling without it`);

            // Exclusion arriving after opacity=0 was set (e.g. always-on-top
            // toggled mid-entrance) strands the actor invisible; reveal now.
            this.revealPendingEntrance(window);

            this._timeoutRegistry.add(constants.RETILE_DELAY_MS, () => {
                this.tilingManager.measureEvent('exclude', () =>
                    this.tilingManager.retileWithAllocation(workspace, monitor));
                return GLib.SOURCE_REMOVE;
            }, 'windowHandler_excludeRetile');
        } else {
            Logger.log(`Window ${windowId} became included; treating as new window arrival`);

            this._timeoutRegistry.add(constants.RETILE_DELAY_MS, () => {
                if (!isWindowAlive(window) || this.windowingManager.isExcluded(window)) return GLib.SOURCE_REMOVE;
                const workArea = this.edgeTilingManager.calculateRemainingSpace(workspace, monitor);
                if (!workArea) {
                    Logger.log('WindowHandler: Skipped include - invalid workArea');
                    return GLib.SOURCE_REMOVE;
                }
                if (this.tilingManager.retileWithAllocation(workspace, monitor, window, { dryRun: true }).overflow) {
                    Logger.log('Re-include: does not fit even at floor sizes; becomes transient');
                    this._ext.transientManager.add(window, { foreground: window.has_focus() });
                    return GLib.SOURCE_REMOVE;
                }
                WindowState.set(window, 'justReturnedFromExclusion', true);
                this.tilingManager.retileWithAllocation(workspace, monitor, window);

                return GLib.SOURCE_REMOVE;
            });
        }
    }

    onWindowLeftMonitor(monitor, window) {
        if (!this._windowSignals.has(window)) return;

        // Mutter flips on_all_workspaces (workspaces-only-on-primary) before emitting this,
        // so the window may already report no workspace of its own.
        const workspace = window.get_workspace() ?? global.workspace_manager.get_active_workspace();
        if (!workspace) return;

        Logger.log(`Window ${window.get_id()} left monitor ${monitor}`);

        // onWindowRemoved runs before this signal and can only see the destination
        // monitor, so leave the source behind for its deferred count to pick up.
        WindowState.set(window, 'leftMonitor', monitor);
        WindowState.set(window, 'leftMonitorAt', monotonicNow());

        this.windowingManager.invalidateWindowsCache();

        // Under a grab the drag passes own the layout; retiling here on top of them feeds
        // the allocation back into tiling forever. stopDrag retiles the source.
        if (this._ext.dragHandler._draggedWindow) return;

        this._timeoutRegistry.add(constants.RETILE_DELAY_MS, () => {
            this.windowingManager.invalidateWindowsCache();
            this.tilingManager.measureEvent('left-monitor', () =>
                this.tilingManager.retileWithAllocation(workspace, monitor));
            return GLib.SOURCE_REMOVE;
        }, 'windowHandler_leftMonitorRetile');
    }

    onWindowEnteredMonitor(monitor, window) {
        if (!this._windowSignals.has(window)) return;

        // A grab drag ends in stopDrag, which tiles the destination itself. Overview
        // drags, keyboard moves and monitor hotplug have no grab, so this is the only
        // place that gets the arriving window into the mosaic.
        if (this._ext.dragHandler._draggedWindow) return;

        // An on-all-workspaces window reports no workspace of its own, but it does show
        // up in every workspace's list, so the active one is the right context to tile in.
        const workspace = window.get_workspace() ?? global.workspace_manager.get_active_workspace();
        if (!workspace || this.windowingManager.isExcluded(window)) return;

        Logger.log(`Window ${window.get_id()} entered monitor ${monitor}; evaluating for mosaic`);

        this.windowingManager.invalidateWindowsCache();

        this.enqueueWindowForEvaluation(window, workspace, monitor);
    }

    // A workspace captured before a deferred retile can go stale by the time that
    // retile runs: GNOME's own dynamic-workspace pruning removes a workspace this same
    // window-close just emptied, reindexing everything and re-firing active-workspace-changed
    // as a side effect. Falling back to whatever ended up active resyncs the workspace the
    // reindex actually landed on, instead of silently dropping the retile pass.
    _resolveRetileWorkspace(workspace) {
        if (isWorkspaceAlive(workspace)) return workspace;
        return global.workspace_manager.get_active_workspace();
    }

    growFocused() {
        const window = global.display.focus_window;
        const tiling = this._ext.tilingManager;
        const workspace = window?.get_workspace();
        if (!isWindowAlive(window) || !workspace || !this._ext.isMosaicEnabledForWorkspace(workspace) ||
            !WindowState.get(window, 'isConstrainedByMosaic') || this.windowingManager.isExcluded(window) ||
            this.edgeTilingManager.isEdgeTiled(window) || tiling.isDragging || tiling.isResizing)
            return;
        Logger.log(`[ALLOCATOR] grow key on ${window.get_id()}: growing it from the others`);
        tiling.retileWithAllocation(workspace, window.get_monitor(), null, { keepOversized: true, favorFocused: true });
    }

    _retileAfterWindowGone(removedWindow, workspace, monitor) {
        this._ext.tilingManager.measureEvent('window-gone', () =>
            this._retileAfterWindowGoneInner(removedWindow, workspace, monitor));
    }

    // Both close signals land here, the second often much later behind afterAnimations, so the
    // first one claims the close. A window that only moved keeps a workspace and must not claim:
    // it can leave again, and the claim would swallow that retile.
    _retileAfterWindowGoneInner(removedWindow, workspace, monitor) {
        if (WindowState.get(removedWindow, 'closeRetileHandledAt')) {
            Logger.log(`_retileAfterWindowGone: already handled for ${removedWindow.get_id()} - skipping duplicate`);
            return;
        }
        if (!removedWindow.get_workspace())
            WindowState.set(removedWindow, 'closeRetileHandledAt', true);

        // Resettling because a window just left, so bounce it like an entrance.
        this.animationsManager.setMembershipChangeBounce(true);
        this._ext.tilingManager.retileWithAllocation(workspace, monitor, null, { keepOversized: true, favorFocused: true });
        this.animationsManager.setMembershipChangeBounce(false);
    }

    onWindowDestroyed(window) {
        const monitor = window.get_monitor();
        const windowId = window.get_id();
        const windowWorkspace = window.get_workspace();

        Logger.log(`onWindowDestroyed: ${windowId}`);

        this.disconnectWindowSignals(window);

        if (this._ext.miniatureManager && WindowState.get(window, IS_MINIATURE)) {
            this._ext.miniatureManager.destroyMiniature(window);
        }

        this.edgeTilingManager.clearWindowState(window);

        WindowState.remove(window, 'maximizedUndoInfo');

        if (this._wasExcluded(window)) {
            Logger.log('Excluded window closed - no workspace navigation');
            return;
        }

        if (windowWorkspace) {
            const workspace = windowWorkspace;

            this.edgeTilingManager.checkQuarterExpansion(workspace, monitor);

            afterWindowClose(() => {
                afterAnimations(this._ext.animationsManager, () => {
                    this._retileAfterWindowGone(window, this._resolveRetileWorkspace(workspace), monitor);
                }, this._ext._timeoutRegistry);
            }, this._ext._timeoutRegistry);

            const windows = this.windowingManager.getMonitorWorkspaceWindows(workspace, monitor);
            const managedWindows = windows.filter(w => !this.windowingManager.isExcluded(w));

            if (managedWindows.length === 0) {
                // Skip if overflow is in progress; window is being moved and will arrive soon
                if (this._ext._overflowInProgress) {
                    Logger.log('Workspace is empty but overflow in progress; skipping navigation');
                    return;
                }

                this.windowingManager.renavigate(workspace, true, this._ext._lastVisitedWorkspace, monitor);
            }
        }
    }

    enqueueWindowForEvaluation(window, workspace, monitor) {
        const windowId = window.get_id();
        if (this._evaluationQueue.some(entry => entry.window.get_id() === windowId)) {
            Logger.log(`Skipping duplicate enqueue for window ${windowId}`);
            return;
        }
        // window-created and window-added both land here for a new window, so
        // skip if we just evaluated it.
        const lastEvaluatedAt = WindowState.get(window, 'lastEvaluatedAt');
        if (lastEvaluatedAt && (monotonicNow() - lastEvaluatedAt) < constants.DUPLICATE_EVALUATION_WINDOW_MS) {
            Logger.log(`Skipping re-enqueue for window ${windowId} - evaluated ${Math.round(monotonicNow() - lastEvaluatedAt)}ms ago`);
            return;
        }
        Logger.log(`Enqueueing window ${windowId} for evaluation`);
        WindowState.set(window, 'pendingInQueue', true);
        this._evaluationQueue.push({ window, workspace, monitor });
        if (!this._isEvaluatingQueue) {
            this._processEvaluationQueue().catch(e => {
                Logger.error(`Evaluation queue failed: ${e}\n${e.stack}`);
                for (const entry of this._evaluationQueue)
                    WindowState.remove(entry.window, 'pendingInQueue');
                this._evaluationQueue = [];
                this._isEvaluatingQueue = false;
                this._ext.resizeHandler?.flushQueueDeferredRetiles();
            });
        }
    }

    async _processEvaluationQueue() {
        if (this._isEvaluatingQueue || this._evaluationQueue.length === 0) {
            return;
        }

        this._isEvaluatingQueue = true;
        // lastOverflowWorkspace cascades a batch's overflow; overflowedWorkspaces caps that
        // cascade so it can't loop forever.
        const state = {
            lastOverflowWorkspace: null,
            // Only a move from batch start counts as a user switch: a batch spanning
            // workspaces (monitor re-plug) has no expected workspace to compare against.
            batchActiveWorkspace: this.windowingManager.getWorkspace(),
        };
        const overflowedWorkspaces = new Set();

        while (this._evaluationQueue.length > 0) {
            // Still queued while it waits, so a second producer's enqueue dedupes against it.
            const head = this._evaluationQueue[0].window;
            if (this._focusVerdictWatches.has(head) && !(await this._awaitFocusVerdict(head)))
                return;
            let { window, workspace, monitor } = this._evaluationQueue.shift();
            WindowState.remove(window, 'pendingInQueue');
            WindowState.set(window, 'lastEvaluatedAt', monotonicNow());

            if (!isWindowAlive(window)) {
                Logger.log('Evaluation queue: window destroyed before evaluation, skipping');
                continue;
            }

            // Capture once per evaluation and clear now, so no later early return in
            // _ensureWindowFits can strand it; both consumers below read this value.
            const arrivedFromDnD = WindowState.get(window, 'arrivedFromDnD');
            WindowState.remove(window, 'arrivedFromDnD');

            const resolved = this._resolveQueueItemWorkspace(window, workspace);
            if (resolved.skip) continue;
            workspace = this._applyQueueCascade(window, resolved.workspace, arrivedFromDnD, state, overflowedWorkspaces);

            Logger.log(`Evaluating queued window ${window.get_id()} on WS-${workspace.index()} (remaining: ${this._evaluationQueue.length})`);
            await this._evaluateQueuedWindowFit(window, workspace, monitor, arrivedFromDnD, state, overflowedWorkspaces);

            WindowState.remove(window, 'arrivalPending');
            await this._queueSettleDelay();
        }

        this._isEvaluatingQueue = false;
        this._ext.resizeHandler?.flushQueueDeferredRetiles();
    }

    // meta_window_show emits 'shown' only once it has focused the window, queued its focus
    // behind a stage grab or denied it, and every producer of an arrival runs before that.
    _watchFocusVerdict(window) {
        const watch = { ids: [], timeoutId: 0, waiter: null };
        watch.ids.push(window.connect('shown', () => {
            this._openChildInside(window);
            this._settleFocusVerdict(window, this._readFocusVerdict(window));
        }));
        watch.ids.push(window.connect('unmanaged', () => this._settleFocusVerdict(window, null)));
        this._focusVerdictWatches.set(window, watch);
    }

    // Mutter stops requiring a window to be fully on screen after constraining it at 0x0, before its
    // first buffer, so a dialog centred on a parent near an edge opens partly outside. Only the
    // opening is corrected; where the user puts it afterwards is theirs.
    _openChildInside(win) {
        // Popups and menus also have a parent, but the client positions those itself.
        const types = [Meta.WindowType.NORMAL, Meta.WindowType.DIALOG, Meta.WindowType.MODAL_DIALOG, Meta.WindowType.UTILITY];
        if (win.is_override_redirect() || win.get_transient_for() === null || !types.includes(win.get_window_type())) return;
        if (this.windowingManager.isMaximizedOrFullscreen(win)) return;
        const frame = win.get_frame_rect();
        const area = win.get_work_area_current_monitor();
        if (area.contains_rect(frame)) return;

        const width = Math.min(frame.width, area.width);
        const height = Math.min(frame.height, area.height);
        const x = Math.max(area.x, Math.min(frame.x, area.x + area.width - width));
        const y = Math.max(area.y, Math.min(frame.y, area.y + area.height - height));
        Logger.log(`Child window ${win.get_id()} opens at (${frame.x},${frame.y}) ${frame.width}x${frame.height}, partly off the work area; moving to (${x},${y}) ${width}x${height}`);
        win.move_resize_frame(false, x, y, width, height);
    }

    _settleFocusVerdict(window, verdict) {
        const watch = this._focusVerdictWatches.get(window);
        if (!watch) return;
        this._focusVerdictWatches.delete(window);
        for (const id of watch.ids) window.disconnect(id);
        if (watch.timeoutId) this._timeoutRegistry.remove(watch.timeoutId);
        if (verdict) {
            WindowState.set(window, 'focusVerdict', verdict);
            Logger.log(`Focus verdict for ${window.get_id()}: ${verdict}`);
        }
        watch.waiter?.(true);
    }

    // Resolves false only when the handler is torn down mid-wait.
    _awaitFocusVerdict(window) {
        const watch = this._focusVerdictWatches.get(window);
        if (!watch) return Promise.resolve(true);
        // Mutter doesn't show a window off the active workspace until the user goes there.
        if (!window.located_on_workspace(global.workspace_manager.get_active_workspace())) {
            this._settleFocusVerdict(window, null);
            return Promise.resolve(true);
        }
        return new Promise(resolve => {
            watch.waiter = resolve;
            // A window that never shows keeps the arrival rules it had before.
            watch.timeoutId = this._timeoutRegistry.add(constants.FOCUS_VERDICT_MAX_WAIT_MS, () => {
                watch.timeoutId = 0;
                this._settleFocusVerdict(window, null);
                return GLib.SOURCE_REMOVE;
            }, 'windowHandler_focusVerdict');
        });
    }

    // A stage grab (overview, modal, menu) makes Mutter queue the focus until it ends rather
    // than deny it; only a denial that overlaps the focus window sets demands-attention.
    _readFocusVerdict(window) {
        if (window.has_focus()) return 'granted';
        if (global.stage.get_grab_actor() && !window.demands_attention) return 'queued';
        return 'denied';
    }

    // Recover from a workspace removed mid-flight (async smart resize can leave index -1),
    // falling back to the window's current one; {skip:true} when there's nowhere valid.
    _resolveQueueItemWorkspace(window, workspace) {
        if (isWorkspaceAlive(workspace)) return { skip: false, workspace };

        const currentWorkspace = window.get_workspace();
        if (isWorkspaceAlive(currentWorkspace)) {
            Logger.log(`Evaluation queue: stale workspace (index -1), using window's current WS-${currentWorkspace.index()}`);
            return { skip: false, workspace: currentWorkspace };
        }
        Logger.log(`Evaluation queue: window ${window.get_id()} has invalid workspace, skipping`);
        WindowState.remove(window, 'arrivalPending');
        return { skip: true };
    }

    // Pick the workspace to evaluate on: follow a manual user switch (which wins over any
    // in-flight cascade), else keep cascading this batch's overflow. Returns that workspace.
    _applyQueueCascade(window, workspace, arrivedFromDnD, state, overflowedWorkspaces) {
        const activeWorkspace = this.windowingManager.getWorkspace();

        // A drop is a destination the user chose, so "they navigated away" doesn't apply; without
        // this the overview drag lands the window and the cascade immediately drags it back.
        const droppedByUser = arrivedFromDnD;

        if (!droppedByUser && activeWorkspace && state.batchActiveWorkspace &&
            activeWorkspace.index() !== state.batchActiveWorkspace.index()) {
            Logger.log(`Evaluation queue: User switched to WS-${activeWorkspace.index()} during processing (batch started on WS-${state.batchActiveWorkspace.index()}) - following user`);
            state.lastOverflowWorkspace = null;
            overflowedWorkspaces.clear();
            moveWindowToWorkspace(window, activeWorkspace, 'queue-follow-user');
            return activeWorkspace;
        }

        if (state.lastOverflowWorkspace && state.lastOverflowWorkspace !== workspace) {
            return this._cascadeToOverflow(window, workspace, state, overflowedWorkspaces);
        }
        return workspace;
    }

    _cascadeToOverflow(window, workspace, state, overflowedWorkspaces) {
        // Stop cascading once the overflow destination itself failed, or it loops.
        if (overflowedWorkspaces.has(state.lastOverflowWorkspace.index())) {
            Logger.log(`Evaluation queue: overflow destination WS-${state.lastOverflowWorkspace.index()} already failed - stopping cascade, window ${window.get_id()} stays on WS-${workspace.index()}`);
            state.lastOverflowWorkspace = null;
            return workspace;
        }

        const dest = state.lastOverflowWorkspace;
        Logger.log(`Evaluation queue: cascading window ${window.get_id()} to overflow destination WS-${dest.index()}`);
        if (window.get_workspace() !== dest) {
            WindowState.set(window, 'movedByOverflow', true);
            moveWindowToWorkspace(window, dest, 'queue-overflow');
        }
        return dest;
    }

    async _evaluateQueuedWindowFit(window, workspace, monitor, arrivedFromDnD, state, overflowedWorkspaces) {
        try {
            const resultWorkspace = await this._ensureWindowFits(window, workspace, monitor, arrivedFromDnD);
            if (resultWorkspace && resultWorkspace.index() !== workspace.index()) {
                overflowedWorkspaces.add(workspace.index());
                state.lastOverflowWorkspace = resultWorkspace;
            }

            const managedWindows = this.windowingManager.getMonitorWorkspaceWindows(workspace, monitor)
                .filter(w => !this.windowingManager.isExcluded(w) && !WindowState.get(w, 'pendingInQueue'));

            if (managedWindows.length === 0) {
                this._renavigateIfTrulyEmpty(window, workspace, monitor, state);
            }
        } catch (e) {
            Logger.error(`Error in evaluation queue for window ${window.get_id()}: ${e}`);
        }
    }

    _renavigateIfTrulyEmpty(window, workspace, monitor, state) {
        // Don't renavigate a workspace that's empty only because overflow is mid-transition.
        const isEjectedByOverflow = state.lastOverflowWorkspace && state.lastOverflowWorkspace.index() !== workspace.index();
        if (!isEjectedByOverflow) {
            Logger.log(`Queue: Window ${window.get_id()} moved and left WS-${workspace.index()} empty - renavigating`);
            this.windowingManager.renavigate(workspace, true, this._ext._lastVisitedWorkspace, monitor);
        } else {
            Logger.log(`Queue: WS-${workspace.index()} empty due to overflow - skipping renavigate to stay on WS-${state.lastOverflowWorkspace.index()}`);
        }
    }

    // Small delay to let animations/mutter settle before evaluating the next window.
    _queueSettleDelay() {
        return new Promise(resolve => {
            if (this._timeoutRegistry) {
                this._timeoutRegistry.add(constants.QUEUE_PROCESS_DELAY_MS || 50, resolve, '_processEvaluationQueue');
            } else {
                resolve();
            }
        });
    }

    async _ensureWindowFits(window, workspace, monitor, arrivedFromDnD) {
        if (this._ensureFitsBlocked(window, workspace)) return workspace;

        // Runs before constrained fast path: tiling refuses sacred workspaces and would
        // strand a constrained arrival floating there.
        const sacred = await this._ensureFitsSacred(window, workspace, monitor);
        if (sacred.handled) return sacred.result;

        // A client can drop the maximize it mapped with before this window's signals are connected,
        // so the notify handler never clears the mark; left set, it skips the preferred size below
        // and turns every later maximize or fullscreen into a birth instead of an isolation.
        if (WindowState.get(window, 'openedMaximized')) {
            Logger.log(`Window ${window.get_id()} was born maximized but arrives as a normal window; dropping the birth mark`);
            WindowState.remove(window, 'openedMaximized');
            WindowState.remove(window, 'unmaximizing');
            WindowState.remove(window, 'isEnteringSacred');
        }

        // Already constrained, so sibling frames may not have settled yet; tile directly to avoid false overflow.
        if (WindowState.get(window, 'isConstrainedByMosaic')) {
            Logger.log(`ensureWindowFits: Window ${window.get_id()} already constrained by mosaic - tiling directly`);
            this.tilingManager.tileWorkspaceWindows(workspace, null, monitor, false);
            return workspace;
        }

        // Save preferred size after sacred checks, to avoid capturing monitor-sized dimensions
        this.tilingManager.savePreferredSize(window);

        // A maximized arrival was never shrunk, so its preferred size is the pre-maximize one.
        if (arrivedFromDnD && !this.windowingManager.isMaximizedOrFullscreen(window)) {
            this._handleDnDArrival(window, workspace, monitor);
        }

        // Use TARGET size for restoration flows to avoid transient overflow ejection.
        const targetSize = WindowState.get(window, 'targetRestoredSize');
        return await this.tilingManager.measureEvent('open', () => {
            const fits = !this.tilingManager.retileWithAllocation(workspace, monitor, window, { dryRun: true, overrideSize: targetSize }).overflow;
            if (!fits) {
                Logger.log('Window does not fit even with every sibling at its floor; becomes transient');
                this._ext.transientManager.add(window, { foreground: true, arriving: true });
                return workspace;
            }
            this.tilingManager.retileWithAllocation(workspace, monitor);
            return workspace;
        });
    }

    _ensureFitsBlocked(window, workspace) {
        if (this._ext && !this._ext.isMosaicEnabledForWorkspace(workspace)) {
            Logger.log('ensureWindowFits: Skipping - mosaic disabled for workspace');
            return true;
        }
        if (WindowState.get(window, 'restoringFromMiniature')) {
            Logger.log(`ensureWindowFits: Skipping - restoring from miniature for ${window.get_id()}`);
            return true;
        }
        return false;
    }

    // A sacred (maximized/fullscreen) arrival gets its own workspace; a normal one landing where a
    // sacred window already lives stays there as a transient. {handled:true, result} when handled.
    async _ensureFitsSacred(window, workspace, monitor) {
        const isIncomingSacred = this.windowingManager.isMaximizedOrFullscreen(window);
        const hasExistingSacred = this.windowingManager.hasSacredWindow(workspace, monitor, window.get_id());
        const workspaceWindows = this.windowingManager.getMosaicOccupants(workspace, monitor)
            .filter(w => !WindowState.get(w, 'pendingInQueue'));
        const otherWindows = workspaceWindows.filter(w => w.get_id() !== window.get_id());

        if (this._settleBornSacredInPlace(window, workspace, monitor,
            isIncomingSacred, hasExistingSacred, otherWindows)) {
            return { handled: true, result: workspace };
        }

        // A maximized window already fills the mosaic, so a normal arrival is one that doesn't fit.
        if (hasExistingSacred && !isIncomingSacred) {
            Logger.log(`Window ${window.get_id()} opens over a sacred window; becomes transient`);
            this.revealPendingEntrance(window);
            this._ext.transientManager.add(window, { foreground: true, arriving: true });
            return { handled: true, result: workspace };
        }

        if (hasExistingSacred || (isIncomingSacred && otherWindows.length > 0)) {
            Logger.log(`Sacred Isolation triggered (IncomingSacred: ${isIncomingSacred}, HasExistingSacred: ${hasExistingSacred}) - isolating`);
            this.revealPendingEntrance(window);
            return { handled: true, result: await this.windowingManager.moveOversizedWindow(window) };
        }
        return { handled: false };
    }

    // A client that restores its own maximized state at launch (its saved
    // state, not a user asking for sacred) should not get exiled when its
    // real size fits alongside the others; unmaximize in place so the
    // normal entrance plays.
    _settleBornSacredInPlace(window, workspace, monitor, isIncomingSacred, hasExistingSacred, otherWindows) {
        if (!isIncomingSacred || otherWindows.length === 0 || hasExistingSacred) return false;

        const preferredSize = this.tilingManager.getPreferredSize(window);
        const openingSize = WindowState.get(window, 'openingSize');
        // The evaluation can run before onWindowCreated captures the opening
        // size; a maximized frame with no recorded size is the born signal.
        const sizeless = !preferredSize && !openingSize;

        // Until the client acks the unmaximize, a size-less window gets held at
        // its maximized frame by the next retile, which then overflows. A fullscreen
        // one gets isolated instead, and its undo record needs a size to return at.
        if (sizeless)
            this._captureOpeningSize(window, workspace, monitor, true);

        // True fullscreen (games, video) keeps the sacred promise; a maximized
        // frame from restored client state does not.
        if (window.is_fullscreen()) return false;
        if (!WindowState.get(window, 'openedMaximized') && !sizeless) return false;

        if (!this._bornSacredFits(window, workspace, monitor, preferredSize, WindowState.get(window, 'openingSize'))) return false;

        Logger.log(`Born-maximized arrival ${window.get_id()} fits at its restored size; unmaximizing in place instead of isolating`);
        // Marking it born-maximized routes the resulting state flip through the
        // settle path that captures the real size and tiles; the normal entrance
        // claim rides along untouched. The client picks its restored size, and a
        // pass that tiles it before then commands the estimate, whose late ack
        // overrides whatever the settle lays out.
        WindowState.set(window, 'openedMaximized', true);
        WindowState.set(window, 'awaitingRestoredSize', true);
        window.unmaximize();
        return true;
    }

    // Unmaximizing pins the window to its restored size, so it has to really
    // fit; arrivals with no recorded size only have the estimate to check.
    _bornSacredFits(window, workspace, monitor, preferredSize, openingSize) {
        const wa = workspace.get_work_area_for_monitor(monitor);
        const preMaxSize = preferredSize || openingSize
            || { width: Math.round(wa.width * constants.BORN_SACRED_SIZE_RATIO), height: Math.round(wa.height * constants.BORN_SACRED_SIZE_RATIO) };
        return !this.tilingManager.retileWithAllocation(
            workspace, monitor, window, { dryRun: true, overrideSize: preMaxSize }).overflow;
    }

    _handleDnDArrival(window, workspace, monitor) {
        const monitorWindows = this.windowingManager.getMonitorWorkspaceWindows(workspace, monitor)
            .filter(w => !this.edgeTilingManager.isEdgeTiled(w) && !this.windowingManager.isExcluded(w));
        const preferredSize = this.tilingManager.getPreferredSize(window);

        if (preferredSize && monitorWindows.length === 1) {
            this._dndRestoreSolo(monitorWindows[0], workspace, monitor, preferredSize);
        } else {
            this._dndRestoreExpansion(monitorWindows, workspace, monitor);
        }
    }

    _dndRestoreSolo(win, workspace, monitor, preferredSize) {
        const wa = workspace.get_work_area_for_monitor(monitor);
        const currentRect = win.get_frame_rect();
        const targetW = Math.min(preferredSize.width, wa.width - constants.WINDOW_SPACING * 2);
        const targetH = Math.min(preferredSize.height, wa.height - constants.WINDOW_SPACING * 2);
        Logger.log(`DnD Solo: Fully restoring window to ${targetW}x${targetH}`);
        MosaicConstraints.commitRegion(win, { x: currentRect.x, y: currentRect.y, width: targetW, height: targetH }, true);
    }

    _dndRestoreExpansion(_monitorWindows, workspace, monitor) {
        this.tilingManager.retileWithAllocation(workspace, monitor);
    }

    // A window opening alone should keep Mutter's native animation instead of
    // getting hidden and swapped for our fade-only entrance, since there's nothing
    // to slide in against. onWindowCreated and onWindowAdded both call this and need
    // to agree, so the result is cached instead of each side recomputing on its own
    // (workspace/monitor can resolve differently by the time the second one runs,
    // and disagreeing would leave the actor hidden with no entrance ever claimed).
    // Defaults to true when workspace/monitor aren't ready yet, since losing a real
    // slide-in is more noticeable than an unnecessary one.
    //
    // TODO: only checks whether any sibling exists, not whether the window ends up
    // boxed in by siblings on every side, which also has no real direction to slide
    // from and should get the native animation too. Telling that apart needs the
    // final tiled layout, which isn't computed yet at this point (skipNextEffect
    // has to be called here, before the layout exists). Options: run an early
    // dry-run tiling pass with the new window included (geometry isn't always
    // settled yet here, so the prediction could be wrong), or a cheaper heuristic
    // from the current siblings alone (e.g. a fully packed grid with no free edge),
    // which would only catch that one shape of enclosure, not every possible one.
    _hasSiblings(window) {
        const cached = WindowState.get(window, 'hasEntranceSiblings');
        if (cached !== undefined) return cached;

        const workspace = window.get_workspace();
        const monitor = window.get_monitor();
        if (!workspace || monitor === null || monitor < 0) return true;

        const result = this.windowingManager.getMonitorWorkspaceWindows(workspace, monitor)
            .some(w => w.get_id() !== window.get_id());
        WindowState.set(window, 'hasEntranceSiblings', result);
        return result;
    }

    // Shift is read when the Shell launches the app, not when the window appears, so an
    // in-app shortcut like Ctrl+Shift+N doesn't count. Wayland windows carry no startup id
    // at creation, so the launch is matched by app instead.
    _onStartupSequenceChanged(sequence) {
        const id = sequence.get_id();
        if (!this._windowTracker.get_startup_sequences().some(s => s.get_id() === id)) {
            this._shiftLaunches.delete(id);
            return;
        }

        const appFile = sequence.get_application_id();
        if (!appFile || sequence.get_completed() || this._shiftLaunches.has(id)) return;

        const [, , mods] = global.get_pointer();
        const launchMods = mods & (Clutter.ModifierType.SHIFT_MASK | Clutter.ModifierType.CONTROL_MASK |
            Clutter.ModifierType.MOD1_MASK | Clutter.ModifierType.MOD4_MASK | Clutter.ModifierType.SUPER_MASK);
        if (launchMods === Clutter.ModifierType.SHIFT_MASK) {
            this._shiftLaunches.set(id, appFile);
            Logger.log(`Shift launch of ${appFile}, next window goes always-on-top`);
        }
    }

    // Completion isn't checked here since some clients complete their sequence before
    // their first window exists; Mutter drops it 15s after launch either way.
    _takeShiftLaunch(window) {
        if (this._shiftLaunches.size === 0) return false;

        const appFile = this._windowTracker.get_window_app(window)?.get_app_info()?.get_filename();
        for (const [id, file] of this._shiftLaunches) {
            if (file === appFile) {
                this._shiftLaunches.delete(id);
                return true;
            }
        }
        return false;
    }

    onWindowCreated(window) {
        this.windowingManager.invalidateWindowsCache();
        // Only a brand-new window gets a focus verdict; one moved between workspaces also
        // arrives, but Mutter has nothing to decide about it.
        this._watchFocusVerdict(window);

        // Before any tiling runs, so the window never enters the mosaic
        if (this._takeShiftLaunch(window)) {
            window.make_above();
            Logger.log(`Window ${window.get_id()} launched with Shift, set always-on-top`);
        }

        if (this.windowingManager.isMaximizedOrFullscreen(window)) {
            WindowState.set(window, 'openedMaximized', true);
            // Defense: clean up flags that onSizeChange may have set before window-created fired
            WindowState.remove(window, 'maximizedUndoInfo');
            WindowState.remove(window, 'isEnteringSacred');
            Logger.log(`Window ${window.get_id()} opened maximized - marked for auto-tile check`);
        }

        // A readiness retry can fire after placement (for example when the user
        // maximizes the window), and creation logic would then run against a window
        // that is no longer being created. One resolution per window.
        const processWindowCallback = () => {
            if (WindowState.get(window, 'creationResolved')) {
                Logger.log(`Window ${window.get_id()} creation already resolved; ignoring late readiness retry`);
                return GLib.SOURCE_REMOVE;
            }
            const result = this._processCreatedWindow(window);
            if (result === GLib.SOURCE_REMOVE) WindowState.set(window, 'creationResolved', true);
            return result;
        };

        const actor = window.get_compositor_private();
        if (actor) {
            const isRelated = this.windowingManager.isRelated(window);
            if (isRelated && !this.shouldSkipSlideIn(window)) {
                // Ask Mutter to skip its own open animation outright (the same public
                // API altTab.js uses to skip the unminimize effect) instead of fighting
                // it after the fact. Our own pipeline drives the entrance once it knows
                // the real tiled target and siblings, on its own timeline.
                Main.wm.skipNextEffect(actor);

                // onWindowAdded tries to hide the actor too, but it usually runs before
                // the actor even exists yet (get_compositor_private() is still null there
                // most of the time). This is the first point we're guaranteed to have it,
                // so the fade-in actually has something to fade from instead of starting
                // (and silently staying) at the default opacity of 255.
                actor.opacity = 0;

                // animateWindow may run (and defer, per Clutter skipping transitions on
                // unmapped actors) before the actor is actually mapped. Once it is, give
                // it the one nudge it needs to actually ease instead of sitting hidden.
                // One-shot: mapped flips on and off repeatedly later on (e.g. every time
                // the Overview opens/closes), and runDeferredEntrance only has anything
                // to do the first time anyway.
                if (actor.mapped) {
                    this._ext.animationsManager.runDeferredEntrance(window);
                } else {
                    const mappedSignalId = actor.connect('notify::mapped', () => {
                        if (!actor.mapped) return;
                        actor.disconnect(mappedSignalId);
                        this._ext.animationsManager?.runDeferredEntrance(window);
                    });
                }
            }

            let signalId = null;
            let timeoutId = null;
            let processed = false;

            const processOnce = () => {
                if (processed) return;
                processed = true;

                if (signalId) actor.disconnect(signalId);
                // Mapped after disable(); this handler no longer owns any window.
                if (this._ext.windowHandler !== this) return;
                if (timeoutId) this._timeoutRegistry.remove(timeoutId);

                // Placement can unmaximize in place; the notify handler has to see that flip.
                this.connectWindowSignals(window);

                if (processWindowCallback() === GLib.SOURCE_CONTINUE) {
                    // Gate closed (e.g. wm_class still unset); retry on state changes
                    this._awaitWindowReadiness(window, () => processWindowCallback() === GLib.SOURCE_REMOVE);
                }
            };

            // USE MAPPED SIGNAL: Triggers when the window is added to the scene but before paint.
            // This allows us to position it "before" it appears, effectively skipping the spawn animation.
            if (actor.mapped) {
                processOnce();
            } else {
                signalId = actor.connect('notify::mapped', () => {
                    if (actor.mapped) processOnce();
                });
            }

            timeoutId = this._timeoutRegistry.add(400, () => {
                // Pre-flight check: If the actor was disposed while waiting, abort safely.
                if (!isWindowAlive(window)) {
                    Logger.log('window map timeout - window already disposed, aborting process');
                    return GLib.SOURCE_REMOVE;
                }

                Logger.log('window map timeout - falling back to immediate processing');
                processOnce();
                return GLib.SOURCE_REMOVE;
            }, 'windowHandler_mapSafety');
        } else {
            // Fallback for non-actor windows (rare in Shell): same signal-driven gate
            this.connectWindowSignals(window);
            if (processWindowCallback() === GLib.SOURCE_CONTINUE)
                this._awaitWindowReadiness(window, () => processWindowCallback() === GLib.SOURCE_REMOVE);
        }
    }

    // Runs once the window is ready enough to place. SOURCE_CONTINUE re-arms the readiness
    // gate; SOURCE_REMOVE means placement is resolved (tiled, isolated, queued, or deferred).
    _isCreatedWindowReady(window, workspace, monitor) {
        return monitor !== null &&
            window.wm_class !== null &&
            isWindowAlive(window) &&
            workspace.list_windows().length !== 0 &&
            !window.is_hidden();
    }

    _processCreatedWindow(window) {
        const monitor = window.get_monitor();
        const workspace = window.get_workspace();

        if (!this._isCreatedWindowReady(window, workspace, monitor))
            return GLib.SOURCE_CONTINUE;

        if (this.windowingManager.isExcluded(window)) {
            Logger.log('Window excluded from tiling');
            WindowState.remove(window, 'arrivalPending');
            this.revealPendingEntrance(window);
            return GLib.SOURCE_REMOVE;
        }

        const openedMaximized = WindowState.get(window, 'openedMaximized') === true;
        const nowMaximized = this.windowingManager.isMaximizedOrFullscreen(window);

        if (openedMaximized && nowMaximized) {
            this._captureOpeningSize(window, workspace, monitor, true);
            return this._handleSacredCreated(window, workspace, monitor);
        }

        if (nowMaximized || openedMaximized) {
            // The window changed state while the creation gate was still closed, after
            // the arrival pass had already placed it. Its size targets belong to that
            // pass; capturing the frame it happens to have now would overwrite them.
            Logger.log(`Window ${window.get_id()} changed state while creation gate was closed; queueing for evaluation`);
            this.enqueueWindowForEvaluation(window, workspace, monitor);
            return GLib.SOURCE_REMOVE;
        }

        this._captureOpeningSize(window, workspace, monitor, false);

        const edgeResult = this._tryTileNewWithEdge(window, workspace, monitor);
        if (edgeResult !== null) return edgeResult;

        // The model carries the geometry now, so the pass is worth running even though
        // Mutter will drop the frame moves; the overview renders from the model and the
        // flag still gets the real windows placed once it hides.
        if (Main.overview.visible)
            Logger.log(`Window ${window.get_id()} created while overview visible; tiling into the model`);

        this.enqueueWindowForEvaluation(window, workspace, monitor);
        return GLib.SOURCE_REMOVE;
    }

    // Use saved_rect for natural size (get_frame_rect matches monitor if Maximized).
    _captureOpeningSize(window, workspace, monitor, maximized) {
        if (!maximized) {
            // ONLY save preferred size if the window is NOT maximized/fullscreen upon creation.
            // This prevents capturing "almost-maximized" frames during the opening animation.
            this.tilingManager.savePreferredSize(window);
            return;
        }

        try {
            const saved = window.saved_rect || (window.get_saved_rect ? window.get_saved_rect() : null);
            if (saved && saved.width > 0 && saved.height > 0) {
                WindowState.set(window, 'openingSize', { width: saved.width, height: saved.height });
                Logger.log(`onWindowCreated: Captured openingSize fallback from saved_rect: ${saved.width}x${saved.height}`);
            } else {
                // Fallback for natively fullscreen apps with no saved_rect:
                // Use 80% of work area as a reasonable default window size
                const workArea = workspace.get_work_area_for_monitor(monitor);
                if (workArea) {
                    const fallbackWidth = Math.floor(workArea.width * 0.8);
                    const fallbackHeight = Math.floor(workArea.height * 0.8);
                    WindowState.set(window, 'openingSize', { width: fallbackWidth, height: fallbackHeight });
                    Logger.log(`onWindowCreated: No saved_rect for fullscreen window - using 80% fallback: ${fallbackWidth}x${fallbackHeight}`);
                }
            }
        } catch (e) {
            Logger.warn(`onWindowCreated: Failed to capture saved_rect: ${e.message}`);
        }
    }

    _handleSacredCreated(window, workspace, monitor) {
        if (this._ext && !this._ext.isMosaicEnabledForWorkspace(workspace)) {
            Logger.log('Sacred window in disabled mosaic workspace - skipping isolation');
            return GLib.SOURCE_REMOVE;
        }

        this.windowingManager.invalidateWindowsCache();
        const workspaceWindows = this.windowingManager.getMosaicOccupants(workspace, monitor);
        const otherWindows = workspaceWindows.filter(w => w.get_id() !== window.get_id());

        if (otherWindows.length > 0) {
            // Isolating straight from here would race the queue's own sacred
            // check and isolate twice, each pass creating its own workspace.
            Logger.log('Opened sacred (Max/Full) in occupied workspace; queueing for isolation (SACRED)');
            this.enqueueWindowForEvaluation(window, workspace, monitor);
            return GLib.SOURCE_REMOVE;
        }
        Logger.log('Sacred window in empty workspace - keeping here');
        WindowState.remove(window, 'arrivalPending');
        this.tilingManager.tileWorkspaceWindows(workspace, window, monitor, false);
        return GLib.SOURCE_REMOVE;
    }

    // Pairs a brand-new window with a lone edge-tiled sibling. Returns a GLib source
    // verdict when it took over placement, or null to fall through to the normal flow.
    _tryTileNewWithEdge(window, workspace, monitor) {
        const workspaceWindows = this.windowingManager.getMonitorWorkspaceWindows(workspace, monitor);
        const edgeTiledWindows = workspaceWindows.filter(w => {
            const tileState = this.edgeTilingManager.getWindowState(w);
            return tileState && tileState.zone !== TileZone.NONE && w.get_id() !== window.get_id();
        });

        if (!(edgeTiledWindows.length === 1 && workspaceWindows.length === 2)) return null;

        Logger.log('New window: Attempting to tile with edge-tiled window');
        const tileSuccess = this.windowingManager.tryTileWithSnappedWindow(window, edgeTiledWindows[0], null);
        if (tileSuccess) {
            Logger.log('New window: Successfully tiled with edge-tiled window');
            WindowState.remove(window, 'arrivalPending');
            this.connectWindowSignals(window);
            return GLib.SOURCE_REMOVE;
        }
        Logger.log('New window: Tiling failed, continuing with normal flow');
        return null;
    }

    onWindowAdded(_workspace, window) {
        this.windowingManager.invalidateWindowsCache();
        if (!this._ext.windowingManager.isRelated(window)) {
            return;
        }

        // Going on-all-workspaces (sticky, or landing on a secondary monitor under
        // workspaces-only-on-primary) re-adds the window to every workspace at once.
        // It isn't arriving anywhere; the monitor signals own its placement, and
        // running the arrival pipeline here overflows it to another workspace.
        if (window.is_on_all_workspaces()) {
            return;
        }

        this._ext.tilingManager.savePreferredSize(window);

        // addedTime feeds the resize settle check and the surviving-overflow newest-window pick;
        // arrivalPending shields the window until its arrival evaluation resolves placement.
        WindowState.set(window, 'addedTime', monotonicNow());
        WindowState.set(window, 'arrivalPending', true);

        // Flag the first-ever tiling pass for this window so it slides in instead
        // of using the "no jump" continuity math meant for windows that already
        // have a real visual position. onWindowCreated separately asks Mutter to
        // skip its own open animation (skipNextEffect) and nudges animateWindow's
        // deferred entrance once the actor is actually mapped.
        if (!this.shouldSkipSlideIn(window)) {
            WindowState.set(window, 'pendingFirstPlacement', true);
            const actor = window.get_compositor_private();
            // onWindowCreated races independently and may have already started (or
            // queued) the real entrance ease by the time this runs. Resetting opacity
            // here would stomp that mid-flight (a direct property write the ease's own
            // next frame then overwrites again), which is exactly what shows up as a blink.
            if (actor && !this._ext.animationsManager.hasActiveOrPendingEntrance(window))
                actor.opacity = 0;

            // Failsafe: if animateWindow never claims this window (e.g. excluded
            // right after creation), don't leave it invisible or the flag stuck.
            // pendingFirstPlacement stays true for the entire span of a genuinely
            // running ease (cleared only by its own onStopped), and a slowed-down
            // slow_down_factor easily outlasts this fixed timeout, so re-arm instead
            // of yanking opacity to its final value out from under an ease that's
            // still legitimately mid-flight.
            const scheduleFirstPlacementFailsafe = () => {
                this._timeoutRegistry.add(constants.SLIDE_IN_FAILSAFE_MS, () => {
                    if (!WindowState.get(window, 'pendingFirstPlacement')) return GLib.SOURCE_REMOVE;
                    // An open overview means the claim is parked in the model, not stranded;
                    // the hidden flush settles it at the slot. Only rescue it once the overview
                    // is gone and nothing is animating it.
                    if (Main.overview.visible) {
                        scheduleFirstPlacementFailsafe();
                        return GLib.SOURCE_REMOVE;
                    }
                    if (this._ext.animationsManager.hasActiveOrPendingEntrance(window)) {
                        scheduleFirstPlacementFailsafe();
                        return GLib.SOURCE_REMOVE;
                    }
                    WindowState.remove(window, 'pendingFirstPlacement');
                    WindowState.remove(window, 'entranceIntroduced');
                    const a = isWindowAlive(window) ? window.get_compositor_private() : null;
                    if (a && !a.is_destroyed()) a.opacity = 255;
                    return GLib.SOURCE_REMOVE;
                }, 'windowHandler_firstPlacementFailsafe');
            };
            scheduleFirstPlacementFailsafe();
        }

        const proceedWhenValid = () => {
            const WORKSPACE = window.get_workspace();
            if (!WORKSPACE) return false;

            const WINDOW = window;
            const MONITOR = WINDOW.get_monitor();

            if (!this._ext.tilingManager.checkValidity(MONITOR, WORKSPACE, WINDOW, false))
                return false;

            const frame = WINDOW.get_frame_rect();
            if (frame.width <= 0 || frame.height <= 0)
                return false;

            const isInternalMove = this._handleCrossWorkspaceDnD(WINDOW, WORKSPACE);

            // Mark window as waiting for geometry; prevents premature overflow
            WindowState.set(WINDOW, 'waitingForGeometry', true);

            // Repoll while waitForGeometry returns SOURCE_CONTINUE, bounded
            // so a window that never reports geometry can't poll forever.
            let geometryAttempts = 0;
            this._timeoutRegistry.add(constants.GEOMETRY_CHECK_DELAY_MS, () => {
                if (++geometryAttempts > constants.GEOMETRY_WAIT_MAX_ATTEMPTS || !isWindowAlive(WINDOW)) {
                    // Giving up here used to strand arrivalPending, and everything that
                    // reads it as "placement unresolved" would shield the window forever.
                    WindowState.remove(WINDOW, 'arrivalPending');
                    return GLib.SOURCE_REMOVE;
                }
                return this.waitForGeometry(WINDOW, WORKSPACE, MONITOR, isInternalMove);
            }, 'windowHandler_geometryCheck');

            return true;
        };

        // First attempt runs on idle, keeping it out of the window-added emission
        this._timeoutRegistry.addIdle(() => {
            if (isWindowAlive(window) && !proceedWhenValid())
                this._awaitWindowReadiness(window, proceedWhenValid);
            return GLib.SOURCE_REMOVE;
        });
    }

    // Detect a DnD across workspaces: window was just removed from a different
    // workspace within SAFETY_TIMEOUT_BUFFER_MS, so this add is the drop side.
    // Extension-initiated moves carry a mark and never reach the heuristic.
    _handleCrossWorkspaceDnD(WINDOW, WORKSPACE) {
        const move = consumeExpectedMove(WINDOW, WORKSPACE);
        if (move) {
            Logger.log(`Cross-workspace arrival of ${WINDOW.get_id()} is an internal move (${move.reason})`);
            WindowState.remove(WINDOW, 'previousWorkspace');
            WindowState.remove(WINDOW, 'removedTimestamp');
            return true;
        }

        const previousWorkspaceIndex = WindowState.get(WINDOW, 'previousWorkspace');
        const removedTimestamp = WindowState.get(WINDOW, 'removedTimestamp');
        const timeSinceRemoved = removedTimestamp ? monotonicNow() - removedTimestamp : Infinity;

        const isCrossWorkspaceDrop = previousWorkspaceIndex !== undefined
            && previousWorkspaceIndex !== WORKSPACE.index()
            && timeSinceRemoved < constants.SAFETY_TIMEOUT_BUFFER_MS;
        if (!isCrossWorkspaceDrop || WindowState.get(WINDOW, 'movedByOverflow')) return false;

        // Mark as DnD arrival; triggers expansion after tiling
        WindowState.set(WINDOW, 'arrivedFromDnD', true);

        WindowState.remove(WINDOW, 'previousWorkspace');
        WindowState.remove(WINDOW, 'removedTimestamp');
        return false;
    }

    // The switch animation has to finish before tiling lands on the destination,
    // whether the move came from a user drop or from this extension.
    _isCrossWorkspaceArrival(WINDOW, WORKSPACE, isInternalMove) {
        if (isInternalMove || WindowState.get(WINDOW, 'arrivedFromDnD') || WindowState.get(WINDOW, 'movedByOverflow'))
            return true;
        const previousWorkspaceIndex = WindowState.get(WINDOW, 'previousWorkspace');
        return previousWorkspaceIndex !== undefined && previousWorkspaceIndex !== WORKSPACE.index();
    }

    onWindowRemoved(workspace, window) {
        this.windowingManager.invalidateWindowsCache();
        if (!this._ext.windowingManager.isRelated(window) && this._wasExcluded(window)) {
            return;
        }

        // On destroy, both the 'unmanaged' handler and the workspace
        // 'window-removed' signal land here, so dedupe to keep the retile/restore
        // pipeline (and miniature auto-restore) from running twice.
        const now = monotonicNow();
        const lastHandled = WindowState.get(window, 'removalHandledAt');
        if (lastHandled && now - lastHandled < constants.SAFETY_TIMEOUT_BUFFER_MS) {
            Logger.log(`onWindowRemoved: duplicate removal event for ${window.get_id()} - skipping`);
            return;
        }
        WindowState.set(window, 'removalHandledAt', now);

        WindowState.set(window, 'previousWorkspace', workspace.index());
        WindowState.set(window, 'removedTimestamp', now);

        const wasMovedByOverflow = WindowState.get(window, 'movedByOverflow');

        // Capture monitor at event time (window may move monitors during DnD)
        const removedMonitor = window.get_monitor();

        const actor = window.get_compositor_private();
        if (!actor || actor.is_destroyed()) {
            this._ext.tilingManager.clearPreferredSize(window);
        } else {
            Logger.log('_windowRemoved: Window still exists (DnD move); keeping preferred size');
            // A tile moved to another workspace leaves its side here. A maximized one keeps its
            // tile for the way back.
            if (this.edgeTilingManager.isEdgeTiled(window) && !this.windowingManager.isMaximizedOrFullscreen(window))
                this.edgeTilingManager.removeTile(window, null, null, workspace);
        }

        this._timeoutRegistry.add(constants.WINDOW_VALIDITY_CHECK_INTERVAL_MS, () => {
            const WORKSPACE = this._resolveRetileWorkspace(workspace);

            // A window leaving for another monitor already reports the destination here,
            // which counts the siblings it left behind as zero and reads as an empty
            // workspace. onWindowLeftMonitor fires right after us with the real source.
            const leftMonitorAt = WindowState.get(window, 'leftMonitorAt');
            const cameFromMonitorMove = leftMonitorAt &&
                monotonicNow() - leftMonitorAt < constants.SAFETY_TIMEOUT_BUFFER_MS;
            const MONITOR = cameFromMonitorMove
                ? WindowState.get(window, 'leftMonitor')
                : removedMonitor;

            if (!isWorkspaceAlive(WORKSPACE)) {
                return GLib.SOURCE_REMOVE;
            }

            const removedId = window.get_id();
            const remainingWindows = this._ext.windowingManager.getMonitorWorkspaceWindows(WORKSPACE, MONITOR)
                .filter(w => w.get_id() !== removedId &&
                             !this._ext.edgeTilingManager.isEdgeTiled(w) &&
                             !this._ext.windowingManager.isExcluded(w));

            Logger.log(`_windowRemoved: ${remainingWindows.length} remaining windows, wasOverflowMove=${wasMovedByOverflow}`);

            if (remainingWindows.length > 0) {
                this._retileAfterWindowGone(window, WORKSPACE, MONITOR);
            } else {
                const allRelatedWindows = this._ext.windowingManager.getMonitorWorkspaceWindows(WORKSPACE, MONITOR)
                    .filter(w => w.get_id() !== removedId);
                if (allRelatedWindows.length === 0) {
                    if (!isWorkspaceAlive(WORKSPACE)) {
                        Logger.log('_windowRemoved: Workspace already destroyed, skipping navigation');
                        return GLib.SOURCE_REMOVE;
                    }
                    if (wasMovedByOverflow || this._ext._overflowInProgress) {
                        Logger.log('_windowRemoved: Workspace empty but an overflow is moving windows; skipping navigation');
                    } else {
                        Logger.log('_windowRemoved: Workspace truly empty, navigating away');
                        this._ext.windowingManager.renavigate(WORKSPACE, global.workspace_manager.get_active_workspace() === WORKSPACE, this._ext._lastVisitedWorkspace, MONITOR);
                    }

                    WindowState.remove(window, 'sacredRestore');
                }
            }

            return GLib.SOURCE_REMOVE;
        });
    }

    waitForGeometry(WINDOW, WORKSPACE, MONITOR, isInternalMove = false) {
        const rect = WINDOW.get_frame_rect();

        if (rect.width > 0 && rect.height > 0) {
            WindowState.set(WINDOW, 'waitingForGeometry', false);
            WindowState.set(WINDOW, 'geometryReady', true);

            if (this._ext.windowingManager.isExcluded(WINDOW)) {
                Logger.log('waitForGeometry: Window is excluded - connecting signals but skipping tiling');
                WindowState.remove(WINDOW, 'arrivalPending');
                this.connectWindowSignals(WINDOW);
                this.revealPendingEntrance(WINDOW);
                return GLib.SOURCE_REMOVE;
            }

            const wa = WORKSPACE.get_work_area_for_monitor(MONITOR);
            Logger.log(`Window ${WINDOW.get_id()} ready: size=${rect.width}x${rect.height}, workArea=${wa.width}x${wa.height}`);

            if (WindowState.get(WINDOW, 'movedByOverflow')) {
                Logger.log('Skipping early tile in waitForGeometry - window was moved by overflow (Flags cleared to prevent leakage)');
                WindowState.remove(WINDOW, 'movedByOverflow');
                WindowState.remove(WINDOW, 'arrivalPending');
                this._replayStrandedEntrance(WINDOW);
                return GLib.SOURCE_REMOVE;
            }

            if (Main.overview.visible) {
                Logger.log('Window created while overview visible; tiling into the model');
                this._ext.tilingManager.savePreferredSize(WINDOW);
                this.connectWindowSignals(WINDOW);
                this.enqueueWindowForEvaluation(WINDOW, WORKSPACE, MONITOR);
                return GLib.SOURCE_REMOVE;
            }

            const performTiling = async () => {
                if (WindowState.get(WINDOW, 'movedByOverflow')) {
                    Logger.log('Skipping duplicate evaluation queueing - window was already evaluated and moved by overflow');
                    WindowState.remove(WINDOW, 'arrivalPending');
                    return;
                }
                this.enqueueWindowForEvaluation(WINDOW, WORKSPACE, MONITOR);
            };

            if (this._isCrossWorkspaceArrival(WINDOW, WORKSPACE, isInternalMove)) {
                Logger.log('Cross-workspace move: Waiting for workspace animation');
                afterWorkspaceSwitch(performTiling, this._ext._timeoutRegistry);
            } else {
                performTiling();
            }

            return GLib.SOURCE_REMOVE;
        }
        return GLib.SOURCE_CONTINUE;
    }

});
