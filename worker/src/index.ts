/**
 * Cloud Phone Maps Sync Relay + Google Maps Proxy (Cloudflare Worker + KV)
 * 1) Expands shortened Google Maps links (maps.app.goo.gl / goo.gl/maps) server-side
 * 2) Stores 4-digit numeric codes (24h TTL) for effortless HMD 110 4G keypad entry
 * 3) Optional Google Maps Platform proxy using secret GOOGLE_MAPS_API_KEY:
 *    - GET  /gmaps/status
 *    - GET  /gmaps/geocode?q=...
 *    - POST /gmaps/route  (Routes API v2 Essentials - TRAFFIC_UNAWARE)
 *    - GET  /gmaps/static (Maps Static API Essentials PNG)
 */

export interface Env {
  SYNC_KV: KVNamespace;
  GOOGLE_MAPS_API_KEY?: string;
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
  mode: "driving" | "two_wheeler" | "foot" | "bike";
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

function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS, ...extraHeaders },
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

function mapMode(raw: string | null | undefined): "driving" | "two_wheeler" | "foot" | "bike" {
  const v = (raw || "").toLowerCase().trim();
  if (v === "walking" || v === "walk" || v === "foot" || v === "w") return "foot";
  if (v === "bicycling" || v === "bicycle" || v === "bike" || v === "b") return "bike";
  if (v === "two_wheeler" || v === "two-wheeler" || v === "motorcycle" || v === "9") return "two_wheeler";
  return "driving";
}

function mapDataTravelMode(href: string): "driving" | "two_wheeler" | "foot" | "bike" | null {
  const m = href.match(/!3e(\d+)/);
  if (!m) return null;
  switch (m[1]) {
    case "1":
      return "bike";
    case "2":
      return "foot";
    case "9":
      return "two_wheeler";
    case "0":
      return "driving";
    default:
      return null;
  }
}

function extractDataCoords(href: string): Array<{ lat: number; lon: number }> {
  const out: Array<{ lat: number; lon: number }> = [];
  const re = /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(href)) !== null) {
    const lat = Number(m[1]);
    const lon = Number(m[2]);
    if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
      out.push({ lat, lon });
    }
  }
  return out;
}

function applyDataCoords(
  from: ParsedEndpoint | null,
  to: ParsedEndpoint | null,
  coords: Array<{ lat: number; lon: number }>,
): { from: ParsedEndpoint | null; to: ParsedEndpoint | null } {
  if (coords.length === 0) return { from, to };
  let nextFrom = from;
  let nextTo = to;
  const missingFrom = Boolean(nextFrom && nextFrom.lat === undefined);
  const missingTo = Boolean(nextTo && nextTo.lat === undefined);

  if (coords.length === 1) {
    if (missingTo && !missingFrom && nextTo) {
      nextTo = { ...nextTo, lat: coords[0].lat, lon: coords[0].lon };
    } else if (missingFrom && !missingTo && nextFrom) {
      nextFrom = { ...nextFrom, lat: coords[0].lat, lon: coords[0].lon };
    } else if (missingTo && nextTo) {
      nextTo = { ...nextTo, lat: coords[0].lat, lon: coords[0].lon };
    }
    return { from: nextFrom, to: nextTo };
  }

  if (missingFrom && nextFrom) {
    nextFrom = { ...nextFrom, lat: coords[0].lat, lon: coords[0].lon };
  }
  if (missingTo && nextTo) {
    const last = coords[coords.length - 1];
    nextTo = { ...nextTo, lat: last.lat, lon: last.lon };
  }
  return { from: nextFrom, to: nextTo };
}

function parseGoogleMapsUrl(rawUrl: string): ParsedRoute | null {
  const u = new URL(rawUrl);
  const sp = u.searchParams;
  const mode = mapDataTravelMode(u.href) ?? mapMode(sp.get("travelmode") || sp.get("dirflg") || sp.get("mode"));
  const dataCoords = extractDataCoords(u.href);

  const originParam = sp.get("origin") || sp.get("saddr");
  const destParam = sp.get("destination") || sp.get("daddr");
  if (originParam || destParam) {
    const patched = applyDataCoords(parseEndpoint(originParam), parseEndpoint(destParam), dataCoords);
    return {
      from: patched.from,
      to: patched.to,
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
      const patched = applyDataCoords(parseEndpoint(segs[0]), parseEndpoint(segs[segs.length - 1]), dataCoords);
      return {
        from: patched.from,
        to: patched.to,
        mode,
        isShortLink: false,
        originalUrl: rawUrl,
      };
    }
    if (segs.length === 1) {
      const patched = applyDataCoords(null, parseEndpoint(segs[0]), dataCoords);
      return {
        from: null,
        to: patched.to,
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
      to: {
        raw: safeDecode(placeMatch[1]),
        query: safeDecode(placeMatch[1]),
        lat: Number(atMatch[1]),
        lon: Number(atMatch[2]),
      },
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

function decodePolyline(encoded: string): Array<[number, number]> {
  const coords: Array<[number, number]> = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let result = 0;
    let shift = 0;
    let b: number;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index < encoded.length);
    const dlat = (result & 1) ? ~(result >> 1) : result >> 1;
    lat += dlat;

    result = 0;
    shift = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index < encoded.length);
    const dlng = (result & 1) ? ~(result >> 1) : result >> 1;
    lng += dlng;

    coords.push([lng / 1e5, lat / 1e5]);
  }
  return coords;
}

function parseGoogleDurationSeconds(value?: string): number {
  if (!value) return 0;
  const m = value.match(/^(\d+(?:\.\d+)?)s$/);
  return m ? Math.round(Number(m[1])) : 0;
}

function mapGoogleManeuver(maneuver?: string): { type: string; modifier: string } {
  switch (maneuver) {
    case "DEPART":
      return { type: "depart", modifier: "straight" };
    case "TURN_LEFT":
      return { type: "turn", modifier: "left" };
    case "TURN_RIGHT":
      return { type: "turn", modifier: "right" };
    case "TURN_SLIGHT_LEFT":
    case "FORK_LEFT":
    case "RAMP_LEFT":
      return { type: "turn", modifier: "slight left" };
    case "TURN_SLIGHT_RIGHT":
    case "FORK_RIGHT":
    case "RAMP_RIGHT":
      return { type: "turn", modifier: "slight right" };
    case "TURN_SHARP_LEFT":
      return { type: "turn", modifier: "sharp left" };
    case "TURN_SHARP_RIGHT":
      return { type: "turn", modifier: "sharp right" };
    case "UTURN_LEFT":
    case "UTURN_RIGHT":
      return { type: "turn", modifier: "uturn" };
    case "ROUNDABOUT_LEFT":
    case "ROUNDABOUT_RIGHT":
      return { type: "roundabout", modifier: "straight" };
    default:
      return { type: "continue", modifier: "straight" };
  }
}

function isValidLatLon(lat: number, lon: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const reqUrl = new URL(request.url);
    const hasGoogleKey = Boolean(env.GOOGLE_MAPS_API_KEY && env.GOOGLE_MAPS_API_KEY.trim().length > 10);

    if (request.method === "GET" && reqUrl.pathname === "/") {
      return jsonResponse({ ok: true, service: "cloudphone-maps-sync", googleMapsEnabled: hasGoogleKey });
    }

    if (request.method === "GET" && reqUrl.pathname === "/gmaps/status") {
      return jsonResponse({ enabled: hasGoogleKey }, 200, { "Cache-Control": "public, max-age=60" });
    }

    // ---------- Google Geocoding API (Essentials) ----------
    if (request.method === "GET" && reqUrl.pathname === "/gmaps/geocode") {
      if (!hasGoogleKey) return jsonResponse({ error: "GOOGLE_MAPS_API_KEY not configured on Worker." }, 503);
      const q = (reqUrl.searchParams.get("q") || "").trim();
      if (!q || q.length > 200) return jsonResponse({ error: "Provide a valid query." }, 400);

      const gUrl = new URL("https://maps.googleapis.com/maps/api/geocode/json");
      gUrl.searchParams.set("address", q);
      gUrl.searchParams.set("language", "en");
      gUrl.searchParams.set("key", env.GOOGLE_MAPS_API_KEY!.trim());

      const r = await fetch(gUrl.toString());
      const data = (await r.json()) as {
        status?: string;
        error_message?: string;
        results?: Array<{
          place_id?: string;
          formatted_address?: string;
          address_components?: Array<{ short_name?: string; long_name?: string; types?: string[] }>;
          geometry?: { location?: { lat?: number; lng?: number } };
        }>;
      };
      if (!r.ok || (data.status !== "OK" && data.status !== "ZERO_RESULTS")) {
        return jsonResponse({ error: data.error_message || `Geocoding failed (${data.status || r.status})` }, 502);
      }

      const places = (data.results ?? []).slice(0, 6).map((item, idx) => {
        const lat = item.geometry?.location?.lat ?? 0;
        const lng = item.geometry?.location?.lng ?? 0;
        const formatted = item.formatted_address || q;
        const parts = formatted.split(",").map((s) => s.trim()).filter(Boolean);
        const name = parts[0] || formatted;
        const subtitle = parts.slice(1).join(", ") || "Google Maps";
        return {
          id: `g_${item.place_id || idx}`,
          name,
          subtitle,
          lat,
          lon: lng,
        };
      });

      return jsonResponse({ places }, 200, { "Cache-Control": "public, max-age=3600" });
    }

    // ---------- Google Routes API v2 (Essentials: TRAFFIC_UNAWARE) ----------
    if (request.method === "POST" && reqUrl.pathname === "/gmaps/route") {
      if (!hasGoogleKey) return jsonResponse({ error: "GOOGLE_MAPS_API_KEY not configured on Worker." }, 503);
      let body: {
        from?: { lat?: number; lon?: number };
        to?: { lat?: number; lon?: number };
        mode?: "driving" | "two_wheeler" | "foot" | "bike";
      };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }
      const fLat = Number(body.from?.lat);
      const fLon = Number(body.from?.lon);
      const tLat = Number(body.to?.lat);
      const tLon = Number(body.to?.lon);
      if (!isValidLatLon(fLat, fLon) || !isValidLatLon(tLat, tLon)) {
        return jsonResponse({ error: "Invalid origin or destination coordinates." }, 400);
      }

      const travelMode =
        body.mode === "foot"
          ? "WALK"
          : body.mode === "bike"
            ? "BICYCLE"
            : body.mode === "two_wheeler"
              ? "TWO_WHEELER"
              : "DRIVE";
      const reqPayload: Record<string, unknown> = {
        origin: { location: { latLng: { latitude: fLat, longitude: fLon } } },
        destination: { location: { latLng: { latitude: tLat, longitude: tLon } } },
        travelMode,
        computeAlternativeRoutes: false,
        languageCode: "en-US",
        units: "METRIC",
      };
      // Keep TRAFFIC_UNAWARE so requests stay in the 10,000/mo Essentials free tier.
      if (travelMode === "DRIVE" || travelMode === "TWO_WHEELER") {
        reqPayload.routingPreference = "TRAFFIC_UNAWARE";
      }

      const fieldMask =
        "routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline,routes.legs.steps.distanceMeters,routes.legs.steps.staticDuration,routes.legs.steps.navigationInstruction,routes.legs.steps.startLocation";

      let r = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": env.GOOGLE_MAPS_API_KEY!.trim(),
          "X-Goog-FieldMask": fieldMask,
        },
        body: JSON.stringify(reqPayload),
      });

      let data = (await r.json()) as {
        error?: { message?: string };
        routes?: Array<{
          distanceMeters?: number;
          duration?: string;
          polyline?: { encodedPolyline?: string };
          legs?: Array<{
            steps?: Array<{
              distanceMeters?: number;
              staticDuration?: string;
              navigationInstruction?: { maneuver?: string; instructions?: string };
              startLocation?: { latLng?: { latitude?: number; longitude?: number } };
            }>;
          }>;
        }>;
      };

      // If TWO_WHEELER isn't supported in a region, fall back cleanly to DRIVE.
      if ((!r.ok || !data.routes?.length) && travelMode === "TWO_WHEELER") {
        reqPayload.travelMode = "DRIVE";
        r = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Goog-Api-Key": env.GOOGLE_MAPS_API_KEY!.trim(),
            "X-Goog-FieldMask": fieldMask,
          },
          body: JSON.stringify(reqPayload),
        });
        data = (await r.json()) as typeof data;
      }

      if (!r.ok || !data.routes?.length) {
        return jsonResponse({ error: data.error?.message || `No Google route found (${r.status})` }, 502);
      }

      const route = data.routes[0];
      const encodedPolyline = route.polyline?.encodedPolyline || "";
      const geometry = encodedPolyline ? decodePolyline(encodedPolyline) : [[fLon, fLat], [tLon, tLat]];
      const rawSteps = route.legs?.flatMap((l) => l.steps ?? []) ?? [];
      const steps = rawSteps.map((s, i) => {
        const mapped = mapGoogleManeuver(s.navigationInstruction?.maneuver);
        const rawText = (s.navigationInstruction?.instructions || "").replace(/\s+/g, " ").trim();
        return {
          index: i,
          instruction: rawText || (i === 0 ? "Start route" : "Continue"),
          road: "",
          distance: s.distanceMeters ?? 0,
          duration: parseGoogleDurationSeconds(s.staticDuration),
          lat: s.startLocation?.latLng?.latitude ?? fLat,
          lon: s.startLocation?.latLng?.longitude ?? fLon,
          maneuverType: mapped.type,
          modifier: mapped.modifier,
        };
      });

      return jsonResponse({
        distance: route.distanceMeters ?? 0,
        duration: parseGoogleDurationSeconds(route.duration),
        encodedPolyline,
        geometry,
        steps,
        sourceLabel: "Google Maps",
      });
    }

    // ---------- Google Maps Static API (Essentials PNG) ----------
    if (request.method === "GET" && reqUrl.pathname === "/gmaps/static") {
      if (!hasGoogleKey) return jsonResponse({ error: "GOOGLE_MAPS_API_KEY not configured on Worker." }, 503);
      const lat = Number(reqUrl.searchParams.get("lat"));
      const lon = Number(reqUrl.searchParams.get("lon"));
      const zoom = Math.max(2, Math.min(20, Math.round(Number(reqUrl.searchParams.get("zoom")) || 13)));
      const w = Math.max(100, Math.min(400, Math.round(Number(reqUrl.searchParams.get("w")) || 240)));
      const h = Math.max(80, Math.min(400, Math.round(Number(reqUrl.searchParams.get("h")) || 248)));
      if (!isValidLatLon(lat, lon)) {
        return jsonResponse({ error: "Invalid center coordinates." }, 400);
      }

      const sUrl = new URL("https://maps.googleapis.com/maps/api/staticmap");
      sUrl.searchParams.set("center", `${lat.toFixed(6)},${lon.toFixed(6)}`);
      sUrl.searchParams.set("zoom", String(zoom));
      sUrl.searchParams.set("size", `${w}x${h}`);
      sUrl.searchParams.set("scale", "2");
      sUrl.searchParams.set("format", "png");
      sUrl.searchParams.set("maptype", "roadmap");

      const pathEnc = reqUrl.searchParams.get("path");
      if (pathEnc && pathEnc.length < 3500) {
        sUrl.searchParams.append("path", `color:0x0057ffff|weight:5|enc:${pathEnc}`);
      }

      const pinA = reqUrl.searchParams.get("a");
      if (pinA && COORD_RE.test(pinA)) {
        sUrl.searchParams.append("markers", `color:green|label:A|${pinA}`);
      }
      const pinB = reqUrl.searchParams.get("b");
      if (pinB && COORD_RE.test(pinB)) {
        sUrl.searchParams.append("markers", `color:red|label:B|${pinB}`);
      }
      const pinStep = reqUrl.searchParams.get("step");
      if (pinStep && COORD_RE.test(pinStep)) {
        sUrl.searchParams.append("markers", `color:yellow|size:small|${pinStep}`);
      }
      const singlePin = reqUrl.searchParams.get("pin");
      if (singlePin && COORD_RE.test(singlePin)) {
        sUrl.searchParams.append("markers", `color:red|${singlePin}`);
      }

      sUrl.searchParams.set("key", env.GOOGLE_MAPS_API_KEY!.trim());

      const imgRes = await fetch(sUrl.toString());
      if (!imgRes.ok) {
        return jsonResponse({ error: `Static map failed (${imgRes.status})` }, 502);
      }
      return new Response(imgRes.body, {
        status: 200,
        headers: {
          "Content-Type": imgRes.headers.get("Content-Type") || "image/png",
          "Cache-Control": "public, max-age=3600",
          ...CORS_HEADERS,
        },
      });
    }

    // ---------- 4-Digit Sync Code Relay ----------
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

    // ---------- Beam (Phone-to-Phone Text/List/Link Inbox) ----------
    if (request.method === "POST" && reqUrl.pathname === "/beam/send") {
      let body: { title?: string; text?: string; kind?: string; burnAfterRead?: boolean };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }
      const text = (body.text || "").trim();
      const title = (body.title || "").trim().slice(0, 60);
      if (!text) return jsonResponse({ error: "Enter text or a list to send." }, 400);
      if (text.length > 8000) return jsonResponse({ error: "Text is too long (max 8,000 chars)." }, 400);

      const allowedKinds = new Set(["note", "list", "link", "phone", "maps"]);
      const kind = body.kind && allowedKinds.has(body.kind) ? body.kind : "note";
      const burnAfterRead = Boolean(body.burnAfterRead);

      let code = "";
      for (let i = 0; i < 12; i++) {
        const candidate = String(1000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 9000));
        if (!(await env.SYNC_KV.get(`beam:${candidate}`))) {
          code = candidate;
          break;
        }
      }
      if (!code) return jsonResponse({ error: "Could not allocate a 4-digit code. Retry." }, 503);

      const item = {
        code,
        title,
        text,
        kind,
        burnAfterRead,
        createdAt: Date.now(),
      };
      await env.SYNC_KV.put(`beam:${code}`, JSON.stringify(item), { expirationTtl: TTL_SECONDS });
      return jsonResponse({ code, expiresInSeconds: TTL_SECONDS, item });
    }

    const beamMatch = reqUrl.pathname.match(/^\/beam\/(\d{4})$/);
    if (request.method === "GET" && beamMatch) {
      const code = beamMatch[1];
      const raw = await env.SYNC_KV.get(`beam:${code}`);
      if (!raw) return jsonResponse({ error: "Code expired, already read, or not found." }, 404);
      const item = JSON.parse(raw) as { burnAfterRead?: boolean };
      if (item.burnAfterRead) {
        await env.SYNC_KV.delete(`beam:${code}`);
      }
      return jsonResponse({ code, item });
    }

    return jsonResponse({ error: "Not found." }, 404);
  },
};
