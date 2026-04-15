# Architecture

## System Overview

```mermaid
graph LR
    subgraph Clients
        D[Driver Phone<br/>index.html]
        P[Pit Phone/PC<br/>pit.html]
    end

    subgraph KartCommander
        KC[KartCommander<br/>WSS Server]
    end

    subgraph AWS
        CF[CloudFront + S3<br/>Static Files]
        APIGW[API Gateway<br/>WebSocket]
        L[Lambda<br/>handler.py]
        DDB[(DynamoDB<br/>kartarena-dashboard)]
    end

    D <-->|live timing| KC
    P <-->|live timing| KC
    D <-->|joker instructions| APIGW
    P <-->|state sync| APIGW
    APIGW <--> L
    L <--> DDB
    D -.->|load page| CF
    P -.->|load page| CF
```

```mermaid
sequenceDiagram
    participant KC as KartCommander
    participant Pit as Pit View
    participant API as API Gateway + Lambda
    participant DB as DynamoDB
    participant Drv as Driver View

    KC->>Pit: lap data (WSS)
    KC->>Drv: lap data (WSS)
    Pit->>API: recordLap
    Drv->>API: recordLap (redundant)
    API->>DB: put (dedup by key)
    
    Note over Pit: engine calculates<br/>endgame + recommendation
    
    Pit->>API: updateState (on instruction change)
    API->>DB: put state
    API->>Drv: broadcast state
    Note over Drv: show/hide green dot
```

## File Structure

```
index.html          Driver view (PWA, mounted on steering wheel)
pit.html            Pit view (strategy dashboard, phone or computer)
race-engine.js      Shared race logic (used by both views via <script>)
template.yaml       SAM template (S3, CloudFront, API GW, Lambda, DynamoDB)
lambda/handler.py   WebSocket Lambda handler
test/
  race-engine.test.js    Unit tests (Node.js + assert)
  test_handler.py        Lambda unit tests (pytest + moto)
  integration.py         Live API Gateway integration tests
  e2e.spec.js            Playwright browser tests
  mock-kc-server.js      Mock KartCommander WSS for manual/automated testing
```

## KartCommander WebSocket Protocol

Connect to `wss://kartcommander.motokaryplzen.cz/wss/screen_track`, send `{"track_id": 1, "screen_id": 3}`.

Server sends a JSON message whenever any kart crosses the finish line:
```json
{
  "results": "<HTML fragment with <tr> rows for all karts>",
  "race_vehicle_id": 384570,
  "race": { "started_at": 1776089414355 }
}
```

The `results` HTML contains `<tr>` rows with `data-race-vehicle-id` attribute and 5 `<td>` cells: name/position, best lap, last lap, lap count, gap to leader.

### Parsing Gotchas

- **Bare `<tr>` elements**: Must wrap in `<table>` before `DOMParser.parseFromString()`, otherwise the browser strips table elements per HTML spec.
- **Position change text**: `cells[0]` contains `+1`/`-1` text from position change spans. Remove `.screen__track__results__position-change` and `.screen__track__results__position-wrapper` spans before extracting the kart number.
- **Kart identification**: Use `race_vehicle_id` from the message matched against `data-race-vehicle-id` on `<tr>` rows to identify which kart triggered the message. Do NOT use lap count comparison — it fails when multiple karts have the same count.
- **Gap field**: The gap-to-leader in the HTML is unreliable. Gaps are computed from finish line crossing timestamps instead (see Crossing-Based Gaps below).

## Data Flow

### Lap Recording (Redundancy + Deduplication)

Both driver and pit apps detect new laps from KartCommander messages and send `recordLap` to our API Gateway. Lambda deduplicates by DynamoDB key `pk=SESSION#<id>`, `sk=LAP#<raceNum>#<kartNumber>#<lapNumber>`. The second write is an idempotent overwrite.

This ensures laps are captured even if one app disconnects. At least one app must be connected to KartCommander to capture individual lap times. If both briefly disconnect, total lap count is recoverable (every message includes it) but individual lap times for missed laps are lost.

### State Sync

Pit writes state changes via API Gateway → Lambda → DynamoDB → broadcast to all connections. State is only sent on explicit actions (overrides, joker adjustments, kart swap, instruction changes) — NOT on every KC message, to avoid feedback loops.

On any WebSocket connect/reconnect, Lambda pushes current state from DynamoDB immediately.

### Crossing-Based Gaps

Gap to kart ahead/behind is computed from finish line crossing timestamps, not from the HTML gap field. Each KC message triggers a `_recordCrossing(kart, Date.now())` for the kart identified by `race_vehicle_id`. "Kart ahead" means the kart that physically crossed the line just before us (not standings position — track order differs from standings due to jokers and lapped karts).

## DynamoDB Schema

Single table `kartarena-dashboard` with `pk` (String) + `sk` (String):

| Pattern | Purpose |
|---|---|
| `pk=CONN#<connectionId>`, `sk=CONN` | WebSocket connection (role, sessionId, TTL) |
| `pk=SESSION#<sessionId>`, `sk=META` | Session metadata (name, created timestamp) |
| `pk=SESSION#<sessionId>`, `sk=STATE` | Race state (current race, joker counts, overrides) |
| `pk=SESSION#<sessionId>`, `sk=LAP#<race>#<kart>#<lap>` | Individual lap record (deduplicated by key) |

## Session Management

A session spans all 3 races (the 30-joker budget is shared). When starting race 2 or 3, the pit view loads state from DynamoDB first (to get `jokersUsedPerRace` from previous races), then calls `startRace()` which preserves cross-race data while resetting race-specific fields.

## Race Engine (`race-engine.js`)

### Lap Classification (applied in order)

1. **First** (`lapNumber === 1`): Exclude from median
2. **Double** (`timeMs > 1.7 × median`): Timing missed a pass, exclude from median
3. **Swap** (`timeMs > median + 4s`, race time 25-35 min, swap not done): Driver change, resets median buffer
4. **Joker** (`timeMs < median - 3s`): Shortcut taken, exclude from median
5. **Normal**: Include in median

### Median Calculation

Median of max last 10 normal laps of the current driver only. Resets on driver swap and kart swap. Falls back to expected lap time per race (41.3s / 42.2s / 41.4s) when no data.

### Endgame Joker Calculation

```
R_effective = remaining_time - (swap_penalty if swap not done)
N_0 = current_laps + floor(R_effective / L_est)
N(j) = current_laps + floor((R_effective + j × S_est) / L_est)
needed = minimum j where N(j) > N_0
```

Constrained by: jokers must complete before 58:00, global budget of 30, per-race target of 10.

**Stability**: `R_effective` is snapshotted at each lap completion (`_lastLapRemainingMs`), not recalculated from `Date.now()`. This prevents the prediction from oscillating between laps. It only updates when our kart actually crosses the finish line.

### Joker Budget

- 30 total across 3 races (hard limit)
- Per-race target: 10 (soft limit, can go negative)
- `trafficAvailable = min(10, globalRemaining + usedThisRace) - usedThisRace - endgameNeeded`
- Manual +1/-1 adjustments tracked in `jokerAdjustPerRace` (corrects auto-detection errors)
- Pit can reclassify any lap type (e.g. normal↔joker) which recalculates all dependent values

### Traffic Detection

All conditions must be true:
- Gap to kart physically ahead < 1 second (from crossing timestamps)
- Gap is shrinking vs previous lap
- Last lap was slower than median

### Recommendation Priority

1. Override (force joker / force normal) — always wins
2. Endgame — when race time reaches calculated start time
3. Traffic — when conditions met and budget allows
4. Normal — default

Endgame recommendation triggers automatically every 500ms from the pit view timer. When the instruction changes, state is pushed to the driver immediately.

## Driver View Design

- **Joker indicator**: Large green dot (no text) — not readable by competitors behind
- **Consecutive countdown**: Small "2/3" near the dot
- **Joker counters**: Left 1/4 of screen, same font size as lap time, pale colors (`#554400` amber, `#1a3a55` blue) — barely visible from distance
- **Direction-aware timing**: Races 1&3 (standard, joker near lap end) can update mid-lap. Race 2 (counter, joker near lap start) pre-commits the sequence.
- **Safe areas**: `viewport-fit=cover` + `env(safe-area-inset-*)` padding for iOS PWA mode

## DynamoDB Number Serialization

Lambda uses `json.dumps(default=str)` which converts DynamoDB `Decimal` values to strings. The client's `loadState()` must coerce all numeric fields back with `Number()`:
- `jokersUsedPerRace`, `jokerAdjustPerRace` → `.map(Number)`
- `currentRace` → `Number()`
- Lap `timeMs` in `_rebuildBuffers` → `Number()`

This was a source of multiple bugs (string concatenation instead of addition, wrong median from string sorting).

## Development Practices

### Test-First Bug Fixing

When a bug is reported or discovered:
1. Write a failing test that reproduces the bug
2. Run it to confirm it fails
3. Fix the code
4. Run it to confirm it passes
5. Run the full suite to check for regressions

### Test Layers

| Layer | What it tests | Speed |
|---|---|---|
| `race-engine.test.js` (60 tests) | Core logic: parsing, classification, median, endgame formula, budget, traffic | <1s |
| `test_handler.py` (10 tests) | Lambda: connect/disconnect, dedup, state CRUD, broadcast, stale cleanup | ~90s (moto) |
| `integration.py` (7 tests) | Live API Gateway: session lifecycle, broadcast, dedup | ~5s |
| `e2e.spec.js` (29 tests) | Full browser: UI rendering, user interactions, live race simulation, multi-client, endgame correctness | ~50s |

### Mock KartCommander Server

`test/mock-kc-server.js` simulates a full race with configurable speed:
- `--speed 1` (default): real-time, 60-minute race
- `--speed 10`: 6-minute race (good for observing endgame behavior)
- `--speed 30`: 2-minute race (quick smoke test)

Both Playwright E2E tests and manual testing use this mock. The E2E tests run their own embedded fast mock (150ms per crossing).

### Avoiding Feedback Loops

`updateStrategy()` in the pit view must NOT call `sendState()` unconditionally — this creates a broadcast loop (pit sends → Lambda broadcasts → pit receives → pit sends again). State is only sent on:
- Explicit user actions (override buttons, joker +1/-1, kart swap)
- Joker instruction changes (detected by comparing `takeJoker` before/after)

### AWS Resource Conventions

- All taggable resources have `Name: kartarena-dashboard`
- CloudWatch log retention: 400 days
- DynamoDB: PAY_PER_REQUEST billing
- Lambda: Python 3.11
- Region: eu-central-1
