const SYNC_URL_KEY = "cp_maps_sync_url_v1";

/**
 * Optional Cloudflare Worker relay URL for expanding maps.app.goo.gl short links
 * and exchanging 4-digit keypad codes between a smartphone/PC and HMD 110 4G.
 * Can be set at build time via VITE_SYNC_API_URL or at runtime in Menu -> Sync Relay.
 */
export function getSyncApiBase(): string {
  try {
    const stored = window.localStorage.getItem(SYNC_URL_KEY)?.trim();
    if (stored) return stored.replace(/\/+$/, "");
  } catch {
    // Ignore storage errors (e.g., Clear Data).
  }
  const envUrl = (import.meta.env.VITE_SYNC_API_URL as string | undefined)?.trim();
  return envUrl ? envUrl.replace(/\/+$/, "") : "";
}

export function setSyncApiBase(url: string): void {
  const clean = url.trim().replace(/\/+$/, "");
  try {
    if (!clean) {
      window.localStorage.removeItem(SYNC_URL_KEY);
    } else if (/^https:\/\//i.test(clean)) {
      window.localStorage.setItem(SYNC_URL_KEY, clean);
    }
  } catch {
    // Ignore storage errors.
  }
}
