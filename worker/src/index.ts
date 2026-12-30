/**
 * Cloud Phone Maps Sync Relay (Cloudflare Worker + KV)
 * - Expands shortened Google Maps links (maps.app.goo.gl / goo.gl/maps) server-side
 * - Parses origin, destination, coordinates, and travel mode
 * - Stores under a 4-digit numeric code (24h TTL) for effortless HMD 110 4G keypad entry
 */

export interface Env {
  SYNC_KV: KVNamespace;
}

interface ParsedEndpoint {
  raw: string;
  lat?: number;
  lon?: number;
  query?: string;
}

interface ParsedRoute {
  from: ParsedEndpoint | null;
  to: ParsedEndpoint | null;
  mode: "driving" | "foot" | "bike";
  isShortLink: boolean;
  originalUrl: string;
}

const TTL_SECONDS = 86400; // 24 hours
const MAX_HOPS = 5;
const COORD_RE = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/;
const AT_COORD_RE = /@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)(?:,\d+(?:\.\d+)?z)?/;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept",
};

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
  });
}

function isAllowedGoogleHost(hostname: string, pathname: string, searchParams: URLSearchParams): boolean {
  const host = hostname.toLowerCase();
  if (host === "maps.app.goo.gl") return true;
  if (host === "goo.gl" && pathname.startsWith("/maps")) return true;
  if (host === "maps.google.com" || host.startsWith("maps.google.")) return true;
  if (/(^|\.)google\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/.test(host)) {
    return pathname.startsWith("/maps") || searchParams.has("daddr") || searchParams.has("q") || pathname === "/";
  }
  return false;
}

function isShortUrl(u: URL): boolean {
  const host = u.hostname.toLowerCase();
  return host === "maps.app.goo.gl" || (host === "goo.gl" && u.pathname.startsWith("/maps"));
}

async function resolveRedirects(initialUrl: string): Promise<string> {
  let current = initialUrl;
  for (let i = 0; i < MAX_HOPS; i++) {
    const parsed = new URL(current);
    if (parsed.protocol !== "https:") throw new Error("Only HTTPS Google Maps links are allowed.");
    if (!isAllowedGoogleHost(parsed.hostname, parsed.pathname, parsed.searchParams)) {
      throw new Error("URL must point to Google Maps.");
    }
    if (!isShortUrl(parsed)) return current;

    const res = await fetch(current, {
      method: "GET",
      redirect: "manual",
      headers: { "User-Agent": "CloudPhoneMapsSync/1.0" },
    });
    const loc = res.headers.get("location");
    if (!loc) return current;
    current = new URL(loc, current).toString();
  }
  return current;
}

function safeDecode(seg: string): string {
  try {
    return decodeURIComponent(seg.replaceAll("+", " ")).trim();
  } catch {
    return seg.replaceAll("+", " ").trim();
  }
}

function parseEndpoint(raw: string | null | undefined): ParsedEndpoint | null {
  if (!raw) return null;
  const cleaned = safeDecode(raw);
  if (!cleaned || cleaned.toLowerCase() === "current location" || cleaned.toLowerCase() === "my location") {
    return null;
  }
  const m = cleaned.match(COORD_RE);
  if (m) {
    const lat = Number(m[1]);
    const lon = Number(m[2]);
    if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
      return { raw: cleaned, lat, lon };
    }
  }
  return { raw: cleaned, query: cleaned };
}

function mapMode(raw: string | null | undefined): "driving" | "foot" | "bike" {
  const v = (raw || "").toLowerCase().trim();
  if (v === "walking" || v === "walk" || v === "foot" || v === "w") return "foot";
  if (v === "bicycling" || v === "bicycle" || v === "bike" || v === "b") return "bike";
  return "driving";
}

function parseGoogleMapsUrl(rawUrl: string): ParsedRoute | null {
  const u = new URL(rawUrl);
  const sp = u.searchParams;
  const mode = mapMode(sp.get("travelmode") || sp.get("dirflg") || sp.get("mode"));

  const originParam = sp.get("origin") || sp.get("saddr");
  const destParam = sp.get("destination") || sp.get("daddr");
  if (originParam || destParam) {
    return {
      from: parseEndpoint(originParam),
      to: parseEndpoint(destParam),
      mode,
      isShortLink: false,
      originalUrl: rawUrl,
    };
  }

  const dirMatch = u.pathname.match(/\/maps\/dir\/(.+)/i);
  if (dirMatch) {
    const segs: string[] = [];
    for (const seg of dirMatch[1].split("/").filter(Boolean)) {
      if (seg.startsWith("@") || seg.startsWith("data=") || seg.startsWith("am=")) break;
      segs.push(safeDecode(seg));
    }
    if (segs.length >= 2) {
      return {
        from: parseEndpoint(segs[0]),
        to: parseEndpoint(segs[segs.length - 1]),
        mode,
        isShortLink: false,
        originalUrl: rawUrl,
      };
    }
    if (segs.length === 1) {
      return {
        from: null,
        to: parseEndpoint(segs[0]),
        mode,
        isShortLink: false,
        originalUrl: rawUrl,
      };
    }
  }

  const queryParam = sp.get("query") || sp.get("q");
  if (queryParam) {
    return { from: null, to: parseEndpoint(queryParam), mode, isShortLink: false, originalUrl: rawUrl };
  }

  const placeMatch = u.pathname.match(/\/maps\/place\/([^/]+)/i);
  const atMatch = u.pathname.match(AT_COORD_RE) || u.href.match(AT_COORD_RE);
  if (placeMatch && atMatch) {
    return {
      from: null,
      to: { raw: safeDecode(placeMatch[1]), query: safeDecode(placeMatch[1]), lat: Number(atMatch[1]), lon: Number(atMatch[2]) },
      mode,
      isShortLink: false,
      originalUrl: rawUrl,
    };
  }
  if (atMatch) {
    const lat = Number(atMatch[1]);
    const lon = Number(atMatch[2]);
    return { from: null, to: { raw: `${lat.toFixed(5)},${lon.toFixed(5)}`, lat, lon }, mode, isShortLink: false, originalUrl: rawUrl };
  }

  return null;
}

async function generateCode(kv: KVNamespace): Promise<string> {
  for (let i = 0; i < 12; i++) {
    const num = 1000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 9000);
    const code = String(num);
    const exists = await kv.get(`code:${code}`);
    if (!exists) return code;
  }
  throw new Error("Could not allocate a free 4-digit code.");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const reqUrl = new URL(request.url);

    if (request.method === "GET" && reqUrl.pathname === "/") {
      return jsonResponse({ ok: true, service: "cloudphone-maps-sync" });
    }

    if (request.method === "POST" && reqUrl.pathname === "/share") {
      let body: { url?: string };
      try {
        body = (await request.json()) as { url?: string };
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }
      const rawInput = (body.url || "").trim();
      if (!rawInput || rawInput.length > 2048) {
        return jsonResponse({ error: "Provide a Google Maps link." }, 400);
      }
      try {
        const expanded = await resolveRedirects(rawInput);
        const route = parseGoogleMapsUrl(expanded);
        if (!route || (!route.from && !route.to)) {
          return jsonResponse({ error: "Could not find origin or destination in that link." }, 400);
        }
        const code = await generateCode(env.SYNC_KV);
        await env.SYNC_KV.put(`code:${code}`, JSON.stringify(route), { expirationTtl: TTL_SECONDS });
        return jsonResponse({ code, expiresInSeconds: TTL_SECONDS, route });
      } catch (err) {
        return jsonResponse({ error: err instanceof Error ? err.message : "Failed to parse link." }, 400);
      }
    }

    const codeMatch = reqUrl.pathname.match(/^\/code\/(\d{4})$/);
    if (request.method === "GET" && codeMatch) {
      const code = codeMatch[1];
      const raw = await env.SYNC_KV.get(`code:${code}`);
      if (!raw) return jsonResponse({ error: "Code expired or not found." }, 404);
      return jsonResponse({ code, route: JSON.parse(raw) });
    }

    return jsonResponse({ error: "Not found." }, 404);
  },
};
