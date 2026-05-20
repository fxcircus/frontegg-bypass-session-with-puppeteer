// Frontegg context options sourced from `.env` (CRA inlines REACT_APP_* at
// build time). If either variable is missing the app fails to boot — easier to
// diagnose than a downstream auth error.

const baseUrl = process.env.REACT_APP_FRONTEGG_BASE_URL;
const appId = process.env.REACT_APP_FRONTEGG_APP_ID;

if (!baseUrl || !appId) {
  throw new Error(
    "Missing REACT_APP_FRONTEGG_BASE_URL or REACT_APP_FRONTEGG_APP_ID in .env — restart `npm start` after creating .env from .env.example.",
  );
}

export const sanboxContextOptions = {
  baseUrl,
  appId,
};
