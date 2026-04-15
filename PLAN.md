# Implementation Plan — Kart Race Strategy App

## Problem Statement

A 2-person kart team competes in 3 × 60-minute endurance races with 30 shared joker laps (a shortcut saving ~5 seconds per lap). The driver in the kart needs glanceable joker instructions on a phone mounted on the steering wheel. The pit person (the other driver, currently not racing) monitors strategy, adjusts parameters, and can override recommendations from a phone or computer. Communication between pit and driver must be sub-second and survive disconnects/refreshes.

## Context

### Existing Codebase

The project has a working single-page kart dashboard (`index.html`) that:
- Connects to KartCommander live timing via WebSocket (`wss://kartcommander.motokaryplzen.cz/wss/screen_track`)
- Parses HTML fragments from WebSocket messages to extract driver data
- Displays last lap time (large), position, best lap, lap count
- Has green/red flash for improvement/slower laps
- Supports PWA mode (fullscreen on iOS), Wake Lock, auto-reconnect
- Is hosted on AWS S3 + CloudFront via SAM (`template.yaml`)
- Uses AWS profile `<your-profile>` in region `eu-central-1`

### KartCommander WebSocket Protocol

Connect to `wss://kartcommander.motokaryplzen.cz/wss/screen_track`, then send:
```json
{"track_id": 1, "screen_id": 3}
```

The server sends JSON messages whenever any kart crosses the finish line:
```json
{
  "results": "<HTML fragment with <tr> rows for all karts>",
  "race_vehicle_id": 384570,
  "race": { "started_at": 1776089414355 }
}
```

The `results` HTML contains `<tr>` rows (one per kart) with 5 `<td>` cells:
1. Name/position: position number, driver name as `"Name - <kart_number>"`, position change indicator
2. Best lap: kart's best lap time (CSS class `race-best` when also overall race best)
3. Last lap: most recent completed lap time (CSS class `personal-best` when also kart's personal best)
4. Lap count: number of completed laps
5. Gap: time gap to the leader (empty for P1)

Parsing notes:
- The `results` HTML is bare `<tr>` elements — must wrap in `<table>` before `DOMParser.parseFromString()`
- Position change spans in `cells[0]` contain `+1`/`-1` text — remove `.screen__track__results__position-change` and `.screen__track__results__position-wrapper` spans before extracting name
- `race.started_at` is Unix timestamp in milliseconds

Sample messages in `kartcommander-wss-sample-messages.jsonl`.

### Race Rules (from `kartmaraton-final-tactic.pm`)

- 3 × 60-minute races. Race ends at exactly 60:00; unfinished laps don't count.
- Ranking by total completed laps across all 3 races. Tie-break: average of per-race average lap times.
- 2 drivers per team. Mandatory driver swap once per race (roughly minutes 25-35). Swap lap is ~4-5s slower than normal, cannot include a joker.
- Joker laps: shortcut saving ~5s (actual varies per race). Can be taken consecutively. Cannot be taken in first 2 min (0:00-2:00) or last 2 min (58:00-60:00), or on swap lap.
- 30 jokers total across all 3 races. Per-race target is 10 but can go negative (only global 30 is hard limit).
- Track directions: Race 1 = standard (joker near lap END), Race 2 = counter (joker near lap START), Race 3 = standard (joker near lap END).
- Expected lap times: Race 1 ~41.3s, Race 2 ~42.2s, Race 3 ~41.4s.
- Kart swap on incident: team gets replacement kart with different number. Original stays on timing with no new laps. New kart starts from lap 1. Sum both.
- Double laps: timing sometimes misses a pass, reports ~2× normal time. Track manager later splits it. WebSocket then reports corrected lap count.

## Architecture

```
┌─────────────┐     KartCommander WSS     ┌─────────────┐
│ Driver Phone ├─────────────────────────►│ KartCommander│
│  (in kart)  │◄─────────────────────────┤   Server     │
└──────┬──────┘                           └──────┬───────┘
       │                                         │
       │ API GW WSS                              │ KartCommander WSS
       │                                         │
┌──────▼──────┐    ┌──────────┐           ┌──────▼──────┐
│  API Gateway │◄──►│  Lambda   │◄────────►│  Pit Phone  │
│  WebSocket   │    │ (route)   │  API GW  │  / Computer │
└──────────────┘    └─────┬────┘   WSS     └─────────────┘
                          │
                    ┌─────▼────┐
                    │ DynamoDB  │
                    │ (state)   │
                    └──────────┘
```

Both phones connect to KartCommander WSS and API Gateway WSS. Lambda handles all DynamoDB reads/writes. On any WebSocket connect/reconnect, Lambda pushes current state immediately.

### Data Flow and Deduplication

Both apps (driver + pit) send lap data to our API Gateway WSS for redundancy — if one disconnects, the other keeps capturing laps. Lambda deduplicates by using DynamoDB key `pk=SESSION#<sessionId>`, `sk=LAP#<raceNum>#<kartNumber>#<lapNumber>`. If both apps report the same lap, the second write is an idempotent overwrite of identical data. Lap history is rebuilt from these records, naturally deduplicated by key.

At least one app must be continuously connected to KartCommander WSS to capture individual lap times. If both briefly disconnect, the total lap count is recoverable (every WebSocket message includes it), but individual lap times for missed laps are lost. The median recalculates from whatever laps are available after reconnect.

### Session Management

A session spans the full race triple (all 3 races) since the 30-joker budget is shared across them. All DynamoDB records are scoped under a `sessionId`.

- Pit setup screen offers: "New Session" (creates fresh session, e.g. "Kartmaraton 2026-04-14"), list of existing sessions to resume, "Delete Session" to clean up test data.
- Within a session, pit starts Race 1, then Race 2, then Race 3. `jokersUsedPerRace` and lap histories for all races live under the same sessionId.
- Driver connects to a session by entering a session code or selecting from active sessions.
- Test sessions from practice are completely separate from the real event session.

### Files

- `index.html` — Driver view (existing, to be extended)
- `pit.html` — Pit view (new)
- `race-engine.js` — Shared race logic module (new)
- `template.yaml` — SAM template (existing, to be extended)
- `lambda/handler.py` — WebSocket Lambda handler (new)

### AWS Resources (eu-central-1, profile <your-profile>)

- S3 bucket: `<bucket>` (existing)
- CloudFront: `<dist-id>` (existing)
- API Gateway V2 WebSocket API (new)
- Lambda function, Python 3.11 (new)
- DynamoDB table (new)
- CloudWatch log group, 395-day retention (new)

---

## Task 1: API Gateway WebSocket + Lambda + DynamoDB Infrastructure

**Objective**: Add serverless real-time messaging backend to the SAM template.

1. Add DynamoDB table to `template.yaml`:
   - Table name: `kartarena-dashboard`
   - Partition key: `pk` (String)
   - Sort key: `sk` (String)
   - Key patterns:
     - `pk=CONN#<connectionId>`, `sk=CONN` — WebSocket connections with role and sessionId
     - `pk=SESSION#<sessionId>`, `sk=STATE` — race state for a session
     - `pk=SESSION#<sessionId>`, `sk=LAP#<raceNum>#<kartNumber>#<lapNumber>` — individual lap records (deduplicated by key)
     - `pk=SESSION#<sessionId>`, `sk=META` — session metadata (name, created timestamp)
   - TTL attribute: `ttl` (auto-expire stale connections)
   - Billing: PAY_PER_REQUEST

2. Add API Gateway V2 WebSocket API:
   - Route selection expression: `$request.body.action`
   - Routes: `$connect`, `$disconnect`, `$default`
   - All routes → single Lambda
   - Stage: `prod`, auto-deploy: true

3. Add Lambda function (`lambda/handler.py`, Python 3.11):
   - `$connect`: store connectionId + role (from query string `?role=driver|pit`) + sessionId, push current state
   - `$disconnect`: remove connectionId
   - `$default`: route by `action` field:
     - `updateState`: write state to DynamoDB, broadcast to all session connections
     - `recordLap`: write lap record with dedup key `LAP#<raceNum>#<kartNumber>#<lapNumber>`, broadcast updated lap list
     - `getState`: read state from DynamoDB, respond to caller
     - `listSessions`: return all sessions (for setup screen)
     - `createSession`: create new session metadata
     - `deleteSession`: delete all records under a sessionId
   - IAM: DynamoDB read/write + execute-api:ManageConnections

4. CloudWatch log group with 395-day retention for Lambda.

5. Name tags on all new resources that support tags.

6. Output: `WebSocketURL` (the `wss://` endpoint).

7. Deploy: `sam deploy --profile <your-profile> --region eu-central-1 --capabilities CAPABILITY_IAM --no-confirm-changeset`

---

## Task 2: Race State Engine (`race-engine.js`)

**Objective**: Shared JavaScript module with core race logic, used by both views.

### 2.1 Message Parser

Reuse `parseResults()` from `index.html`. Extract per kart: `kart`, `name`, `pos`, `best`, `last`, `laps`, `gap`. Also extract `race.started_at`.

### 2.2 Time Utilities

- `timeToMs(str)`: `"MM:SS.mmm"` → ms
- `msToTime(ms)`: ms → `"MM:SS.mmm"`
- `raceRemaining(startedAt)`: `3600000 - (Date.now() - startedAt)` in ms

### 2.3 Lap History and Classification

Each lap entry:
```js
{ lapNumber, timeMs, type, driver, raceTimeMs, kartNumber }
```
Types: `"normal"`, `"joker"`, `"swap"`, `"double"`, `"first"`

New lap detected when `laps` count increases vs previous message. Both apps detect and send `recordLap` to Lambda; deduplication happens server-side by key.

Classification rules (applied in order):
1. **First lap** (lapNumber === 1): always `"first"`, exclude from median
2. **Double lap** (timeMs > 1.7 × medianMs): `"double"`, exclude from median
3. **Swap lap** (timeMs > medianMs + 4000 AND raceTime between min 25-35 AND !swapDone): `"swap"`, set swapDone=true, reset median buffer
4. **Joker lap** (timeMs < medianMs - 3000): `"joker"`, exclude from median, increment jokersUsedThisRace
5. **Normal**: include in median

Before median is available, use expected lap time: Race 1: 41300ms, Race 2: 42200ms, Race 3: 41400ms.

### 2.4 Median Lap Time

`L_est` = median of max last 10 normal laps of current driver only. Reset on driver swap and kart swap. If empty, use expected lap time.

### 2.5 Joker Saving Estimation

`S_est` = `medianNormalMs - medianJokerMs` per race. Initial: 5000ms. Different per race.

### 2.6 Endgame Joker Calculation

Variables:
- `R` — remaining race time (ms): `3600000 - (Date.now() - race.started_at)`
- `N` — completed laps (from websocket; sum both karts if kart swap)
- `L_est` — estimated normal lap time (ms): median of last 10 normal laps (§2.4)
- `S_est` — estimated joker saving (ms): §2.5, initial 5000ms
- `D_est` — swap penalty (ms): observed swap lap time minus L_est; estimate 8000ms if not yet observed
- `J_used_race` — jokers used this race: count of `"joker"` laps
- `J_rem_total` — jokers remaining: `30 - sum(jokersUsedPerRace[i])`

Prediction:
```
R_effective = R
if (!swapDone) R_effective = R - D_est
N_0 = N + floor(R_effective / L_est)           // laps without jokers
N(j) = N + floor((R_effective + j × S_est) / L_est)  // laps with j jokers
```

Derivation: `k` normal + `j` joker laps fit in `R_effective` when `k×L_est + j×(L_est - S_est) ≤ R_effective`, giving `(k+j) ≤ (R_effective + j×S_est) / L_est`.

Find minimum `j` where `N(j) > N_0`. Constrained by:
- All j jokers must complete before 58:00: `j ≤ floor((3480000 - raceElapsed) / (L_est - S_est))`
- `j ≤ J_rem_total`
- Global: `J_rem_total - j ≥ sum(minJ_needed[future_races])`

Output: `endgameJokersNeeded`, `endgameStartTime` (race ms when sequence should begin).

### 2.7 Traffic Detection

ALL must be true:
- Gap to kart ahead < 1000ms
- Gap is shrinking vs previous message
- Last lap time > L_est

Recommend joker if: jokerAllowed (t between 2:00-58:00) AND J_available > 0 AND expected loss ≥ S_est/2.

### 2.8 Joker Recommendation Engine

Priority: 1) Endgame jokers (near endgameStartTime), 2) Traffic jokers, 3) Normal. Pit can override: forceJoker / forceNormal / auto.

Direction-aware timing:
- Races 1 & 3 (standard, joker near lap end): can update mid-lap
- Race 2 (counter, joker near lap start): pre-commit sequence before lap starts

### 2.9 Kart Swap Support

Pit enters new kart number → add to tracked list → sum laps from all karts → reset median buffer.

### 2.10 Lap Reclassification

Pit person can manually reclassify any lap (e.g. toggle normal↔joker) to correct auto-detection errors. On reclassification:
- Update the lap record in DynamoDB
- Recalculate joker count, median, and all dependent values (endgame jokers, traffic budget)
- Broadcast updated state to all connections

### 2.11 State Object

```js
{
  sessionId,                         // spans all 3 races
  sessionName,                       // e.g. "Kartmaraton 2026-04-14"
  currentRace,                       // 1, 2, or 3
  raceDirection,                     // "standard" or "counter"
  kartNumbers: ["45"],               // grows on kart swap
  raceStartedAt,                     // from websocket ms timestamp
  swapDone,                          // driver swap detected
  currentDriver,                     // 1 or 2
  jokersUsedPerRace: [0, 0, 0],      // index 0=race1, 1=race2, 2=race3
  jokerAdjustPerRace: [0, 0, 0],     // manual +1/-1 adjustments
  lapHistory: [],                    // per current race (rebuilt from DynamoDB LAP# records)
  overrideMode: "auto",             // "auto"|"forceJoker"|"forceNormal"
  jokerInstruction: {
    takeJoker,                       // boolean
    reason,                          // "endgame"|"traffic"|"override"|""
    sequenceTotal,                   // e.g. 3 for "take 3 jokers"
    sequenceCurrent                  // e.g. 1 for "this is joker 1 of 3"
  }
}
```

---

## Task 3: Driver View — Joker Instruction Display

**Objective**: Extend `index.html` with discreet joker instructions not readable by competitors.

1. Include `race-engine.js`.
2. Connect to API Gateway WSS with `?role=driver&session=<sessionId>`, auto-reconnect 3s. On connect, receive state.
3. Both apps send `recordLap` to API Gateway on new lap detection (redundancy; Lambda deduplicates).
4. Joker indicator: large green filled circle above/below lap time. Visible only when `takeJoker === true`. Hidden (not dimmed) when normal. Pulse animation on change.
5. Consecutive countdown: small `"2/3"` near green dot when `sequenceTotal > 1`.
6. Joker counters in left ~1/4 of screen: two numbers stacked, no labels. Top = endgame jokers remaining, bottom = traffic jokers available.
7. Direction timing: Races 1&3 (standard, joker near end) = update mid-lap. Race 2 (counter, joker near start) = pre-committed sequence shown before lap starts.
8. Keep existing: big lap time, green/red flash, info bar, wake lock, safe area, PWA, auto-reconnect.
9. Setup screen: kart number input + session selection (list active sessions or enter session code) + Start button.

---

## Task 4: Pit View (`pit.html`)

**Objective**: Full strategy dashboard for pit person.

1. Session management on setup screen:
   - "New Session" button: creates fresh session with a name (e.g. "Kartmaraton 2026-04-14")
   - List of existing sessions to resume
   - "Delete Session" button to clean up test data
2. Race setup within session: enter kart number (required each race), select race (1/2/3 → sets direction), connect.
3. Connect to KartCommander WSS + API Gateway WSS (`?role=pit&session=<sessionId>`).
4. Send `recordLap` to API Gateway on new lap detection (redundancy with driver app; Lambda deduplicates).
5. Live display: lap time, position, lap count (summed), gap ahead, gap behind, race timer (elapsed/remaining from `started_at`).
6. Joker budget panel:
   - Total remaining (of 30)
   - Endgame needed (auto-calculated)
   - Traffic available
   - Used this race / used per previous race
   - **+1 / -1 buttons** to manually adjust joker count for current race (corrects auto-detection errors)
7. Endgame prediction: "Need X endgame jokers", "Start at ~MM:SS", predicted laps with/without.
8. Recommendation: "JOKER (endgame)" / "JOKER (traffic)" / "NORMAL" with reasoning.
9. Override: Force JOKER / Force NORMAL / Auto buttons. State pushed via API GW → Lambda → DynamoDB → broadcast.
10. Lap history table:
    - Lap #, time, type (color-coded), median
    - **Tapping a lap's type toggles its classification** (e.g. normal↔joker) to correct auto-detection
    - Reclassification recalculates joker count, median, and all dependent values
    - Changes broadcast to all connections
11. Kart swap: input for new kart number mid-race.
12. Dark theme, responsive (phone + computer).

---

## Task 5: State Persistence and Multi-Device Sync

**Objective**: State survives refreshes, works across multiple devices.

1. Lambda writes full state to DynamoDB on every update (state changes + lap records).
2. On `$connect`, Lambda pushes current state including lap history rebuilt from LAP# records.
3. Clients hydrate UI from received state; `race-engine.js` recalculates computed values from lap history.
4. Cross-race: starting race 2/3 loads `jokersUsedPerRace` from previous races within the same session.
5. Multiple pit devices: last-write-wins, all connections receive broadcasts.
6. Manual joker adjustments (`jokerAdjustPerRace`) and lap reclassifications persist in DynamoDB and sync across all devices.

---

## Task 6: Deploy and End-to-End Test

1. All resources that support tags have `Name: kartarena-dashboard`.
2. CloudWatch log group: 395-day retention.
3. `sam validate` then `sam deploy --profile <your-profile> --region eu-central-1 --capabilities CAPABILITY_IAM --no-confirm-changeset`.
4. Upload: `index.html`, `pit.html`, `race-engine.js` to S3 with `--content-type`.
5. Invalidate CloudFront: `aws cloudfront create-invalidation --distribution-id <dist-id> --paths "/*" --profile <your-profile>`.
6. Update README.md with new architecture, URLs, deployment instructions.
