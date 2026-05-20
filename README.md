![React Hosted Login Banner](/public/assets/react-banner.png)

# Frontegg session-bypass demo (Puppeteer)

This project demonstrates two ways to log a user into a Frontegg-protected React app from Puppeteer:

1. **`npm run puppeteer:login`** — the normal way: drives the hosted-login form (email + password).
2. **`npm run puppeteer:session`** — the **bypass**: mints a session via Frontegg's vendor API and boots the app authenticated with **no form, no password, no UI**.

The app itself is the standard Frontegg "React hosted login" sample, unchanged.

---

## Prerequisites

- [Node.js](https://nodejs.org) 20+ (for built-in `fetch`)
- A Frontegg environment with:
  - **Vendor API credentials** (Frontegg Portal → ENVIRONMENT → Keys & domains)
  - At least one **existing user** you want to log in as (the bypass doesn't create users)
  - `http://localhost:3000` listed under **Allowed origins** and **Redirect URLs** for your application

---

## Setup (one-time)

```bash
git clone <repo>
cd react_bypass_session
npm install
cp .env.example .env
```

Then open `.env` and fill in the six values:

| Key | Where to find it |
| --- | --- |
| `FRONTEGG_REGION` | One of `EU`, `US`, `CA`, `AU`, `UK` |
| `FRONTEGG_CLIENT_ID` | Portal → ENVIRONMENT → Keys & domains → **Client ID** |
| `FRONTEGG_SECRET` | Portal → ENVIRONMENT → Keys & domains → **API key** (the secret) |
| `FRONTEGG_USER_ID` | Portal → ENVIRONMENT → Users → click the user → copy the user UUID |
| `REACT_APP_FRONTEGG_BASE_URL` | Portal → ENVIRONMENT → Keys & domains → **Frontegg domain** (e.g. `https://app-xxx.us.frontegg.com`) |
| `REACT_APP_FRONTEGG_APP_ID` | Portal → APPLICATIONS → your application → **Application ID** |

`REACT_APP_*` are inlined into the React bundle by Create React App at dev-server start. **If you edit `.env`, restart `npm start`.**

---

## Run

In one terminal:

```bash
npm start            # boots the React app on http://localhost:3000
```

In a second terminal, pick one:

```bash
npm run puppeteer:login      # form-driven login (asks for credentials in script)
npm run puppeteer:session    # session bypass — boots app authenticated as FRONTEGG_USER_ID
```

Both scripts produce screenshots in `puppeteer/screenshots/` and `puppeteer/screenshots-session/`. Run with `HEADLESS=false` to watch it live, or `KEEP_OPEN_MS=10000` to keep the browser open at the end.

---

## How the bypass works

```
1. POST {api-region}/auth/vendor/                                       → vendor JWT
2. POST {api-region}/identity/resources/auth/v1/vendor-only/user/session → refresh-token UUID
3. POST {fronteggDomain}/identity/resources/auth/v2/user/token/refresh   → access JWT + Set-Cookie:
                                                                            • fe_refresh_<clientId>  (rotated)
                                                                            • fe_device_<userId>     (NEW)
4. Plant BOTH cookies in Puppeteer (in the Frontegg-origin partition).
5. Navigate to http://localhost:3000 → click "Sign in" → SDK silent-authorize
   sees both cookies → 201 → user info endpoints return 200 → app renders authed.
```

### The three API calls in detail

#### 1. Vendor authenticate

Mints a short-lived JWT that authenticates **the integration**, not a user. Used as `Bearer` on the next call only.

```http
POST {api-region}/auth/vendor/
Content-Type: application/json

{ "clientId": "<FRONTEGG_CLIENT_ID>", "secret": "<FRONTEGG_SECRET>" }
```

Response (200):
```json
{ "token": "<vendor JWT>", "expiresIn": 86400 }
```

#### 2. Create user session (vendor-only)

Vendor-authenticated. Creates a server-side session for an existing user and hands back a refresh-token UUID.

```http
POST {api-region}/identity/resources/auth/v1/vendor-only/user/session
Authorization: Bearer <vendor JWT>
Content-Type: application/json

{ "userId": "<FRONTEGG_USER_ID>" }
```

Response (201):
```json
{ "refreshToken": "<uuid>", "sessionId": "<uuid>" }
```

Notes:
- The user must already exist in the tenant (no auto-provisioning).
- The `refreshToken` here is a plain UUID, **not** a JWT.
- Each call creates a new session; previous sessions for the user are not invalidated.

#### 3. Exchange refresh token for a user JWT

Cookie-authenticated. Same endpoint the React SDK's silent flow hits. Returns the user JWT in the body **and** sets two session cookies on the Frontegg domain.

```http
POST {fronteggDomain}/identity/resources/auth/v2/user/token/refresh
Cookie: fe_refresh_<mangled-clientId>=<refreshToken-from-step-2>
Content-Type: application/json

{}
```

Response (200):
```json
{
  "auth": {
    "accessToken": "<JWT>",
    "idToken": "<JWT>",
    "refreshToken": "<new-uuid-rotated>",
    "expiresIn": 600
  },
  "user": { ... },
  "userTenants": [ ... ]
}
```

`Set-Cookie` headers in the response (these are what makes the bypass work):
```
fe_refresh_<mangled-clientId>=<rotated-uuid>;        Domain=...; Path=/; HttpOnly; Secure; SameSite=None
fe_device_<userId-no-dashes>=<uuid>;                 Domain=...; Path=/; HttpOnly; Secure; SameSite=None
```

The script parses both `Set-Cookie` headers and plants them into Puppeteer's cookie jar before navigating to the app.

> **Cookie name mangle** — drop the **first** dash of the UUID. Example: `f226891e-6a9e-4e21-b5d1-343811cac6ed` → `f226891e6a9e-4e21-b5d1-343811cac6ed`. The `fe_device_*` cookie uses the userId with **all** dashes removed; the script never constructs that name — it takes whatever the server sends in `Set-Cookie`.

### Why both cookies are required

Calling `/oauth/authorize/silent` (what the SDK does on `loginWithRedirect`) needs **both** `fe_refresh_*` and `fe_device_<userId>`. The vendor API only returns a refresh-token UUID; the device cookie is created by the server as a `Set-Cookie` response header on a refresh call. The script harvests it from a one-shot Node-side refresh before launching Puppeteer.

### Cookie naming quirk

Both cookie names use a "drop the first dash" mangle of the UUID:
- `fe_refresh_<clientId-no-first-dash>` — e.g. `f226891e-6a9e-4e21-b5d1-343811cac6ed` → `fe_refresh_f226891e6a9e-4e21-b5d1-343811cac6ed`
- `fe_device_<userId-all-dashes-removed>` — set verbatim from the server's `Set-Cookie` header (script doesn't construct it).

### Region → API host

| Region | API host |
| --- | --- |
| `EU` | `https://api.frontegg.com` |
| `US` | `https://api.us.frontegg.com` |
| `CA` | `https://api.ca.frontegg.com` |
| `AU` | `https://api.au.frontegg.com` |
| `UK` | `https://api.uk.frontegg.com` |

Your **Frontegg domain** (`REACT_APP_FRONTEGG_BASE_URL`) is a separate tenant-specific URL from your Frontegg Portal — both are required.

---

## Project layout

```
.env                          # all configuration (gitignored)
.env.example                  # template for your client to copy
src/config/sanboxContextOptions.ts   # reads REACT_APP_FRONTEGG_* from env
puppeteer/login.js            # form-driven login (Frontegg credentials in script)
puppeteer/login-via-session.js # session bypass
puppeteer/screenshots*/       # diagnostic captures from each run (gitignored)
```

---

## Troubleshooting

- **"Missing REACT_APP_FRONTEGG_BASE_URL …" on app start** — `.env` not present or `npm start` was started before `.env` existed. Stop the server, fix `.env`, restart.
- **`puppeteer:session` lands on the login form instead of authed** — usually means `FRONTEGG_USER_ID` is wrong (not a user in your tenant) or your tenant has MFA enrollment forced (disable it in Portal → Authentication → MFA policy, or the user must enroll once via the normal flow first).
- **`puppeteer:login` succeeds but the script reports "MFA required"** — same MFA-enrollment policy as above. The script reports this as a recognized terminal state.
- **CORS / `Allowed origins` errors in the browser console** — add `http://localhost:3000` to your application's Allowed origins in the Frontegg Portal.
