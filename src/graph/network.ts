export type Point = Readonly<{ x: number; y: number }>;
export type Place = Point & {
  id: string;
  name: string;
  destination: boolean;
  /** A registered place where a traveller may safely stop and wait (e.g. a refuge). */
  waitable?: boolean;
  /** Optional human-readable description of the waiting facility. */
  waitNote?: string;
};
export type Direction = 'forward' | 'reverse';
export type Surface = 'paved' | 'firm' | 'loose';
export type Crossing = 'none' | 'marked' | 'signal';
/**
 * A half-open operating window for a time-limited crossing signal, on the same
 * absolute synthetic clock timeline as field observations: open when
 * `startsAt <= at < endsAt` (epoch milliseconds UTC).
 */
export type SignalWindow = { startsAt: number; endsAt: number };
export type Segment = {
  id: string;
  name: string;
  from: string;
  to: string;
  metres: number;
  slope: number;
  direction: 'both' | Direction;
  surface: Surface;
  crossing: Crossing;
  broken: boolean;
  surveyedOn: string;
  /**
   * When present and non-empty on a `signal` crossing, the pedestrian signal is
   * only open during these windows. Absent/empty means the signal is open at
   * all times (the baseline behaviour).
   */
  signalWindows?: readonly SignalWindow[];
};
export type Arc = {
  edge: Segment;
  from: string;
  to: string;
  direction: Direction;
  slope: number;
};

export class Network {
  readonly places: ReadonlyMap<string, Place>;
  readonly segments: ReadonlyMap<string, Segment>;
  private readonly exits: ReadonlyMap<string, readonly Arc[]>;

  constructor(places: readonly Place[], segments: readonly Segment[]) {
    this.places = new Map(places.map(place => [place.id, place]));
    this.segments = new Map(segments.map(edge => [edge.id, edge]));
    const exits = new Map<string, Arc[]>();
    for (const edge of segments) {
      for (const arc of this.arcs(edge)) {
        const list = exits.get(arc.from) ?? [];
        list.push(arc);
        exits.set(arc.from, list);
      }
    }
    this.exits = exits;
  }

  outgoing(place: string): readonly Arc[] {
    return this.exits.get(place) ?? [];
  }

  arcs(edge: Segment): Arc[] {
    const arcs: Arc[] = [];
    if (edge.direction !== 'reverse') {
      arcs.push({ edge, from: edge.from, to: edge.to, direction: 'forward', slope: edge.slope });
    }
    if (edge.direction !== 'forward') {
      arcs.push({ edge, from: edge.to, to: edge.from, direction: 'reverse', slope: -edge.slope });
    }
    return arcs;
  }
}
