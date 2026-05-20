/* eslint-disable */
// Puppeteer login flow for the Frontegg-hosted sign-in.
// The Frontegg hosted-login UI is rendered inside the <frontegg-app> custom
// element which uses Shadow DOM, so plain document.querySelector* won't find
// inputs/buttons — we use Puppeteer's `pierce/` query handler and a recursive
// shadow-root walker for state dumps.
//
// Env knobs:
//   APP_URL              - default http://localhost:3000
//   PUPPETEER_EMAIL      - default roy.daniel@frontegg.com
//   PUPPETEER_PASSWORD   - default frankZappaAndTheMothers2025!!
//   HEADLESS             - "false" to run headed (default headless)
//   SLOWMO               - ms slowdown between operations (default 0)
//   KEEP_OPEN_MS         - extra ms to leave browser open at the end (default 0)

const puppeteer = require("puppeteer");
const fs = require("fs");
const path = require("path");

const EMAIL = process.env.PUPPETEER_EMAIL || "roy.daniel@frontegg.com";
const PASSWORD =
  process.env.PUPPETEER_PASSWORD || "frankZappaAndTheMothers2025!!";
const APP_URL = process.env.APP_URL || "http://localhost:3000";
const HEADLESS = process.env.HEADLESS !== "false";
const SLOWMO = parseInt(process.env.SLOWMO || "0", 10);
const KEEP_OPEN_MS = parseInt(process.env.KEEP_OPEN_MS || "0", 10);

const SCREENSHOT_DIR = path.join(__dirname, "screenshots");
fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
for (const f of fs.readdirSync(SCREENSHOT_DIR)) {
  try {
    fs.unlinkSync(path.join(SCREENSHOT_DIR, f));
  } catch (_) {}
}

const ts = () => new Date().toISOString().slice(11, 23);
const log = (...a) => console.log(`[${ts()}][pup]`, ...a);
const errLog = (...a) => console.error(`[${ts()}][pup:ERR]`, ...a);

let step = 0;
async function shot(page, name) {
  step++;
  const num = String(step).padStart(2, "0");
  const file = path.join(SCREENSHOT_DIR, `${num}-${name}.png`);
  try {
    await page.screenshot({ path: file, fullPage: true });
    log(`screenshot ${num}-${name}.png`);
  } catch (e) {
    errLog(`screenshot failed: ${e.message}`);
  }
}

async function dumpHtml(page, name) {
  const file = path.join(SCREENSHOT_DIR, `${name}.html`);
  try {
    fs.writeFileSync(file, await page.content());
    log(`html dump → ${file}`);
  } catch (e) {
    errLog(`html dump failed: ${e.message}`);
  }
}

// Walk light + shadow DOMs and report every input/button/anchor. Lets us see
// the form even when it lives inside a web component's shadow root.
async function dumpPageState(page, label = "page-state") {
  try {
    const state = await page.evaluate(() => {
      const walk = (root, acc) => {
        const all = root.querySelectorAll
          ? root.querySelectorAll("*")
          : [];
        for (const el of all) {
          const tag = el.tagName.toLowerCase();
          if (tag === "input") {
            acc.inputs.push({
              name: el.name,
              type: el.type,
              id: el.id,
              placeholder: el.placeholder,
              ariaLabel: el.getAttribute("aria-label"),
              autocomplete: el.getAttribute("autocomplete"),
              visible: !!(
                el.offsetParent !== null ||
                (el.getClientRects && el.getClientRects().length)
              ),
              disabled: el.disabled,
            });
          } else if (tag === "button") {
            acc.buttons.push({
              text: (el.innerText || el.textContent || "").trim().slice(0, 80),
              type: el.type,
              disabled: el.disabled,
              ariaLabel: el.getAttribute("aria-label"),
            });
          }
          if (el.shadowRoot) walk(el.shadowRoot, acc);
        }
      };
      const acc = { inputs: [], buttons: [] };
      walk(document, acc);
      return {
        url: window.location.href,
        title: document.title,
        inputs: acc.inputs,
        buttons: acc.buttons,
      };
    });
    log(`${label}:`, JSON.stringify(state, null, 2));
    return state;
  } catch (e) {
    errLog(`dumpPageState failed: ${e.message}`);
    return null;
  }
}

// Wait until the deep query finds a *truly visible* input matching one of the
// type/name hints, then return a Puppeteer ElementHandle. We use a stricter
// check than `boundingBox()` because Frontegg keeps the password input in the
// DOM during the email step but inside a collapsed container — boundingBox
// alone reports it as having size.
async function waitForShadowInput(page, selectors, timeout = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    for (const sel of selectors) {
      const handle = await page.$(`pierce/${sel}`);
      if (handle) {
        const visible = await handle.evaluate((el) => {
          const cs = getComputedStyle(el);
          if (
            cs.visibility === "hidden" ||
            cs.display === "none" ||
            parseFloat(cs.opacity) === 0
          )
            return false;
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) return false;
          // Walk up parents (and across shadow boundaries via host) for hidden ancestors.
          let p = el.parentElement;
          while (!p) {
            const root = el.getRootNode();
            if (root && root.host) {
              el = root.host;
              p = el.parentElement;
            } else break;
          }
          while (p) {
            const pcs = getComputedStyle(p);
            if (
              pcs.display === "none" ||
              pcs.visibility === "hidden" ||
              parseFloat(pcs.opacity) === 0
            )
              return false;
            if (!p.parentElement) {
              const root = p.getRootNode();
              if (root && root.host) p = root.host;
              else p = null;
            } else {
              p = p.parentElement;
            }
          }
          return true;
        });
        if (visible) return handle;
        await handle.dispose();
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(
    `Timed out waiting for visible input matching any of: ${selectors.join(", ")}`,
  );
}

// Click a button by inner text, piercing shadow roots. Returns true if clicked.
async function clickButtonByText(page, patterns) {
  return await page.evaluate((patterns) => {
    const re = patterns.map((p) => new RegExp(p, "i"));
    const found = [];
    const walk = (root) => {
      const all = root.querySelectorAll
        ? root.querySelectorAll("button, [role='button']")
        : [];
      for (const el of all) {
        const text = (el.innerText || el.textContent || "").trim();
        if (re.some((r) => r.test(text)) && !el.disabled) found.push(el);
      }
      const all2 = root.querySelectorAll ? root.querySelectorAll("*") : [];
      for (const el of all2) {
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(document);
    if (found.length === 0) return false;
    found[0].scrollIntoView({ block: "center" });
    found[0].click();
    return true;
  }, patterns);
}

(async () => {
  log(`config: APP_URL=${APP_URL} HEADLESS=${HEADLESS} SLOWMO=${SLOWMO}`);
  log(`credentials: ${EMAIL} / ${"*".repeat(PASSWORD.length)}`);
  log("launching browser...");

  const browser = await puppeteer.launch({
    headless: HEADLESS,
    slowMo: SLOWMO,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--window-size=1280,900",
    ],
    defaultViewport: { width: 1280, height: 900 },
  });

  const page = await browser.newPage();

  page.on("console", (msg) => {
    const t = msg.type();
    if (t === "error" || t === "warning") log(`[browser:${t}] ${msg.text()}`);
  });
  page.on("pageerror", (e) => errLog(`[page-error] ${e.message}`));
  page.on("requestfailed", (req) => {
    const f = req.failure();
    errLog(
      `[req-failed] ${req.method()} ${req.url()} — ${f ? f.errorText : "unknown"}`,
    );
  });
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) log(`[nav] → ${frame.url()}`);
  });

  // Capture the token-exchange response so we can surface the JWT even when
  // the SDK stores it in memory or http-only cookies.
  const capturedTokens = [];
  page.on("response", async (res) => {
    const url = res.url();
    const status = res.status();
    if (status >= 400) errLog(`[resp ${status}] ${url}`);
    else if (
      /oauth|frontegg\.com\/.*\/(login|authorize|token|prelogin)|identity\/resources\/auth/i.test(
        url,
      ) &&
      status < 300
    )
      log(`[resp ${status}] ${url}`);

    if (/\/oauth\/token(\?|$)/.test(url) && status >= 200 && status < 300) {
      try {
        const body = await res.json();
        capturedTokens.push({ url, body });
        log(`captured token-exchange response from ${url}`);
      } catch (e) {
        // some 204s have no body
      }
    }
  });

  try {
    log(`navigating to ${APP_URL} ...`);
    await page.goto(APP_URL, {
      waitUntil: "networkidle2",
      timeout: 60000,
    });
    await shot(page, "app-loaded");

    log('waiting for Welcome "Sign in" button ...');
    await page.waitForSelector("button.primary-button", {
      timeout: 20000,
      visible: true,
    });

    log("clicking Sign in ...");
    await Promise.all([
      page
        .waitForNavigation({ waitUntil: "networkidle2", timeout: 30000 })
        .catch((e) => log(`nav after sign-in click warn: ${e.message}`)),
      page.click("button.primary-button"),
    ]);
    log(`url after Sign in: ${page.url()}`);
    await shot(page, "frontegg-login");

    // Give the shadow-DOM login box a moment to render after networkidle.
    await new Promise((r) => setTimeout(r, 1500));
    await dumpPageState(page, "frontegg-login-state");

    // ---- Email step ----
    log("waiting for identifier input (piercing shadow DOM) ...");
    const emailHandle = await waitForShadowInput(
      page,
      [
        'input[name="identifier"]',
        'input[type="email"]',
        'input[name="email"]',
        'input[autocomplete="email"]',
        'input[autocomplete="username"]',
      ],
      30000,
    );
    log("identifier input found, typing email ...");
    await emailHandle.click({ clickCount: 3 });
    await emailHandle.type(EMAIL, { delay: 30 });
    await shot(page, "email-typed");

    log('clicking "continue" to advance to password step ...');
    const continueClicked = await clickButtonByText(page, [
      "^\\s*continue\\s*$",
      "^\\s*next\\s*$",
    ]);
    if (!continueClicked) {
      errLog('no "continue" button found — falling back to Enter');
      await page.keyboard.press("Enter");
    } else {
      log("continue clicked");
    }

    // The password input is in the DOM at step 1 but inside a collapsed
    // container; we rely on the *submit button text* flipping from "continue"
    // to "login"/"sign in" as the unambiguous step-2 signal.
    log("waiting for password step (submit button text to flip) ...");
    await page.waitForFunction(
      () => {
        const norm = (s) => (s || "").trim().toLowerCase();
        const matches = (text) =>
          text === "login" || text === "log in" || text === "sign in";
        const walk = (root) => {
          if (!root.querySelectorAll) return false;
          for (const b of root.querySelectorAll("button")) {
            if (b.type === "submit" && matches(norm(b.innerText || b.textContent)))
              return true;
          }
          for (const el of root.querySelectorAll("*")) {
            if (el.shadowRoot && walk(el.shadowRoot)) return true;
          }
          return false;
        };
        return walk(document);
      },
      { timeout: 30000 },
    );
    log("step 2 detected (login button present)");
    await shot(page, "after-continue");

    // ---- Password step ----
    log("waiting for visible password input ...");
    const pwHandle = await waitForShadowInput(
      page,
      ['input[type="password"]', 'input[name="password"]'],
      30000,
    );
    await pwHandle.click({ clickCount: 3 });
    await pwHandle.type(PASSWORD, { delay: 30 });
    await shot(page, "password-typed");

    log("clicking login ...");
    const loginClicked = await clickButtonByText(page, [
      "^\\s*login\\s*$",
      "^\\s*log\\s*in\\s*$",
      "^\\s*sign\\s*in\\s*$",
    ]);
    if (!loginClicked) {
      log('no "login" button found — falling back to Enter');
      await page.keyboard.press("Enter");
    } else {
      log("login clicked");
    }

    // ---- Wait for terminal state, auto-dismissing known interstitials. ----
    // We loop because Frontegg can interleave several screens after the
    // password is accepted (passkey-prompt, "Continue to app", etc.) before
    // finally redirecting back to our app origin.
    log("waiting for post-login terminal state (auto-dismissing interstitials) ...");
    const deadline = Date.now() + 90000;
    let outcome = null;
    while (Date.now() < deadline) {
      outcome = await page.evaluate((origin) => {
        if (window.location.origin === origin) return "redirected";
        let allText = (document.body && document.body.innerText) || "";
        const walk = (root) => {
          const all = root.querySelectorAll ? root.querySelectorAll("*") : [];
          for (const el of all) {
            if (el.shadowRoot) {
              allText += "\n" + (el.shadowRoot.textContent || "");
              walk(el.shadowRoot);
            }
          }
        };
        walk(document);
        if (/use\s*passkeys.*easier|passkeys.*secure\s*sign\s*in/i.test(allText))
          return "passkey-prompt";
        if (/set\s*up\s*mfa/i.test(allText)) return "mfa-setup";
        if (/multi[- ]factor|verification\s*code|authenticator\s*code|enter\s*the\s*code|6[- ]digit/i.test(allText))
          return "mfa-challenge";
        if (/invalid\s*(email|password|credentials)|incorrect|wrong/i.test(allText))
          return "credentials-error";
        return "pending";
      }, APP_URL);

      if (outcome === "redirected") {
        break;
      }
      if (outcome === "passkey-prompt") {
        log('passkey enrollment prompt detected — clicking "Continue to app"');
        await shot(page, "passkey-prompt");
        const clicked = await clickButtonByText(page, [
          "^\\s*continue\\s*to\\s*app\\s*$",
          "^\\s*skip\\s*$",
          "^\\s*not\\s*now\\s*$",
        ]);
        if (!clicked) {
          errLog('could not find "Continue to app" button');
          await dumpPageState(page, "passkey-no-skip");
          throw new Error('"Continue to app" button not found');
        }
        // Give the click a moment to register & navigate; loop will re-check.
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      if (outcome === "mfa-setup") {
        await shot(page, "post-login-mfa-setup");
        log("");
        log("=========================================================");
        log("CREDENTIALS ACCEPTED — but the Frontegg tenant requires");
        log("MFA enrollment for this user before completing sign-in.");
        log("Disable MFA enforcement in the Frontegg admin, or extend");
        log("this script to handle the enrollment.");
        log("=========================================================");
        process.exitCode = 0;
        return;
      }
      if (outcome === "mfa-challenge") {
        await shot(page, "post-login-mfa-challenge");
        log("MFA challenge detected — credentials accepted but a code is required.");
        process.exitCode = 0;
        return;
      }
      if (outcome === "credentials-error") {
        await shot(page, "credentials-error");
        await dumpPageState(page, "credentials-error");
        throw new Error("Credentials rejected by Frontegg");
      }
      await new Promise((r) => setTimeout(r, 500));
    }

    if (outcome !== "redirected") {
      errLog(`timed out waiting for app origin; last outcome: ${outcome}`);
      await shot(page, "post-login-timeout");
      await dumpPageState(page, "post-login-timeout");
      await dumpHtml(page, "post-login-timeout");
      throw new Error("Did not return to app origin in 90s");
    }
    log(`back at app: ${page.url()}`);
    await shot(page, "back-at-app");

    // ---- Confirm authenticated UI ----
    log("waiting for authenticated UI (Logout button) ...");
    await page.waitForFunction(
      () => {
        const btns = Array.from(document.querySelectorAll("button"));
        return btns.some((b) =>
          /^logout$/i.test((b.innerText || "").trim()),
        );
      },
      { timeout: 30000 },
    );

    const greeting = await page
      .$eval("h1.title", (el) => (el.textContent || "").trim())
      .catch(() => null);
    log(`greeting: ${JSON.stringify(greeting)}`);

    await shot(page, "authenticated");

    // ---- Extract JWT / session tokens ----
    log("extracting session tokens ...");

    // 1) Captured `/oauth/token` response bodies (most reliable source).
    if (capturedTokens.length) {
      log(`captured ${capturedTokens.length} oauth/token response(s):`);
      for (const t of capturedTokens) {
        log(`  url: ${t.url}`);
        log(`  body: ${JSON.stringify(t.body, null, 2)}`);
      }
    } else {
      log("no oauth/token response captured (it may have already happened before listener attached)");
    }

    // 2) ALL cookies across all visited domains (via CDP).
    const cdpClient = await page.target().createCDPSession();
    const { cookies: allCookies } = await cdpClient.send("Network.getAllCookies");
    log(`cookies (all domains, CDP): ${allCookies.length} total`);
    for (const c of allCookies) {
      const v = c.value || "";
      const summary = v.length > 60 ? `${v.slice(0, 48)}…(${v.length} chars)` : v;
      log(`  • ${c.name} = ${summary}  [${c.domain}${c.path}${c.httpOnly ? " http-only" : ""}${c.secure ? " secure" : ""}]`);
    }
    await cdpClient.detach().catch(() => {});

    // 3) localStorage / sessionStorage on app origin.
    const storage = await page.evaluate(() => {
      const ls = {};
      const ss = {};
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        ls[k] = localStorage.getItem(k);
      }
      for (let i = 0; i < sessionStorage.length; i++) {
        const k = sessionStorage.key(i);
        ss[k] = sessionStorage.getItem(k);
      }
      return { localStorage: ls, sessionStorage: ss };
    });
    log(
      `app-origin storage: localStorage keys=${Object.keys(storage.localStorage).length}, sessionStorage keys=${Object.keys(storage.sessionStorage).length}`,
    );

    // 4) Hunt for JWT-shaped values across every source.
    const jwtRe = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
    const decodeJwt = (m) => {
      const [h, p] = m.split(".");
      const dec = (b) =>
        JSON.parse(
          Buffer.from(b.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
        );
      return { header: dec(h), payload: dec(p) };
    };

    const collected = [];
    const scan = (label, value) => {
      if (typeof value !== "string") return;
      const matches = value.match(jwtRe);
      if (matches) for (const m of matches) collected.push({ source: label, value: m });
    };

    for (const t of capturedTokens) {
      for (const [k, v] of Object.entries(t.body || {})) scan(`oauth/token.body.${k}`, v);
    }
    for (const c of allCookies) scan(`cookie:${c.domain}/${c.name}`, c.value);
    for (const [k, v] of Object.entries(storage.localStorage)) scan(`localStorage.${k}`, v);
    for (const [k, v] of Object.entries(storage.sessionStorage)) scan(`sessionStorage.${k}`, v);

    if (collected.length === 0) {
      log("no JWT-shaped values found anywhere we can read");
    } else {
      // de-dupe
      const seen = new Set();
      const unique = collected.filter((c) => {
        if (seen.has(c.value)) return false;
        seen.add(c.value);
        return true;
      });
      log(`found ${unique.length} JWT(s):`);
      for (const c of unique) {
        log(`  source: ${c.source}`);
        log(`  jwt:    ${c.value}`);
        try {
          const decoded = decodeJwt(c.value);
          log(`  header:  ${JSON.stringify(decoded.header)}`);
          log(`  payload: ${JSON.stringify(decoded.payload, null, 2)}`);
        } catch (e) {
          log(`  (could not decode: ${e.message})`);
        }
        log("");
      }
    }

    log("LOGIN SUCCESSFUL");
    process.exitCode = 0;
  } catch (e) {
    errLog(`FAILED: ${e.message}`);
    errLog(e.stack);
    await shot(page, "error-state").catch(() => {});
    await dumpHtml(page, "error-state").catch(() => {});
    await dumpPageState(page, "error-state").catch(() => {});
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
