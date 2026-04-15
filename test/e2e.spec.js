/**
 * Playwright E2E tests for driver and pit views.
 * Spins up a local HTTP server + mock KartCommander WebSocket.
 *
 * Run: npx playwright test test/e2e.spec.js
 */
const { test, expect } = require("@playwright/test");
const http = require("http");
const fs = require("fs");
const path = require("path");

function timeToMs(t) {
  if (!t || t === "--:--.---") return null;
  const m = t.match(/(?:(\d+):)?(\d+)[.:](\d+)/);
  if (!m) return null;
  return (parseInt(m[1] || "0") * 60000) + (parseInt(m[2]) * 1000) + parseInt(m[3].padEnd(3, "0").slice(0, 3));
}
const { WebSocketServer } = require("ws");

const PORT_HTTP = 9876;
const PORT_WS = 9877;
let httpServer, wss;

// Sample KartCommander message
function makeKCMessage(kart45Laps, kart45Last, kart46Laps, kart46Last) {
  const results = `<tr data-race-vehicle-id="384570"><td><div class="d-lg-inline mt-2 mt-xl-0"><span class="screen__track__results__position-wrapper screen__track__results__position-wrapper--1"><span class="screen__track__results__position">1.</span></span></div>Vojtěch Dybala - 45<span class="screen__track__results__position-change"><span class="screen__track__results__position-change-indicator screen__track__results__position-change-indicator--no"></span></span></td><td class="race-best">${kart45Last}</td><td class="personal-best">${kart45Last}</td><td>${kart45Laps}</td><td></td></tr><tr data-race-vehicle-id="384569"><td><div class="d-lg-inline mt-2 mt-xl-0"><span class="screen__track__results__position-wrapper screen__track__results__position-wrapper--2"><span class="screen__track__results__position">2.</span></span></div>David Grűn - 46<span class="screen__track__results__position-change"><span class="screen__track__results__position-change-indicator screen__track__results__position-change-indicator--no"></span></span></td><td class="">${kart46Last}</td><td class="">${kart46Last}</td><td>${kart46Laps}</td><td>00:01.500</td></tr>`;
  return JSON.stringify({
    results,
    race_vehicle_id: 384570,
    race: { started_at: Date.now() - 300000 }, // 5 min into race
  });
}

test.beforeAll(async () => {
  // Static HTTP server
  const root = path.join(__dirname, "..");
  const mimeTypes = { ".html": "text/html", ".js": "application/javascript" };
  httpServer = http.createServer((req, res) => {
    const filePath = path.join(root, req.url === "/" ? "index.html" : req.url);
    const ext = path.extname(filePath);
    fs.readFile(filePath, (err, data) => {
      if (err) { res.writeHead(404); res.end(); return; }
      // Patch WSS URLs to point to local mock
      let content = data.toString();
      content = content.replace(
        /wss:\/\/kartcommander\.motokaryplzen\.cz\/wss\/screen_track/g,
        `ws://localhost:${PORT_WS}`
      );
      // Patch API GW URL to avoid real connections (driver view will just skip API GW)
      content = content.replace(
        /wss:\/\/PLACEHOLDER\.execute-api\.eu-central-1\.amazonaws\.com\/prod/g,
        `ws://localhost:${PORT_WS}/api`
      );
      res.writeHead(200, { "Content-Type": mimeTypes[ext] || "text/plain" });
      res.end(content);
    });
  });
  await new Promise(r => httpServer.listen(PORT_HTTP, r));

  // Mock KartCommander WebSocket
  wss = new WebSocketServer({ port: PORT_WS });

  // Race simulation state
  const raceStart = Date.now();
  const simKarts = [
    { kart: "45", rvid: "100", name: "Vojtěch Dybala - 45", laps: 0, bestMs: null, lastMs: null },
    { kart: "46", rvid: "200", name: "David Grűn - 46", laps: 0, bestMs: null, lastMs: null },
    { kart: "44", rvid: "300", name: "Pavel Karas - 44", laps: 0, bestMs: null, lastMs: null },
  ];
  let simLap = 0;
  let simInterval = null;

  function buildSimHtml() {
    const sorted = [...simKarts].sort((a, b) => b.laps - a.laps || (a.bestMs || 99999) - (b.bestMs || 99999));
    return sorted.map((k, i) => {
      const pos = i + 1;
      return `<tr data-race-vehicle-id="${k.rvid}"><td><span class="screen__track__results__position-wrapper"><span class="screen__track__results__position">${pos}.</span></span>${k.name}<span class="screen__track__results__position-change"><span class="screen__track__results__position-change-indicator screen__track__results__position-change-indicator--no"></span></span></td><td class="${pos===1?'race-best':''}">${k.bestMs?msToTimeStr(k.bestMs):''}</td><td class="">${k.lastMs?msToTimeStr(k.lastMs):''}</td><td>${k.laps}</td><td>${pos===1?'':msToTimeStr(1000*pos)}</td></tr>`;
    }).join("\n");
  }

  function msToTimeStr(ms) {
    const mins = Math.floor(ms / 60000);
    const secs = Math.floor((ms % 60000) / 1000);
    const frac = ms % 1000;
    return `${String(mins).padStart(2,"0")}:${String(secs).padStart(2,"0")}.${String(frac).padStart(3,"0")}`;
  }

  function simTick() {
    // Rotate through karts, give each a lap
    const k = simKarts[simLap % simKarts.length];
    // Vary lap times: mostly 41s, occasional joker (36s)
    let lapMs = 40500 + Math.floor(Math.random() * 2000);
    if (k.laps === 0) lapMs += 3000; // first lap slower
    if (k.kart === "45" && k.laps === 5) lapMs = 36000; // joker on lap 6
    k.laps++;
    k.lastMs = lapMs;
    if (!k.bestMs || lapMs < k.bestMs) k.bestMs = lapMs;
    simLap++;

    const msg = JSON.stringify({
      results: buildSimHtml(),
      race_vehicle_id: parseInt(k.rvid),
      race: { started_at: raceStart },
    });
    for (const ws of wssClients) {
      try { ws.send(msg); } catch {}
    }
  }

  const wssClients = new Set();
  let storedState = {}; // persist state across connections for testing
  wss.on("connection", (ws, req) => {
    if (req.url?.startsWith("/api")) {
      ws.on("message", (data) => {
        const msg = JSON.parse(data);
        if (msg.action === "listSessions") {
          ws.send(JSON.stringify({ action: "sessions", sessions: [
            { sessionId: "test-session", sessionName: "Test Race" }
          ]}));
        } else if (msg.action === "getState") {
          ws.send(JSON.stringify({ action: "state", state: storedState, laps: [] }));
        } else if (msg.action === "recordLap") {
          ws.send(JSON.stringify({ action: "lapRecorded", lap: msg.lap }));
        } else if (msg.action === "updateState") {
          storedState = msg.state || {};
          ws.send(JSON.stringify({ action: "state", state: storedState, laps: [] }));
        }
      });
      return;
    }
    wssClients.add(ws);
    ws.on("close", () => wssClients.delete(ws));
    ws.on("message", () => {
      // Start simulation on first subscribe
      if (!simInterval) {
        simInterval = setInterval(simTick, 150); // fast: one crossing every 150ms
      }
    });
  });
});

test.afterAll(async () => {
  wss?.close();
  httpServer?.close();
});

test.describe("Driver view", () => {
  test("shows setup screen with session select and kart input", async ({ page }) => {
    await page.goto(`http://localhost:${PORT_HTTP}/index.html`);
    await expect(page.locator("#setup h1")).toHaveText("🏁 Kart Dashboard");
    await expect(page.locator("#kartNumber")).toBeVisible();
    await expect(page.locator("#sessionSelect")).toBeVisible();
    await expect(page.locator("#btnStart")).toBeVisible();
  });

  test("connects and shows lap time after start", async ({ page }) => {
    await page.goto(`http://localhost:${PORT_HTTP}/index.html`);
    // Wait for sessions to load
    await page.waitForFunction(() => {
      const sel = document.getElementById("sessionSelect");
      return sel && sel.options.length > 0 && sel.options[0].value !== "";
    }, null, { timeout: 5000 });

    await page.fill("#kartNumber", "45");
    await page.click("#btnStart");

    // Dashboard should be visible
    await expect(page.locator("#dashboard")).toBeVisible();
    await expect(page.locator("#kartInfo")).toHaveText("K45");

    // Wait for lap time to update from mock WebSocket
    await page.waitForFunction(
      () => document.getElementById("lapTime").textContent !== "--:--.---",
      null, { timeout: 5000 }
    );
    const lapTime = await page.locator("#lapTime").textContent();
    expect(lapTime).toMatch(/\d{2}:\d{2}\.\d{3}/);
  });

  test("shows position and lap count", async ({ page }) => {
    await page.goto(`http://localhost:${PORT_HTTP}/index.html`);
    await page.waitForFunction(() => {
      const sel = document.getElementById("sessionSelect");
      return sel && sel.options.length > 0 && sel.options[0].value !== "";
    }, null, { timeout: 5000 });
    await page.fill("#kartNumber", "45");
    await page.click("#btnStart");

    await page.waitForFunction(
      () => document.getElementById("posInfo").textContent !== "P-",
      null, { timeout: 5000 }
    );
    await expect(page.locator("#posInfo")).toHaveText("P1");
    const lapCount = await page.locator("#lapCount").textContent();
    expect(lapCount).toMatch(/Lap \d+/);
  });

  test("joker dot is hidden by default", async ({ page }) => {
    await page.goto(`http://localhost:${PORT_HTTP}/index.html`);
    await page.waitForFunction(() => {
      const sel = document.getElementById("sessionSelect");
      return sel && sel.options.length > 0 && sel.options[0].value !== "";
    }, null, { timeout: 5000 });
    await page.fill("#kartNumber", "45");
    await page.click("#btnStart");
    await page.waitForTimeout(1000);
    // Joker dot should not have 'active' class
    await expect(page.locator("#jokerDot")).not.toHaveClass(/active/);
  });

  test("lap time flashes green on improvement", async ({ page }) => {
    await page.goto(`http://localhost:${PORT_HTTP}/index.html`);
    await page.waitForFunction(() => {
      const sel = document.getElementById("sessionSelect");
      return sel && sel.options.length > 0 && sel.options[0].value !== "";
    }, null, { timeout: 5000 });
    await page.fill("#kartNumber", "45");
    await page.click("#btnStart");

    // Wait for second message (faster lap 40.800 vs 41.300)
    await page.waitForFunction(
      () => document.getElementById("lapTime").classList.contains("improved"),
      null, { timeout: 5000 }
    );
    await expect(page.locator("#lapTime")).toHaveClass(/improved/);
  });
});

test.describe("Pit view", () => {
  test("shows session management on load", async ({ page }) => {
    await page.goto(`http://localhost:${PORT_HTTP}/pit.html`);
    await expect(page.locator("#setup h1")).toHaveText("🏁 Pit Dashboard");
    await expect(page.locator("#newSessionName")).toBeVisible();
    await expect(page.locator("#btnNewSession")).toBeVisible();
  });

  test("shows session list from mock API", async ({ page }) => {
    await page.goto(`http://localhost:${PORT_HTTP}/pit.html`);
    // Wait for session list to load
    await page.waitForFunction(
      () => document.querySelector("[data-sid]") !== null,
      null, { timeout: 5000 }
    );
    const joinBtn = page.locator("[data-sid='test-session']");
    await expect(joinBtn).toBeVisible();
  });

  test("connects to race and shows live data", async ({ page }) => {
    await page.goto(`http://localhost:${PORT_HTTP}/pit.html`);
    await page.waitForFunction(
      () => document.querySelector("[data-sid]") !== null,
      null, { timeout: 5000 }
    );
    // Join session
    await page.click("[data-sid='test-session']");
    // Fill race setup
    await page.fill("#kartNumber", "45");
    await page.click("#btnConnect");

    // Dashboard should appear
    await expect(page.locator("#dashboard")).toBeVisible();

    // Wait for live data
    await page.waitForFunction(
      () => document.getElementById("lastLap").textContent !== "--:--.---",
      null, { timeout: 5000 }
    );
    const lastLap = await page.locator("#lastLap").textContent();
    expect(lastLap).toMatch(/\d{2}:\d{2}\.\d{3}/);
  });

  test("override buttons change active state", async ({ page }) => {
    await page.goto(`http://localhost:${PORT_HTTP}/pit.html`);
    await page.waitForFunction(
      () => document.querySelector("[data-sid]") !== null,
      null, { timeout: 5000 }
    );
    await page.click("[data-sid='test-session']");
    await page.fill("#kartNumber", "45");
    await page.click("#btnConnect");
    await page.waitForTimeout(500);

    // Auto should be active by default
    await expect(page.locator("#btnAuto")).toHaveClass(/active/);

    // Click Force JOKER
    await page.click("#btnForceJoker");
    await expect(page.locator("#btnForceJoker")).toHaveClass(/active/);
    await expect(page.locator("#btnAuto")).not.toHaveClass(/active/);

    // Recommendation should show JOKER
    await expect(page.locator("#recommendation")).toHaveClass(/joker/);

    // Click Auto to reset
    await page.click("#btnAuto");
    await expect(page.locator("#btnAuto")).toHaveClass(/active/);
  });

  test("joker budget displays numbers", async ({ page }) => {
    await page.goto(`http://localhost:${PORT_HTTP}/pit.html`);
    await page.waitForFunction(
      () => document.querySelector("[data-sid]") !== null,
      null, { timeout: 5000 }
    );
    await page.click("[data-sid='test-session']");
    await page.fill("#kartNumber", "45");
    await page.click("#btnConnect");
    await page.waitForTimeout(1000);

    const remaining = await page.locator("#jokersRemaining").textContent();
    expect(parseInt(remaining)).toBe(30);

    // Traffic available should be capped at per-race target of 10
    const trAvail = await page.locator("#trAvail").textContent();
    expect(parseInt(trAvail)).toBeLessThanOrEqual(10);
  });

  test("joker +1/-1 adjust buttons change count", async ({ page }) => {
    await page.goto(`http://localhost:${PORT_HTTP}/pit.html`);
    await page.waitForFunction(
      () => document.querySelector("[data-sid]") !== null,
      null, { timeout: 5000 }
    );
    await page.click("[data-sid='test-session']");
    await page.fill("#kartNumber", "45");
    await page.click("#btnConnect");
    await page.waitForTimeout(1000);

    // Initial state: 30 remaining, 0 used
    await expect(page.locator("#jokersRemaining")).toHaveText("30");
    await expect(page.locator("#usedRace")).toHaveText("0");

    // Click +1 twice
    await page.click("#btnJplus");
    await page.click("#btnJplus");
    await expect(page.locator("#jokersRemaining")).toHaveText("28");
    await expect(page.locator("#usedRace")).toHaveText("2");

    // Click -1 once
    await page.click("#btnJminus");
    await expect(page.locator("#jokersRemaining")).toHaveText("29");
    await expect(page.locator("#usedRace")).toHaveText("1");
  });

  test("endgame shows dashes before race data arrives", async ({ page }) => {
    await page.goto(`http://localhost:${PORT_HTTP}/pit.html`);
    await page.waitForFunction(
      () => document.querySelector("[data-sid]") !== null,
      null, { timeout: 5000 }
    );
    await page.click("[data-sid='test-session']");
    await page.fill("#kartNumber", "45");
    // Before connecting, check initial HTML values
    await expect(page.locator("#lapsWithout")).toHaveText("-");
    // Connect — KC will send data, but check that Force Joker without raceStartedAt shows dashes
    // We test by evaluating the engine directly
    const result = await page.evaluate(() => {
      const e = new RaceEngine();
      e.startRace(1, "45", "t", "t");
      // No raceStartedAt set — simulate no KC data
      e.state.overrideMode = "forceJoker";
      const eg = e.calcEndgame();
      const med = e.getMedianLapMs();
      return { needed: eg.needed, lapsWithout: eg.lapsWithout, med };
    });
    // With no raceStartedAt, endgame should return zeros
    expect(result.needed).toBe(0);
    expect(result.lapsWithout).toBe(0);
  });
});

test.describe("Pit view — live race simulation", () => {
  /** Helper: connect pit view to mock race and wait for N laps */
  async function connectAndWaitForLaps(page, n) {
    await page.goto(`http://localhost:${PORT_HTTP}/pit.html`);
    await page.waitForFunction(() => document.querySelector("[data-sid]") !== null, null, { timeout: 5000 });
    await page.click("[data-sid='test-session']");
    await page.fill("#kartNumber", "45");
    await page.click("#btnConnect");
    await page.waitForFunction(
      (minLaps) => document.querySelectorAll("#lapTableBody tr").length >= minLaps,
      n, { timeout: 15000 }
    );
  }

  test("lap history has no duplicates after 8+ laps", async ({ page }) => {
    await connectAndWaitForLaps(page, 8);
    const lapNums = await page.$$eval("#lapTableBody tr td:first-child", cells => cells.map(c => c.textContent));
    const counts = {};
    for (const n of lapNums) counts[n] = (counts[n] || 0) + 1;
    for (const [num, count] of Object.entries(counts)) {
      expect(count, `Lap ${num} appears ${count} times`).toBe(1);
    }
  });

  test("lapCount >= lap history row count (may miss laps before connect)", async ({ page }) => {
    await connectAndWaitForLaps(page, 5);
    const displayedLaps = parseInt(await page.locator("#lapCount").textContent());
    const historyRows = await page.$$eval("#lapTableBody tr", rows => rows.length);
    expect(displayedLaps).toBeGreaterThanOrEqual(historyRows);
  });

  test("usedRace matches joker rows in history plus adjustments", async ({ page }) => {
    await connectAndWaitForLaps(page, 8);
    const data = await page.evaluate(() => {
      const usedRace = parseInt(document.getElementById("usedRace").textContent);
      const jokerRows = [...document.querySelectorAll("#lapTableBody tr td:nth-child(3)")]
        .filter(c => c.textContent === "joker").length;
      const adjust = engine.state.jokerAdjustPerRace[engine.state.currentRace - 1];
      return { usedRace, jokerRows, adjust };
    });
    expect(data.usedRace).toBe(data.jokerRows + data.adjust);
  });

  test("jokersRemaining = 30 - sum of usedPerRace", async ({ page }) => {
    await connectAndWaitForLaps(page, 5);
    const remaining = parseInt(await page.locator("#jokersRemaining").textContent());
    const usedRace = parseInt(await page.locator("#usedRace").textContent());
    // In race 1 with no previous races, remaining = 30 - usedRace
    expect(remaining).toBe(30 - usedRace);
  });

  test("trafficAvailable <= 10 - endgameNeeded", async ({ page }) => {
    await connectAndWaitForLaps(page, 5);
    const trAvail = await page.locator("#trAvail").textContent();
    const egNeeded = await page.locator("#egNeeded").textContent();
    if (trAvail !== "-" && egNeeded !== "-") {
      expect(parseInt(trAvail)).toBeLessThanOrEqual(10 - parseInt(egNeeded));
    }
  });

  test("medianLap is between min and max of normal laps in history", async ({ page }) => {
    await connectAndWaitForLaps(page, 5);
    const data = await page.evaluate(() => {
      const rows = document.querySelectorAll("#lapTableBody tr");
      const normalTimes = [];
      for (const row of rows) {
        const type = row.querySelector("td:nth-child(3)").textContent;
        if (type === "normal") {
          const t = timeToMs(row.querySelector("td:nth-child(2)").textContent);
          if (t != null) normalTimes.push(t);
        }
      }
      const med = timeToMs(document.getElementById("medianLap").textContent);
      return { normalTimes, med };
    });
    if (data.normalTimes.length >= 2 && data.med != null) {
      expect(data.med).toBeGreaterThanOrEqual(Math.min(...data.normalTimes));
      expect(data.med).toBeLessThanOrEqual(Math.max(...data.normalTimes));
    }
  });

  test("lapsWithout <= lapsWith", async ({ page }) => {
    await connectAndWaitForLaps(page, 3);
    await page.waitForFunction(
      () => document.getElementById("lapsWithout").textContent !== "-",
      null, { timeout: 5000 }
    );
    const without = parseInt(await page.locator("#lapsWithout").textContent());
    const with_ = parseInt(await page.locator("#lapsWith").textContent());
    expect(with_).toBeGreaterThanOrEqual(without);
  });

  test("gap values are valid (not NaN, not negative)", async ({ page }) => {
    await connectAndWaitForLaps(page, 3);
    const ahead = await page.locator("#gapAhead").textContent();
    const behind = await page.locator("#gapBehind").textContent();
    for (const gap of [ahead, behind]) {
      if (gap !== "-") {
        const num = parseFloat(gap);
        expect(isNaN(num), `Gap "${gap}" is NaN`).toBe(false);
        expect(num, `Gap "${gap}" is negative`).toBeGreaterThanOrEqual(0);
      }
    }
  });

  test("position is between 1 and number of karts", async ({ page }) => {
    await connectAndWaitForLaps(page, 3);
    const pos = parseInt(await page.locator("#posInfo").textContent());
    expect(pos).toBeGreaterThanOrEqual(1);
    expect(pos).toBeLessThanOrEqual(10);
  });

  test("all lap types have valid CSS class", async ({ page }) => {
    await connectAndWaitForLaps(page, 5);
    const classes = await page.$$eval("#lapTableBody tr td:nth-child(3)", cells =>
      cells.map(c => c.className)
    );
    const validTypes = ["type-normal", "type-joker", "type-swap", "type-double", "type-first"];
    for (const cls of classes) {
      expect(validTypes.some(v => cls.includes(v)), `Invalid type class: ${cls}`).toBe(true);
    }
  });

  test("recommendation shows valid state", async ({ page }) => {
    await connectAndWaitForLaps(page, 3);
    const recClass = await page.locator("#recommendation").getAttribute("class");
    expect(recClass).toMatch(/rec (joker|normal)/);
    const recText = await page.locator("#recommendation").textContent();
    expect(recText).toMatch(/^(NORMAL|JOKER \((endgame|traffic|override)\))/);
  });

  test("jokerSaving shows valid number", async ({ page }) => {
    await connectAndWaitForLaps(page, 3);
    const saving = await page.locator("#jokerSaving").textContent();
    expect(saving).toMatch(/~?[\d.]+s/);
    const num = parseFloat(saving.replace(/[^0-9.]/g, ""));
    expect(num).toBeGreaterThan(0);
    expect(num).toBeLessThan(30); // sanity: saving can't be more than a lap
  });
});

test.describe("Multi-client simulation", () => {
  test("pit and driver views show consistent data", async ({ browser }) => {
    const pitCtx = await browser.newContext();
    const driverCtx = await browser.newContext();
    const pit = await pitCtx.newPage();
    const driver = await driverCtx.newPage();

    await pit.goto(`http://localhost:${PORT_HTTP}/pit.html`);
    await pit.waitForFunction(() => document.querySelector("[data-sid]") !== null, null, { timeout: 5000 });
    await pit.click("[data-sid='test-session']");
    await pit.fill("#kartNumber", "45");
    await pit.click("#btnConnect");

    await driver.goto(`http://localhost:${PORT_HTTP}/index.html`);
    await driver.waitForFunction(() => {
      const sel = document.getElementById("sessionSelect");
      return sel && sel.options.length > 0 && sel.options[0].value !== "";
    }, null, { timeout: 5000 });
    await driver.fill("#kartNumber", "45");
    await driver.click("#btnStart");

    await pit.waitForFunction(
      () => document.querySelectorAll("#lapTableBody tr").length >= 3,
      null, { timeout: 15000 }
    );
    await driver.waitForFunction(
      () => document.getElementById("lapTime").textContent !== "--:--.---",
      null, { timeout: 5000 }
    );

    const pitLaps = parseInt(await pit.locator("#lapCount").textContent());
    const driverLapText = await driver.locator("#lapCount").textContent();
    const driverLaps = parseInt(driverLapText.replace(/\D/g, ""));
    expect(Math.abs(pitLaps - driverLaps)).toBeLessThanOrEqual(1);

    const driverHtml = await driver.locator("#dashboard").innerHTML();
    expect(driverHtml).not.toContain("NaN");

    const pitHtml = await pit.locator("#dashboard").innerHTML();
    expect(pitHtml).not.toContain("NaN");

    const egCount = await driver.locator("#egCount").textContent();
    const trCount = await driver.locator("#trCount").textContent();
    expect(isNaN(parseInt(egCount))).toBe(false);
    expect(isNaN(parseInt(trCount))).toBe(false);

    await pitCtx.close();
    await driverCtx.close();
  });
});

test.describe("Endgame strategy correctness", () => {
  test("endgame prediction matches formula after 10+ laps", async ({ page }) => {
    // Connect and wait for enough laps to have stable median
    await page.goto(`http://localhost:${PORT_HTTP}/pit.html`);
    await page.waitForFunction(() => document.querySelector("[data-sid]") !== null, null, { timeout: 5000 });
    await page.click("[data-sid='test-session']");
    await page.fill("#kartNumber", "45");
    await page.click("#btnConnect");

    // Wait for 10+ laps so median is stable
    await page.waitForFunction(
      () => document.querySelectorAll("#lapTableBody tr").length >= 10,
      null, { timeout: 30000 }
    );

    // Extract all values from the UI and the engine state
    const data = await page.evaluate(() => {
      const eng = engine; // global engine instance in pit.html
      const L = eng.getMedianLapMs();
      const S = eng.getJokerSavingMs();
      const N = eng.getTotalLaps();
      const R = raceRemainingMs(eng.state.raceStartedAt);
      const swapDone = eng.state.swapDone;
      const D = swapDone ? 0 : 8000;
      const Reff = Math.max(0, R - D);
      const jRem = eng.getJokersRemaining();
      const eg = eng.calcEndgame();

      // Read displayed values
      const dispLapsWithout = document.getElementById("lapsWithout").textContent;
      const dispLapsWith = document.getElementById("lapsWith").textContent;
      const dispEgNeeded = document.getElementById("egNeeded").textContent;
      const dispMedian = document.getElementById("medianLap").textContent;
      const dispSaving = document.getElementById("jokerSaving").textContent;
      const dispEgStart = document.getElementById("egStart").textContent;

      return {
        L, S, N, R, Reff, jRem, swapDone,
        egNeeded: eg.needed,
        egLapsWithout: eg.lapsWithout,
        egLapsWith: eg.lapsWith,
        egStartTimeMs: eg.startTimeMs,
        dispLapsWithout, dispLapsWith, dispEgNeeded, dispMedian, dispSaving, dispEgStart,
      };
    });

    // Verify formula: N_0 = N + floor(Reff / L)
    const expectedN0 = data.N + Math.floor(data.Reff / data.L);
    expect(data.egLapsWithout).toBe(expectedN0);
    expect(parseInt(data.dispLapsWithout)).toBe(expectedN0);

    // Verify: if needed > 0, N(j) = N + floor((Reff + j*S) / L) > N_0
    if (data.egNeeded > 0) {
      const expectedNj = data.N + Math.floor((data.Reff + data.egNeeded * data.S) / data.L);
      expect(expectedNj).toBeGreaterThan(expectedN0);
      expect(data.egLapsWith).toBe(expectedNj);
      expect(parseInt(data.dispLapsWith)).toBe(expectedNj);

      // Verify: needed is minimal (j-1 doesn't give extra lap)
      if (data.egNeeded > 1) {
        const nWithOneLess = data.N + Math.floor((data.Reff + (data.egNeeded - 1) * data.S) / data.L);
        expect(nWithOneLess).toBe(expectedN0); // j-1 should NOT give extra lap
      }
    } else {
      // No endgame jokers needed — lapsWith should equal lapsWithout
      expect(data.egLapsWith).toBe(data.egLapsWithout);
    }

    // Verify displayed egNeeded matches engine
    expect(parseInt(data.dispEgNeeded) || 0).toBe(data.egNeeded);

    // Verify median display matches engine (within 1ms rounding from non-integer median)
    const dispMedianMs = timeToMs(data.dispMedian);
    expect(Math.abs(dispMedianMs - data.L)).toBeLessThanOrEqual(1);

    // Verify saving display matches engine
    const dispSavingNum = parseFloat(data.dispSaving.replace(/[^0-9.]/g, "")) * 1000;
    expect(Math.abs(dispSavingNum - data.S)).toBeLessThan(100); // within 0.1s rounding

    // Verify egStart: if needed > 0, startTime = 3480000 - needed * (L - S)
    if (data.egNeeded > 0 && data.S < data.L) {
      const expectedStart = 3480000 - data.egNeeded * (data.L - data.S);
      expect(data.egStartTimeMs).toBe(expectedStart);
      // Display should show a time, not "N/A"
      expect(data.dispEgStart).not.toBe("N/A");
    }

    // Verify traffic available = min(10, remaining+used) - used - egNeeded
    const budget = await page.evaluate(() => engine.getJokerBudget());
    const usedThisRace = budget.usedThisRace;
    const raceAllowance = Math.min(10, budget.totalRemaining + usedThisRace);
    const expectedTraffic = Math.max(0, raceAllowance - usedThisRace - data.egNeeded);
    expect(budget.trafficAvailable).toBe(expectedTraffic);
  });

  test("endgame needed increases as race time decreases", async ({ page }) => {
    // This tests the engine directly with controlled time values
    const results = await page.goto(`http://localhost:${PORT_HTTP}/pit.html`).then(() =>
      page.evaluate(() => {
        const e = new RaceEngine();
        e.startRace(1, "45", "t", "t");
        e.state.swapDone = true;
        for (let i = 0; i < 5; i++) e._normalLapsBuffer.push(41000);
        e._jokerLapsBuffer.push(36000);
        e._prevLapCounts = { "45": 70 };

        const results = [];
        // Test at different remaining times (well before 58:00 deadline)
        for (const remainSec of [600, 500, 400, 300, 250]) {
          e.state.raceStartedAt = Date.now() - (3600000 - remainSec * 1000);
          e._lastLapRemainingMs = remainSec * 1000; // deterministic snapshot
          const eg = e.calcEndgame();
          const elapsed = 3600000 - remainSec * 1000;
          const maxJ = Math.max(0, Math.floor((3480000 - elapsed) / (41000 - 5000)));
          results.push({ remainSec, needed: eg.needed, lapsWithout: eg.lapsWithout, lapsWith: eg.lapsWith, maxJ });
        }
        return results;
      })
    );

    // Verify specific calculations
    // At 500s remaining: elapsed=3100s, deadline in 380s, maxJ=floor(380000/36000)=10
    // floor(500000/41000)=12, need floor((500000+j*5000)/41000)>=13 → j=7
    const r500 = results.find(r => r.remainSec === 500);
    expect(r500.needed).toBe(7);
    expect(r500.lapsWithout).toBe(82); // 70 + 12
    expect(r500.lapsWith).toBe(83);    // 70 + 13

    // At 600s remaining: elapsed=3000s, deadline in 480s, maxJ=floor(480000/36000)=13
    // floor(600000/41000)=14, need floor((600000+j*5000)/41000)>=15 → j=3
    const r600 = results.find(r => r.remainSec === 600);
    expect(r600.needed).toBe(3);
    expect(r600.lapsWithout).toBe(84); // 70 + 14
    expect(r600.lapsWith).toBe(85);    // 70 + 15

    // All results should have lapsWith >= lapsWithout
    for (const r of results) {
      expect(r.lapsWith).toBeGreaterThanOrEqual(r.lapsWithout);
    }
  });

  test("endgame respects 58-minute deadline", async ({ page }) => {
    await page.goto(`http://localhost:${PORT_HTTP}/pit.html`);
    const result = await page.evaluate(() => {
      const e = new RaceEngine();
      e.startRace(1, "45", "t", "t");
      e.state.swapDone = true;
      for (let i = 0; i < 5; i++) e._normalLapsBuffer.push(41000);
      e._jokerLapsBuffer.push(36000);
      e._prevLapCounts = { "45": 85 };

      // At 57:30 elapsed (150s remaining), only ~4 joker laps fit before 58:00
      // 30s available for jokers (58:00 - 57:30), each joker lap takes L-S = 36s
      // So 0 joker laps fit before deadline!
      e.state.raceStartedAt = Date.now() - (57 * 60000 + 30000);
      return e.calcEndgame();
    });

    // With only 30s before the 58:00 deadline and joker laps taking 36s each,
    // no jokers can be completed before deadline
    expect(result.needed).toBe(0);
  });
});

test.describe("Cross-race joker budget", () => {
  test("race 2 shows reduced jokers after race 1 auto-detected jokers", async ({ page }) => {
    await page.goto(`http://localhost:${PORT_HTTP}/pit.html`);
    await page.waitForFunction(() => document.querySelector("[data-sid]") !== null, null, { timeout: 5000 });
    await page.click("[data-sid='test-session']");

    // Start race 1
    await page.selectOption("#raceSelect", "1");
    await page.fill("#kartNumber", "45");
    await page.click("#btnConnect");

    // Wait for laps including auto-detected jokers
    await page.waitForFunction(
      () => document.querySelectorAll("#lapTableBody tr").length >= 8,
      null, { timeout: 15000 }
    );

    // Get current state — jokers may have been auto-detected
    const r1State = await page.evaluate(() => ({
      remaining: engine.getJokersRemaining(),
      used: engine.getJokersUsedThisRace(),
      usedArr: [...engine.state.jokersUsedPerRace],
    }));

    // Force a state save by doing a manual adjustment and undoing it
    await page.click("#btnJplus");
    await page.click("#btnJminus");
    await page.waitForTimeout(500);

    const remainingAfterR1 = parseInt(await page.locator("#jokersRemaining").textContent());

    // Reload page and start race 2
    await page.goto(`http://localhost:${PORT_HTTP}/pit.html`);
    await page.waitForFunction(() => document.querySelector("[data-sid]") !== null, null, { timeout: 5000 });
    await page.click("[data-sid='test-session']");
    await page.selectOption("#raceSelect", "2");
    await page.fill("#kartNumber", "45");
    await page.click("#btnConnect");

    await page.waitForTimeout(2500); // wait for state load + startRace callback

    const remainingR2 = parseInt(await page.locator("#jokersRemaining").textContent());
    expect(remainingR2).toBe(remainingAfterR1);
  });
});
