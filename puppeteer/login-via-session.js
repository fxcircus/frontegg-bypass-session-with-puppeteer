/* eslint-disable */
// =============================================================================
// Frontegg session-bypass login flow.
//
// Mints a refresh token via Frontegg's vendor API and injects it as a cookie
// into Puppeteer's browser. When the React app loads, the @frontegg/react SDK
// runs its normal silent-refresh on mount — which finds our injected cookie,
// exchanges it for an access_token, and bootstraps the app as authenticated.
// No password, no UI form, no OAuth redirect.
//
// Flow:
//   1. Vendor auth         POST {api-region}/auth/vendor/                  → vendor JWT
//   2. Create user session POST {api-region}/identity/.../user/session     → refresh-token UUID
//   3. Plant cookie        fe_refresh_<mangled-client-id>=<refresh-token>  on the Frontegg domain
//   4. Open the app        http://localhost:3000  →  SDK auto-refreshes    → authenticated
//
// All configuration via `.env`. See `.env.example`.
// =============================================================================

const puppeteer = require("puppeteer");
const fs = require("fs");
const path = require("path");

// ---------- minimal dotenv loader (no extra dep) -----------------------------
function loadDotenv(file) {
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    )
      val = val.slice(1, -1);
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadDotenv(path.join(__dirname, "..", ".env"));

// ---------- region resolution ------------------------------------------------
const REGION_HOSTS = {
  EU: "https://api.frontegg.com",
  US: "https://api.us.frontegg.com",
  CA: "https://api.ca.frontegg.com",
  AU: "https://api.au.frontegg.com",
  UK: "https://api.uk.frontegg.com",
};

// ---------- config validation ------------------------------------------------
function need(key) {
  const v = process.env[key];
  if (!v || !v.trim()) {
    console.error(`[config] Missing required env var: ${key} (see .env.example)`);
    process.exit(1);
  }
  return v.trim();
}

const REGION = need("FRONTEGG_REGION").toUpperCase();
if (!REGION_HOSTS[REGION]) {
  console.error(
    `[config] Invalid FRONTEGG_REGION="${REGION}". Must be one of: ${Object.keys(REGION_HOSTS).join(", ")}`,
  );
  process.exit(1);
}
const API_BASE = REGION_HOSTS[REGION];
const CLIENT_ID = need("FRONTEGG_CLIENT_ID");
const SECRET = need("FRONTEGG_SECRET");
const USER_ID = need("FRONTEGG_USER_ID");
const FRONTEGG_BASE_URL = need("REACT_APP_FRONTEGG_BASE_URL").replace(/\/+$/, "");
const APP_ID = need("REACT_APP_FRONTEGG_APP_ID");
const APP_URL = (process.env.APP_URL || "http://localhost:3000").replace(/\/+$/, "");
const HEADLESS = process.env.HEADLESS !== "false";
const KEEP_OPEN_MS = parseInt(process.env.KEEP_OPEN_MS || "0", 10);

// ---------- cookie name mangle: drop the FIRST dash --------------------------
// e.g. f226891e-6a9e-4e21-b5d1-343811cac6ed  →  f226891e6a9e-4e21-b5d1-343811cac6ed
function mangleClientId(uuid) {
  const i = uuid.indexOf("-");
  if (i < 0) return uuid;
  return uuid.slice(0, i) + uuid.slice(i + 1);
}
const COOKIE_NAME = `fe_refresh_${mangleClientId(CLIENT_ID)}`;
const FRONTEGG_HOST = new URL(FRONTEGG_BASE_URL).host;
const COOKIE_DOMAIN = "." + FRONTEGG_HOST; // leading dot → all subdomains

// ---------- logging helpers --------------------------------------------------
const ts = () => new Date().toISOString().slice(11, 23);
const log = (...a) => console.log(`[${ts()}][session]`, ...a);
const errLog = (...a) => console.error(`[${ts()}][session:ERR]`, ...a);

const SCREENSHOT_DIR = path.join(__dirname, "screenshots-session");
fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
for (const f of fs.readdirSync(SCREENSHOT_DIR)) {
  try {
    fs.unlinkSync(path.join(SCREENSHOT_DIR, f));
  } catch (_) {}
}
let stepN = 0;
async function shot(page, name) {
  stepN++;
  const file = path.join(
    SCREENSHOT_DIR,
    `${String(stepN).padStart(2, "0")}-${name}.png`,
  );
  try {
    await page.screenshot({ path: file, fullPage: true });
    log(`screenshot ${path.basename(file)}`);
  } catch (e) {
    errLog(`screenshot failed: ${e.message}`);
  }
}

// ---------- helper: surface fetch failure detail clearly ---------------------
async function callJson(label, url, init) {
  log(`→ ${init.method || "GET"} ${url}`);
  const res = await fetch(url, init);
  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch (_) {
    body = { _raw: text };
  }
  log(`← ${res.status} ${label}`);
  if (!res.ok) {
    errLog(`${label} failed:`, JSON.stringify(body, null, 2));
    throw new Error(`${label} failed with HTTP ${res.status}`);
  }
  return body;
}

// =============================================================================
(async () => {
  log(`region=${REGION}  apiBase=${API_BASE}`);
  log(`fronteggDomain=${FRONTEGG_HOST}  appId=${APP_ID}`);
  log(`userId=${USER_ID}`);
  log(`cookie: ${COOKIE_NAME}  (domain=${COOKIE_DOMAIN})`);

  // ---- precheck: dev server reachable ----
  try {
    const r = await fetch(APP_URL, { method: "GET" });
    log(`app reachable: HTTP ${r.status} ${APP_URL}`);
  } catch (e) {
    errLog(`cannot reach ${APP_URL}: ${e.message}`);
    errLog("Start the React dev server first:  npm start");
    process.exit(2);
  }

  // ---- 1. vendor auth ----
  log("STEP 1 — vendor auth");
  const vendorAuth = await callJson(
    "vendor-auth",
    `${API_BASE}/auth/vendor/`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId: CLIENT_ID, secret: SECRET }),
    },
  );
  const vendorJwt = vendorAuth.token || vendorAuth.accessToken;
  if (!vendorJwt) {
    errLog("vendor-auth response has no token:", JSON.stringify(vendorAuth));
    process.exit(1);
  }
  log(`vendor JWT acquired (${vendorJwt.length} chars), expiresIn=${vendorAuth.expiresIn ?? "?"}s`);

  // ---- 2. create user session ----
  log("STEP 2 — create user session");
  const session = await callJson(
    "vendor-session-create",
    `${API_BASE}/identity/resources/auth/v1/vendor-only/user/session`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${vendorJwt}`,
      },
      body: JSON.stringify({ userId: USER_ID }),
    },
  );
  const refreshToken = session.refreshToken;
  const sessionId = session.sessionId;
  if (!refreshToken) {
    errLog("session-create response has no refreshToken:", JSON.stringify(session));
    process.exit(1);
  }
  log(`refreshToken: ${refreshToken}`);
  log(`sessionId:    ${sessionId}`);

  // ---- 2b. Harvest the FULL session-cookie suite from a v2 refresh call ----
  // The vendor session create only gives us a refresh token. The SDK's silent
  // flow needs BOTH fe_refresh_* AND fe_device_<userId> cookies — and the
  // device cookie only comes back as a Set-Cookie header on a refresh
  // response. So we do one Node-side refresh, parse the Set-Cookie headers,
  // and plant everything in Puppeteer below.
  log("STEP 2b — Node refresh to harvest fe_device_* alongside rotated fe_refresh_*");
  const harvestRes = await fetch(
    `${FRONTEGG_BASE_URL}/identity/resources/auth/v2/user/token/refresh`,
    {
      method: "POST",
      headers: {
        cookie: `${COOKIE_NAME}=${refreshToken}`,
        "content-type": "application/json",
        origin: APP_URL,
      },
      body: "{}",
    },
  );
  if (harvestRes.status >= 400) {
    errLog(`harvest refresh failed: HTTP ${harvestRes.status}`);
    errLog(await harvestRes.text());
    process.exit(1);
  }
  const harvestBody = await harvestRes.json();
  const setCookieHeaders = harvestRes.headers.getSetCookie();
  log(`harvested ${setCookieHeaders.length} Set-Cookie header(s):`);

  function parseSetCookie(str) {
    const parts = str.split(";").map((s) => s.trim());
    const eq = parts[0].indexOf("=");
    const out = {
      name: parts[0].slice(0, eq),
      value: parts[0].slice(eq + 1),
      secure: false,
      httpOnly: false,
    };
    for (let i = 1; i < parts.length; i++) {
      const a = parts[i];
      const ai = a.indexOf("=");
      const k = (ai < 0 ? a : a.slice(0, ai)).toLowerCase();
      const v = ai < 0 ? "" : a.slice(ai + 1);
      if (k === "domain") out.domain = v;
      else if (k === "path") out.path = v;
      else if (k === "expires") out.expires = v;
      else if (k === "samesite") out.sameSite = v;
      else if (k === "secure") out.secure = true;
      else if (k === "httponly") out.httpOnly = true;
    }
    return out;
  }
  const harvestedCookies = setCookieHeaders.map(parseSetCookie);
  for (const c of harvestedCookies) {
    log(`  • ${c.name} = ${c.value.slice(0, 32)}…  [${c.domain}${c.path}]`);
  }
  if (harvestBody.auth && harvestBody.auth.accessToken) {
    log(`✓ harvest call also returned accessToken (${harvestBody.auth.accessToken.length} chars)`);
  }
  // Stash the harvest body so the JWT extractor at the end has something to
  // surface — the SDK's silent flow doesn't hit /oauth/token, so without this
  // we'd have no JWT in the final output despite a successful login.
  const harvestForOutput = {
    url: "node-side:/identity/.../v2/user/token/refresh",
    body: harvestBody.auth || harvestBody,
  };

  // ---- 3. launch a clean browser & plant the refresh cookie ----
  log("STEP 3 — launch fresh Puppeteer, plant refresh cookie");
  const browser = await puppeteer.launch({
    headless: HEADLESS,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--window-size=1280,900",
      // Make sure 3rd-party cookies (cross-site SameSite=None) work — defaults
      // in Puppeteer's Chromium already allow this, but be explicit.
      "--disable-features=BlockThirdPartyCookies",
    ],
    defaultViewport: { width: 1280, height: 900 },
  });
  const page = await browser.newPage();

  // Console + network observability so failures are debuggable from logs.
  page.on("console", (msg) => {
    const t = msg.type();
    if (t === "error" || t === "warning") log(`[browser:${t}] ${msg.text()}`);
  });
  page.on("pageerror", (e) => errLog(`[page-error] ${e.message}`));
  page.on("requestfailed", (req) => {
    const f = req.failure();
    errLog(`[req-failed] ${req.method()} ${req.url()} — ${f ? f.errorText : "?"}`);
  });
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) log(`[nav] → ${frame.url()}`);
  });

  // Capture the SDK's silent-refresh response body — that's where the JWT lands.
  const capturedTokens = [];
  page.on("response", async (res) => {
    const url = res.url();
    const status = res.status();
    if (status >= 400 && /frontegg|oauth|identity/i.test(url))
      errLog(`[resp ${status}] ${url}`);
    else if (/frontegg|oauth|identity/i.test(url) && status < 400)
      log(`[resp ${status}] ${url}`);

    if (
      /\/(oauth\/token|identity\/resources\/auth\/v\d+\/user\/token\/refresh)(\?|$)/.test(
        url,
      ) &&
      status >= 200 &&
      status < 300
    ) {
      try {
        const body = await res.json();
        capturedTokens.push({ url, body });
      } catch (_) {}
    }
  });

  try {
    const cdp = await page.target().createCDPSession();
    await cdp.send("Network.enable");

    // Visit the Frontegg origin first so cookies are planted in the right
    // partition key (matches what a real login produces).
    log("STEP 3a — first-party context on Frontegg origin ...");
    await page.goto(`${FRONTEGG_BASE_URL}/oauth/account/login`, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });
    log(`first-party context: ${page.url()}`);

    log("STEP 3b — plant harvested cookies via CDP ...");
    for (const c of harvestedCookies) {
      const domain = c.domain || FRONTEGG_HOST;
      await cdp.send("Network.setCookie", {
        name: c.name,
        value: c.value,
        domain,
        path: c.path || "/",
        secure: true,
        httpOnly: true,
        sameSite: c.sameSite || "None",
        url: `${FRONTEGG_BASE_URL}/`,
      });
      log(`  planted ${c.name} on ${domain}`);
    }

    const { cookies: post } = await cdp.send("Network.getAllCookies");
    log(`cookie jar now contains ${post.length} cookie(s):`);
    for (const c of post) {
      const v = c.value || "";
      const summary = v.length > 36 ? `${v.slice(0, 28)}…(${v.length} chars)` : v;
      log(
        `  • ${c.name} = ${summary}  [${c.domain}${c.path}${c.httpOnly ? " http-only" : ""}${c.secure ? " secure" : ""}; sameSite=${c.sameSite}]`,
      );
    }

    // ---- 4. Drive the SDK's own OAuth flow. With the refresh cookie present,
    // Frontegg's authorize endpoint should recognize the session and skip the
    // login form — auto-redirecting back to /oauth/callback?code=... where the
    // SDK completes the exchange. That's the canonical "remember me" path. ---
    log(`STEP 4 — navigate to ${APP_URL} and trigger SDK OAuth start`);
    await page.goto(APP_URL, { waitUntil: "networkidle2", timeout: 60000 });
    await shot(page, "app-loaded-welcome");

    log("clicking Welcome's Sign in to kick off the SDK's OAuth flow ...");
    await page.waitForSelector("button.primary-button", {
      timeout: 20000,
      visible: true,
    });
    await page.click("button.primary-button");

    // Wait for the SDK's full silent round-trip: app → /oauth/prelogin →
    // /oauth/callback?code=... → /oauth/token → app (authenticated).
    // If the cookie isn't recognized we'll instead land on /oauth/account/login
    // with a visible form — bail out clearly in that case.
    log("waiting for OAuth round-trip (cookie should make Frontegg auto-redirect) ...");
    const deadline = Date.now() + 30000;
    let outcome = "pending";
    while (Date.now() < deadline) {
      const url = page.url();
      if (url.startsWith(APP_URL)) {
        // Check if we're authenticated yet.
        const isAuthed = await page.evaluate(() => {
          const btns = Array.from(document.querySelectorAll("button"));
          return btns.some((b) =>
            /^logout$/i.test((b.innerText || "").trim()),
          );
        });
        if (isAuthed) {
          outcome = "authed";
          break;
        }
      }
      // Did we end up at the login form? That means the cookie wasn't enough.
      if (/\/oauth\/account\/login/.test(url)) {
        // The form may render via shadow DOM; check the page text.
        const stillForm = await page.evaluate(() => {
          const t = document.body ? document.body.innerText : "";
          return /sign\s*in.*\b(email|phone)/i.test(t) ||
            /enter\s*email/i.test(t);
        });
        if (stillForm) {
          outcome = "form-shown";
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 500));
    }

    if (outcome === "form-shown") {
      errLog("Frontegg showed the login form — the refresh cookie was NOT recognized for auto-authorize.");
      errLog("This means the bypass-via-cookie approach doesn't work for this tenant configuration.");
      errLog("Likely cause: Frontegg's /oauth/authorize doesn't accept fe_refresh_* for SSO auto-resume on this app.");
      await shot(page, "form-shown");
      throw new Error("cookie not honored by /oauth/authorize");
    }

    if (outcome !== "authed") {
      errLog(`timed out; last url: ${page.url()}`);
      await shot(page, "timeout");
      throw new Error("did not reach authed state within 30s");
    }

    const greeting = await page
      .$eval("h1.title", (el) => (el.textContent || "").trim())
      .catch(() => null);
    log(`greeting: ${JSON.stringify(greeting)}`);
    await shot(page, "authenticated");

    // ---- 5. surface the JWT we minted via the bypass ----
    capturedTokens.unshift(harvestForOutput);
    log("EXTRACTED TOKENS");
    if (capturedTokens.length === 0) {
      log("(no token response captured)");
    } else {
      for (const t of capturedTokens) {
        log(`source: ${t.url}`);
        const keys = Object.keys(t.body || {});
        log(`fields: ${keys.join(", ")}`);
        const jwtRe = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/;
        for (const [k, v] of Object.entries(t.body || {})) {
          if (typeof v !== "string") continue;
          const m = v.match(jwtRe);
          if (!m) continue;
          log(`  ${k}:`);
          log(`    ${m[0]}`);
          try {
            const [h, p] = m[0].split(".");
            const dec = (b) =>
              JSON.parse(
                Buffer.from(
                  b.replace(/-/g, "+").replace(/_/g, "/"),
                  "base64",
                ).toString("utf8"),
              );
            log(`    header:  ${JSON.stringify(dec(h))}`);
            log(`    payload: ${JSON.stringify(dec(p), null, 2)}`);
          } catch (e) {
            log(`    (could not decode: ${e.message})`);
          }
        }
      }
    }

    log("");
    log("=========================================================");
    log("BYPASS SUCCESS — app is authenticated without password or UI");
    log("=========================================================");
    process.exitCode = 0;
  } catch (e) {
    errLog(`FAILED: ${e.message}`);
    errLog(e.stack);
    await shot(page, "error-state").catch(() => {});
    process.exitCode = 1;
  } finally {
    if (KEEP_OPEN_MS > 0) {
      log(`keeping browser open for ${KEEP_OPEN_MS}ms ...`);
      await new Promise((r) => setTimeout(r, KEEP_OPEN_MS));
    }
    await browser.close();
    log("browser closed");
  }
})();
