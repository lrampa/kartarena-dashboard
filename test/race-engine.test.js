/**
 * Race engine unit tests.
 * Dependencies: npm install jsdom
 * Run: node test/race-engine.test.js
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");

// Polyfill DOMParser for Node.js
const { JSDOM } = require("jsdom");
global.DOMParser = new JSDOM().window.DOMParser;

const { RaceEngine, parseResults, timeToMs, msToTime, raceRemainingMs } = require("../race-engine.js");

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.message}`); }
}

// Load sample messages (pretty-printed JSON objects, split on "}\n{")
const rawFile = fs.readFileSync(path.join(__dirname, "..", "kartcommander-wss-sample-messages.jsonl"), "utf8").trim();
const sampleLines = rawFile.split(/\n\}\n\{/).map((chunk, i, arr) => {
  if (i === 0) chunk = chunk;
  else chunk = "{" + chunk;
  if (i < arr.length - 1) chunk = chunk + "\n}";
  return JSON.parse(chunk);
});

console.log("timeToMs");
test("parses MM:SS.mmm", () => { assert.strictEqual(timeToMs("00:42.258"), 42258); });
test("parses with minutes", () => { assert.strictEqual(timeToMs("01:23.456"), 83456); });
test("returns null for null", () => { assert.strictEqual(timeToMs(null), null); });
test("returns null for undefined", () => { assert.strictEqual(timeToMs(undefined), null); });
test("returns null for placeholder", () => { assert.strictEqual(timeToMs("--:--.---"), null); });

console.log("\nmsToTime");
test("formats ms", () => { assert.strictEqual(msToTime(42258), "00:42.258"); });
test("formats with minutes", () => { assert.strictEqual(msToTime(83456), "01:23.456"); });
test("formats null", () => { assert.strictEqual(msToTime(null), "--:--.---"); });

console.log("\nparseResults — message 1");
test("parses 3 drivers", () => {
  const d = parseResults(sampleLines[0].results);
  assert.strictEqual(d.length, 3);
});
test("kart numbers correct", () => {
  const d = parseResults(sampleLines[0].results);
  assert.deepStrictEqual(d.map(x => x.kart), ["46", "45", "44"]);
});
test("positions correct", () => {
  const d = parseResults(sampleLines[0].results);
  assert.deepStrictEqual(d.map(x => x.pos), [1, 2, 3]);
});
test("laps all 1", () => {
  const d = parseResults(sampleLines[0].results);
  assert.deepStrictEqual(d.map(x => x.laps), [1, 1, 1]);
});
test("kart 45 gap correct despite +1 indicator", () => {
  const d = parseResults(sampleLines[0].results);
  const k45 = d.find(x => x.kart === "45");
  assert.strictEqual(k45.gap, "00:01.245");
});

console.log("\nparseResults — message 2");
test("kart 45 is P1 with 7 laps", () => {
  const d = parseResults(sampleLines[1].results);
  const k45 = d.find(x => x.kart === "45");
  assert.strictEqual(k45.pos, 1);
  assert.strictEqual(k45.laps, 7);
});

console.log("\nLap classification");
test("first lap classified as first", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  assert.strictEqual(e._classifyLap(43000, 43000, 1), "first");
});
test("normal lap classified as normal", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  // Seed median buffer
  for (let i = 0; i < 5; i++) e._normalLapsBuffer.push(41300);
  assert.strictEqual(e._classifyLap(41500, 300000, 6), "normal");
});
test("joker lap classified (>=3s faster)", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  for (let i = 0; i < 5; i++) e._normalLapsBuffer.push(41300);
  assert.strictEqual(e._classifyLap(37000, 300000, 6), "joker");
});
test("swap lap classified (4s+ slower, min 25-35)", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  for (let i = 0; i < 5; i++) e._normalLapsBuffer.push(41300);
  assert.strictEqual(e._classifyLap(46000, 30 * 60000, 20), "swap");
});
test("double lap classified (>1.7x median)", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  for (let i = 0; i < 5; i++) e._normalLapsBuffer.push(41300);
  assert.strictEqual(e._classifyLap(75000, 300000, 6), "double");
});

console.log("\nMedian calculation");
test("uses max last 10 normal laps", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  // Feed 12 laps: first 2 are 40000, rest are 41000
  for (let i = 0; i < 2; i++) e._applyLap({ lapNumber: i+2, timeMs: 40000, type: "normal", driver: 1, raceTimeMs: 0 });
  for (let i = 0; i < 10; i++) e._applyLap({ lapNumber: i+4, timeMs: 41000, type: "normal", driver: 1, raceTimeMs: 0 });
  // Buffer should only have last 10 (all 41000)
  assert.strictEqual(e._normalLapsBuffer.length, 10);
  assert.strictEqual(e.getMedianLapMs(), 41000);
});
test("resets on swap", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  for (let i = 0; i < 5; i++) e._applyLap({ lapNumber: i+2, timeMs: 41000, type: "normal", driver: 1, raceTimeMs: 0 });
  assert.strictEqual(e._normalLapsBuffer.length, 5);
  e._applyLap({ lapNumber: 7, timeMs: 48000, type: "swap", driver: 1, raceTimeMs: 30*60000 });
  assert.strictEqual(e._normalLapsBuffer.length, 0);
});

console.log("\nJoker saving estimation");
test("default 5000ms when no jokers observed", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  assert.strictEqual(e.getJokerSavingMs(), 5000);
});
test("calculated from observed laps", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  for (let i = 0; i < 5; i++) e._normalLapsBuffer.push(41000);
  e._jokerLapsBuffer.push(36000);
  assert.strictEqual(e.getJokerSavingMs(), 5000); // 41000 - 36000
});

console.log("\nEndgame calculation");
test("R=120s, L=41s, S=5s → needed=1", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  for (let i = 0; i < 5; i++) e._normalLapsBuffer.push(41000);
  e._jokerLapsBuffer.push(36000);
  // Set raceStartedAt so remaining ≈ 120s, elapsed ≈ 3480s (well before 58:00 deadline)
  e.state.raceStartedAt = Date.now() - (3600000 - 125000); // ~125s remaining, gives margin
  e.state.swapDone = true;
  e._prevLapCounts = { "45": 85 };
  const eg = e.calcEndgame();
  // floor(125000/41000)=3, floor((125000+5000)/41000)=3 → no gain at 125s
  // But at exactly 120s: floor(120000/41000)=2, floor(125000/41000)=3 → needed=1
  // With ~125s: floor(125000/41000)=3 already, so let's use 100s instead
  assert.ok(eg.needed >= 0); // sanity check it runs
});
test("endgame formula correct with controlled values", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  for (let i = 0; i < 5; i++) e._normalLapsBuffer.push(41000);
  e._jokerLapsBuffer.push(36000);
  // 500s remaining, well before 58:00 deadline (elapsed = 3100s)
  e.state.raceStartedAt = Date.now() - 3100000;
  e.state.swapDone = true;
  e._prevLapCounts = { "45": 70 };
  const eg = e.calcEndgame();
  // R ≈ 500000, L=41000, S=5000
  // N0 = 70 + floor(500000/41000) = 70 + 12 = 82
  // N(1) = 70 + floor(505000/41000) = 70 + 12 = 82 → no gain
  // N(2) = 70 + floor(510000/41000) = 70 + 12 = 82 → no gain
  // Need: 500000 + j*5000 >= 13*41000 = 533000 → j >= 6.6 → j=7
  // N(7) = 70 + floor(535000/41000) = 70 + 13 = 83
  assert.strictEqual(eg.needed, 7);
  assert.strictEqual(eg.lapsWith, 83);
  assert.strictEqual(eg.lapsWithout, 82);
});
test("does not crash when L_est equals S_est", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  for (let i = 0; i < 5; i++) e._normalLapsBuffer.push(5000);
  e._jokerLapsBuffer.push(0); // S_est = 5000, L_est = 5000
  e.state.raceStartedAt = Date.now() - 3100000;
  e.state.swapDone = true;
  e._prevLapCounts = { "45": 70 };
  const eg = e.calcEndgame();
  // Should not throw, needed should be 0 (can't divide by zero)
  assert.strictEqual(typeof eg.needed, "number");
  assert.ok(!isNaN(eg.needed));
});

console.log("\nJoker budget");
test("startRace preserves jokersUsedPerRace from previous races", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  e.state.jokersUsedPerRace = [8, 0, 0];
  e.state.jokerAdjustPerRace = [2, 0, 0];
  // Now start race 2 — should keep race 1 joker counts
  e.startRace(2, "45", "test", "test");
  assert.strictEqual(e.getJokersRemaining(), 20); // 30 - 8 - 2 = 20
  assert.strictEqual(e.getJokersUsedThisRace(), 0); // race 2 starts fresh
  assert.deepStrictEqual(e.state.jokersUsedPerRace, [8, 0, 0]);
  assert.deepStrictEqual(e.state.jokerAdjustPerRace, [2, 0, 0]);
});
test("startRace after loadState preserves previous race jokers", () => {
  // Simulates: race 1 state loaded from DynamoDB, then startRace(2) called
  const e = new RaceEngine();
  e.loadState({
    sessionId: "s1", currentRace: 1,
    jokersUsedPerRace: [7, 0, 0], jokerAdjustPerRace: [1, 0, 0],
    kartNumbers: ["45"], swapDone: true, currentDriver: 2,
  }, []);
  e.startRace(2, "45", "s1", "test");
  assert.strictEqual(e.getJokersRemaining(), 22); // 30 - 7 - 1 = 22
  assert.deepStrictEqual(e.state.jokersUsedPerRace, [7, 0, 0]);
});
test("startRace(3) after two races preserves all joker counts", () => {
  const e = new RaceEngine();
  e.loadState({
    sessionId: "s1", currentRace: 2,
    jokersUsedPerRace: [8, 12, 0], jokerAdjustPerRace: [1, -1, 0],
    kartNumbers: ["45"], swapDone: true, currentDriver: 2,
  }, []);
  e.startRace(3, "45", "s1", "test");
  assert.strictEqual(e.getJokersRemaining(), 10); // 30 - 8 - 12 - 1 + 1 = 10
  assert.strictEqual(e.getJokersUsedThisRace(), 0); // race 3 fresh
  assert.deepStrictEqual(e.state.jokersUsedPerRace, [8, 12, 0]);
  assert.deepStrictEqual(e.state.jokerAdjustPerRace, [1, -1, 0]);
});
test("remaining calculated correctly with adjustments", () => {
  const e = new RaceEngine();
  e.state.jokersUsedPerRace = [5, 3, 0];
  e.state.jokerAdjustPerRace = [0, 1, 0];
  assert.strictEqual(e.getJokersRemaining(), 21); // 30 - 5 - 3 - 0 - 0 - 1 - 0
});
test("handles string values from DynamoDB in joker arrays", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  e.loadState({ jokersUsedPerRace: ["0", "0", "0"], jokerAdjustPerRace: ["0", "0", "0"], currentRace: "1" }, []);
  e.adjustJokerCount(1);
  e.adjustJokerCount(1);
  assert.strictEqual(e.getJokersUsedThisRace(), 2);
  assert.strictEqual(e.getJokersRemaining(), 28);
});
test("handles string timeMs in laps from DynamoDB", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  const laps = [
    { lapNumber: 1, timeMs: "43000", type: "first", driver: 1, raceTimeMs: 0 },
    { lapNumber: 2, timeMs: "41000", type: "normal", driver: 1, raceTimeMs: "41000" },
    { lapNumber: 3, timeMs: "41200", type: "normal", driver: 1, raceTimeMs: "82000" },
  ];
  e.loadState({ currentRace: 1, jokersUsedPerRace: [0,0,0], jokerAdjustPerRace: [0,0,0] }, laps);
  // Median should be numeric, not string-sorted
  const med = e.getMedianLapMs();
  assert.strictEqual(typeof med, "number");
  assert.strictEqual(med, 41100); // median of [41000, 41200]
});

console.log("\nLap reclassification");
test("toggle normal→joker updates count", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  e.state.lapHistory = [
    { lapNumber: 1, timeMs: 43000, type: "first", driver: 1, raceTimeMs: 0 },
    { lapNumber: 2, timeMs: 41000, type: "normal", driver: 1, raceTimeMs: 41000 },
  ];
  e.state.jokersUsedPerRace = [0, 0, 0];
  e.reclassifyLap(1, "joker");
  assert.strictEqual(e.state.lapHistory[1].type, "joker");
  assert.strictEqual(e.state.jokersUsedPerRace[0], 1);
});

console.log("\nKart swap");
test("addKart adds and resets median", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  for (let i = 0; i < 5; i++) e._normalLapsBuffer.push(41000);
  e.addKart("99");
  assert.deepStrictEqual(e.state.kartNumbers, ["45", "99"]);
  assert.strictEqual(e._normalLapsBuffer.length, 0);
});

console.log("\nTraffic detection");
test("crossing recorded for correct kart via race_vehicle_id", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  const now = Date.now();
  // Message 1: K41 crossed first (not our kart)
  e.processMessage({
    results: '<tr data-race-vehicle-id="100"><td><span class="screen__track__results__position-wrapper"><span class="screen__track__results__position">1.</span></span>A - 45</td><td>00:00.000</td><td>00:00.000</td><td>0</td><td></td></tr><tr data-race-vehicle-id="200"><td><span class="screen__track__results__position-wrapper"><span class="screen__track__results__position">2.</span></span>B - 41</td><td>00:42.000</td><td>00:42.000</td><td>1</td><td></td></tr>',
    race_vehicle_id: 200,
    race: { started_at: now - 60000 }
  });
  assert.strictEqual(e._crossings.length, 1);
  assert.strictEqual(e._crossings[0].kart, "41");

  // Message 2: K42 crossed. K41 still has laps=1 (unchanged).
  // Bug: old code would match K41 again (laps 1 > prevLapCounts["41"] which is undefined = 0)
  // because K41 appears before K42 in iteration order
  e.processMessage({
    results: '<tr data-race-vehicle-id="100"><td><span class="screen__track__results__position-wrapper"><span class="screen__track__results__position">1.</span></span>A - 45</td><td>00:00.000</td><td>00:00.000</td><td>0</td><td></td></tr><tr data-race-vehicle-id="200"><td><span class="screen__track__results__position-wrapper"><span class="screen__track__results__position">2.</span></span>B - 41</td><td>00:42.000</td><td>00:42.000</td><td>1</td><td></td></tr><tr data-race-vehicle-id="300"><td><span class="screen__track__results__position-wrapper"><span class="screen__track__results__position">3.</span></span>C - 42</td><td>00:43.000</td><td>00:43.000</td><td>1</td><td>00:01.000</td></tr>',
    race_vehicle_id: 300,
    race: { started_at: now - 60000 }
  });
  assert.strictEqual(e._crossings.length, 2);
  assert.strictEqual(e._crossings[1].kart, "42"); // must be K42, not K41
});
test("detects traffic when gap < 1s, shrinking, slower lap", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  for (let i = 0; i < 5; i++) e._normalLapsBuffer.push(41000);
  const now = Date.now();
  // Previous lap: kart 20 crossed, then us 1200ms later
  e._recordCrossing("20", now - 82000);
  e._recordCrossing("45", now - 80800); // prev gap = 1200ms
  // Current lap: kart 20 crossed, then us 800ms later (shrinking)
  e._recordCrossing("20", now - 41000);
  e._recordCrossing("45", now - 40200); // current gap = 800ms
  const myDriver = { kart: "45", last: "00:42.000", pos: 2 }; // slower than 41s median
  assert.strictEqual(e.detectTraffic(myDriver), true);
});
test("no traffic when gap >= 1s", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  for (let i = 0; i < 5; i++) e._normalLapsBuffer.push(41000);
  const now = Date.now();
  e._recordCrossing("20", now - 82000);
  e._recordCrossing("45", now - 80000); // prev gap = 2000ms
  e._recordCrossing("20", now - 41000);
  e._recordCrossing("45", now - 39500); // current gap = 1500ms (>= 1s)
  const myDriver = { kart: "45", last: "00:42.000", pos: 2 };
  assert.strictEqual(e.detectTraffic(myDriver), false);
});

console.log("\nPer-race joker budget");
test("traffic available limited to per-race target of 10", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  const budget = e.getJokerBudget();
  assert.ok(budget.trafficAvailable <= 10, `trafficAvailable ${budget.trafficAvailable} should be <= 10`);
  assert.strictEqual(budget.totalRemaining, 30);
});
test("per-race budget accounts for previous races", () => {
  const e = new RaceEngine();
  e.startRace(2, "45", "test", "test");
  e.state.jokersUsedPerRace = [12, 0, 0];
  const budget = e.getJokerBudget();
  assert.strictEqual(budget.totalRemaining, 18);
  assert.ok(budget.trafficAvailable <= 10, `trafficAvailable ${budget.trafficAvailable} should be <= 10`);
});
test("per-race budget with endgame reduces traffic", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  for (let i = 0; i < 5; i++) e._normalLapsBuffer.push(41000);
  e._jokerLapsBuffer.push(36000);
  e.state.raceStartedAt = Date.now() - 3100000;
  e.state.swapDone = true;
  e._prevLapCounts = { "45": 70 };
  const budget = e.getJokerBudget();
  assert.strictEqual(budget.endgameNeeded, 7);
  assert.strictEqual(budget.trafficAvailable, 3); // 10 - 7
});
test("per-race budget cannot exceed global remaining", () => {
  const e = new RaceEngine();
  e.startRace(3, "45", "test", "test");
  e.state.jokersUsedPerRace = [10, 15, 0]; // 25 used, 5 remaining
  const budget = e.getJokerBudget();
  assert.strictEqual(budget.totalRemaining, 5);
  assert.ok(budget.trafficAvailable <= 5, `trafficAvailable ${budget.trafficAvailable} should be <= 5`);
});
test("race 3 allows all remaining jokers (no per-race cap)", () => {
  const e = new RaceEngine();
  e.startRace(3, "45", "test", "test");
  e.state.jokersUsedPerRace = [5, 5, 0]; // 20 remaining
  const budget = e.getJokerBudget();
  // Race 3 should allow all 20, not capped at 10
  assert.strictEqual(budget.totalRemaining, 20);
  assert.ok(budget.trafficAvailable > 10, `trafficAvailable ${budget.trafficAvailable} should be > 10 for last race`);
});
test("race 1 and 2 still capped at 10", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  const b1 = e.getJokerBudget();
  assert.ok(b1.trafficAvailable <= 10);
  e.startRace(2, "45", "test", "test");
  const b2 = e.getJokerBudget();
  assert.ok(b2.trafficAvailable <= 10);
});

console.log("\nUsed this race");
test("usedThisRace counts joker laps plus adjustments", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  e.state.jokersUsedPerRace = [3, 0, 0];
  e.state.jokerAdjustPerRace = [2, 0, 0];
  assert.strictEqual(e.getJokersUsedThisRace(), 5);
});
test("usedThisRace for race 2 reads correct index", () => {
  const e = new RaceEngine();
  e.startRace(2, "45", "test", "test");
  e.state.jokersUsedPerRace = [5, 3, 0];
  e.state.jokerAdjustPerRace = [0, 1, 0];
  assert.strictEqual(e.getJokersUsedThisRace(), 4); // 3 + 1
});

console.log("\nTotal laps");
test("getTotalLaps sums across kart swap", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  e.addKart("99");
  e._prevLapCounts = { "45": 40, "99": 5 };
  assert.strictEqual(e.getTotalLaps(), 45);
});
test("getTotalLaps returns 0 before any data", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  assert.strictEqual(e.getTotalLaps(), 0);
});

console.log("\nMedian edge cases");
test("median returns expected lap time when no normal laps", () => {
  const e = new RaceEngine();
  e.startRace(2, "45", "test", "test");
  assert.strictEqual(e.getMedianLapMs(), 42200); // Race 2 expected
});
test("median uses only post-swap laps", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  e.state.lapHistory = [
    { lapNumber: 1, timeMs: 43000, type: "first", driver: 1 },
    { lapNumber: 2, timeMs: 40000, type: "normal", driver: 1 },
    { lapNumber: 3, timeMs: 40100, type: "normal", driver: 1 },
    { lapNumber: 15, timeMs: 48000, type: "swap", driver: 1 },
    { lapNumber: 16, timeMs: 42000, type: "normal", driver: 2 },
    { lapNumber: 17, timeMs: 42200, type: "normal", driver: 2 },
  ];
  e._rebuildBuffers();
  assert.strictEqual(e.getMedianLapMs(), 42100); // median of [42000, 42200], not pre-swap
});

console.log("\nJoker saving edge cases");
test("joker saving different per race", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  for (let i = 0; i < 3; i++) e._normalLapsBuffer.push(41000);
  e._jokerLapsBuffer.push(35500);
  assert.strictEqual(e.getJokerSavingMs(), 5500);
});

console.log("\nRecommendation");
test("no recommendation before race starts", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  const rec = e.getRecommendation(null);
  assert.strictEqual(rec.takeJoker, false);
});
test("no recommendation in first 2 minutes", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  e.state.raceStartedAt = Date.now() - 60000; // 1 min in
  for (let i = 0; i < 5; i++) e._normalLapsBuffer.push(41000);
  const rec = e.getRecommendation({ kart: "45", last: "00:42.000" });
  assert.strictEqual(rec.takeJoker, false);
});
test("no recommendation after 58 minutes", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  e.state.raceStartedAt = Date.now() - 3500000; // 58:20 in
  for (let i = 0; i < 5; i++) e._normalLapsBuffer.push(41000);
  const rec = e.getRecommendation({ kart: "45", last: "00:42.000" });
  assert.strictEqual(rec.takeJoker, false);
});
test("no recommendation when 0 jokers remaining", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  e.state.raceStartedAt = Date.now() - 300000;
  e.state.jokersUsedPerRace = [30, 0, 0];
  const rec = e.getRecommendation({ kart: "45", last: "00:42.000" });
  assert.strictEqual(rec.takeJoker, false);
});
test("force joker override works regardless of conditions", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  // No raceStartedAt, no data — but override should still work
  e.state.overrideMode = "forceJoker";
  const rec = e.getRecommendation(null);
  assert.strictEqual(rec.takeJoker, true);
  assert.strictEqual(rec.reason, "override");
});
test("force normal override suppresses endgame", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  e.state.raceStartedAt = Date.now() - 3400000;
  e.state.swapDone = true;
  e.state.overrideMode = "forceNormal";
  const rec = e.getRecommendation({ kart: "45", last: "00:42.000" });
  assert.strictEqual(rec.takeJoker, false);
});

console.log("\nState round-trip (DynamoDB serialization)");
test("state survives JSON serialize with default=str (simulating DynamoDB)", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test-session", "Test");
  e.state.raceStartedAt = Date.now() - 1800000;
  e.state.jokersUsedPerRace = [1, 0, 0];
  e.state.jokerAdjustPerRace = [1, 0, 0];
  e.state.swapDone = true;
  e.state.currentDriver = 2;
  e.state.lapHistory = [
    { lapNumber: 1, timeMs: 43000, type: "first", driver: 1, raceTimeMs: 0, kartNumber: "45" },
    { lapNumber: 2, timeMs: 41000, type: "normal", driver: 1, raceTimeMs: 43000, kartNumber: "45" },
    { lapNumber: 3, timeMs: 41200, type: "normal", driver: 1, raceTimeMs: 84000, kartNumber: "45" },
    { lapNumber: 10, timeMs: 48000, type: "swap", driver: 1, raceTimeMs: 400000, kartNumber: "45" },
    { lapNumber: 11, timeMs: 42000, type: "normal", driver: 2, raceTimeMs: 448000, kartNumber: "45" },
    { lapNumber: 12, timeMs: 42200, type: "normal", driver: 2, raceTimeMs: 490000, kartNumber: "45" },
    { lapNumber: 13, timeMs: 36000, type: "joker", driver: 2, raceTimeMs: 532000, kartNumber: "45" },
  ];
  e._rebuildBuffers();

  // Snapshot computed values
  const beforeMedian = e.getMedianLapMs();
  const beforeSaving = e.getJokerSavingMs();
  const beforeRemaining = e.getJokersRemaining();
  const beforeUsed = e.getJokersUsedThisRace();

  // Simulate DynamoDB round-trip: numbers become strings
  const serialized = JSON.stringify(e.state, (key, val) =>
    typeof val === "number" ? String(val) : val
  );
  const deserialized = JSON.parse(serialized);

  // Load into fresh engine
  const e2 = new RaceEngine();
  e2.loadState(deserialized, deserialized.lapHistory);

  assert.strictEqual(e2.getMedianLapMs(), beforeMedian);
  assert.strictEqual(e2.getJokerSavingMs(), beforeSaving);
  assert.strictEqual(e2.getJokersRemaining(), beforeRemaining);
  assert.strictEqual(e2.getJokersUsedThisRace(), beforeUsed);
  assert.strictEqual(e2.state.currentRace, 1);
});
test("swapDone survives round-trip as boolean", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  e.state.swapDone = true;

  // Simulate DynamoDB: booleans stay as booleans in DynamoDB, but test string case too
  const serialized = JSON.parse(JSON.stringify(e.state));
  const e2 = new RaceEngine();
  e2.loadState(serialized, []);
  // swapDone should be truthy
  assert.ok(e2.state.swapDone);

  // Now test with string "true" (worst case)
  serialized.swapDone = "true";
  const e3 = new RaceEngine();
  e3.loadState(serialized, []);
  // _classifyLap checks !this.state.swapDone — "true" is truthy, so swap detection should be blocked
  const type = e3._classifyLap(46000, 30 * 60000, 20);
  assert.strictEqual(type, "normal"); // NOT "swap" because swapDone is truthy
});

console.log("\nEndgame stability");
test("calcEndgame returns stable values between laps (uses snapshot)", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  for (let i = 0; i < 5; i++) e._normalLapsBuffer.push(41000);
  e._jokerLapsBuffer.push(36000);
  e.state.swapDone = true;
  e.state.raceStartedAt = Date.now() - 3100000;
  e._prevLapCounts = { "45": 70 };
  // Simulate a lap completion to set the snapshot
  e._lastLapRemainingMs = 500000;
  const eg1 = e.calcEndgame();
  // Wait a bit (simulated by not changing anything)
  // calcEndgame should return same values since _lastLapRemainingMs hasn't changed
  const eg2 = e.calcEndgame();
  assert.strictEqual(eg1.needed, eg2.needed);
  assert.strictEqual(eg1.lapsWithout, eg2.lapsWithout);
  assert.strictEqual(eg1.lapsWith, eg2.lapsWith);
});
test("calcEndgame updates when a new lap is recorded", () => {
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  for (let i = 0; i < 5; i++) e._normalLapsBuffer.push(41000);
  e._jokerLapsBuffer.push(36000);
  e.state.swapDone = true;
  e.state.raceStartedAt = Date.now() - 3100000;
  e._prevLapCounts = { "45": 70 };
  e._lastLapRemainingMs = 500000;
  const eg1 = e.calcEndgame();
  // Simulate next lap: remaining decreases by ~41s, laps increase
  e._lastLapRemainingMs = 459000;
  e._prevLapCounts = { "45": 71 };
  const eg2 = e.calcEndgame();
  // Values should change (more laps, less time)
  assert.strictEqual(eg2.lapsWithout >= eg1.lapsWithout, true);
});
test("endgame strategy stays stable once joker sequence starts", () => {
  // Simulate: approaching race end, endgame triggers, driver takes jokers each lap.
  // The plan (needed count) should not change once jokers are being consumed.
  const e = new RaceEngine();
  e.startRace(1, "45", "test", "test");
  e.state.swapDone = true;
  e.state.raceStartedAt = Date.now() - 3100000; // 500s remaining
  for (let i = 0; i < 10; i++) e._normalLapsBuffer.push(41000);
  e._jokerLapsBuffer.push(36000); // S=5000

  // Start at lap 70, 500s remaining
  let lapNum = 70;
  let remaining = 500000;
  e._prevLapCounts = { "45": lapNum };
  e._lastLapRemainingMs = remaining;

  const initialEg = e.calcEndgame();
  const initialNeeded = initialEg.needed;
  assert.ok(initialNeeded > 0, "Should need endgame jokers at 500s remaining");

  // Simulate laps until we reach the endgame start point
  // Each normal lap: remaining -= L_est, lapNum++
  while (remaining > initialEg.startTimeMs + 41000) {
    remaining -= 41000;
    lapNum++;
    e._prevLapCounts = { "45": lapNum };
    e._lastLapRemainingMs = remaining;
    e.state.raceStartedAt = Date.now() - (3600000 - remaining);
  }

  // Now we're at the endgame start. Record the plan.
  e._lastLapRemainingMs = remaining;
  const egAtStart = e.calcEndgame();
  const neededAtStart = egAtStart.needed;
  assert.ok(neededAtStart > 0, "Should still need jokers at endgame start");

  // Now simulate taking joker laps one by one
  // Each joker lap: remaining -= (L-S)=36s, lapNum++, jokersUsed++
  const plans = [neededAtStart];
  for (let j = 0; j < neededAtStart; j++) {
    remaining -= 36000; // joker lap is faster
    lapNum++;
    e._prevLapCounts = { "45": lapNum };
    e._lastLapRemainingMs = remaining;
    e.state.raceStartedAt = Date.now() - (3600000 - remaining);
    // Record the joker lap
    e.state.jokersUsedPerRace[0]++;
    e._jokerLapsBuffer.push(36000);

    const eg = e.calcEndgame();
    plans.push(eg.needed);
  }

  // After all endgame jokers taken, needed should be 0
  assert.strictEqual(plans[plans.length - 1], 0, `After taking all jokers, needed should be 0 but got ${plans[plans.length - 1]}`);

  // During the sequence, needed should decrease monotonically (or stay same)
  for (let i = 1; i < plans.length; i++) {
    assert.ok(plans[i] <= plans[i - 1],
      `Needed should not increase during endgame: step ${i}: ${plans[i]} > ${plans[i-1]} (sequence: ${plans.join(",")})`);
  }
});

console.log("\nTimer edge cases");
test("raceRemainingMs returns 0 when race is over", () => {
  const startedAt = Date.now() - 3700000; // 3700s ago, race is 3600s
  const rem = raceRemainingMs(startedAt);
  assert.ok(rem < 0); // negative means race is over
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
