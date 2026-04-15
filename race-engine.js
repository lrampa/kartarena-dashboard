/* race-engine.js — Shared race logic for kartarena-dashboard */

const RACE_DURATION_MS = 3600000;
const JOKER_BLOCKED_START_MS = 120000;
const JOKER_BLOCKED_END_MS = 3480000;
const TOTAL_JOKERS = 30;
const INITIAL_JOKER_SAVING_MS = 5000;
const EXPECTED_LAP_MS = [0, 41300, 42200, 41400]; // index 1-3
const RACE_DIRECTIONS = [null, "standard", "counter", "standard"];
const SWAP_MIN_MS = 25 * 60000;
const SWAP_MAX_MS = 35 * 60000;

/* --- Time utilities --- */

function timeToMs(t) {
  if (!t || t === "--:--.---") return null;
  const m = t.match(/(?:(\d+):)?(\d+)[.:](\d+)/);
  if (!m) return null;
  return (parseInt(m[1] || "0") * 60000) +
         (parseInt(m[2]) * 1000) +
         parseInt(m[3].padEnd(3, "0").slice(0, 3));
}

function msToTime(ms) {
  if (ms == null || ms < 0) return "--:--.---";
  const mins = Math.floor(ms / 60000);
  const secs = Math.floor((ms % 60000) / 1000);
  const frac = ms % 1000;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(frac).padStart(3, "0")}`;
}

function raceElapsedMs(startedAt) {
  return Date.now() - startedAt;
}

function raceRemainingMs(startedAt) {
  return RACE_DURATION_MS - raceElapsedMs(startedAt);
}

/* --- HTML parser --- */

function parseResults(html) {
  const doc = new DOMParser().parseFromString("<table>" + html + "</table>", "text/html");
  const rows = doc.querySelectorAll("tr");
  const drivers = [];
  let pos = 0;
  for (const row of rows) {
    const cells = row.querySelectorAll("td");
    if (cells.length < 4) continue;
    pos++;
    const cell0 = cells[0].cloneNode(true);
    cell0.querySelectorAll(".screen__track__results__position-change").forEach(el => el.remove());
    cell0.querySelectorAll(".screen__track__results__position-wrapper").forEach(el => el.remove());
    const rawName = cell0.textContent.trim();
    const kartMatch = rawName.match(/-\s*(\d+)\s*$/);
    drivers.push({
      name: rawName,
      kart: kartMatch ? kartMatch[1] : "",
      raceVehicleId: row.getAttribute("data-race-vehicle-id") || "",
      best: cells.length > 1 ? cells[1].textContent.trim() : "",
      last: cells.length > 2 ? cells[2].textContent.trim() : "",
      laps: cells.length > 3 ? parseInt(cells[3].textContent.trim()) || 0 : 0,
      gap: cells.length > 4 ? cells[4].textContent.trim() : "",
      pos,
    });
  }
  return drivers;
}

/* --- Median calculation --- */

function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/* --- Race Engine --- */

class RaceEngine {
  constructor() {
    this.reset();
  }

  reset() {
    this.state = {
      sessionId: "",
      sessionName: "",
      currentRace: 1,
      raceDirection: "standard",
      kartNumbers: [],
      raceStartedAt: null,
      swapDone: false,
      currentDriver: 1,
      jokersUsedPerRace: [0, 0, 0],
      jokerAdjustPerRace: [0, 0, 0],
      lapHistory: [],
      overrideMode: "auto",
      jokerInstruction: { takeJoker: false, reason: "", sequenceTotal: 0, sequenceCurrent: 0 },
    };
    this._normalLapsBuffer = [];
    this._jokerLapsBuffer = [];
    this._prevLapCounts = {};
    this._crossings = []; // [{kart, time}] — rolling finish line crossings
  }

  loadState(state, laps) {
    Object.assign(this.state, state);
    // Coerce arrays from DynamoDB (may arrive as strings due to Decimal serialization)
    this.state.jokersUsedPerRace = (this.state.jokersUsedPerRace || [0, 0, 0]).map(Number);
    this.state.jokerAdjustPerRace = (this.state.jokerAdjustPerRace || [0, 0, 0]).map(Number);
    this.state.currentRace = Number(this.state.currentRace) || 1;
    this.state.lapHistory = laps || [];
    this._rebuildBuffers();
  }

  startRace(raceNum, kartNumber, sessionId, sessionName) {
    this.state.currentRace = raceNum;
    this.state.raceDirection = RACE_DIRECTIONS[raceNum];
    this.state.kartNumbers = [kartNumber];
    this.state.raceStartedAt = null;
    this.state.swapDone = false;
    this.state.currentDriver = 1;
    this.state.lapHistory = [];
    this.state.overrideMode = "auto";
    this.state.jokerInstruction = { takeJoker: false, reason: "", sequenceTotal: 0, sequenceCurrent: 0 };
    this.state.sessionId = sessionId || this.state.sessionId;
    this.state.sessionName = sessionName || this.state.sessionName;
    this._normalLapsBuffer = [];
    this._jokerLapsBuffer = [];
    this._prevLapCounts = {};
    this._crossings = [];
    this._lastLapRemainingMs = null; // snapshot of remaining time at last lap completion
  }

  addKart(kartNumber) {
    if (!this.state.kartNumbers.includes(kartNumber)) {
      this.state.kartNumbers.push(kartNumber);
      this._normalLapsBuffer = [];
    }
  }

  /* Process a KartCommander websocket message. Returns new lap or null. */
  processMessage(msg) {
    const drivers = parseResults(msg.results);
    if (msg.race && msg.race.started_at && !this.state.raceStartedAt) {
      this.state.raceStartedAt = msg.race.started_at;
    }

    // Find our kart(s)
    const myDrivers = drivers.filter(d => this.state.kartNumbers.includes(d.kart));
    if (!myDrivers.length) return { drivers, myDriver: null, newLap: null };

    // Use the first kart that has new data (primary kart)
    const primary = myDrivers[0];

    // Record finish line crossing for the kart that triggered this message
    const rvid = String(msg.race_vehicle_id || "");
    const crossedKart = drivers.find(d => d.raceVehicleId === rvid);
    if (crossedKart) {
      this._recordCrossing(crossedKart.kart, Date.now());
    }

    // Detect new lap from any of our karts
    let newLap = null;
    for (const d of myDrivers) {
      const prevCount = this._prevLapCounts[d.kart] || 0;
      if (d.laps > prevCount && d.last) {
        const lapTimeMs = timeToMs(d.last);
        // Deduplicate: skip if this lap is already in history
        const isDup = this.state.lapHistory.some(l => l.kartNumber === d.kart && l.lapNumber === d.laps);
        if (lapTimeMs != null && !isDup) {
          const elapsed = this.state.raceStartedAt ? raceElapsedMs(this.state.raceStartedAt) : 0;
          newLap = {
            raceNum: this.state.currentRace,
            kartNumber: d.kart,
            lapNumber: d.laps,
            timeMs: lapTimeMs,
            raceTimeMs: elapsed,
            driver: this.state.currentDriver,
            type: this._classifyLap(lapTimeMs, elapsed, d.laps),
          };
          this._applyLap(newLap);
          // Snapshot remaining time for stable endgame calculation
          if (this.state.raceStartedAt) {
            this._lastLapRemainingMs = raceRemainingMs(this.state.raceStartedAt);
          }
        }
      }
      this._prevLapCounts[d.kart] = d.laps;
    }

    this._currentDrivers = drivers;

    return { drivers, myDriver: primary, newLap };
  }

  /* --- Lap classification --- */

  _classifyLap(timeMs, raceTimeMs, lapNumber) {
    const med = this.getMedianLapMs();
    if (lapNumber === 1) return "first";
    if (timeMs > med * 1.7) return "double";
    if (timeMs > med + 4000 && raceTimeMs >= SWAP_MIN_MS && raceTimeMs <= SWAP_MAX_MS && !this.state.swapDone) return "swap";
    if (timeMs < med - 3000) return "joker";
    return "normal";
  }

  _applyLap(lap) {
    this.state.lapHistory.push(lap);
    if (lap.type === "swap") {
      this.state.swapDone = true;
      this.state.currentDriver = this.state.currentDriver === 1 ? 2 : 1;
      this._normalLapsBuffer = [];
      this._jokerLapsBuffer = [];
    } else if (lap.type === "normal") {
      this._normalLapsBuffer.push(lap.timeMs);
      if (this._normalLapsBuffer.length > 10) this._normalLapsBuffer.shift();
    } else if (lap.type === "joker") {
      this._jokerLapsBuffer.push(lap.timeMs);
      this.state.jokersUsedPerRace[this.state.currentRace - 1]++;
    }
  }

  _rebuildBuffers() {
    this._normalLapsBuffer = [];
    this._jokerLapsBuffer = [];
    // Find the last swap in current race to only use post-swap laps
    const laps = this.state.lapHistory;
    let startIdx = 0;
    for (let i = laps.length - 1; i >= 0; i--) {
      if (laps[i].type === "swap") { startIdx = i + 1; break; }
    }
    for (let i = startIdx; i < laps.length; i++) {
      const t = Number(laps[i].timeMs);
      if (laps[i].type === "normal") {
        this._normalLapsBuffer.push(t);
        if (this._normalLapsBuffer.length > 10) this._normalLapsBuffer.shift();
      } else if (laps[i].type === "joker") {
        this._jokerLapsBuffer.push(t);
      }
    }
  }

  reclassifyLap(lapIndex, newType) {
    const lap = this.state.lapHistory[lapIndex];
    if (!lap) return;
    const oldType = lap.type;
    lap.type = newType;
    // Recalculate joker counts from scratch
    this.state.jokersUsedPerRace[this.state.currentRace - 1] =
      this.state.lapHistory.filter(l => l.type === "joker").length;
    this._rebuildBuffers();
    return { oldType, newType };
  }

  /* --- Computed values --- */

  getMedianLapMs() {
    const med = median(this._normalLapsBuffer);
    return med || EXPECTED_LAP_MS[this.state.currentRace] || 41500;
  }

  getJokerSavingMs() {
    const jokerMed = median(this._jokerLapsBuffer);
    if (jokerMed == null) return INITIAL_JOKER_SAVING_MS;
    return Math.max(0, this.getMedianLapMs() - jokerMed);
  }

  getTotalLaps() {
    // Sum laps from all tracked karts (from last known websocket data)
    let total = 0;
    for (const kart of this.state.kartNumbers) {
      total += this._prevLapCounts[kart] || 0;
    }
    return total;
  }

  getJokersUsedThisRace() {
    return this.state.jokersUsedPerRace[this.state.currentRace - 1]
         + this.state.jokerAdjustPerRace[this.state.currentRace - 1];
  }

  getJokersRemaining() {
    const used = this.state.jokersUsedPerRace.reduce((a, b) => a + b, 0)
               + this.state.jokerAdjustPerRace.reduce((a, b) => a + b, 0);
    return TOTAL_JOKERS - used;
  }

  /* --- Endgame calculation --- */

  calcEndgame() {
    if (!this.state.raceStartedAt) return { needed: 0, startTimeMs: 0, lapsWithout: 0, lapsWith: 0 };

    // Use snapshotted remaining time from last lap completion for stability
    // Falls back to live time if no laps recorded yet
    const R = this._lastLapRemainingMs != null ? this._lastLapRemainingMs : raceRemainingMs(this.state.raceStartedAt);
    const L = this.getMedianLapMs();
    const S = this.getJokerSavingMs();
    const D = this.state.swapDone ? 0 : 8000;
    const Reff = Math.max(0, R - D);
    const N = this.getTotalLaps();
    const N0 = N + Math.floor(Reff / L);

    const elapsed = this.state.raceStartedAt ? (RACE_DURATION_MS - R) : 0;
    const jRem = this.getJokersRemaining();
    const maxJBeforeDeadline = (L > S) ? Math.max(0, Math.floor((JOKER_BLOCKED_END_MS - elapsed) / (L - S))) : 0;

    let minJ = 0;
    for (let j = 1; j <= Math.min(jRem, maxJBeforeDeadline, 30); j++) {
      const Nj = N + Math.floor((Reff + j * S) / L);
      if (Nj > N0) { minJ = j; break; }
    }

    const lapsWith = minJ > 0 ? N + Math.floor((Reff + minJ * S) / L) : N0;

    // When should endgame jokers start? They need minJ laps before 58:00
    let startTimeMs = 0;
    if (minJ > 0) {
      const timeNeeded = minJ * (L - S);
      startTimeMs = JOKER_BLOCKED_END_MS - timeNeeded;
    }

    return { needed: minJ, startTimeMs, lapsWithout: N0, lapsWith };
  }

  /* --- Finish line crossing tracking --- */

  _recordCrossing(kart, time) {
    this._crossings.push({ kart, time });
    // Keep last 200 crossings to avoid unbounded growth
    if (this._crossings.length > 200) this._crossings = this._crossings.slice(-200);
  }

  /* Get gap to the kart that physically crossed the line just before us.
     Returns {kart, gapMs} or null. */
  getGapAhead() {
    const myKarts = new Set(this.state.kartNumbers);
    // Find our most recent crossing
    let myIdx = -1;
    for (let i = this._crossings.length - 1; i >= 0; i--) {
      if (myKarts.has(this._crossings[i].kart)) { myIdx = i; break; }
    }
    if (myIdx <= 0) return null;
    // The crossing just before ours (by any other kart)
    for (let i = myIdx - 1; i >= 0; i--) {
      if (!myKarts.has(this._crossings[i].kart)) {
        return { kart: this._crossings[i].kart, gapMs: this._crossings[myIdx].time - this._crossings[i].time };
      }
    }
    return null;
  }

  /* Get gap to the kart that physically crossed the line just after us.
     Returns {kart, gapMs} or null. */
  getGapBehind() {
    const myKarts = new Set(this.state.kartNumbers);
    // Find our most recent crossing
    let myIdx = -1;
    for (let i = this._crossings.length - 1; i >= 0; i--) {
      if (myKarts.has(this._crossings[i].kart)) { myIdx = i; break; }
    }
    if (myIdx < 0 || myIdx >= this._crossings.length - 1) return null;
    for (let i = myIdx + 1; i < this._crossings.length; i++) {
      if (!myKarts.has(this._crossings[i].kart)) {
        return { kart: this._crossings[i].kart, gapMs: this._crossings[i].time - this._crossings[myIdx].time };
      }
    }
    return null;
  }

  /* Get previous gap-ahead (from the crossing before our most recent one). */
  _getPrevGapAhead() {
    const myKarts = new Set(this.state.kartNumbers);
    // Find our second-most-recent crossing
    let count = 0, myIdx = -1;
    for (let i = this._crossings.length - 1; i >= 0; i--) {
      if (myKarts.has(this._crossings[i].kart)) {
        count++;
        if (count === 2) { myIdx = i; break; }
      }
    }
    if (myIdx <= 0) return null;
    for (let i = myIdx - 1; i >= 0; i--) {
      if (!myKarts.has(this._crossings[i].kart)) {
        return { kart: this._crossings[i].kart, gapMs: this._crossings[myIdx].time - this._crossings[i].time };
      }
    }
    return null;
  }

  /* --- Traffic detection --- */

  detectTraffic(myDriver) {
    if (!myDriver) return false;

    const gapAhead = this.getGapAhead();
    if (!gapAhead || gapAhead.gapMs >= 1000) return false;

    // Check if gap is shrinking
    const prevGap = this._getPrevGapAhead();
    if (prevGap && gapAhead.gapMs >= prevGap.gapMs) return false;

    // Check if last lap was slower than median
    const lastMs = timeToMs(myDriver.last);
    if (lastMs == null || lastMs <= this.getMedianLapMs()) return false;

    return true;
  }

  /* --- Joker recommendation --- */

  getRecommendation(myDriver) {
    if (this.state.overrideMode === "forceJoker") {
      return { takeJoker: true, reason: "override" };
    }
    if (this.state.overrideMode === "forceNormal") {
      return { takeJoker: false, reason: "override" };
    }

    if (!this.state.raceStartedAt) return { takeJoker: false, reason: "" };

    const elapsed = raceElapsedMs(this.state.raceStartedAt);
    const jokerAllowed = elapsed >= JOKER_BLOCKED_START_MS && elapsed <= JOKER_BLOCKED_END_MS;
    if (!jokerAllowed) return { takeJoker: false, reason: "" };
    if (this.getJokersRemaining() <= 0) return { takeJoker: false, reason: "" };

    // Endgame check
    const eg = this.calcEndgame();
    if (eg.needed > 0 && elapsed >= eg.startTimeMs) {
      const used = this.state.jokerInstruction.sequenceCurrent || 0;
      return {
        takeJoker: true,
        reason: "endgame",
        sequenceTotal: eg.needed,
        sequenceCurrent: used + 1,
      };
    }

    // Traffic check
    if (myDriver && this.detectTraffic(myDriver)) {
      const S = this.getJokerSavingMs();
      const lastMs = timeToMs(myDriver.last);
      const med = this.getMedianLapMs();
      if (lastMs && (lastMs - med) >= S / 2) {
        return { takeJoker: true, reason: "traffic" };
      }
    }

    return { takeJoker: false, reason: "" };
  }

  updateJokerInstruction(myDriver) {
    const rec = this.getRecommendation(myDriver);
    this.state.jokerInstruction = {
      takeJoker: rec.takeJoker,
      reason: rec.reason || "",
      sequenceTotal: rec.sequenceTotal || 0,
      sequenceCurrent: rec.sequenceCurrent || 0,
    };
    return this.state.jokerInstruction;
  }

  /* --- Joker budget breakdown --- */

  getJokerBudget() {
    const PER_RACE_TARGET = 10;
    const eg = this.calcEndgame();
    const remaining = this.getJokersRemaining();
    const usedThisRace = this.getJokersUsedThisRace();
    const endgameNeeded = eg.needed;
    // Race 3: use all remaining jokers. Races 1-2: soft cap of 10.
    const isLastRace = this.state.currentRace === 3;
    const raceAllowance = isLastRace
      ? remaining + usedThisRace
      : Math.min(PER_RACE_TARGET, remaining + usedThisRace);
    const raceRemaining = Math.max(0, raceAllowance - usedThisRace);
    const trafficAvailable = Math.max(0, raceRemaining - endgameNeeded);
    return {
      totalRemaining: remaining,
      endgameNeeded,
      trafficAvailable,
      usedThisRace,
      usedPerRace: this.state.jokersUsedPerRace.map(
        (v, i) => v + this.state.jokerAdjustPerRace[i]
      ),
    };
  }

  adjustJokerCount(delta) {
    this.state.jokerAdjustPerRace[this.state.currentRace - 1] += delta;
  }
}

// Export for both module and script-tag usage
if (typeof module !== "undefined") module.exports = { RaceEngine, parseResults, timeToMs, msToTime, raceElapsedMs, raceRemainingMs };
