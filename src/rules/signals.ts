import type { SignalWindow } from '../graph/network';

/** A resolved signal opening relative to a planned crossing time. */
export type SignalEntry = {
  /** Epoch ms at which the crossing may be entered (the window start after a wait). */
  entryAt: number;
  /** Milliseconds that must be spent waiting before entry (0 when already open). */
  waitMs: number;
  /** The window that permits entry. */
  window: SignalWindow;
};

/** Half-open window test, matching field-observation windows: begin inclusive, end exclusive. */
export function signalWindowOpen(window: SignalWindow, at: number): boolean {
  return window.startsAt <= at && at < window.endsAt;
}

/** Whether any operating window of the signal contains `at`. */
export function signalIsOpen(windows: readonly SignalWindow[] | undefined, at: number): boolean {
  return windows?.some(window => signalWindowOpen(window, at)) ?? false;
}

/**
 * Resolve the earliest legal crossing entry at or after `at`.
 *
 * - If a window is open at `at`, entry is immediate (`waitMs === 0`).
 * - Otherwise the traveller waits for the earliest later window start.
 * - Returns `null` when no window opens at or after `at` on the timeline.
 *
 * Windows are not assumed sorted and may overlap.
 */
export function nextSignalEntry(windows: readonly SignalWindow[], at: number): SignalEntry | null {
  for (const window of windows) {
    if (signalWindowOpen(window, at)) {
      return { entryAt: at, waitMs: 0, window };
    }
  }
  let next: SignalWindow | undefined;
  for (const window of windows) {
    if (window.startsAt > at && (!next || window.startsAt < next.startsAt)) {
      next = window;
    }
  }
  if (!next) return null;
  return { entryAt: next.startsAt, waitMs: next.startsAt - at, window: next };
}

/** Compact human-readable duration for wait/ETA copy (e.g. `4 min`, `30 s`). */
export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0 min';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  const restSeconds = seconds % 60;
  if (restSeconds === 0 || minutes < 5) return `${minutes} min`;
  return `${minutes} min ${restSeconds} s`;
}

/** UTC `HH:MM` label for the synthetic clock timeline. */
export function formatUtcClock(at: number): string {
  return new Date(at).toISOString().slice(11, 16);
}
