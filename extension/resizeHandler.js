// Copyright 2025-2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// Window resize operations and maximize undo

import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import * as Logger from './logger.js';
import { beforeRedraw, monotonicNow } from './timing.js';
import * as WindowState from './windowState.js';
import { moveWindowToWorkspace } from './workspaceMove.js';
import * as constants from './constants.js';
import { TileZone } from './constants.js';
import { isResizeGrabOp } from './grabOps.js';
import { isWorkspaceAlive, isWindowAlive } from './liveness.js';
import { MosaicModel } from './mosaicModel.js';
import { MosaicConstraints } from './mosaicConstraint.js';
import { EvictionHint } from './evictionHint.js';

import GObject from 'gi://GObject';

export const ResizeHandler = GObject.registerClass({
    GTypeName: 'MosaicResizeHandler',
}, class ResizeHandler extends GObject.Object {
    _init(extension) {
        super._init();
        this._commitWatches = new Map();
        this._sizeLanded = new Map();
        this._ext = extension;

        this._sizeChanged = false;
        this._resizeOverflowWindow = null;
        this._resizeInOverflow = false;
        this._resizeGracePeriod = null;
        this._resizeDebounceTimeout = null;
        this._lastResizeWindow = null;
        this._lastResizeTime = 0;
        this._lastTileTime = 0;
        this._manualResizeWindowId = null;
        this._resizeStart = null;
        this._pendingResizeTick = null;
        this._resizeTickCancel = null;
        this._queueDeferredRetiles = [];
        this._evictionHint = new EvictionHint();
    }

    get windowingManager() { return this._ext.windowingManager; }
    get tilingManager() { return this._ext.tilingManager; }
    get edgeTilingManager() { return this._ext.edgeTilingManager; }
    get animationsManager() { return this._ext.animationsManager; }
    get dragHandler() { return this._ext.dragHandler; }
    get _timeoutRegistry() { return this._ext._timeoutRegistry; }
    get _currentGrabOp() { return this.dragHandler._currentGrabOp; }
    get _skipNextTiling() { return this.dragHandler._skipNextTiling; }
    set _skipNextTiling(val) { this.dragHandler._skipNextTiling = val; }

    _queueConstraintRebalance(window) {
        if (this._constraintRebalanceQueued) return;

        // Suppress rebalance during queue evaluation, since the queue handles its own overflow
        if (this._ext.windowHandler && this._ext.windowHandler.isEvaluatingQueue) return;

        this._constraintRebalanceCount = (this._constraintRebalanceCount || 0) + 1;
        if (this._constraintRebalanceCount > 3) {
            Logger.log('[SMART RESIZE] Max rebalance attempts reached, skipping');
            return;
        }

        const workspace = window.get_workspace();
        const monitor = window.get_monitor();

        this._constraintRebalanceQueued = true;
        this._timeoutRegistry.addIdle(() => {
            this._constraintRebalanceQueued = false;
            if (isWorkspaceAlive(workspace)) {
                this.tilingManager.measureEvent('clamp', () =>
                    this.tilingManager.retileWithAllocation(workspace, monitor, null, { keepOversized: true }));
            }
            return GLib.SOURCE_REMOVE;
        }, 'resizeHandler_constraintRebalance');
    }

    // Once the client had its chance, a frame still above target is a genuine minimum.
    _commitClampedSize(window, pendingSmartSize, rect) {
        Logger.log(`[SMART RESIZE] Window ${window.get_id()} clamped: target=${pendingSmartSize.width}×${pendingSmartSize.height}, actual=${rect.width}×${rect.height}`);
        WindowState.set(window, 'targetSmartResizeSize', { width: rect.width, height: rect.height });
        // Only the axis that stayed above target really clamped; the other reached
        // target and shouldn't be pinned as a minimum.
        if (rect.width > pendingSmartSize.width + 2) WindowState.set(window, 'actualMinWidth', rect.width);
        if (rect.height > pendingSmartSize.height + 2) WindowState.set(window, 'actualMinHeight', rect.height);
        this.tilingManager.raisePreferredSizeToMinimum(window);
        this.disarmClampVerification(window);

        // A window we just placed can clamp a few px against its own minimum.
        // Rebalancing right away races the tiling pass that's still settling
        // it and can kick it right back out, so give it a moment first.
        const now = monotonicNow();
        if (!this._resizeGracePeriod || (now - this._resizeGracePeriod) >= constants.REVERSE_RESIZE_PROTECTION_MS) {
            this._queueConstraintRebalance(window);
        } else {
            Logger.log(`[SMART RESIZE] Window ${window.get_id()} clamp rebalance skipped; within grace period`);
        }
    }

    // A frame above target shortly after window creation might just be the client
    // still negotiating its own size, not a real minimum, so hold the commit.
    _shouldDeferClampCommit(window) {
        // The frame settles relative to when the target was applied, not when the window was born;
        // an old window handed a fresh target is still mid-shrink, not clamping.
        const setAt = WindowState.get(window, 'targetSmartResizeSetAt');
        if (setAt !== undefined && (monotonicNow() - setAt) < constants.RESIZE_CLAMP_SETTLE_WINDOW_MS)
            return true;
        const addedTime = WindowState.get(window, 'addedTime');
        if (addedTime === undefined) return false;
        return (monotonicNow() - addedTime) < constants.RESIZE_CLAMP_SETTLE_WINDOW_MS;
    }

    // A frame that hasn't moved at all is either a slow client (some take well over a second)
    // or one already at its minimum. A client that answered has committed since we asked, so
    // until it does there's nothing to learn, unless it never draws at all (hung). The real answer
    // is the configure ack, which Mutter keeps private. A client that keeps committing without
    // having read the request (a subsurface drawn from another thread) still falls back on the wait.
    _clientStillCatchingUp(window, rect) {
        const from = WindowState.get(window, 'targetSmartResizeFrom');
        const setAt = WindowState.get(window, 'targetSmartResizeSetAt');
        if (!from || setAt === undefined) return false;
        const unmoved = Math.abs(rect.width - from.width) <= 2 && Math.abs(rect.height - from.height) <= 2;
        if (!unmoved) return false;
        const committedAt = WindowState.get(window, 'lastCommitAt');
        const silent = committedAt === undefined || committedAt <= setAt;
        const limit = silent ? constants.RESIZE_CLAMP_SILENT_MAX_MS : constants.RESIZE_CLAMP_MAX_WAIT_MS;
        return monotonicNow() - setAt < limit;
    }

    _watchCommits(window) {
        if (this._commitWatches.has(window)) return;
        const actor = window.get_compositor_private();
        if (!actor) return;
        const id = actor.connect('damaged', () => WindowState.set(window, 'lastCommitAt', monotonicNow()));
        this._commitWatches.set(window, { actor, id });
    }

    _unwatchCommits(window) {
        const watch = this._commitWatches.get(window);
        if (!watch) return;
        this._commitWatches.delete(window);
        WindowState.remove(window, 'lastCommitAt');
        if (!watch.actor.is_destroyed()) watch.actor.disconnect(watch.id);
    }

    // Only the tiler sends geometry; a silent client gets its frame committed
    // as truth once the over-target signals go quiet.
    armClampVerification(window, pendingSmartSize) {
        this._cancelClampTimer(window);
        this._watchCommits(window);

        const verifyId = this._timeoutRegistry.add(constants.RESIZE_CLAMP_VERIFY_DELAY_MS, () => {
            WindowState.remove(window, 'clampVerifyId');
            // Whatever resolved or replaced this target meanwhile owns the state now.
            const current = isWindowAlive(window) ? WindowState.get(window, 'targetSmartResizeSize') : null;
            if (!current || current.width !== pendingSmartSize.width || current.height !== pendingSmartSize.height) {
                this.disarmClampVerification(window);
                return GLib.SOURCE_REMOVE;
            }

            const rect = window.get_frame_rect();
            // Mutter drops our resizes while the overview is up, so the client never saw this target.
            // The wait starts over once, from the first check after the overview is gone.
            if (this._ext.isOverviewVisible()) {
                WindowState.set(window, 'clampWaitHeld', true);
                this.armClampVerification(window, pendingSmartSize);
                return GLib.SOURCE_REMOVE;
            }
            if (WindowState.get(window, 'clampWaitHeld')) {
                WindowState.remove(window, 'clampWaitHeld');
                WindowState.set(window, 'targetSmartResizeFrom', { width: rect.width, height: rect.height });
                WindowState.set(window, 'targetSmartResizeSetAt', monotonicNow());
                this.armClampVerification(window, pendingSmartSize);
                return GLib.SOURCE_REMOVE;
            }
            if (this._clientStillCatchingUp(window, rect)) {
                this.armClampVerification(window, pendingSmartSize);
                return GLib.SOURCE_REMOVE;
            }
            if (rect.width > pendingSmartSize.width + 2 || rect.height > pendingSmartSize.height + 2) {
                Logger.log(`[SMART RESIZE] Window ${window.get_id()} never applied ${pendingSmartSize.width}×${pendingSmartSize.height}; committing frame ${rect.width}×${rect.height}`);
                this._commitClampedSize(window, pendingSmartSize, rect);
            } else {
                WindowState.set(window, 'targetSmartResizeSize', null);
                this.disarmClampVerification(window);
            }
            return GLib.SOURCE_REMOVE;
        }, 'resizeHandler_clampVerify');
        WindowState.set(window, 'clampVerifyId', verifyId);
    }

    disarmClampVerification(window) {
        WindowState.remove(window, 'clampWaitHeld');
        this._unwatchCommits(window);
        this._cancelClampTimer(window);
    }

    _cancelClampTimer(window) {
        const verifyId = WindowState.get(window, 'clampVerifyId');
        if (verifyId === undefined) return;
        this._timeoutRegistry.remove(verifyId);
        WindowState.remove(window, 'clampVerifyId');
    }

    onResizeBegin(window, grabpo) {
        this._resizeInOverflow = false;
        this._manualResizeWindowId = window.get_id();
        this.tilingManager.isResizing = true;
        this.animationsManager.setResizingWindow(window.get_id());

        this._resizeStart = {
            id: window.get_id(),
            touched: false,
            smartTarget: WindowState.get(window, 'targetSmartResizeSize'),
            restoredTarget: WindowState.get(window, 'targetRestoredSize'),
        };
        // Always clear pending resize targets so manual resize takes precedence
        WindowState.set(window, 'targetSmartResizeSize', null);
        WindowState.remove(window, 'targetRestoredSize');

        Logger.log(`Tracking resize for window ${window.get_id()}, grabpo=${grabpo}`);
    }

    onResizeEnd(window, grabpo, skipTiling) {
        // Keep resizingWindowId set during final retile to prevent animation jiggle
        Logger.log(`Resize ended for window ${window.get_id()}`);
        this._evictionHint.clear();
        if (this._endUntouchedResize(window)) return;

        this._manualResizeWindowId = null;
        // The final retile below supersedes any tick still queued; one firing after
        // an overflow move would tile a workspace the window already left.
        this._cancelResizeTick();

        // Clear before the final retile, same as disableDragMode ahead of a drop's retile: the
        // grab is over, so this pass is allowed to commit a real eviction.
        this.tilingManager.isResizing = false;

        const tileState = this.edgeTilingManager.getWindowState(window);
        const isEdgeTiled = tileState && tileState.zone !== TileZone.NONE;

        if (isEdgeTiled) {
            this._fixEdgeTiledSizesOnResizeEnd(window, tileState.zone, grabpo);
        }

        if (this._resizeDebounceTimeout) {
            this._timeoutRegistry.remove(this._resizeDebounceTimeout);
            this._resizeDebounceTimeout = null;
        }

        this._resizeGracePeriod = monotonicNow();

        if (this._resizeInOverflow || this._resizeOverflowWindow === window) {
            this._finishOverflowResize(window);
        } else if (!isEdgeTiled && !skipTiling) {
            this.tilingManager.savePreferredSize(window);
            this.tilingManager.invalidateLayoutCache();
            this.tilingManager.tileWorkspaceWindows(window.get_workspace(), null, window.get_monitor(), true);
        }

        // Clear resizing state AFTER final retile to prevent animation jiggle on drop
        this.animationsManager.setResizingWindow(null);
    }

    // The settle grace a resize end arms would swallow the next real resize for a second, and the
    // targets cleared on begin were never overridden by the user.
    _endUntouchedResize(window) {
        const start = this._resizeStart;
        this._resizeStart = null;
        if (start?.id !== window.get_id() || start.touched)
            return false;

        Logger.log(`Resize of ${window.get_id()} ended without a size change; nothing to do`);
        this._undoResizeBegin(window, start);
        return true;
    }

    // The release of a window outside the mosaic has nothing to retile, but what onResizeBegin
    // armed would otherwise outlive the grab and keep every later pass in grab mode.
    abandonResize(window) {
        const start = this._resizeStart;
        this._resizeStart = null;
        Logger.log(`Resize of ${window.get_id()} ended outside the mosaic`);
        this._undoResizeBegin(window, start?.id === window.get_id() ? start : null);
    }

    _undoResizeBegin(window, start) {
        this._evictionHint.clear();
        if (start?.smartTarget) WindowState.set(window, 'targetSmartResizeSize', start.smartTarget);
        if (start?.restoredTarget) WindowState.set(window, 'targetRestoredSize', start.restoredTarget);
        this._manualResizeWindowId = null;
        this._cancelResizeTick();
        this.tilingManager.isResizing = false;
        this.animationsManager.setResizingWindow(null);
    }

    _fixEdgeTiledSizesOnResizeEnd(window, zone, grabpo) {
        if (zone === TileZone.LEFT_FULL || zone === TileZone.RIGHT_FULL) {
            Logger.log(`Resize ended (grabpo=${grabpo}) for FULL edge-tiled window - fixing final sizes`);
            const adjacentWindow = this.edgeTilingManager._getAdjacentWindow(window, window.get_workspace(), window.get_monitor(), zone);
            if (adjacentWindow) {
                this.edgeTilingManager.fixTiledPairSizes(window, zone);
            } else {
                this.edgeTilingManager.fixMosaicAfterEdgeResize(window, zone);
            }
        } else if (this.edgeTilingManager.isQuarterZone(zone)) {
            Logger.log(`Resize ended (grabpo=${grabpo}) for QUARTER edge-tiled window - fixing final sizes`);
            this.edgeTilingManager.fixQuarterPairSizes(window, zone);
        }
    }

    _finishOverflowResize(window) {
        Logger.log('Resize ended with overflow; latest arrivals leave the mosaic');
        this._resizeInOverflow = false;
        this._resizeOverflowWindow = null;
        this.tilingManager.savePreferredSize(window);
        const workspace = window.get_workspace(), monitor = window.get_monitor();
        this.tilingManager.evictForResize(window, workspace, monitor);
        this.tilingManager.retileWithAllocation(workspace, monitor, window, { keepOversized: true });
    }

    onSizeChange = (_, win, mode) => {
        const window = win.meta_window;
        if (mode === Meta.SizeChange.MONITOR_MOVE)
            this._markMonitorMove(window);
        if (mode === Meta.SizeChange.FULLSCREEN || mode === Meta.SizeChange.MAXIMIZE)
            this._ext.animationsManager?.releaseSizeClaim(window);
        if (!this.windowingManager.isExcluded(window)) {
            if (mode === Meta.SizeChange.FULLSCREEN || mode === Meta.SizeChange.MAXIMIZE) {
                this.tryEnterSacred(window);
            } else if (mode === Meta.SizeChange.UNMAXIMIZE || mode === Meta.SizeChange.UNFULLSCREEN) {
                this.tryExitSacred(window);
            }
        }
    };

    // Some apps' fullscreen doesn't reliably trigger window_manager's size-change signal, so
    // this is also called from windowHandler's notify::fullscreen as a backup; the pending
    // flag below makes calling it twice for the same transition safe.
    // size-change fires BEFORE window-created for new windows, so a window with no
    // preferredSize/openingSize hasn't been through onWindowCreated yet; if it's already
    // maximized it was born that way and skips isolation. A missing size alone isn't
    // proof once creation resolved: a window that went fullscreen before its first map
    // can stay size-less, and flagging it then swallows every later maximize.
    _detectBornMaximized(window) {
        if (WindowState.get(window, 'creationResolved')) return false;
        if (!WindowState.get(window, 'preferredSize') &&
            !WindowState.get(window, 'openingSize') &&
            this.windowingManager.isMaximizedOrFullscreen(window)) {
            WindowState.set(window, 'openedMaximized', true);
            Logger.log(`tryEnterSacred: Detected born-maximized window ${window.get_id()} - skipping isolation`);
            return true;
        }
        return false;
    }

    tryEnterSacred(window) {
        if (this._detectBornMaximized(window)) return;

        // Born-maximized guard (from onWindowCreated, for subsequent maximize events)
        if (WindowState.get(window, 'openedMaximized')) {
            return;
        }
        if (WindowState.get(window, 'sacredEnterPending')) {
            return;
        }

        const workspace = window.get_workspace();
        const monitor = window.get_monitor();

        // LOCK: Set flag to block onSizeChanged from saving giant dimensions
        WindowState.set(window, 'isEnteringSacred', true);

        if (this._ext && !this._ext.isMosaicEnabledForWorkspace(workspace)) {
            Logger.log('User entering sacred state, but mosaic is disabled - skipping isolation');
            return;
        }
        if (!this.windowingManager.isMaximizedOrFullscreen(window) ||
            this.windowingManager.getMosaicOccupants(workspace, monitor).length <= 1) {
            return;
        }

        Logger.log('[SACRED-ENTER] User entering sacred state; isolating once the maximize lands');
        WindowState.set(window, 'sacredEnterPending', true);
        this._whenSizeLands(window, () => this._isolateSacred(window), constants.SACRED_ENTER_CONFIRM_MAX_MS);
    }

    // Runs once the window's next size-changed arrives, or after maxWait if it never does
    // (an unchanged size, or a client that skips the ack on a fast toggle).
    _whenSizeLands(window, callback, maxWait) {
        const queued = this._sizeLanded.get(window) ?? [];
        this._sizeLanded.set(window, [...queued, callback]);
        this._timeoutRegistry.add(maxWait, () => {
            const pending = this._sizeLanded.get(window);
            if (pending?.includes(callback)) {
                Logger.log(`[SACRED] Window ${window.get_id()} never confirmed its size change; going ahead`);
                const rest = pending.filter(cb => cb !== callback);
                if (rest.length) this._sizeLanded.set(window, rest);
                else this._sizeLanded.delete(window);
                callback();
            }
            return GLib.SOURCE_REMOVE;
        }, 'resizeHandler_sizeLandedSafety');
    }

    _runSizeLanded(window) {
        const queued = this._sizeLanded.get(window);
        if (!queued) return;
        this._sizeLanded.delete(window);
        for (const callback of queued) callback();
    }

    // Isolating on the maximize's own size-changed starts the workspace slide while the shell's
    // maximize effect is still playing, so both run together instead of one after the other.
    _isolateSacred(window) {
        WindowState.remove(window, 'sacredEnterPending');

        if (!isWindowAlive(window) || !this.windowingManager.isMaximizedOrFullscreen(window)) {
            Logger.log(`[SACRED-ENTER] Window ${window.get_id()} already left sacred state; skipping isolation`);
            return;
        }

        const currentWorkspace = window.get_workspace();
        const currentMonitor = window.get_monitor();
        if (!currentWorkspace || this.windowingManager.getMosaicOccupants(currentWorkspace, currentMonitor).length <= 1) {
            Logger.log(`[SACRED-ENTER] Window ${window.get_id()} workspace no longer occupied; skipping isolation`);
            return;
        }

        Logger.log(`[SACRED-ENTER] Window ${window.get_id()} maximize landed; moving to new workspace`);

        this.windowingManager.moveOversizedWindow(window).then((newWorkspace) => {
            if (newWorkspace) {
                // The companion only holds that half because this window was tiled beside it.
                this.edgeTilingManager.releaseAutoTileDependents(window);
                this.edgeTilingManager.expandQuarterPartner(window);
                this.tilingManager.tileWorkspaceWindows(currentWorkspace, null, currentMonitor, false);
            }
        }).catch(e => Logger.error(`Sacred isolation failed: ${e}`));
    }

    // Mirrors tryEnterSacred: also called from windowHandler's notify::fullscreen
    // as a backup, in case the size-change signal didn't fire for this exit either.
    // maximizedUndoInfo gets removed right after use, so calling this twice for the
    // same exit is safe; the second call just finds nothing left to undo.
    tryExitSacred(window) {
        // Born-maximized windows: don't set unmaximizing flag or try undo
        if (WindowState.get(window, 'openedMaximized')) {
            return;
        }
        WindowState.set(window, 'unmaximizing', true);
        const maxInfo = WindowState.get(window, 'maximizedUndoInfo');
        if (maxInfo) {
            Logger.log(`[SACRED-EXIT] Window ${window.get_id()} was unmaximized - attempting undo`);
            this.handleUnmaximizeUndo(window, maxInfo);
            WindowState.remove(window, 'maximizedUndoInfo');
        } else {
            // Window was never isolated (it was alone in its workspace), so there's
            // nothing to undo; just let the transition flags clear after it settles.
            // Windows that opened over it waited as transients, and no tile pass runs
            // here to offer them their way back in.
            const preferredSize = WindowState.get(window, 'preferredSize') || WindowState.get(window, 'openingSize');
            if (preferredSize) {
                WindowState.set(window, 'targetRestoredSize', preferredSize);
            }
            this._timeoutRegistry.add(constants.RESIZE_SETTLE_DELAY_MS, () => {
                WindowState.remove(window, 'unmaximizing');
                WindowState.remove(window, 'targetRestoredSize');
                const workspace = window.get_workspace();
                if (isWindowAlive(window) && workspace)
                    this._ext.transientManager?.scheduleRejoin(workspace, window.get_monitor());
                return GLib.SOURCE_REMOVE;
            }, 'resizeHandler_settleSoloUnmaximize');
        }
    }

    // Mutter moves the frame and syncs its geometry, size-changed included, before it updates
    // the window's monitor. Retiling in between counts the window on the monitor it is leaving
    // and commits it back over the move; left/entered-monitor retile both sides once it lands.
    _markMonitorMove(window) {
        WindowState.set(window, 'monitorMoveSource', window.get_monitor());
        this._timeoutRegistry.addIdle(() => {
            WindowState.remove(window, 'monitorMoveSource');
            return GLib.SOURCE_REMOVE;
        }, 'resizeHandler_monitorMoveSettled');
    }

    _isMidMonitorMove(window) {
        return WindowState.get(window, 'monitorMoveSource') === window.get_monitor();
    }

    // Ahead of every filter in onSizeChanged: ticks retile during the grab, so a grab released at
    // its starting size still needs the end retile to put everyone back in their slots.
    _noteGrabSizeChange(window) {
        if (this._resizeStart?.id === window.get_id()) this._resizeStart.touched = true;
    }

    onSizeChanged = (_, win) => {
        const window = win.meta_window;
        this._noteGrabSizeChange(window);
        // Ahead of every filter: a retile in flight or a queued evaluation must not hold the
        // sacred move back, and the rest of this handler still runs for the event as before.
        this._runSizeLanded(window);
        // The latch is only false when no retile of ours is in flight; excluded windows never tile.
        if (this._sizeChanged || this.windowingManager.isExcluded(window)) return;
        if (this._isMidMonitorMove(window)) {
            Logger.log(`onSizeChanged: ${window.get_id()} still reports monitor ${window.get_monitor()} mid move; leaving it to the monitor handlers`);
            return;
        }

        const rect = window.get_frame_rect();
        if (this._ignoreSizeChange(window, rect)) return;

        if (this._handleClampAfterResize(window, rect)) return;

        if (this._handleMaxUnmaxResize(window)) return;

        this._liftStaleMinConstraint(window, rect);

        const ctx = this._computeResizeContext(window, rect);
        this._updatePreferredSizeFromResize(window, rect, ctx);
        WindowState.remove(window, 'isEnteringSacred');

        if (this._shouldSkipRetileAfterResize(window, ctx)) return;

        this._retileAfterSizeChange(window);
    };

    _ignoreSizeChange(window, rect) {
        if (!this.windowingManager.isRelated(window)) return true;
        // Windows pending in the evaluation queue haven't been processed yet, so ignore size changes
        if (WindowState.get(window, 'pendingInQueue') || WindowState.get(window, 'awaitingRestoredSize')) return true;
        // A thumbnail's frame can still land a resize that was in flight when it shrank. Its new
        // proportions no longer match the slot the layout reserved, so the mosaic lays out again
        // or the desktop and the overview disagree on its size.
        if (WindowState.get(window, WindowState.IS_MINIATURE)) {
            const workspace = window.get_workspace();
            if (this._ext.miniatureManager?.refitToFrame(window) && workspace) {
                this._sizeChanged = true;
                try {
                    this.tilingManager.retileWithAllocation(workspace, window.get_monitor(), null, { keepOversized: true });
                } finally {
                    this._sizeChanged = false;
                }
            }
            return true;
        }
        if (rect.width <= constants.ANIMATION_DIFF_THRESHOLD || rect.height <= constants.ANIMATION_DIFF_THRESHOLD) return true;

        return false;
    }

    // Detect client-side clamping after smart resize. Returns true when the event is consumed
    // here; false lets it fall through (no pending target, or a sacred restore still waiting).
    _handleClampAfterResize(window, rect) {
        const pendingSmartSize = WindowState.get(window, 'targetSmartResizeSize');
        if (!pendingSmartSize) return false;

        // Actual size above target means the client enforced a larger minimum.
        if (rect.width > pendingSmartSize.width + 2 || rect.height > pendingSmartSize.height + 2) {
            if (this._shouldDeferClampCommit(window)) {
                // A young client often acks a beat late, so this frame is stale
                // rather than a real minimum; the verification settles it.
                Logger.log(`[SMART RESIZE] Window ${window.get_id()} above target while settling: target=${pendingSmartSize.width}×${pendingSmartSize.height}, actual=${rect.width}×${rect.height}; deferring to verification`);
                this.armClampVerification(window, pendingSmartSize);
                this._sizeChanged = false;
                return true;
            }

            this._commitClampedSize(window, pendingSmartSize, rect);
        } else {
            // A frame observed below a recorded minimum disproves it, so drop the pin.
            const minW = WindowState.get(window, 'actualMinWidth');
            const minH = WindowState.get(window, 'actualMinHeight');
            if ((minW && rect.width < minW - 2) || (minH && rect.height < minH - 2)) {
                WindowState.remove(window, 'actualMinWidth');
                WindowState.remove(window, 'actualMinHeight');
            }
            WindowState.set(window, 'targetSmartResizeSize', null);
            this.disarmClampVerification(window);
        }

        this._sizeChanged = false;
        return true;
    }

    _handleMaxUnmaxResize(window) {
        if (this.windowingManager.isMaximizedOrFullscreen(window)) {
            WindowState.remove(window, 'isEnteringSacred');
            this._sizeChanged = false;
            return true;
        }

        if (WindowState.get(window, 'unmaximizing')) {
            this._sizeChanged = false;
            return true;
        }
        return false;
    }

    // A frame well above a recorded minimum disproves it (the window clearly can go bigger).
    _liftStaleMinConstraint(window, rect) {
        if (WindowState.get(window, 'actualMinWidth') && rect.width > WindowState.get(window, 'actualMinWidth') + 20) {
            WindowState.remove(window, 'actualMinWidth');
            WindowState.remove(window, 'actualMinHeight');
        }
    }

    _computeResizeContext(window, rect) {
        const isConstrained = WindowState.get(window, 'isConstrainedByMosaic');
        const userForcedResize = this._detectUserForcedResize(window, rect, isConstrained);
        const isMonitorSized = this._isMonitorSizedFrame(window, rect);
        const { isEaseEcho, clientOwnedSize } = this._classifyEase(window, rect);
        return { isConstrained, userForcedResize, isMonitorSized, isEaseEcho, clientOwnedSize };
    }

    // The grabbed window's manual drag, or a constrained window whose frame drifted
    // far from its Smart Resize target (ambient/client-side), counts as the user
    // forcing the size; siblings under an active grab only echo our own commits.
    _detectUserForcedResize(window, rect, isConstrained) {
        if (this._currentGrabOp && isResizeGrabOp(this._currentGrabOp) &&
            this._manualResizeWindowId === window.get_id()) return true;
        if (!isConstrained) return false;

        const target = WindowState.get(window, 'targetSmartResizeSize');
        if (!target) return false;

        const wDiff = Math.abs(rect.width - target.width);
        const hDiff = Math.abs(rect.height - target.height);
        if (wDiff > 10 || hDiff > 10) {
            Logger.log(`Detected ambient/client-side resize for constrained window ${window.get_id()} (delta: ${wDiff}x${hDiff})`);
            return true;
        }
        return false;
    }

    // A born-maximized window mid-unmaximize can report its still-fullscreen frame here before
    // tiling shrinks it; treating that as preferredSize makes it read as workspace-filling forever.
    _isMonitorSizedFrame(window, rect) {
        const sizeWorkspace = window.get_workspace();
        const sizeMonitor = window.get_monitor();
        const sizeWorkArea = sizeWorkspace && sizeMonitor !== null && sizeMonitor !== undefined
            ? sizeWorkspace.get_work_area_for_monitor(sizeMonitor) : null;
        return sizeWorkArea && rect.width >= sizeWorkArea.width && rect.height >= sizeWorkArea.height;
    }

    // An ease echoes back the size the layout picked, which says nothing about what the window
    // wants. No target means no echo. Ownership is checked against our own commits instead,
    // since plenty of paths raise isMosaicResizing with no target to compare against.
    _classifyEase(window, rect) {
        const isMosaicResizing = WindowState.get(window, 'isMosaicResizing');
        const easeTarget = isMosaicResizing
            ? this.animationsManager.getAnimatingTarget(window.get_id())
            : null;
        const isEaseEcho = !!easeTarget &&
            Math.abs(rect.width - easeTarget.width) <= constants.EASE_TARGET_TOLERANCE_PX &&
            Math.abs(rect.height - easeTarget.height) <= constants.EASE_TARGET_TOLERANCE_PX;
        const clientOwnedSize = !!isMosaicResizing && !MosaicConstraints.isOwnRequest(window, rect);
        return { isEaseEcho, clientOwnedSize };
    }

    _updatePreferredSizeFromResize(window, rect, { isConstrained, userForcedResize, isMonitorSized, clientOwnedSize }) {
        const edgeState = this.edgeTilingManager.getWindowState(window);
        const isEdgeTiledNow = edgeState && edgeState.zone !== TileZone.NONE;

        if (isEdgeTiledNow) {
            // An edge tile's frame comes from its zone, so preferredSize stays the pre-tiling value.
            Logger.log(`onSizeChanged: preferredSize preserved for edge-tiled ${window.get_id()}`);
        } else if (isMonitorSized) {
            Logger.log(`onSizeChanged: Rejected monitor-sized dimensions ${rect.width}x${rect.height} for ${window.get_id()}`);
        } else if (userForcedResize) {
            WindowState.set(window, 'preferredSize', { width: rect.width, height: rect.height });
            // The user dragged the edge, so the model takes that as the new intent rather
            // than reapplying a target they just overrode.
            MosaicModel.learn(window, rect);
            if (isConstrained) {
                WindowState.set(window, 'isConstrainedByMosaic', false);
                Logger.log(`Manual resize for ${window.get_id()} - cleared constraint`);
            }
            Logger.log(`Preferred size updated (manual): ${window.get_id()} = ${rect.width}x${rect.height}`);
        } else if (!isConstrained) {
            this._maybeSaveAmbientPreferredSize(window, rect, clientOwnedSize);
        }
    }

    _maybeSaveAmbientPreferredSize(window, rect, clientOwnedSize) {
        // Not constrained and not manual: an initial placement or a legitimate external
        // resize, but still guarded against transition states that report a transient size.
        if (this._inResizeTransition(window, clientOwnedSize)) {
            Logger.log(`onSizeChanged: Save blocked by transition flag for ${window.get_id()}`);
            return;
        }

        // Past the transition guard, whatever lands below is a size the client actually
        // settled on, so the model needs to match it or it keeps steering toward a stale slot.
        const currentPreferredSize = WindowState.get(window, 'preferredSize');
        if (currentPreferredSize) {
            const widthDiff = Math.abs(rect.width - currentPreferredSize.width);
            const heightDiff = Math.abs(rect.height - currentPreferredSize.height);
            if (widthDiff > constants.ANIMATION_DIFF_THRESHOLD || heightDiff > constants.ANIMATION_DIFF_THRESHOLD) {
                WindowState.set(window, 'preferredSize', { width: rect.width, height: rect.height });
                MosaicModel.learn(window, rect);
                Logger.log(`Preferred size updated (ambient): ${window.get_id()} = ${rect.width}x${rect.height}`);
            }
        } else if (WindowState.get(window, 'geometryReady')) {
            WindowState.set(window, 'preferredSize', { width: rect.width, height: rect.height });
            MosaicModel.learn(window, rect);
            Logger.log(`Initial preferred size saved: ${window.get_id()} = ${rect.width}x${rect.height}`);
        }
    }

    _inResizeTransition(window, clientOwnedSize) {
        return WindowState.get(window, 'isEnteringSacred') ||
            WindowState.get(window, 'unmaximizing') ||
            WindowState.get(window, 'sacredRestore') ||
            WindowState.get(window, 'openedMaximized') ||
            (WindowState.get(window, 'isMosaicResizing') && !clientOwnedSize);
    }

    _shouldSkipRetileAfterResize(window, ctx) {
        if (this._skipNextTiling === window.get_id()) return true;

        // The ease owns the actor and its echo tells us nothing new; a client-picked size
        // must reach the layout, or it keeps placing the window at a size it doesn't have.
        if (ctx.isEaseEcho) {
            this._sizeChanged = false;
            return true;
        }

        // A new window commits its first size before the arrival pipeline places it, and this
        // global handler sees it ahead of the queue; the arrival evaluation runs the same pass.
        if (WindowState.get(window, 'arrivalPending')) {
            this._sizeChanged = false;
            return true;
        }

        const tileState = this.edgeTilingManager.getWindowState(window);
        return !!(tileState && tileState.zone !== TileZone.NONE);
    }

    // A sibling resizing during a grab is echoing the region this handler itself
    // committed; reacting would feed our own acks back in as new retiles. The next
    // tick, or the release retile, reads the sibling's live frame anyway.
    _isGrabSiblingEcho(windowId) {
        if (!this._currentGrabOp || !isResizeGrabOp(this._currentGrabOp)) return false;
        return this._manualResizeWindowId !== null && windowId !== this._manualResizeWindowId;
    }

    // The latch (_sizeChanged) blocks re-entry while our own tileWorkspaceWindows below
    // fires more size-changes; every exit clears it.
    _retileAfterSizeChange(window) {
        this._sizeChanged = true;
        const workspace = window.get_workspace();
        const monitor = window.get_monitor();

        if (WindowState.get(window, 'movedByOverflow')) {
            this._sizeChanged = false;
            return;
        }

        if (!this.windowingManager.isMaximizedOrFullscreen(window)) {
            const windowId = window.get_id();
            if (this._isGrabSiblingEcho(windowId)) {
                this._sizeChanged = false;
                return;
            }

            const isManualResize = this._currentGrabOp && isResizeGrabOp(this._currentGrabOp);
            const resizeNow = monotonicNow();
            const isActiveResize = isManualResize ||
                (this._lastResizeWindow === windowId && (resizeNow - this._lastResizeTime) < constants.RESIZE_SETTLE_DELAY_MS * 2);
            this._lastResizeWindow = windowId;
            this._lastResizeTime = resizeNow;

            if (isActiveResize) {
                this._scheduleResizeTick(window, workspace, monitor);
                this._sizeChanged = false;
                return;
            }

            if (this.tilingManager.measureEvent('resize-settle', () => this._retileAfterSettledResize(window, workspace, monitor))) return;
        }

        this.tilingManager.measureEvent('resize-settle', () => this.tilingManager.retileWithAllocation(workspace, monitor, null, { keepOversized: true }));
        this._sizeChanged = false;
    }

    // One retile per frame: every size-changed landing before the next repaint collapses
    // into a single tick, the cadence Mutter's own drag resizes with. A tick already
    // pending reads live frames, so a newer event must not replace the latched window.
    _scheduleResizeTick(window, workspace, monitor) {
        if (this._resizeTickCancel) return;
        this._pendingResizeTick = { window, workspace, monitor };
        this._resizeTickCancel = beforeRedraw(() => {
            this._resizeTickCancel = null;
            const pending = this._pendingResizeTick;
            this._pendingResizeTick = null;
            if (!pending || !isWindowAlive(pending.window) || !isWorkspaceAlive(pending.workspace)) return;
            this.tilingManager.measureEvent('resize-tick', () =>
                this._retileDuringActiveResize(pending.window, pending.workspace, pending.monitor));
        });
    }

    _cancelResizeTick() {
        this._pendingResizeTick = null;
        if (this._resizeTickCancel) {
            this._resizeTickCancel();
            this._resizeTickCancel = null;
        }
    }

    _retileDuringActiveResize(window, workspace, monitor) {
        if (this._resizeDebounceTimeout) {
            this._timeoutRegistry.remove(this._resizeDebounceTimeout);
            this._resizeDebounceTimeout = null;
        }

        // Fits means fits once everyone else gives way along their own axis, not at today's sizes.
        const canFit = !this.tilingManager.retileWithAllocation(workspace, monitor, null, { dryRun: true }).overflow;
        const mosaicWindows = this.windowingManager.getMonitorWorkspaceWindows(workspace, monitor)
            .filter(w => !this.edgeTilingManager.isEdgeTiled(w) && !this.windowingManager.isExcluded(w));
        const isSolo = mosaicWindows.length <= 1;

        // Block moves during smart resize to prevent expelling windows on revert.
        const isSmartResizing = this.tilingManager._isSmartResizingBlocked;
        // Skip ghost detection right after smart resize to prevent false positives from unsettled rects.
        const hasUnsettledSmartResize = WindowState.get(window, 'targetSmartResizeSize') !== null;

        if (!canFit && !this._resizeInOverflow && !isSolo && !isSmartResizing && !hasUnsettledSmartResize)
            this._holdMosaicForResize(window);
        else
            this._recoverAndTileDuringResize(window, workspace, monitor, mosaicWindows, canFit);
        this._markEvictions(window, workspace, monitor);
    }

    _markEvictions(window, workspace, monitor) {
        if (!this._resizeInOverflow) {
            this._evictionHint.clear();
            return;
        }
        this._evictionHint.show(this.tilingManager.predictResizeEvictions(window, workspace, monitor));
    }

    _holdMosaicForResize(window) {
        if (WindowState.get(window, 'waitingForGeometry') || !WindowState.get(window, 'geometryReady')) {
            return;
        }

        // The others hold still until release decides who leaves; moving them now would reshuffle
        // the mosaic on every tick the grab crosses the line.
        this._resizeInOverflow = true;
        this._resizeOverflowWindow = window;
        Logger.log(`Resize overflow detected for window ${window.get_id()}; holding the mosaic until release`);
    }

    _recoverAndTileDuringResize(window, workspace, monitor, mosaicWindows, canFit) {
        if (canFit && this._resizeInOverflow) {
            this._resizeInOverflow = false;
            this._resizeOverflowWindow = null;
            Logger.log(`Window ${window.get_id()} recovered from resize overflow`);
        }

        if (!this._resizeInOverflow)
            this.tilingManager.retileWithAllocation(workspace, monitor, null, { keepOversized: true });
    }

    // Returns true when it fully handled the event (caller must stop); false to fall through
    // to the final catch-all retile.
    _retileAfterSettledResize(window, workspace, monitor) {
        const canFit = !this.tilingManager.retileWithAllocation(workspace, monitor, null, { dryRun: true }).overflow;
        const now = monotonicNow();

        if (this._settledResizeShouldSkip(window, now)) {
            this._sizeChanged = false;
            return true;
        }

        // The queue's pass already drew with the size it read on arrival and won't look again,
        // so a client growing in the meantime has to be laid out once the queue is done.
        if (this._ext.windowHandler?.isEvaluatingQueue) {
            this._deferUntilQueueDrains(workspace, monitor);
            this._sizeChanged = false;
            return true;
        }

        if (this._resolveSettledOverflow(window, workspace, monitor, canFit)) {
            return true;
        }

        // Throttle to avoid excessive calculations during smooth resizing
        if (canFit && this._lastTileTime && (now - this._lastTileTime < constants.RESIZE_SETTLE_TILE_THROTTLE_MS)) {
            this._sizeChanged = false;
            return true;
        }
        if (canFit) this._lastTileTime = now;

        return false;
    }

    // Returns true when it ejected the window (caller stops). A window that no longer fits
    // and isn't the last one gets moved out; one that recovered clears its overflow claim.
    _resolveSettledOverflow(window, workspace, monitor, canFit) {
        const mosaicWindows = this.windowingManager.getMonitorWorkspaceWindows(workspace, monitor)
            .filter(w => !this.edgeTilingManager.isEdgeTiled(w) && !this.windowingManager.isExcluded(w));
        const isSolo = mosaicWindows.length <= 1;

        if (!canFit && !isSolo) {
            if (this._resizeOverflowWindow !== window &&
                this._ejectOversizedOnResize(window, workspace, monitor)) {
                return true;
            }
        } else if (canFit && this._resizeOverflowWindow === window) {
            this._resizeOverflowWindow = null;
        }
        return false;
    }

    // Reasons a settled-resize retile is a no-op: still in the reverse-resize grace window,
    // a smart resize owns the geometry, a drag is already tiling, or an
    // edge-tile exit is restoring full size into a tight mosaic (must miniaturize, not eject).
    _settledResizeShouldSkip(window, now) {
        if (this._resizeGracePeriod && (now - this._resizeGracePeriod) < constants.REVERSE_RESIZE_PROTECTION_MS) {
            return true;
        }
        if (this.tilingManager._isSmartResizingBlocked) {
            return true;
        }
        if (this.tilingManager.isDragging) {
            return true;
        }
        if (this._isEdgeTileRestoreSettling(now)) {
            return true;
        }
        return false;
    }

    _deferUntilQueueDrains(workspace, monitor) {
        if (this._queueDeferredRetiles.some(d => d.workspace === workspace && d.monitor === monitor)) return;
        this._queueDeferredRetiles.push({ workspace, monitor });
    }

    flushQueueDeferredRetiles() {
        const deferred = this._queueDeferredRetiles;
        this._queueDeferredRetiles = [];
        for (const { workspace, monitor } of deferred) {
            if (!isWorkspaceAlive(workspace)) continue;
            this._sizeChanged = true;
            try {
                this.tilingManager.measureEvent('resize-settle', () =>
                    this.tilingManager.retileWithAllocation(workspace, monitor, null, { keepOversized: true }));
            } finally {
                this._sizeChanged = false;
            }
        }
    }

    _isEdgeTileRestoreSettling(now) {
        return this._ext.dragHandler?.isRestoringFromEdgeTile(now) ||
            this.edgeTilingManager.isRestoringFromEdgeTile(now);
    }

    // Returns true when the window was ejected (or the attempt was aborted), so the caller stops.
    _ejectOversizedOnResize(window, workspace, monitor) {
        if (WindowState.get(window, 'waitingForGeometry') || !WindowState.get(window, 'geometryReady')) {
            this._sizeChanged = false;
            return true;
        }

        if (this._ext.windowHandler && this._ext.windowHandler.isWorkspaceLocked(workspace)) {
            this._sizeChanged = false;
            return true;
        }

        this.tilingManager.retileWithAllocation(workspace, monitor, window, { keepOversized: true });
        this._sizeChanged = false;
        return true;
    }

    destroy() {
        for (const window of [...this._commitWatches.keys()]) this._unwatchCommits(window);
        this._sizeLanded.clear();
        if (this._resizeDebounceTimeout) {
            this._timeoutRegistry.remove(this._resizeDebounceTimeout);
            this._resizeDebounceTimeout = null;
        }
        this._cancelResizeTick();
        this._evictionHint.clear();
        this._queueDeferredRetiles = [];
        this._manualResizeWindowId = null;
        this._resizeInOverflow = false;
        this._resizeOverflowWindow = null;
        this._sizeChanged = false;
        this._resizeGracePeriod = null;
        this._lastResizeWindow = null;
        this._lastResizeTime = 0;
        this._lastTileTime = 0;
        this._constraintRebalanceQueued = false;
        this._constraintRebalanceCount = 0;
        this._ext = null;
    }

    completeSacredReturn(window, originWorkspaceIndex) {
        const restore = WindowState.get(window, 'sacredRestore');
        if (restore?.originWorkspaceIndex !== originWorkspaceIndex) return;

        Logger.log(`[SACRED-MOVE] Window ${window.get_id()} returning to origin workspace ${originWorkspaceIndex} with its unmaximize.`);

        const workspaceManager = global.workspace_manager;
        if (originWorkspaceIndex < 0 || originWorkspaceIndex >= workspaceManager.get_n_workspaces()) {
            WindowState.remove(window, 'sacredRestore');
            return;
        }

        const originWS = workspaceManager.get_workspace_by_index(originWorkspaceIndex);
        const monitor = window.get_monitor();
        const oldWorkspace = window.get_workspace();
        // handleUnmaximizeUndo sets this once it already checked the window
        // fits, so the tile pass below doesn't second-guess it as overflow.
        const fitConfirmed = restore.fitConfirmed === true;

        moveWindowToWorkspace(window, originWS, 'sacred-return');
        originWS.activate(global.get_current_time());
        this.windowingManager.showWorkspaceSwitcher(originWS, monitor);

        // prevent double-move
        WindowState.remove(window, 'sacredRestore');

        // The slide starts with the unmaximize, but the tile waits for it to land: until then the
        // frame still reads maximized, which ranks the window by the wrong spot. Both happen
        // within the slide either way.
        this._whenSizeLands(window, () => this._tileSacredReturn(window, originWS, oldWorkspace, monitor, fitConfirmed),
            constants.SACRED_RETURN_CONFIRM_MAX_MS);
    }

    _tileSacredReturn(window, originWS, oldWorkspace, monitor, fitConfirmed) {
        if (!isWindowAlive(window)) return;
        this._timeoutRegistry.add(constants.RESIZE_SETTLE_DELAY_MS, () => {
            WindowState.remove(window, 'unmaximizing');
            WindowState.remove(window, 'isConstrainedByMosaic');
            WindowState.remove(window, 'targetRestoredSize');
            WindowState.remove(window, 'openedMaximized');
            return GLib.SOURCE_REMOVE;
        }, 'resizeHandler_settleRestoreSacred');

        // Maximized again before the unmaximize landed: it's heading back into isolation.
        const workspaceManager = global.workspace_manager;
        if (this.windowingManager.isMaximizedOrFullscreen(window) || !isWorkspaceAlive(originWS, workspaceManager))
            return;

        // Back from isolation with no grab on it, so it's eased into its slot like any other return.
        WindowState.set(window, 'justReturnedFromExclusion', true);
        this.tilingManager.retileWithAllocation(originWS, monitor, window, { keepOversized: fitConfirmed });
        if (isWorkspaceAlive(oldWorkspace, workspaceManager)) {
            this.tilingManager.tileWorkspaceWindows(oldWorkspace, null, monitor, true);
        }

        // The exile dissolved whatever this window was paired with, so reclaiming
        // its half (or its quarter) has to put that pairing back together.
        this.edgeTilingManager.tryPairMosaicIntoOppositeHalf(window);
        this.edgeTilingManager.tryRestoreQuarterPartner(window);

        // Same clamp protection as above, so this window doesn't get
        // rebalanced right after it just landed.
        this._resizeGracePeriod = monotonicNow();
    }

    async handleUnmaximizeUndo(window, maxInfo) {
        const { originalWorkspace: origIndex, monitor, preMaxSize } = maxInfo;
        const currentWorkspace = window.get_workspace();
        const workspaceManager = global.workspace_manager;
        const windowId = window.get_id();

        if (preMaxSize) {
            WindowState.set(window, 'openingSize', preMaxSize);
        }

        if (origIndex >= workspaceManager.get_n_workspaces()) {
            this.tilingManager.tileWorkspaceWindows(currentWorkspace, window, monitor);
            return;
        }

        const targetWorkspace = workspaceManager.get_workspace_by_index(origIndex);
        if (currentWorkspace.index() === origIndex) {
            this._undoOnSameWorkspace(window, currentWorkspace, monitor, preMaxSize);
            return;
        }

        if (preMaxSize) {
            WindowState.set(window, 'preferredSize', preMaxSize);
        }

        // Its zone is reserved, so the fit below would shrink the neighbours for room it never takes.
        if (this.edgeTilingManager.getWindowState(window)?.zone) {
            this._returnFromSacred(window, origIndex, preMaxSize);
            return;
        }

        const { canFit } =
            this._tryFitForUndo(window, targetWorkspace, monitor, preMaxSize);

        if (!canFit) {
            Logger.log(`[SACRED-STAY] handleUnmaximizeUndo: Window ${windowId} unable to fit even with Smart Resize - staying in current workspace`);
            this._undoOnSameWorkspace(window, currentWorkspace, monitor, preMaxSize);
            return;
        }

        this._returnFromSacred(window, origIndex, preMaxSize);
    }

    _undoOnSameWorkspace(window, currentWorkspace, monitor, preMaxSize) {
        Logger.log(`handleUnmaximizeUndo: Window ${window.get_id()} unmaximized in place`);
        WindowState.set(window, 'unmaximizing', true);
        if (preMaxSize) {
            WindowState.set(window, 'targetRestoredSize', preMaxSize);
        }

        // Until the client acks, Mutter still has the pre-maximize position queued and would put
        // the window back there over the slot.
        this._whenSizeLands(window, () => {
            if (!isWindowAlive(window)) return;
            this._timeoutRegistry.add(constants.RESIZE_SETTLE_DELAY_MS + 100, () => {
                WindowState.remove(window, 'unmaximizing');
                WindowState.remove(window, 'targetRestoredSize');
                return GLib.SOURCE_REMOVE;
            }, 'resizeHandler_settleUnmaximizeSame');

            if (this.windowingManager.isMaximizedOrFullscreen(window) || window.get_workspace() !== currentWorkspace) return;
            this.tilingManager.tileWorkspaceWindows(currentWorkspace, window, monitor, true);
        }, constants.SACRED_RETURN_CONFIRM_MAX_MS);
    }

    // The window is still on the sacred workspace, so the target's allocation has to be probed
    // with it placed as a candidate at its pre-maximize size.
    _tryFitForUndo(window, targetWorkspace, monitor, preMaxSize) {
        const { overflow } = this.tilingManager.retileWithAllocation(
            targetWorkspace, monitor, window, { dryRun: true, overrideSize: preMaxSize });
        return { canFit: !overflow };
    }

    _returnFromSacred(window, origIndex, preMaxSize) {
        window.unmaximize();
        WindowState.set(window, 'unmaximizing', true);
        WindowState.set(window, 'isConstrainedByMosaic', true);

        if (preMaxSize) {
            WindowState.set(window, 'targetRestoredSize', preMaxSize);
            WindowState.set(window, 'openingSize', preMaxSize);
            WindowState.set(window, 'preferredSize', preMaxSize);
        }

        WindowState.set(window, 'sacredRestore', { originWorkspaceIndex: origIndex, fitConfirmed: true });
        this.completeSacredReturn(window, origIndex);
    }
} );
