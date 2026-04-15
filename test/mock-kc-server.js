/**
 * Mock KartCommander WebSocket server for manual testing.
 *
 * Simulates a race with multiple karts, realistic lap times,
 * joker laps, driver swap, and position changes.
 *
 * Usage:
 *   node test/mock-kc-server.js [--port 9877] [--karts 8] [--your-kart 45] [--speed 10]
 *
 * --speed 10 runs a 60-min race in 6 real minutes.
 * --speed 30 runs it in 2 minutes.
 *
 * Then point the app at ws://localhost:9877 instead of the real KC WSS.
 * (Edit WSS_KC in index.html/pit.html, or use browser devtools to override.)
 */

const { WebSocketServer } = require("ws");

// --- Config ---
const args = process.argv.slice(2);
function arg(name, def) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}
const PORT = parseInt(arg("port", "9877"));
const NUM_KARTS = parseInt(arg("karts", "8"));
const YOUR_KART = arg("your-kart", "45");
const SPEED = parseFloat(arg("speed", "1")); // time multiplier: 10 = 60min race in 6min

// --- Race state ---
const RACE_DURATION_MS = 3600000;
const realStartedAt = Date.now();
const names = [
  "Vojtěch Dybala", "David Grűn", "Pavel Karas", "Jan Novák",
  "Tomáš Horák", "Martin Svoboda", "Petr Černý", "Lukáš Dvořák",
  "Jakub Procházka", "Filip Kučera",
];

const karts = [];
for (let i = 0; i < NUM_KARTS; i++) {
  const kartNum = i === 0 ? YOUR_KART : String(40 + i >= parseInt(YOUR_KART) ? 40 + i + 1 : 40 + i);
  karts.push({
    kart: kartNum,
    name: `${names[i % names.length]} - ${kartNum}`,
    raceVehicleId: 384570 + i,
    laps: 0,
    bestMs: null,
    lastMs: null,
    totalTimeMs: 0,
    baseLapMs: 40500 + Math.random() * 2000, // 40.5-42.5s base
    swapDone: false,
    nextCrossMs: realStartedAt + (3000 + i * 5000) / SPEED, // staggered start
  });
}

function randLapTime(kart) {
  // Normal variation ±1.5s
  let t = kart.baseLapMs + (Math.random() - 0.5) * 3000;

  const simElapsed = getSimElapsedMs();
  // Joker: ~10% chance after 2 min, saves ~5s
  if (simElapsed > 120000 && simElapsed < 3480000 && Math.random() < 0.10 && !kart._isSwapLap) {
    t -= 5000;
  }

  // Swap: once per kart between min 25-35
  if (!kart.swapDone && simElapsed > 25 * 60000 && simElapsed < 35 * 60000 && Math.random() < 0.15) {
    kart.swapDone = true;
    kart._isSwapLap = true;
    t += 6000;
  } else {
    kart._isSwapLap = false;
  }

  // First lap is slower
  if (kart.laps === 0) t += 3000;

  return Math.round(Math.max(t, 30000));
}

function msToTimeStr(ms) {
  const mins = Math.floor(ms / 60000);
  const secs = Math.floor((ms % 60000) / 1000);
  const frac = ms % 1000;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(frac).padStart(3, "0")}`;
}

function buildResultsHtml() {
  // Sort by total laps desc, then total time asc
  const sorted = [...karts].sort((a, b) => b.laps - a.laps || a.totalTimeMs - b.totalTimeMs);

  let html = "";
  sorted.forEach((k, i) => {
    const pos = i + 1;
    const bestStr = k.bestMs ? msToTimeStr(k.bestMs) : "";
    const lastStr = k.lastMs ? msToTimeStr(k.lastMs) : "";
    const gapMs = pos === 1 ? 0 : k.totalTimeMs - sorted[0].totalTimeMs + (sorted[0].laps - k.laps) * (sorted[0].bestMs || 41000);
    const gapStr = pos === 1 ? "" : msToTimeStr(Math.abs(gapMs));
    const bestClass = pos === 1 ? 'race-best' : '';

    html += `<tr data-race-vehicle-id="${k.raceVehicleId}">
      <td><div class="d-lg-inline mt-2 mt-xl-0">
        <span class="screen__track__results__position-wrapper screen__track__results__position-wrapper--${pos}">
          <span class="screen__track__results__position">${pos}.</span>
        </span></div>${k.name}
        <span class="screen__track__results__position-change">
          <span class="screen__track__results__position-change-indicator screen__track__results__position-change-indicator--no"></span>
        </span></td>
      <td class="${bestClass}">${bestStr}</td>
      <td class="">${lastStr}</td>
      <td>${k.laps}</td>
      <td>${gapStr}</td></tr>\n`;
  });
  return html;
}

// --- WebSocket server ---
const wss = new WebSocketServer({ port: PORT });
const clients = new Set();

wss.on("connection", (ws) => {
  ws.on("message", (data) => {
    try {
      const msg = JSON.parse(data);
      if (msg.track_id) {
        clients.add(ws);
        console.log(`Client subscribed (track_id=${msg.track_id})`);
        // Send initial state
        broadcast(karts[0].raceVehicleId);
      }
    } catch {}
  });
  ws.on("close", () => clients.delete(ws));
});

function getSimElapsedMs() {
  return (Date.now() - realStartedAt) * SPEED;
}

function getFakeStartedAt() {
  // App computes elapsed = Date.now() - started_at
  // We want it to see elapsed = getSimElapsedMs()
  // So: started_at = Date.now() - getSimElapsedMs()
  return Date.now() - getSimElapsedMs();
}

function broadcast(raceVehicleId) {
  const msg = JSON.stringify({
    results: buildResultsHtml(),
    race_vehicle_id: raceVehicleId,
    race: { started_at: getFakeStartedAt() },
  });
  for (const ws of clients) {
    try { ws.send(msg); } catch {}
  }
}

// --- Race simulation loop ---
function tick() {
  const now = Date.now();
  const simElapsed = getSimElapsedMs();

  if (simElapsed >= RACE_DURATION_MS) {
    console.log("Race finished!");
    return;
  }

  // Find the next kart to cross the line (only one per tick)
  let next = null;
  for (const k of karts) {
    if (k.nextCrossMs <= now && (!next || k.nextCrossMs < next.nextCrossMs)) {
      next = k;
    }
  }

  if (next) {
    const lapMs = randLapTime(next);
    next.laps++;
    next.lastMs = lapMs;
    next.totalTimeMs += lapMs;
    if (!next.bestMs || lapMs < next.bestMs) next.bestMs = lapMs;
    next.nextCrossMs = now + (next.baseLapMs + (Math.random() - 0.5) * 3000) / SPEED;

    const posInfo = next.kart === YOUR_KART ? " ← YOU" : "";
    console.log(
      `[${msToTimeStr(simElapsed)}] K${next.kart} lap ${next.laps}: ${msToTimeStr(lapMs)}` +
      (next._isSwapLap ? " (SWAP)" : "") +
      (lapMs < (next.baseLapMs - 3000) ? " (JOKER)" : "") +
      posInfo
    );

    broadcast(next.raceVehicleId);
  }

  setTimeout(tick, 200); // check every 200ms
}

console.log(`Mock KartCommander WSS on ws://localhost:${PORT}`);
console.log(`Race started, ${NUM_KARTS} karts, your kart: K${YOUR_KART}, speed: ${SPEED}x`);
console.log(`Race duration: 60 min (real time: ${(60/SPEED).toFixed(1)} min)\n`);

tick();
