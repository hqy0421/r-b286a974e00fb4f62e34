import type { Network } from '../graph/network';
import type { Region } from '../pack/catalog';
import { forRegion, type Observation } from '../field/observations';
import { locate, type Fix, type Position } from '../locate/project';
import type { Profile } from '../rules/passability';
import { plan, type Route, type RouteResult } from './route';
import { planTimed, type TimedRouteResult } from './timed';

/** Timing preferences for the time-aware planner. `maxWaitMs` caps each wait episode. */
export type TimingOptions = { maxWaitMs: number; speedMps?: number };

export type Guidance = {
  regionId: string;
  revision: number;
  destination: string;
  position: Position;
  fix: Fix | null;
};

export function begin(route: Route): Guidance {
  return {
    regionId: route.regionId, revision: route.revision, destination: route.destination,
    position: route.origin, fix: null,
  };
}

export function relocate(network: Network, guidance: Guidance, fix: Fix): Guidance {
  return { ...guidance, fix, position: locate(network, fix) };
}

export function preview(region: Region, network: Network, origin: string, destination: string,
                        profile: Profile, records: readonly Observation[], at: number): RouteResult {
  return plan(network, {
    regionId: region.id, revision: region.revision, origin: { kind: 'place', placeId: origin },
    destination, profile, observations: forRegion(records, region), at,
  });
}

export function resume(region: Region, network: Network, guidance: Guidance,
                       profile: Profile, records: readonly Observation[], at: number): RouteResult {
  if (guidance.regionId !== region.id || guidance.revision !== region.revision) {
    return { kind: 'unavailable', cause: 'location', blocked: [] };
  }
  return plan(network, {
    regionId: region.id, revision: region.revision, origin: guidance.position,
    destination: guidance.destination, profile, observations: forRegion(records, region), at,
  });
}

/** Time-aware preview from a selectable place, including bounded signal waits. */
export function previewTimed(region: Region, network: Network, origin: string, destination: string,
                             profile: Profile, records: readonly Observation[], at: number,
                             timing: TimingOptions): TimedRouteResult {
  return planTimed(network, {
    regionId: region.id, revision: region.revision, origin: { kind: 'place', placeId: origin },
    destination, profile, observations: forRegion(records, region), at,
    maxWaitMs: timing.maxWaitMs, speedMps: timing.speedMps,
  });
}

/**
 * Time-aware replan from the guidance's current projected position. Called on
 * every position/clock/profile/wait-limit change so the remaining journey's
 * waits and arrival time are re-estimated against the signal windows.
 */
export function resumeTimed(region: Region, network: Network, guidance: Guidance,
                            profile: Profile, records: readonly Observation[], at: number,
                            timing: TimingOptions): TimedRouteResult {
  if (guidance.regionId !== region.id || guidance.revision !== region.revision) {
    return { kind: 'unavailable', cause: 'location', blocked: [], gateFailures: [] };
  }
  return planTimed(network, {
    regionId: region.id, revision: region.revision, origin: guidance.position,
    destination: guidance.destination, profile, observations: forRegion(records, region), at,
    maxWaitMs: timing.maxWaitMs, speedMps: timing.speedMps,
  });
}
