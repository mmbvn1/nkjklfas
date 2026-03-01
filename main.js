/**
 * LootLabs Hybrid Bypasser
 * - Playwright stealth: chỉ dùng để lấy botd + cookies + session
 * - Pure HTTP (got + ws): làm phần còn lại
 *
 * npm install playwright-extra puppeteer-extra-plugin-stealth got ws
 * npx playwright install chromium
 */

const { chromium } = require("playwright-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");
const got           = require("got").default;
const WebSocket     = require("ws");

chromium.use(StealthPlugin());

// ─── Helpers ──────────────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

/** XOR decode destination URL từ WS message "r:BASE64" */
function decodeLLUrl(encoded, keyLength = 5) {
  const raw  = Buffer.from(encoded, "base64").toString("binary");
  const key  = raw.substring(0, keyLength);
  const body = raw.substring(keyLength);
  let out = "";
  for (let i = 0; i < body.length; i++)
    out += String.fromCharCode(body.charCodeAt(i) ^ key.charCodeAt(i % keyLength));
  return out;
}

/** Random 18-digit session ID giống script gốc */
function makeRandSession() {
  return String(
    Math.floor(Math.random() * 9 + 1) +
    Array(16).fill(0).map(() => Math.floor(Math.random() * 10)).join("") +
    Math.floor(Math.random() * 10)
  );
}

/** Parse cookie string array → object và ngược lại */
function parseCookies(cookieHeaders) {
  const map = {};
  for (const c of cookieHeaders) {
    const [pair] = c.split(";");
    const idx = pair.indexOf("=");
    if (idx < 0) continue;
    const k = pair.substring(0, idx).trim();
    const v = pair.substring(idx + 1).trim();
    map[k] = v;
  }
  return map;
}

function serializeCookies(cookieMap) {
  return Object.entries(cookieMap)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

// ─── Step 1: Extract page config từ HTML ─────────────────────────────────────

async function fetchPageConfig(linkUrl) {
  console.log(`[1] Fetching page HTML: ${linkUrl}`);

  const resp = await got(linkUrl, {
    headers: {
      "User-Agent"     : "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
      "Accept"         : "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
    },
    followRedirect: true,
  });

  const html = resp.body;

  // Extract window.p config
  // LootLabs dùng 2 kiểu:
  //   Kiểu 1: var p = {"TID": 123, ...}
  //   Kiểu 2: p = {}; p['CDN_DOMAIN'] = '...'; p['TID'] = 123; ...
  let pageConfig = {};

  // Thử kiểu 1 trước — JSON object literal
  const pJsonMatch = html.match(/(?:var\s+)?p\s*=\s*(\{[\s\S]*?\})\s*;/);
  if (pJsonMatch) {
    try {
      const parsed = JSON.parse(pJsonMatch[1]);
      if (parsed && typeof parsed === "object" && Object.keys(parsed).length > 0) {
        pageConfig = parsed;
      }
    } catch (_) {}
  }

  // Kiểu 2 — p['KEY'] = value hoặc p["KEY"] = value
  // Extract tất cả assignments
  const assignRe = /p\[['"](\w+)['"]\]\s*=\s*([^;]+);/g;
  let m;
  while ((m = assignRe.exec(html)) !== null) {
    const key = m[1];
    let   raw = m[2].trim();
    // Remove inline comment
    raw = raw.replace(/\/\/.*$/, "").trim();
    // Parse value
    try {
      pageConfig[key] = JSON.parse(raw);
    } catch (_) {
      // String không có quotes — lấy nguyên
      pageConfig[key] = raw.replace(/^['"]|['"]$/g, "");
    }
  }

  if (!pageConfig.TID || !pageConfig.CDN_DOMAIN) {
    throw new Error(
      `Không tìm thấy TID hoặc CDN_DOMAIN trong window.p\nExtracted: ${JSON.stringify(pageConfig)}`
    );
  }

  // Lấy cookies từ response
  const rawCookies = resp.headers["set-cookie"] || [];
  const cookieMap  = parseCookies(rawCookies);

  console.log(`[1] ✅ pageConfig:`, pageConfig);
  console.log(`[1] cookies:`, cookieMap);

  return { pageConfig, cookieMap, html };
}

// ─── Step 2: Fetch CDN params ─────────────────────────────────────────────────

async function fetchCdnParams(pageConfig) {
  const url = `https://${pageConfig.CDN_DOMAIN}/?tid=${pageConfig.TID}&params_only=1`;
  console.log(`[2] Fetching CDN params: ${url}`);

  const resp = await got(url, {
    headers: {
      "User-Agent"  : "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
      "Referer"     : "https://lootdest.org/",
      "Accept"      : "*/*",
    },
  });

  // Response dạng (["val0","val1",...]) — cắt `(` đầu và `);` cuối
  const raw    = "[" + resp.body.slice(1, -2) + "]";
  const params = JSON.parse(raw);

  const cdnHost    = params[9];
  const reportHost = params[29];

  console.log(`[2] ✅ cdnHost: ${cdnHost}`);
  console.log(`[2] ✅ reportHost: ${reportHost}`);

  return { cdnParams: params, cdnHost, reportHost };
}

// ─── Step 3: Playwright — lấy botd + session + cookies ───────────────────────
// Đây là phần DUY NHẤT cần browser
// Browser chỉ mở trang, chờ BotD SDK chạy xong, lấy giá trị rồi đóng

async function fetchBotdWithBrowser(linkUrl, existingCookies = {}) {
  console.log(`[3] Launching stealth browser để lấy botd...`);

  const browser = await chromium.launch({
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
    ],
  });

  const context = await browser.newContext({
    userAgent  : "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
    locale     : "en-US",
    timezoneId : "America/New_York",
    viewport   : { width: 1280, height: 800 },
  });

  // Set cookies có sẵn nếu có
  const urlObj = new URL(linkUrl);
  if (Object.keys(existingCookies).length > 0) {
    await context.addCookies(
      Object.entries(existingCookies).map(([name, value]) => ({
        name, value, domain: urlObj.hostname, path: "/",
      }))
    );
  }

  const page = await context.newPage();

  // Chặn assets không cần thiết để load nhanh hơn
  await page.route("**/*.{png,jpg,jpeg,gif,svg,woff,woff2,ttf,mp4,webm}", r => r.abort());

  let botdResult  = null;
  let sessionVal  = null;
  let cookieMap   = {};

  try {
    await page.goto(linkUrl, { waitUntil: "domcontentloaded", timeout: 30000 });

    // Chờ BotD SDK chạy xong — poll document.botd
    console.log(`[3] Chờ BotD SDK...`);
    await page.waitForFunction(
      () => document.botd !== undefined,
      { timeout: 15000 }
    ).catch(() => console.log("[3] ⚠ BotD timeout, tiếp tục với null"));

    // Lấy botd + session
    const extracted = await page.evaluate(() => ({
      botd   : document.botd    ? JSON.stringify(document.botd) : null,
      botds  : document.session || "",
      tabSync: (() => {
        try {
          const raw = localStorage.getItem("taboola_user_sync");
          if (!raw) return "";
          const p = JSON.parse(raw);
          return (p.expiry && Date.now() <= p.expiry) ? p.value : "";
        } catch(_) { return ""; }
      })(),
      cookieId: localStorage.getItem("ll_cookie_id") || "",
    }));

    botdResult = extracted.botd;
    sessionVal = extracted.botds;

    console.log(`[3] ✅ botd: ${botdResult ? botdResult.slice(0, 80) + "..." : "null"}`);
    console.log(`[3] ✅ session (botds): ${sessionVal || "(empty)"}`);
    console.log(`[3] ✅ taboolaSync: ${extracted.tabSync || "(empty)"}`);
    console.log(`[3] ✅ cookieId from localStorage: ${extracted.cookieId || "(empty)"}`);

    // Lấy cookies từ browser context
    const cookies = await context.cookies();
    for (const c of cookies) cookieMap[c.name] = c.value;
    console.log(`[3] ✅ cookies:`, Object.keys(cookieMap));

    return {
      botd       : botdResult,
      botds      : sessionVal,
      taboolaSync: extracted.tabSync,
      cookieId   : extracted.cookieId,
      cookieMap,
    };

  } finally {
    await browser.close();
    console.log(`[3] Browser closed`);
  }
}

// ─── Step 4: POST /tc — lấy task list ────────────────────────────────────────

async function fetchTasks({ pageConfig, reportHost, browserData }) {
  const tcUrl = `https://${reportHost}/tc`;

  const cookieId = browserData.cookieId ||
    String(Math.floor(Math.random() * 9e8) + 1e8);

  const randSession = makeRandSession();

  const body = {
    tid         : pageConfig.TID,
    bl          : [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,18,19,20,21,22,23,
                   24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,
                   43,44,45,46,47,48,49,50,51,52,53],
    session     : randSession,
    max_tasks   : 1,
    design_id   : 106,
    cur_url     : pageConfig.cur_url || `https://lootdest.org/s/${pageConfig.TID}`,
    doc_ref     : "",
    tier_id     : pageConfig.TIER_ID,
    num_of_tasks: pageConfig.NUM_OF_TASKS,
    is_loot     : true,
    rkey        : pageConfig.KEY,
    cookie_id   : cookieId,
    offer       : pageConfig.OFFER || "0",
    taboola_user_sync: browserData.taboolaSync || "",
  };

  if (browserData.botd && browserData.botd !== "null")
    body.botd = browserData.botd;
  if (browserData.botds)
    body.botds = browserData.botds;

  console.log(`[4] POST /tc → ${tcUrl}`);
  console.log(`[4] body:`, JSON.stringify(body, null, 2));

  const resp = await got.post(tcUrl, {
    json   : body,
    headers: {
      "Content-Type"   : "application/json",
      "Origin"         : "https://lootdest.org",
      "Referer"        : pageConfig.cur_url || "https://lootdest.org/",
      "User-Agent"     : "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
      "Accept"         : "application/json, text/plain, */*",
      "Accept-Language": "en-US,en;q=0.9",
      "Cookie"         : serializeCookies(browserData.cookieMap),
      "sec-fetch-site" : "cross-site",
      "sec-fetch-mode" : "cors",
      "sec-fetch-dest" : "empty",
    },
    responseType: "json",
  });

  const tasks = resp.body;
  console.log(`[4] ✅ Got ${tasks.length} task(s):`);
  tasks.forEach((t, i) => {
    console.log(`    Task ${i+1}: urid=${t.urid} task_id=${t.task_id} auto_complete=${t.auto_complete_seconds}s session_id=${t.session_id}`);
  });

  return { tasks, randSession, cookieId };
}

// ─── Step 5: Send /st beacon (start task) ────────────────────────────────────

async function sendStartBeacon(cdnBase, task) {
  const url = `${cdnBase}/st?uid=${task.urid}&cat=${task.task_id}`;
  console.log(`[5] BEACON /st → ${url}`);
  try {
    await got(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
      },
    });
    console.log(`[5] ✅ /st sent`);
  } catch (e) {
    console.log(`[5] ⚠ /st error (ok to ignore):`, e.message);
  }
}

// ─── Step 6: Connect WebSocket ────────────────────────────────────────────────

function connectWS({ wsUrl, tasks, cdnBase, reportHost, pageConfig }) {
  return new Promise((resolve, reject) => {
    console.log(`[6] Connecting WS: ${wsUrl}`);

    const ws = new WebSocket(wsUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
        "Origin"    : "https://lootdest.org",
      },
    });

    let heartbeatInterval = null;
    let settled           = false;

    const done = (url) => {
      if (settled) return;
      settled = true;
      if (heartbeatInterval) clearInterval(heartbeatInterval);
      ws.close();
      resolve(url);
    };



    ws.on("open", () => {
      console.log(`[6] WS open ✅`);
      // Heartbeat: gửi "0" mỗi 5s
      setTimeout(() => {
        console.log(`[6] SEND → "0" (heartbeat start)`);
        ws.send("0");
        heartbeatInterval = setInterval(() => {
          console.log(`[6] SEND → "0" (heartbeat)`);
          ws.send("0");
        }, 5000);
      }, 500);
    });

    ws.on("message", async (rawData) => {
      const msg = rawData.toString();
      console.log(`[6] RECV ← "${msg}"`);

      // Heartbeat từ server
      if (msg === "0") {
        console.log(`[6]   → server heartbeat`);
        return;
      }

      // Reload command
      if (msg === "Refresh Page") {
        console.log(`[6]   → server yêu cầu reload`);
        if (!settled) reject(new Error("Server requested page reload"));
        settled = true;
        ws.close();
        return;
      }

      // Destination URL — resolve NGAY
      if (msg.startsWith("r:")) {
        const decoded = decodeLLUrl(msg.slice(2));
        console.log(`[6]   → DESTINATION: ${decoded}`);
        done(decoded);
        return;
      }

      // Task completed — log + /td fire and forget
      const parts = msg.split(",");
      if (parts.length >= 2 && /^\d+$/.test(parts[0])) {
        const [urid, cat, action] = parts;
        console.log(`[6]   → TASK DONE urid=${urid} cat=${cat} action=${action}`);
        const tdUrl = `https://${reportHost}/td?ac=${action||'auto_complete'}&urid=${urid}&&cat=${cat}&tid=${pageConfig.TID}`;
        got(tdUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } }).catch(()=>{});
        return;
      }

      console.log(`[6]   → unknown message format`);
    });

    ws.on("error", (e) => {
      console.log(`[6] WS error:`, e.message);
      if (!settled) reject(e);
    });

    ws.on("close", (code, reason) => {
      console.log(`[6] WS closed: code=${code} reason=${reason.toString()}`);
      if (!settled) reject(new Error(`WS closed unexpectedly: ${code}`));
    });

    // Timeout 3 phút
    setTimeout(() => {
      if (!settled) {
        settled = true;
        ws.close();
        reject(new Error("WS timeout sau 3 phút"));
      }
    }, 180000);
  });
}

// ─── Step 7: Send /p beacon sau auto_complete_seconds ────────────────────────

async function sendCompleteBeacon(cdnBase, task) {
  const url = `${cdnBase}/p?uid=${task.urid}`;
  const delay = (task.auto_complete_seconds || 15) * 1000;

  console.log(`[7] Chờ ${task.auto_complete_seconds}s rồi gửi /p beacon...`);
  await sleep(delay);

  console.log(`[7] BEACON /p → ${url}`);
  try {
    await got(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
      },
    });
    console.log(`[7] ✅ /p sent`);
  } catch (e) {
    console.log(`[7] ⚠ /p error (ok to ignore):`, e.message);
  }

  // Retry /p sau 2s và 5s
  setTimeout(async () => {
    console.log(`[7] BEACON /p retry #2 → ${url}`);
    await got(url, { headers: { "User-Agent": "Mozilla/5.0..." } }).catch(() => {});
  }, delay + 2000);

  setTimeout(async () => {
    console.log(`[7] BEACON /p retry #3 → ${url}`);
    await got(url, { headers: { "User-Agent": "Mozilla/5.0..." } }).catch(() => {});
  }, delay + 5000);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  MAIN — bypass(linkUrl)
// ═══════════════════════════════════════════════════════════════════════════════

async function bypass(linkUrl) {
  console.log(`\n${"═".repeat(60)}`);
  console.log(`  LootLabs Hybrid Bypass`);
  console.log(`  URL: ${linkUrl}`);
  console.log(`${"═".repeat(60)}\n`);

  const t0 = Date.now();

  // 1. Lấy page config từ HTML
  const { pageConfig, cookieMap: initCookies } = await fetchPageConfig(linkUrl);
  pageConfig.cur_url = linkUrl;

  // 2. Lấy CDN params
  const { cdnHost, reportHost } = await fetchCdnParams(pageConfig);

  // 3. Playwright lấy botd (phần DUY NHẤT cần browser)
  const browserData = await fetchBotdWithBrowser(linkUrl, initCookies);

  // 4. POST /tc lấy tasks
  const { tasks, randSession } = await fetchTasks({ pageConfig, reportHost, browserData });

  if (!tasks.length) throw new Error("Không có tasks, có thể bị detect");

  const firstTask  = tasks[0];
  const urids      = tasks.map(t => t.urid);
  const taskIds    = tasks.map(t => t.task_id);
  const firstUrid  = String(firstTask.urid);
  const wsIndex    = Number(firstUrid.slice(-5)) % 3;
  const cdnBase    = `https://${wsIndex}.${cdnHost}`;
  const sessionId  = firstTask.session_id || randSession;

  console.log(`\n[INFO] wsIndex=${wsIndex} cdnBase=${cdnBase} sessionId=${sessionId}`);

  // 5. Send /st beacons NGAY (server bắt đầu đếm giờ)
  for (const task of tasks) {
    await sendStartBeacon(cdnBase, task);
  }

  // 6. Connect WS + đồng thời chờ rồi gửi /p beacons
  const wsUrl = `wss://${wsIndex}.${cdnHost}/c` +
    `?uid=${urids.join(",")}&cat=${taskIds.join(",")}` +
    `&key=${pageConfig.KEY}&session_id=${sessionId}&is_loot=1&tid=${pageConfig.TID}`;

  // /p beacon chạy ngầm — KHÔNG block, không await
  for (const task of tasks) sendCompleteBeacon(cdnBase, task);

  // Chỉ await WS — nhận destination là return ngay
  const destinationUrl = await connectWS({ wsUrl, tasks, cdnBase, reportHost, pageConfig });

  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  console.log(`\n${"═".repeat(60)}`);
  console.log(`  ✅ DONE in ${elapsed}s`);
  console.log(`  DESTINATION: ${destinationUrl}`);
  console.log(`${"═".repeat(60)}\n`);

  return destinationUrl;
}

// ─── Express API server ───────────────────────────────────────────────────────

const express = require("express");
const app     = express();
app.use(express.json());

/**
 * GET /bypass?url=https://lootdest.org/s/XXXX
 * POST /bypass  { "url": "https://lootdest.org/s/XXXX" }
 */
app.get("/bypass", async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ error: "Missing ?url= param" });
  try {
    const destination = await bypass(url);
    res.json({ success: true, destination });
  } catch (e) {
    console.error(e);
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post("/bypass", async (req, res) => {
  const url = req.body?.url;
  if (!url) return res.status(400).json({ error: "Missing url in body" });
  try {
    const destination = await bypass(url);
    res.json({ success: true, destination });
  } catch (e) {
    console.error(e);
    res.status(500).json({ success: false, error: e.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`\n🚀 LootLabs Bypass API running on http://localhost:${PORT}`);
  console.log(`   Usage: GET /bypass?url=https://lootdest.org/s/XXXX\n`);
});

module.exports = { bypass };