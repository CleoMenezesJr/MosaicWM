// Copyright 2025-2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// Window resize operations and maximize undo

import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import * as Logger from './logger.js';
import { afterWorkspaceSwitch, afterAnimations, beforeRedraw, monotonicNow } from './timing.js';
import * as WindowState from './windowState.js';
import { moveWindowToWorkspace } from './workspaceMove.js';
import * as constants from './constants.js';
import { TileZone } from './constants.js';
import { isResizeGrabOp } from './grabOps.js';
import { isWorkspaceAlive, isWindowAlive } from './liveness.js';
import { MosaicModel } from './mosaicModel.js';
import { MosaicConstraints } from './mosaicConstraint.js';

import GObject from 'gi://GObject';

export const ResizeHandler = GObject.registerClass({
    GTypeName: 'MosaicResizeHandler',
}, class ResizeHandler extends GObject.Object {
    _init(extension) {
        super._init();
        this._ext = extension;

        this._sizeChanged = false;
        this._resizeOverflowWindow = null;
        this._resizeInOverflow = false;
        this._resizeGracePeriod = null;
        this._lastResizeWindow = null;
        this._lastResizeTime = 0;
        this._lastTileTime = 0;
        this._manualResizeWindowId = null;
        this._resizeStart = null;
        this._pendingResizeTick = null;
        this._resizeTickCancel = null;
        this._queueDeferredRetiles = [];
        this._constraintRebalanceQueued = false;
        this._constraintRebalanceCount = 0;
        this._lastConstraintRebalance = 0;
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

        // The cap only has to break one loop of clamps answering our own retiles; a clamp long
        // after the last one is a new event.
        const now = monotonicNow();
        if (now - this._lastConstraintRebalance > constants.CONSTRAINT_REBALANCE_BURST_GAP_MS)
            this._constraintRebalanceCount = 0;
        this._lastConstraintRebalance = now;
        this._constraintRebalanceCount++;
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
    // or one already at its minimum. Waiting costs the second a few seconds of overlap;
    // committing early pins a false minimum on the first.
    _clientStillCatchingUp(window, rect) {
        const from = WindowState.get(window, 'targetSmartResizeFrom');
        const setAt = WindowState.get(window, 'targetSmartResizeSetAt');
        if (!from || setAt === undefined) return false;
        const unmoved = Math.abs(rect.width - from.width) <= 2 && Math.abs(rect.height - from.height) <= 2;
        return unmoved && monotonicNow() - setAt < constants.RESIZE_CLAMP_MAX_WAIT_MS;
    }

    // Only the tiler sends geometry; a silent client gets its frame committed
    // as truth once the over-target signals go quiet.
    armClampVerification(window, pendingSmartSize) {
        this.disarmClampVerification(window);

        const verifyId = this._timeoutRegistry.add(constants.RESIZE_CLAMP_VERIFY_DELAY_MS, () => {
            WindowState.remove(window, 'clampVerifyId');
            if (!isWindowAlive(window)) return GLib.SOURCE_REMOVE;

            // Whatever resolved or replaced this target meanwhile owns the state now.
            const current = WindowState.get(window, 'targetSmartResizeSize');
            if (!current || current.width !== pendingSmartSize.width || current.height !== pendingSmartSize.height)
                return GLib.SOURCE_REMOVE;

            const rect = window.get_frame_rect();
            if (this._clientStillCatchingUp(window, rect)) {
                this.armClampVerification(window, pendingSmartSize);
                return GLib.SOURCE_REMOVE;
            }
            if (rect.width > pendingSmartSize.width + 2 || rect.height > pendingSmartSize.height + 2) {
                Logger.log(`[SMART RESIZE] Window ${window.get_id()} never applied ${pendingSmartSize.width}×${pendingSmartSize.height}; committing frame ${rect.width}×${rect.height}`);
                this._commitClampedSize(window, pendingSmartSize, rect);
            } else {
                WindowState.set(window, 'targetSmartResizeSize', null);
            }
            return GLib.SOURCE_REMOVE;
        }, 'resizeHandler_clampVerify');
        WindowState.set(window, 'clampVerifyId', verifyId);
    }

    disarmClampVerification(window) {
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

        const frame = window.get_frame_rect();
        this._resizeStart = {
            id: window.get_id(),
            touched: false,
            centerX: frame.x + frame.width / 2,
            centerY: frame.y + frame.height / 2,
            smartTarget: WindowState.get(window, 'targetSmartResizeSize'),
            restoredTarget: WindowState.get(window, 'targetRestoredSize'),
        };
        // Always clear pending resize targets so manual resize takes precedence
        WindowState.set(window, 'targetSmartResizeSize', null);
        WindowState.remove(window, 'targetRestoredSize');

        Logger.log(`Tracking resize for window ${window.get_id()}, grabpo=${grabpo}`);
    }

    onResizeEnd(window, grabpo, skipTiling) {
        // Keep resizingWindowId set during final retile so the window keeps the size it was released at
        Logger.log(`Resize ended for window ${window.get_id()}`);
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

        this._resizeGracePeriod = monotonicNow();

        if (this._resizeInOverflow || this._resizeOverflowWindow === window) {
            this._finishOverflowResize(window);
        } else if (!isEdgeTiled && !skipTiling) {
            this.tilingManager.savePreferredSize(window);
            this.tilingManager.invalidateLayoutCache();
            // Unlatched, the window's own move here would retile at a size its client is about to replace.
            this._sizeChanged = true;
            try {
                this.tilingManager.tileWorkspaceWindows(window.get_workspace(), null, window.get_monitor(), true);
            } finally {
                this._sizeChanged = false;
            }
        }

        // Clear resizing state AFTER final retile, which reads it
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
        Logger.log('Resize ended with overflow - moving window to new workspace');
        this._resizeInOverflow = false;
        const actor = window.get_compositor_private();
        if (actor) actor.opacity = 255;

        const oldWorkspace = window.get_workspace();
        this.windowingManager.moveOversizedWindow(window).then(newWorkspace => {
            if (newWorkspace) {
                afterAnimations(this.animationsManager, () => {
                    const monitor = window.get_monitor();
                    if (monitor !== null) {
                        this.tilingManager.tileWorkspaceWindows(oldWorkspace, null, monitor, false);
                    }
                }, this._timeoutRegistry);
            }
        });
        this._resizeOverflowWindow = null;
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

    // Isolates a maximized/fullscreen window to its own workspace, after a short
    // debounce so a quick toggle back never even starts the move. Some apps'
    // fullscreen doesn't reliably trigger window_manager's size-change signal, so
    // this is also called from windowHandler's notify::fullscreen as a backup -
    // the pending flag below makes calling it twice for the same transition safe.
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

        Logger.log('[SACRED-ENTER] User entering sacred state - debouncing before moving to new workspace');
        WindowState.set(window, 'sacredEnterPending', true);

        this._timeoutRegistry.add(constants.SACRED_ENTER_DEBOUNCE_MS, () => {
            WindowState.remove(window, 'sacredEnterPending');

            if (!isWindowAlive(window) || !this.windowingManager.isMaximizedOrFullscreen(window)) {
                Logger.log(`[SACRED-ENTER] Window ${window.get_id()} already left sacred state - skipping isolation`);
                return GLib.SOURCE_REMOVE;
            }

            const currentWorkspace = window.get_workspace();
            const currentMonitor = window.get_monitor();
            if (!currentWorkspace || this.windowingManager.getMosaicOccupants(currentWorkspace, currentMonitor).length <= 1) {
                Logger.log(`[SACRED-ENTER] Window ${window.get_id()} workspace no longer occupied - skipping isolation`);
                return GLib.SOURCE_REMOVE;
            }

            Logger.log('[SACRED-ENTER] Still in sacred state after debounce - moving to new workspace');

            this.windowingManager.moveOversizedWindow(window).then((newWorkspace) => {
                if (newWorkspace) {
                    // The companion only holds that half because this window was tiled beside it.
                    this.edgeTilingManager.releaseAutoTileDependents(window);
                    this.edgeTilingManager.expandQuarterPartner(window);
                    this.tilingManager.tileWorkspaceWindows(currentWorkspace, null, currentMonitor, false);
                }
            }).catch(e => Logger.error(`Sacred isolation failed: ${e}`));
            return GLib.SOURCE_REMOVE;
        }, 'resizeHandler_sacredEnterDebounce');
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
            const preferredSize = WindowState.get(window, 'preferredSize') || WindowState.get(window, 'openingSize');
            if (preferredSize) {
                WindowState.set(window, 'targetRestoredSize', preferredSize);
            }
            this._timeoutRegistry.add(constants.RESIZE_SETTLE_DELAY_MS, () => {
                WindowState.remove(window, 'unmaximizing');
                WindowState.remove(window, 'targetRestoredSize');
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

    // Ahead of every filter in onSizeChanged: a grab released at its starting size has still replaced
    // the preferred size on the way, so it needs the end retile rather than the undo.
    _noteGrabSizeChange(window) {
        if (this._resizeStart?.id === window.get_id()) this._resizeStart.touched = true;
    }

    onSizeChanged = (_, win) => {
        const window = win.meta_window;
        this._noteGrabSizeChange(window);
        // The latch is only false when no retile of ours is in flight; excluded windows never tile.
        if (this._sizeChanged || this.windowingManager.isExcluded(window)) return;
        if (this._isMidMonitorMove(window)) {
            Logger.log(`onSizeChanged: ${window.get_id()} still reports monitor ${window.get_monitor()} mid move; leaving it to the monitor handlers`);
            return;
        }

        const rect = window.get_frame_rect();
        if (this._ignoreSizeChange(window, rect)) return;

        if (this._handleClampAfterResize(window, rect)) return;

        if (this._handleSacredResizePhase(window)) return;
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

        // A sacred restore waits on this same size-changed, and the resize that just
        // landed is the one it ordered itself. Returning here would strand it until
        // the safety timeout.
        if (!WindowState.get(window, 'sacredRestore')) {
            this._sizeChanged = false;
            return true;
        }
        return false;
    }

    _handleSacredResizePhase(window) {
        const restore = WindowState.get(window, 'sacredRestore');
        if (!restore) return false;

        // No longer sacred (unmaximized) means it finished resizing in place; otherwise it's
        // still maximized but moving. Either way we block further size handling here.
        if (!this.windowingManager.isMaximizedOrFullscreen(window)) {
            this.completeSacredReturn(window, restore.originWorkspace);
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

    // Only the grabbed window can overflow the mosaic during a grab. A sibling resizing
    // meanwhile is left to the release retile, which reads its live frame anyway.
    _isGrabSiblingEcho(windowId) {
        if (!this._currentGrabOp || !isResizeGrabOp(this._currentGrabOp)) return false;
        return this._manualResizeWindowId !== null && windowId !== this._manualResizeWindowId;
    }

    // The latch (_sizeChanged) blocks re-entry while our own tileWorkspaceWindows below
    // fires more size-changes.
    _retileAfterSizeChange(window) {
        this._sizeChanged = true;
        try {
            this._retileForNewSize(window);
        } finally {
            this._sizeChanged = false;
        }
    }

    _retileForNewSize(window) {
        const workspace = window.get_workspace();
        const monitor = window.get_monitor();

        if (WindowState.get(window, 'movedByOverflow')) return;

        if (!this.windowingManager.isMaximizedOrFullscreen(window)) {
            const windowId = window.get_id();
            if (this._isGrabSiblingEcho(windowId)) return;

            const isManualResize = this._currentGrabOp && isResizeGrabOp(this._currentGrabOp);
            const resizeNow = monotonicNow();
            const isActiveResize = isManualResize ||
                (this._lastResizeWindow === windowId && (resizeNow - this._lastResizeTime) < constants.RESIZE_SETTLE_DELAY_MS * 2);
            this._lastResizeWindow = windowId;
            this._lastResizeTime = resizeNow;

            if (isActiveResize) {
                this._scheduleResizeTick(window, workspace, monitor);
                return;
            }

            if (this.tilingManager.measureEvent('resize-settle', () => this._retileAfterSettledResize(window, workspace, monitor))) return;
        }

        this.tilingManager.measureEvent('resize-settle', () => this.tilingManager.retileWithAllocation(workspace, monitor, null, { keepOversized: true }));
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

    // Under a grab the mosaic waits for the release; a tick only grows the window in place and
    // updates the ghost.
    _retileDuringActiveResize(window, workspace, monitor) {
        if (this.tilingManager.isResizing) this._growAroundCenter(window, workspace);

        // Fits means fits once everyone else gives way along their own axis, not at today's sizes.
        const canFit = !this.tilingManager.retileWithAllocation(workspace, monitor, null, { dryRun: true }).overflow;
        const mosaicWindows = this.windowingManager.getMonitorWorkspaceWindows(workspace, monitor)
            .filter(w => !this.edgeTilingManager.isEdgeTiled(w) && !this.windowingManager.isExcluded(w));
        const isSolo = mosaicWindows.length <= 1;

        // Block moves during smart resize to prevent expelling windows on revert.
        const isSmartResizing = this.tilingManager._isSmartResizingBlocked;
        // Skip ghost detection right after smart resize to prevent false positives from unsettled rects.
        const hasUnsettledSmartResize = WindowState.get(window, 'targetSmartResizeSize') !== null;

        if (!canFit && !this._resizeInOverflow && !isSolo && !isSmartResizing && !hasUnsettledSmartResize) {
            this._enterResizeGhostMode(window, workspace, monitor);
            return;
        }

        this._recoverAndTileDuringResize(window, workspace, monitor, mosaicWindows, canFit);
    }

    // At the edge of the work area Mutter clamps the move, so the window keeps growing the other way.
    _growAroundCenter(window, workspace) {
        const start = this._resizeStart;
        if (start?.id !== window.get_id() || !this._ext.isMosaicEnabledForWorkspace(workspace)) return;

        const { width, height } = window.get_frame_rect();
        this._sizeChanged = true;
        try {
            window.move_frame(false, Math.floor(start.centerX - width / 2), Math.floor(start.centerY - height / 2));
        } finally {
            this._sizeChanged = false;
        }
    }

    _enterResizeGhostMode(window, workspace, monitor) {
        if (WindowState.get(window, 'waitingForGeometry') || !WindowState.get(window, 'geometryReady')) {
            return;
        }

        this._resizeInOverflow = true;
        this._resizeOverflowWindow = window;
        const actor = window.get_compositor_private();
        if (actor) actor.opacity = 128;
        Logger.log(`Resize overflow detected for window ${window.get_id()} - enabling ghost mode`);
        if (this.tilingManager.isResizing) return;
        this.tilingManager.tileWorkspaceWindows(workspace, null, monitor, true, false);
    }

    _recoverAndTileDuringResize(window, workspace, monitor, mosaicWindows, canFit) {
        if (canFit && this._resizeInOverflow) {
            this._resizeInOverflow = false;
            this._resizeOverflowWindow = null;
            const actor = window.get_compositor_private();
            if (actor) actor.opacity = 255;
            Logger.log(`Window ${window.get_id()} recovered from resize overflow`);
        }
        if (this.tilingManager.isResizing) return;

        const excludeWindow = this._resizeInOverflow ? window : null;
        const excludeFromTiling = this._resizeInOverflow;
        if (excludeFromTiling)
            this.tilingManager.tileWorkspaceWindows(workspace, excludeWindow, monitor, true, excludeFromTiling);
        else
            this.tilingManager.retileWithAllocation(workspace, monitor, null, { keepOversized: true });
    }

    // Returns true when it fully handled the event (caller must stop); false to fall through
    // to the final catch-all retile.
    _retileAfterSettledResize(window, workspace, monitor) {
        const canFit = !this.tilingManager.retileWithAllocation(workspace, monitor, null, { dryRun: true }).overflow;
        const now = monotonicNow();

        if (this._settledResizeShouldSkip(window, now)) {
            return true;
        }

        // The queue's pass already drew with the size it read on arrival and won't look again,
        // so a client growing in the meantime has to be laid out once the queue is done.
        if (this._ext.windowHandler?.isEvaluatingQueue) {
            this._deferUntilQueueDrains(workspace, monitor);
            return true;
        }

        if (this._resolveSettledOverflow(window, workspace, monitor, canFit)) {
            return true;
        }

        // Throttle to avoid excessive calculations during smooth resizing
        if (canFit && this._lastTileTime && (now - this._lastTileTime < constants.RESIZE_SETTLE_TILE_THROTTLE_MS)) {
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
            return true;
        }

        if (this._ext.windowHandler && this._ext.windowHandler.isWorkspaceLocked(workspace)) {
            return true;
        }

        this._resizeOverflowWindow = window;
        const oldWorkspace = workspace;
        this.windowingManager.moveOversizedWindow(window).then(newWorkspace => {
            if (newWorkspace) {
                this.tilingManager.tileWorkspaceWindows(oldWorkspace, null, monitor, false);
            }
        });
        this._resizeOverflowWindow = null;
        return true;
    }

    destroy() {
        this._cancelResizeTick();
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

    // Mutter can skip firing size-changed on a fast toggle, leaving the window
    // stuck on the isolated workspace if nothing else nudges it.
    scheduleSacredRestoreSafety(window, originWorkspace) {
        this._timeoutRegistry.add(constants.SACRED_RESTORE_SAFETY_TIMEOUT_MS, () => {
            if (WindowState.get(window, 'sacredRestore')?.originWorkspace === originWorkspace) {
                Logger.log(`[SACRED-TIMEOUT] Window ${window.get_id()} never confirmed unmaximize - forcing deferred move`);
                this.completeSacredReturn(window, originWorkspace);
            }
            return GLib.SOURCE_REMOVE;
        }, 'resizeHandler_sacredRestoreSafety');
    }

    // Clearing the restore below makes this safe to call twice, since the real
    // signal and the timeout above can both end up calling it.
    completeSacredReturn(window, originWS) {
        const restore = WindowState.get(window, 'sacredRestore');
        if (restore?.originWorkspace !== originWS) return;

        const monitor = window.get_monitor();
        if (!isWorkspaceAlive(originWS)) {
            WindowState.remove(window, 'sacredRestore');
            WindowState.remove(window, 'isConstrainedByMosaic');
            this._undoOnSameWorkspace(window, window.get_workspace(), monitor, WindowState.get(window, 'targetRestoredSize'));
            return;
        }

        Logger.log(`[SACRED-MOVE] Window ${window.get_id()} finished in-place resize. Moving to origin workspace ${originWS.index()}.`);

        const oldWorkspace = window.get_workspace();
        // handleUnmaximizeUndo sets this once it already checked the window
        // fits, so the tile pass below doesn't second-guess it as overflow.
        const fitConfirmed = restore.fitConfirmed === true;

        moveWindowToWorkspace(window, originWS, 'sacred-return');
        originWS.activate(global.get_current_time());
        this.windowingManager.showWorkspaceSwitcher(originWS, monitor);

        // prevent double-move
        WindowState.remove(window, 'sacredRestore');

        afterWorkspaceSwitch(() => {
            Logger.log('Triggering tiling in the origin workspace');
            this.tilingManager.retileWithAllocation(originWS, monitor, window, { keepOversized: fitConfirmed });
            if (isWorkspaceAlive(oldWorkspace)) {
                this.tilingManager.tileWorkspaceWindows(oldWorkspace, null, monitor, true);
            }

            // The exile dissolved whatever this window was paired with, so reclaiming
            // its half (or its quarter) has to put that pairing back together.
            this.edgeTilingManager.tryPairMosaicIntoOppositeHalf(window);
            this.edgeTilingManager.tryRestoreQuarterPartner(window);

            // Same clamp protection as above, so this window doesn't get
            // rebalanced right after it just landed.
            this._resizeGracePeriod = monotonicNow();

            this._timeoutRegistry.add(constants.RESIZE_SETTLE_DELAY_MS, () => {
                WindowState.remove(window, 'unmaximizing');
                WindowState.remove(window, 'isConstrainedByMosaic');
                WindowState.remove(window, 'targetRestoredSize');
                WindowState.remove(window, 'openedMaximized');
                return GLib.SOURCE_REMOVE;
            }, 'resizeHandler_settleRestoreSacred');
        }, this._timeoutRegistry);
    }

    async handleUnmaximizeUndo(window, maxInfo) {
        const { originalWorkspace: targetWorkspace, monitor, preMaxSize } = maxInfo;
        const currentWorkspace = window.get_workspace();
        const windowId = window.get_id();

        if (preMaxSize) {
            WindowState.set(window, 'openingSize', preMaxSize);
        }

        // Emptied while the window was away, the origin is gone and there's nowhere to return to.
        if (currentWorkspace === targetWorkspace || !isWorkspaceAlive(targetWorkspace)) {
            this._undoOnSameWorkspace(window, currentWorkspace, monitor, preMaxSize);
            return;
        }

        if (preMaxSize) {
            WindowState.set(window, 'preferredSize', preMaxSize);
        }

        // Its zone is reserved, so the fit below would shrink the neighbours for room it never takes.
        if (this.edgeTilingManager.getWindowState(window)?.zone) {
            this._deferSacredReturn(window, targetWorkspace, preMaxSize);
            return;
        }

        const { canFit } =
            this._tryFitForUndo(window, targetWorkspace, monitor, preMaxSize);

        if (!canFit) {
            Logger.log(`[SACRED-STAY] handleUnmaximizeUndo: Window ${windowId} unable to fit even with Smart Resize - staying in current workspace`);
            this.tilingManager.tileWorkspaceWindows(currentWorkspace, window, monitor);
            return;
        }

        this._deferSacredReturn(window, targetWorkspace, preMaxSize);
    }

    _undoOnSameWorkspace(window, currentWorkspace, monitor, preMaxSize) {
        Logger.log(`handleUnmaximizeUndo: Window ${window.get_id()} unmaximized on SAME workspace - tiling immediately`);
        WindowState.set(window, 'unmaximizing', true);
        if (preMaxSize) {
            WindowState.set(window, 'targetRestoredSize', preMaxSize);
        }

        this.tilingManager.tileWorkspaceWindows(currentWorkspace, window, monitor, true);

        this._timeoutRegistry.add(constants.RESIZE_SETTLE_DELAY_MS + 100, () => {
            WindowState.remove(window, 'unmaximizing');
            WindowState.remove(window, 'targetRestoredSize');
            return GLib.SOURCE_REMOVE;
        }, 'resizeHandler_settleUnmaximizeSame');
    }

    // The window is still on the sacred workspace, so the target's allocation has to be probed
    // with it placed as a candidate at its pre-maximize size.
    _tryFitForUndo(window, targetWorkspace, monitor, preMaxSize) {
        const { overflow } = this.tilingManager.retileWithAllocation(
            targetWorkspace, monitor, window, { dryRun: true, overrideSize: preMaxSize });
        return { canFit: !overflow };
    }

    _deferSacredReturn(window, originWorkspace, preMaxSize) {
        window.unmaximize();
        WindowState.set(window, 'unmaximizing', true);
        WindowState.set(window, 'isConstrainedByMosaic', true);

        if (preMaxSize) {
            WindowState.set(window, 'targetRestoredSize', preMaxSize);
            WindowState.set(window, 'openingSize', preMaxSize);
            WindowState.set(window, 'preferredSize', preMaxSize);
        }

        // Wait for the real size-changed confirmation instead of guessing with
        // a timer; a fixed delay could move the window before it's actually
        // done resizing, and it'd show up at the destination still huge.
        WindowState.set(window, 'sacredRestore', { originWorkspace, fitConfirmed: true });
        this.scheduleSacredRestoreSafety(window, originWorkspace);
        Logger.log(`[SACRED-DEFER] Window ${window.get_id()} resizing in place before deferred move to WS ${originWorkspace.index()}`);
    }
} );
