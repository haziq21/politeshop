import { COOKIE_NAME, parsePrefsCookie } from "#lib/preferences.ts";

import type { LayoutServerLoad } from "./$types";

export const load: LayoutServerLoad = async ({ locals, cookies }) => {
  // POLITEShop exposes polite.baseUrl (e.g. "https://nplms.polite.edu.sg").
  // Extract just the subdomain so the rest of the app can construct URLs the
  // same way it always has.
  const baseUrl = locals.pl?.polite.baseUrl;
  const subdomain = baseUrl ? (new URL(baseUrl).hostname.split(".")[0] ?? null) : null;

  return { subdomain, theme: parsePrefsCookie(cookies.get(COOKIE_NAME)).theme };
};
