import type { Arc, Network } from '../graph/network';
import { passability } from '../rules/passability';
import { formatDurationMs, nextSignalEntry } from '../rules/signals';
import { legFor, type BlockedArc, type Leg, type Request, type Route } from './route';

/**
 * Default walking pace for synthetic timing. The map stores metres only, so a
 * single accessible pace keeps wait/ETA figures deterministic; callers may
 * override per plan via `TimedRequest.speedMps`.
 */
export const DEFAULT_WALK_SPEED_MPS = 1.1;

/** A wait episode inserted at a registered safe waiting place before a signal leg. */
export type WaitStep = {
  id: string;
  placeId: string;
  placeName: string;
  waitNote?: string;
  /** The windowed signal crossing this wait is for. */
  edgeId: string;
  edgeName: string;
  /** Epoch ms when the traveller arrived at the waiting place. */
  arrivalAt: number;
  /** Epoch ms when the signal window opens (earliest crossing entry). */
  openAt: number;
  /** Epoch ms when the window closes (half-open end). */
  closeAt: number;
  /** Duration of the wait in milliseconds. */
  waitMs: number;
  /** Index of the route leg that is traversed after this wait. */
  legIndex: number;
};

export type GateFailureCode = 'no-window' | 'no-wait-place' | 'wait-limit';

/** Why a windowed signal arc could not be used at the label's arrival time. */
export type GateFailure = {
  code: GateFailureCode;
  edgeId: string;
  edgeName: string;
  placeId?: string;
  waitMs?: number;
  maxWaitMs?: number;
  at: number;
  message: string;
};

/** A distance-optimal legal route annotated with waits and clock times. */
export type TimedRoute = Route & {
  waits: WaitStep[];
  /** Total waiting across all episodes (ms). */
  waitMs: number;
  /** Total walking time across legs (ms), excluding waits. */
  travelMs: number;
  /** Planning clock reading (= `evaluatedAt`). */
  startedAt: number;
  /** Estimated arrival at the destination (epoch ms). */
  arrivedAt: number;
  maxWaitMs: number;
  speedMps: number;
};

export type TimedUnavailable = {
  kind: 'unavailable';
  cause: 'location' | 'blocked-position' | 'disconnected' | 'waiting';
  blocked: BlockedArc[];
  gateFailures: GateFailure[];
};

export type TimedRouteResult = TimedRoute | TimedUnavailable;

export type TimedRequest = Request & {
  /** Maximum allowed duration of any single wait episode (ms). */
  maxWaitMs: number;
  /** Optional walking pace in metres/second. */
  speedMps?: number;
};

type TimedLabel = {
  node: string;
  metres: number;
  /** Epoch ms at which the traveller reaches this node (after any waits). */
  arrivedAt: number;
  /** Cumulative wait ms along the label chain. */
  waitMs: number;
  previous?: TimedLabel;
  leg?: Leg;
  /** Wait incurred when entering this label through `leg`. */
  wait?: WaitStep;
};

/**
 * Time-aware counterpart of `plan`.
 *
 * Distance still wins among feasible routes (the baseline routing contract).
 * While relaxing an arc that is a time-windowed signal crossing, the signal is
 * evaluated at the *estimated crossing entry time*:
 *
 * - already open then → the leg is traversed immediately, no wait;
 * - closed → the route may wait only if the arc's approach node is a registered
 *   `waitable` place and the next opening is within `maxWaitMs`;
 * - otherwise the arc is dropped for that arrival time and the search finds a
 *   route that does not depend on missing the opening window.
 *
 * Structural/profile/closure restrictions are evaluated at the planning clock
 * reading exactly as in the baseline planner.
 */
export function planTimed(network: Network, request: TimedRequest): TimedRouteResult {
  const { origin, destination, profile, at } = request;
  const observations = request.observations.filter(row =>
    row.regionId === request.regionId && row.revision === request.revision);
  const maxWaitMs = Number.isFinite(request.maxWaitMs) && request.maxWaitMs >= 0
    ? request.maxWaitMs : Number.POSITIVE_INFINITY;
  const speedMps = typeof request.speedMps === 'number' &&
    Number.isFinite(request.speedMps) && request.speedMps > 0
    ? request.speedMps : DEFAULT_WALK_SPEED_MPS;

  const blocked = new Map<string, BlockedArc>();
  const gateFailures: GateFailure[] = [];
  const pending = new Map<string, TimedLabel>();

  const legTravelMs = (leg: Leg): number => (leg.metres / speedMps) * 1000;

  function canTravelNow(arc: Arc): boolean {
    const reasons = passability(arc, profile, observations, at);
    if (reasons.length > 0) blocked.set(arc.edge.id + '/' + arc.direction, { arc, reasons });
    return reasons.length === 0;
  }

  /**
   * Apply the signal schedule to `arc` when the traveller is ready to enter it
   * at `arrivedAt`. Returns the entry time and an optional wait step, or `null`
   * when the arc cannot be used under the waiting rules.
   */
  function gate(arc: Arc, arrivedAt: number): { entryAt: number; wait?: WaitStep } | null {
    const windows = arc.edge.signalWindows;
    if (arc.edge.crossing !== 'signal' || !windows || windows.length === 0) {
      return { entryAt: arrivedAt };
    }
    const entry = nextSignalEntry(windows, arrivedAt);
    if (!entry) {
      gateFailures.push({
        code: 'no-window', edgeId: arc.edge.id, edgeName: arc.edge.name, at: arrivedAt,
        message: `${arc.edge.name} signal has no later opening on the sample clock timeline.`,
      });
      return null;
    }
    if (entry.waitMs === 0) return { entryAt: arrivedAt };

    const place = network.places.get(arc.from);
    if (!place?.waitable) {
      gateFailures.push({
        code: 'no-wait-place', edgeId: arc.edge.id, edgeName: arc.edge.name,
        placeId: arc.from, at: arrivedAt, waitMs: entry.waitMs,
        message: `${arc.edge.name} is closed at the estimated crossing time, and ` +
          `${place?.name ?? arc.from} is not a registered place where waiting is allowed.`,
      });
      return null;
    }
    if (entry.waitMs > maxWaitMs) {
      gateFailures.push({
        code: 'wait-limit', edgeId: arc.edge.id, edgeName: arc.edge.name,
        placeId: place.id, at: arrivedAt, waitMs: entry.waitMs, maxWaitMs,
        message: `Waiting ${formatDurationMs(entry.waitMs)} at ${place.name} for the ${arc.edge.name} ` +
          `exceeds your ${formatDurationMs(maxWaitMs)} maximum wait.`,
      });
      return null;
    }

    const wait: WaitStep = {
      id: `${arc.edge.id}:${entry.window.startsAt}`,
      placeId: place.id,
      placeName: place.name,
      waitNote: place.waitNote,
      edgeId: arc.edge.id,
      edgeName: arc.edge.name,
      arrivalAt: arrivedAt,
      openAt: entry.window.startsAt,
      closeAt: entry.window.endsAt,
      waitMs: entry.waitMs,
      legIndex: -1,
    };
    return { entryAt: entry.entryAt, wait };
  }

  function startFromSegment(): void {
    if (origin.kind !== 'segment') return;
    const edge = network.segments.get(origin.edgeId);
    if (!edge || !Number.isFinite(origin.fraction) || origin.fraction <= 0 || origin.fraction >= 1) return;
    for (const arc of network.arcs(edge)) {
      if (!canTravelNow(arc)) continue;
      const leg = legFor(arc, origin.fraction);
      // The fix is already inside the segment: the signal's entry decision is in
      // the past and waiting is only legal at registered places, so the
      // remaining partial leg is timed from the current clock reading.
      pending.set(arc.to, {
        node: arc.to, metres: leg.metres, arrivedAt: at + legTravelMs(leg), waitMs: 0, leg,
      });
    }
  }

  if (origin.kind === 'lost' || !network.places.has(destination)) {
    return { kind: 'unavailable', cause: 'location', blocked: [], gateFailures: [] };
  }
  if (origin.kind === 'place' && network.places.has(origin.placeId)) {
    pending.set(origin.placeId, { node: origin.placeId, metres: 0, arrivedAt: at, waitMs: 0 });
  }
  startFromSegment();
  if (pending.size === 0) {
    return {
      kind: 'unavailable',
      cause: blocked.size > 0 ? 'blocked-position' : gateFailures.length > 0 ? 'waiting' : 'location',
      blocked: [...blocked.values()],
      gateFailures: dedupeFailures(gateFailures),
    };
  }

  const settled = new Set<string>();
  while (pending.size > 0) {
    let current: TimedLabel | undefined;
    for (const candidate of pending.values()) {
      if (!current || candidate.metres < current.metres ||
          (candidate.metres === current.metres && candidate.node < current.node)) current = candidate;
    }
    if (!current) break;
    if (current.node === destination) {
      const entries: { leg: Leg; wait?: WaitStep }[] = [];
      for (let cursor: TimedLabel | undefined = current; cursor?.leg; cursor = cursor.previous) {
        entries.push({ leg: cursor.leg, wait: cursor.wait });
      }
      entries.reverse();
      const legs = entries.map(entry => entry.leg);
      const waits: WaitStep[] = [];
      entries.forEach((entry, index) => {
        if (entry.wait) waits.push({ ...entry.wait, legIndex: index });
      });
      return {
        kind: 'route',
        regionId: request.regionId,
        revision: request.revision,
        origin,
        destination,
        profile,
        evaluatedAt: at,
        legs,
        metres: current.metres,
        waits,
        waitMs: current.waitMs,
        travelMs: Math.max(0, current.arrivedAt - at - current.waitMs),
        startedAt: at,
        arrivedAt: current.arrivedAt,
        maxWaitMs,
        speedMps,
      };
    }

    pending.delete(current.node);
    settled.add(current.node);
    for (const arc of network.outgoing(current.node)) {
      if (settled.has(arc.to) || !canTravelNow(arc)) continue;
      const gated = gate(arc, current.arrivedAt);
      if (!gated) continue;
      const leg = legFor(arc, arc.direction === 'forward' ? 0 : 1);
      const metres = current.metres + leg.metres;
      if (metres < (pending.get(arc.to)?.metres ?? Infinity)) {
        pending.set(arc.to, {
          node: arc.to,
          metres,
          arrivedAt: gated.entryAt + legTravelMs(leg),
          waitMs: current.waitMs + (gated.wait?.waitMs ?? 0),
          previous: current,
          leg,
          wait: gated.wait,
        });
      }
    }
  }

  return {
    kind: 'unavailable',
    cause: gateFailures.length > 0 ? 'waiting' : 'disconnected',
    blocked: [...blocked.values()],
    gateFailures: dedupeFailures(gateFailures),
  };
}

function dedupeFailures(failures: GateFailure[]): GateFailure[] {
  const seen = new Set<string>();
  const result: GateFailure[] = [];
  for (const failure of failures) {
    const key = `${failure.code}|${failure.edgeId}|${failure.waitMs ?? ''}|${failure.placeId ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(failure);
  }
  return result;
}

/**
 * Annotate an already planned baseline `Route` with waits and clock times using
 * the same signal/waiting rules as `planTimed`. Useful when a route was chosen
 * by the distance planner and its timing is then recomputed independently.
 * Returns the timing annotation, or a `{ failure }` object explaining why the
 * route cannot be timed within the waiting rules.
 */
export function timeRoute(network: Network, route: Route, options: {
  at: number;
  maxWaitMs: number;
  speedMps?: number;
}): { waits: WaitStep[]; waitMs: number; travelMs: number; arrivedAt: number; speedMps: number } | {
  failure: GateFailure;
} {
  const speedMps = typeof options.speedMps === 'number' &&
    Number.isFinite(options.speedMps) && options.speedMps > 0
    ? options.speedMps : DEFAULT_WALK_SPEED_MPS;
  const maxWaitMs = Number.isFinite(options.maxWaitMs) && options.maxWaitMs >= 0
    ? options.maxWaitMs : Number.POSITIVE_INFINITY;
  let t = options.at;
  const waits: WaitStep[] = [];
  let travelMs = 0;

  for (let index = 0; index < route.legs.length; index += 1) {
    const leg = route.legs[index]!;
    const startsAtNode = leg.fromFraction === 0 || leg.fromFraction === 1;
    if (startsAtNode && leg.arc.edge.crossing === 'signal' && leg.arc.edge.signalWindows?.length) {
      const entry = nextSignalEntry(leg.arc.edge.signalWindows, t);
      if (!entry) {
        return { failure: {
          code: 'no-window', edgeId: leg.arc.edge.id, edgeName: leg.arc.edge.name, at: t,
          message: 'signal has no later operating window',
        } };
      }
      if (entry.waitMs > 0) {
        const place = network.places.get(leg.arc.from);
        if (!place?.waitable) {
          return { failure: {
            code: 'no-wait-place', edgeId: leg.arc.edge.id, edgeName: leg.arc.edge.name,
            placeId: leg.arc.from, at: t, waitMs: entry.waitMs,
            message: 'approach is not a registered waiting place',
          } };
        }
        if (entry.waitMs > maxWaitMs) {
          return { failure: {
            code: 'wait-limit', edgeId: leg.arc.edge.id, edgeName: leg.arc.edge.name,
            placeId: place.id, at: t, waitMs: entry.waitMs, maxWaitMs,
            message: 'wait exceeds the maximum',
          } };
        }
        waits.push({
          id: `${leg.arc.edge.id}:${entry.window.startsAt}`, placeId: place.id, placeName: place.name,
          waitNote: place.waitNote, edgeId: leg.arc.edge.id, edgeName: leg.arc.edge.name,
          arrivalAt: t, openAt: entry.window.startsAt, closeAt: entry.window.endsAt,
          waitMs: entry.waitMs, legIndex: index,
        });
        t = entry.entryAt;
      }
    }
    const legMs = (leg.metres / speedMps) * 1000;
    travelMs += legMs;
    t += legMs;
  }

  return { waits, waitMs: waits.reduce((sum, wait) => sum + wait.waitMs, 0), travelMs, arrivedAt: t, speedMps };
}
