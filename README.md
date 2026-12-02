# TrailKind

TrailKind is a small Expo app for planning and following accessible walks on a locally saved street network. The areas, field conditions and coordinates are synthetic. The app replays local metre-based fixes through the same projection and routing logic used by the location controls. It does not request device GPS permissions.

## Run

Use Node 22.14 or later.

```sh
npm install
npm run typecheck
npm test
npm run build
npm start
```

Scan the Expo QR code on a device with a matching SDK 54 client or start an emulator. `npm run web` runs the same screen in a browser. `npm run build` exports the web bundle to `dist`. Dependency installation uses the npm registry. After installation, the route tests need no service or network.

## Try a walk

1. Download Riverside from the sample catalogue. Select the Tram stop and Library with the Manual wheelchair profile. The initial route should show Platform walk, East ramp and Library walk, for 109 m. Switch to Gentler slopes to see a route via Meadow bend and a signal crossing.
2. **Time-limited signals and waiting.** The Library crossing signal only phases during half-open UTC windows (`09:20–09:52`, `10:07–10:25`, `11:00–11:20` on the sample day). At the default 10:00 clock the Gentler slopes route reaches the amber **Signal corner** waiting refuge shortly before the 10:07 opening, so the panel shows a wait of about 5 minutes at that registered safe place, the signal window, the total wait against your limit, and the estimated arrival. Switch the maximum wait to **5 min** and the signal route is rejected: the planner uses the 194 m route via Courtyard path instead, which needs no signal window. Advance the sample clock to 10:15 and the crossing is open at the estimated crossing time, so the Meadow route returns with no wait. Advance to 10:30 and the next opening is 11:00 (beyond the 15 min cap), so the Courtyard route is chosen again.
3. Select Work offline, return to Manual wheelchair, and start the walk. Pick Midpoint · East ramp in Location samples. Guidance should show the remaining half of East ramp toward Upper landing and then Library walk.
4. In Field closures, choose East ramp, enter a reason, select 15 min, and record it. The route stops at the current position and shows the closure reason. The map and route list give no reverse guidance. Use the Upper landing fix to verify a new legal start. Alternatively, stay at the midpoint and advance the clock 15 minutes so the closure expires and forward guidance resumes.
5. Return to the Tram stop fix with the closure still active to use the meadow detour (which now also times the Library crossing wait). Withdraw the closure to restore the ramp route. End the walk, download Pine Grove after re-enabling the catalogue, and reopen both saved areas offline.

The source is embedded for repeatable download and connection-loss demonstrations. Work offline gates that source. Downloaded maps and field records are stored in AsyncStorage. The active walk and controlled clock reset when the app restarts, and stored closure windows continue to refer to the same synthetic clock timeline. The default clock is June 16, 2025 at 10:00 UTC.

## Routing contracts

- Grades are signed in the mapped forward direction and negate on permitted reverse arcs. Surface, signal, physical breaks and closures are hard restrictions. The shortest legal distance wins.
- Field closures have half-open windows, begin inclusive and end exclusive. The baseline `plan`/`preview`/`resume` evaluates the whole route at the current clock reading and recomputes on location, profile and observation changes.
- A fix can locate a junction, a fraction inside a segment, or an unconfirmed position. Interior starts can only use legally traversable remaining portions, including direction restrictions. Full closures at the current segment suspend directions until there is a valid position or the closure ends.
- Saved areas are self-contained. Observations are attached to a particular area revision and segment ID. Field records survive region removal.
- **Time-limited signal crossings.** A `signal` segment may carry `signalWindows: { startsAt, endsAt }[]` on the same absolute epoch timeline as observations (half-open). Places may be flagged `waitable` (with an optional `waitNote`) to register a real place where stopping is allowed; the map marks them amber. `planTimed` / `previewTimed` / `resumeTimed` (`src/journey/timed.ts`, `src/rules/signals.ts`) keep distance as the objective but carry clock time along the route at a walking pace (`DEFAULT_WALK_SPEED_MPS`, overridable per request). A windowed signal is judged at the estimated entry time of its leg: open then means immediate passage; closed means a wait is inserted only when the arc's approach node is `waitable` and the wait for the next opening is within `maxWaitMs` (each episode, inclusive boundary). Arcs that would require waiting at a non-registered place, exceed the cap, or have no later window are dropped for that arrival time, so the search selects a route that does not miss the opening window; the result carries `waits` (place, duration, opening/closing times, leg index), `waitMs`, `travelMs` and `arrivedAt`. Any position, clock, profile, observation or wait-limit change recomputes the remaining journey through `resumeTimed`. `timeRoute` annotates an existing baseline `Route` with the same rules. Regions carrying the new optional fields are validated and persist through the same install/storage path; regions without them keep the always-open signal behaviour.
