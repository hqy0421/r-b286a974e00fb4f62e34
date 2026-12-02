import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SignalWindow } from '../src/graph/network';
import { RegionSource, demoClock, type Region } from '../src/pack/catalog';
import { InstalledRegions, toNetwork, validateRegion, type DeviceStorage } from '../src/pack/installed';
import type { Observation } from '../src/field/observations';
import { profiles } from '../src/rules/passability';
import { formatDurationMs, nextSignalEntry, signalIsOpen, signalWindowOpen } from '../src/rules/signals';
import { begin, preview, previewTimed, relocate, resumeTimed } from '../src/journey/session';
import { planTimed, timeRoute, type TimedRouteResult } from '../src/journey/timed';
import { plan } from '../src/journey/route';

class MemoryStorage implements DeviceStorage {
  private readonly data = new Map<string, string>();
  async getItem(key: string) { return this.data.get(key) ?? null; }
  async setItem(key: string, value: string) { this.data.set(key, value); }
  async removeItem(key: string) { this.data.delete(key); }
}

const base = demoClock; // 2025-06-16 10:00 UTC, identical to the workflow suite clock
const minute = 60_000;
const wheelchair = profiles[0]!;
const gentle = profiles[1]!;
const speedOne = { maxWaitMs: 600_000, speedMps: 1 } as const;

async function riverside(): Promise<{ region: Region; network: ReturnType<typeof toNetwork> }> {
  const region = validateRegion(await new RegionSource().fetch('riverside'));
  return { region, network: toNetwork(region) };
}

function legIds(result: { kind: string; legs?: { arc: { edge: { id: string }; direction: string } }[] }): string[] {
  assert.equal(result.kind, 'route');
  return result.legs!.map(leg => leg.arc.edge.id + '/' + leg.arc.direction);
}

test('signal windows use half-open boundaries and resolve the next opening', () => {
  const windows: SignalWindow[] = [
    { startsAt: 1_000, endsAt: 2_000 },
    { startsAt: 5_000, endsAt: 6_000 },
  ];
  assert.equal(signalWindowOpen(windows[0]!, 1_000), true);   // begin inclusive
  assert.equal(signalWindowOpen(windows[0]!, 2_000), false); // end exclusive
  assert.equal(signalIsOpen(windows, 1_500), true);
  assert.equal(signalIsOpen(windows, 2_000), false);
  assert.equal(nextSignalEntry(windows, 1_500)?.waitMs, 0);
  const closed = nextSignalEntry(windows, 2_000);
  assert.equal(closed?.entryAt, 5_000);
  assert.equal(closed?.waitMs, 3_000);
  assert.equal(nextSignalEntry(windows, 6_000), null);
  // Windows need not be sorted.
  assert.equal(nextSignalEntry([...windows].reverse(), 2_000)?.waitMs, 3_000);
  assert.equal(formatDurationMs(303_000), '5 min 3 s');
  assert.equal(formatDurationMs(45_000), '45 s');
  assert.equal(formatDurationMs(60_000), '1 min');
});

test('Riverside ships time-limited signal windows at a registered waiting place and persists them', async () => {
  const { region } = await riverside();
  const crossing = region.segments.find(edge => edge.id === 'crossing')!;
  assert.equal(crossing.crossing, 'signal');
  assert.ok(crossing.signalWindows && crossing.signalWindows.length === 3);
  assert.deepEqual(crossing.signalWindows, [
    { startsAt: base - 40 * minute, endsAt: base - 8 * minute },
    { startsAt: base + 7 * minute, endsAt: base + 25 * minute },
    { startsAt: base + 60 * minute, endsAt: base + 80 * minute },
  ]);
  assert.equal(region.places.find(place => place.id === 'corner')?.waitable, true);
  assert.ok(region.places.find(place => place.id === 'corner')?.waitNote);
  assert.equal(region.places.find(place => place.id === 'library')?.waitable, true);

  const storage = new MemoryStorage();
  const store = new InstalledRegions(storage);
  await store.download(new RegionSource(), 'riverside');
  const reopened = await new InstalledRegions(storage).read();
  const saved = reopened[0]!;
  assert.deepEqual(
    saved.segments.find(edge => edge.id === 'crossing')?.signalWindows,
    crossing.signalWindows,
  );
  assert.equal(saved.places.find(place => place.id === 'corner')?.waitable, true);
});

test('at 10:00 the gentle route keeps the signal crossing but waits at Signal corner with exact timing', async () => {
  const { region, network } = await riverside();
  const result = previewTimed(region, network, 'station', 'library', gentle, [], base, speedOne);
  assert.deepEqual(legIds(result), ['meadow-walk/forward', 'greenway/forward', 'crossing/forward']);
  assert.equal(result.kind, 'route');
  if (result.kind !== 'route') throw new Error('expected a route');
  assert.equal(result.metres, 173);
  assert.equal(result.waits.length, 1);
  const wait = result.waits[0]!;
  assert.equal(wait.placeId, 'corner');
  assert.equal(wait.placeName, 'Signal corner');
  assert.equal(wait.legIndex, 2); // wait belongs to the Library crossing leg
  // 117 m of approach at 1 m/s reaches the corner at base + 117 s; the next
  // window opens at base + 7 min → 303 s of waiting.
  assert.equal(wait.arrivalAt, base + 117_000);
  assert.equal(wait.openAt, base + 7 * minute);
  assert.equal(wait.closeAt, base + 25 * minute);
  assert.equal(wait.waitMs, 303_000);
  assert.equal(result.waitMs, 303_000);
  assert.equal(result.travelMs, 173_000);
  assert.equal(result.arrivedAt, base + 476_000); // 117 walk + 303 wait + 56 crossing
});

test('a signal already open at the estimated crossing time needs no wait and keeps ETA', async () => {
  const { region, network } = await riverside();
  const result = previewTimed(region, network, 'station', 'library', gentle, [],
    base + 10 * minute, speedOne);
  assert.equal(result.kind, 'route');
  if (result.kind !== 'route') throw new Error('expected a route');
  assert.deepEqual(result.legs.map(leg => leg.arc.edge.id), ['meadow-walk', 'greenway', 'crossing']);
  assert.equal(result.waits.length, 0);
  assert.equal(result.waitMs, 0);
  assert.equal(result.arrivedAt, base + 10 * minute + 173_000);
});

test('a wait above the cap makes the signal route lose to the no-window courtyard route', async () => {
  const { region, network } = await riverside();
  const rejected = previewTimed(region, network, 'station', 'library', gentle, [], base,
    { maxWaitMs: 4 * minute, speedMps: 1 });
  assert.deepEqual(legIds(rejected), [
    'meadow-walk/forward', 'greenway/forward', 'courtyard/reverse', 'library-walk/forward',
  ]);
  assert.equal(rejected.kind, 'route');
  if (rejected.kind !== 'route') throw new Error('expected the courtyard alternative');
  assert.equal(rejected.metres, 194);
  assert.equal(rejected.waits.length, 0);
  assert.equal(rejected.arrivedAt, base + 194_000);

  // The cap is inclusive at exactly the required wait.
  const boundary = previewTimed(region, network, 'station', 'library', gentle, [], base,
    { maxWaitMs: 303_000, speedMps: 1 });
  assert.equal(boundary.kind, 'route');
  if (boundary.kind !== 'route') throw new Error('expected the boundary cap to accept the wait');
  assert.equal(boundary.waits[0]?.waitMs, 303_000);
});

test('advancing the clock past the window re-evaluates and avoids the route that misses the opening', async () => {
  const { region, network } = await riverside();
  // 10:30 is after the 10:07–10:25 window; the next opening is 11:00, a 28+ min
  // wait even though the cap is 15 min.
  const result = previewTimed(region, network, 'station', 'library', gentle, [],
    base + 30 * minute, { maxWaitMs: 15 * minute, speedMps: 1 });
  assert.deepEqual(legIds(result), [
    'meadow-walk/forward', 'greenway/forward', 'courtyard/reverse', 'library-walk/forward',
  ]);
});

test('resuming after a position fix or clock change recomputes remaining waits and arrival', async () => {
  const { region, network } = await riverside();
  const planned = previewTimed(region, network, 'station', 'library', gentle, [], base, speedOne);
  assert.equal(planned.kind, 'route');
  const guidance = begin(planned as Extract<TimedRouteResult, { kind: 'route' }>);

  // New position: the Signal corner junction itself.
  const atCorner = relocate(network, guidance, { x: 69, y: 28, accuracy: 3 });
  assert.deepEqual(atCorner.position, { kind: 'place', placeId: 'corner' });
  const fromCorner = resumeTimed(region, network, atCorner, gentle, [], base, speedOne);
  assert.equal(fromCorner.kind, 'route');
  if (fromCorner.kind !== 'route') throw new Error('expected route');
  assert.deepEqual(fromCorner.legs.map(leg => leg.arc.edge.id), ['crossing']);
  assert.equal(fromCorner.waits[0]?.waitMs, 7 * minute); // 10:00 → 10:07
  assert.equal(fromCorner.arrivedAt, base + 7 * minute + 56_000);

  // Same corner, clock moved inside the window → no wait, earlier arrival.
  const later = resumeTimed(region, network, atCorner, gentle, [], base + 10 * minute, speedOne);
  assert.equal(later.kind, 'route');
  if (later.kind !== 'route') throw new Error('expected route');
  assert.equal(later.waits.length, 0);
  assert.equal(later.arrivedAt, base + 10 * minute + 56_000);

  // New position: halfway along Greenway. Remaining approach is 26.5 m, so the
  // wait shrinks by exactly that walking time; the arrival at the window
  // opening (and therefore at the destination) is unchanged.
  const midGreenway = relocate(network, guidance, { x: 47.5, y: 32.5, accuracy: 3 });
  assert.deepEqual(midGreenway.position, { kind: 'segment', edgeId: 'greenway', fraction: 0.5 });
  const fromMid = resumeTimed(region, network, midGreenway, gentle, [], base, speedOne);
  assert.equal(fromMid.kind, 'route');
  if (fromMid.kind !== 'route') throw new Error('expected route');
  assert.deepEqual(fromMid.legs.map(leg => leg.arc.edge.id + '/' + leg.arc.direction),
    ['greenway/forward', 'crossing/forward']);
  assert.equal(fromMid.waits[0]?.waitMs, 393_500); // 420 s − 26.5 s
  assert.equal(fromMid.arrivedAt, base + 476_000);

  // Lowering the cap mid-walk reroutes the remaining journey via Courtyard.
  const capped = resumeTimed(region, network, atCorner, gentle, [], base,
    { maxWaitMs: 4 * minute, speedMps: 1 });
  assert.deepEqual(legIds(capped), ['courtyard/reverse', 'library-walk/forward']);
});

function tinyRegion(waitableApproach: boolean, windows: SignalWindow[]): Region {
  return {
    id: 'tiny', revision: 1, name: 'Tiny',
    places: [
      { id: 'a', name: 'Start', x: 0, y: 0, destination: true },
      { id: 'w', name: 'Wait corner', x: 10, y: 0, destination: false, waitable: waitableApproach },
      { id: 'd', name: 'Destination', x: 20, y: 0, destination: true },
    ],
    segments: [
      { id: 'aw', name: 'Approach', from: 'a', to: 'w', metres: 10, slope: 0, direction: 'both',
        surface: 'paved', crossing: 'none', broken: false, surveyedOn: '2025-06-10' },
      { id: 'sd', name: 'Window signal', from: 'w', to: 'd', metres: 10, slope: 0, direction: 'both',
        surface: 'paved', crossing: 'signal', broken: false, surveyedOn: '2025-06-10', signalWindows: windows },
    ],
  };
}

test('a windowed signal only permits waiting at a registered place within the cap', () => {
  const futureWindow: SignalWindow[] = [{ startsAt: base + 60 * minute, endsAt: base + 80 * minute }];

  // Legal wait at the waitable corner within a generous cap.
  const okRegion = tinyRegion(true, futureWindow);
  const okNetwork = toNetwork(okRegion);
  const ok = planTimed(okNetwork, {
    regionId: 'tiny', revision: 1, origin: { kind: 'place', placeId: 'a' }, destination: 'd',
    profile: wheelchair, observations: [], at: base, maxWaitMs: 4_000_000, speedMps: 1,
  });
  assert.equal(ok.kind, 'route');
  if (ok.kind !== 'route') throw new Error('expected route');
  assert.equal(ok.waits.length, 1);
  assert.equal(ok.waits[0]!.placeId, 'w');
  assert.equal(ok.waits[0]!.waitMs, 3_590_000); // 60 min − 10 s approach
  assert.equal(ok.arrivedAt, base + 60 * minute + 10_000);

  // Cap too small → the gated arc is dropped and no alternative exists.
  const capped = planTimed(okNetwork, {
    regionId: 'tiny', revision: 1, origin: { kind: 'place', placeId: 'a' }, destination: 'd',
    profile: wheelchair, observations: [], at: base, maxWaitMs: 10 * minute, speedMps: 1,
  });
  assert.equal(capped.kind, 'unavailable');
  if (capped.kind !== 'unavailable') throw new Error('expected unavailable');
  assert.equal(capped.cause, 'waiting');
  assert.equal(capped.gateFailures[0]?.code, 'wait-limit');

  // Approach is not a registered waiting place → waiting is impossible.
  const noWaitPlace = planTimed(toNetwork(tinyRegion(false, futureWindow)), {
    regionId: 'tiny', revision: 1, origin: { kind: 'place', placeId: 'a' }, destination: 'd',
    profile: wheelchair, observations: [], at: base, maxWaitMs: 4_000_000, speedMps: 1,
  });
  assert.equal(noWaitPlace.kind, 'unavailable');
  if (noWaitPlace.kind !== 'unavailable') throw new Error('expected unavailable');
  assert.equal(noWaitPlace.cause, 'waiting');
  assert.equal(noWaitPlace.gateFailures[0]?.code, 'no-wait-place');

  // No later window on the timeline.
  const pastOnly = planTimed(toNetwork(tinyRegion(true, [
    { startsAt: base - 120 * minute, endsAt: base - 60 * minute },
  ])), {
    regionId: 'tiny', revision: 1, origin: { kind: 'place', placeId: 'a' }, destination: 'd',
    profile: wheelchair, observations: [], at: base, maxWaitMs: 4_000_000, speedMps: 1,
  });
  assert.equal(pastOnly.kind, 'unavailable');
  if (pastOnly.kind !== 'unavailable') throw new Error('expected unavailable');
  assert.equal(pastOnly.gateFailures[0]?.code, 'no-window');

  // Arriving inside the window crosses immediately even with a tight cap.
  const openNow = planTimed(toNetwork(tinyRegion(true, futureWindow)), {
    regionId: 'tiny', revision: 1, origin: { kind: 'place', placeId: 'a' }, destination: 'd',
    profile: wheelchair, observations: [], at: base + 61 * minute, maxWaitMs: 0, speedMps: 1,
  });
  assert.equal(openNow.kind, 'route');
  if (openNow.kind !== 'route') throw new Error('expected route');
  assert.equal(openNow.waits.length, 0);
  assert.equal(openNow.arrivedAt, base + 61 * minute + 20_000);
});

test('region validation rejects malformed signal schedules and waiting flags', () => {
  const good = tinyRegion(true, [{ startsAt: base, endsAt: base + minute }]);
  assert.doesNotThrow(() => validateRegion(good));

  const badWindow = { ...good, segments: good.segments.map(edge =>
    edge.id === 'sd' ? { ...edge, signalWindows: [{ startsAt: base + 10, endsAt: base }] } : edge) };
  assert.throws(() => validateRegion(badWindow), /signal operating window/i);

  const onPlainCrossing = { ...good, segments: good.segments.map(edge =>
    edge.id === 'sd' ? { ...edge, crossing: 'none' as const } : edge) };
  assert.throws(() => validateRegion(onPlainCrossing), /Signal windows require a signal crossing/i);

  const badFlag = { ...good, places: good.places.map(place =>
    place.id === 'w' ? { ...place, waitable: 'yes' as unknown as boolean } : place) };
  assert.throws(() => validateRegion(badFlag), /waiting place flag/i);
});

test('timed planning honours active field closures while adding signal waits', async () => {
  const { region, network } = await riverside();
  const rampClosure: Observation = {
    id: 'riverside/1/ramp/1', regionId: 'riverside', revision: 1, edgeId: 'ramp',
    note: 'Ramp barrier', startsAt: base, endsAt: base + 15 * minute,
  };
  const result = previewTimed(region, network, 'station', 'library', wheelchair,
    [rampClosure], base, speedOne);
  assert.equal(result.kind, 'route');
  if (result.kind !== 'route') throw new Error('expected route');
  const ids = result.legs.map(leg => leg.arc.edge.id + '/' + leg.arc.direction);
  assert.ok(ids.includes('crossing/forward'));
  assert.ok(!ids.includes('ramp/forward'));
  assert.equal(result.waits[0]?.placeId, 'corner');
});

test('timeRoute annotates a baseline distance-planned route with the same waits', async () => {
  const { region, network } = await riverside();
  const baseline = preview(region, network, 'station', 'library', gentle, [], base);
  assert.equal(baseline.kind, 'route');
  if (baseline.kind !== 'route') throw new Error('expected baseline route');
  const timed = timeRoute(network, baseline, { at: base, maxWaitMs: 600_000, speedMps: 1 });
  assert.ok('waits' in timed);
  if (!('waits' in timed)) throw new Error('expected timing annotation');
  assert.equal(timed.waits.length, 1);
  assert.equal(timed.waits[0]!.waitMs, 303_000);
  assert.equal(timed.arrivedAt, base + 476_000);

  // The lower-level `plan` entry remains the unchanged baseline contract.
  const direct = plan(network, {
    regionId: region.id, revision: region.revision,
    origin: { kind: 'place', placeId: 'station' }, destination: 'library',
    profile: gentle, observations: [], at: base,
  });
  assert.equal(direct.kind, 'route');
  assert.deepEqual(legIds(direct), ['meadow-walk/forward', 'greenway/forward', 'crossing/forward']);
});
