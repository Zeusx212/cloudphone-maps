import type { Place, TravelMode } from "./types";

export interface ParsedEndpoint {
  raw: string;
  lat?: number;
  lon?: number;
  query?: string;
}

export interface ParsedGmapsRoute {
  from: ParsedEndpoint | null;
  to: ParsedEndpoint | null;
  mode: TravelMode;
  isShortLink: boolean;
  originalUrl: string;
}

const COORD_RE = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/;
const AT_COORD_RE = /@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)(?:,\d+(?:\.\d+)?z)?/;

export function isShortGoogleMapsUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl.trim());
    const host = u.hostname.toLowerCase();
    return host === "maps.app.goo.gl" || (host === "goo.gl" && u.pathname.startsWith("/maps"));
  } catch {
    return false;
  }
}

export function isAllowedGoogleMapsUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const host = u.hostname.toLowerCase();
    if (host === "maps.app.goo.gl") return true;
    if (host === "goo.gl" && u.pathname.startsWith("/maps")) return true;
    if (host === "maps.google.com" || host.startsWith("maps.google.")) return true;
    if (/(^|\.)google\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/.test(host)) {
      return u.pathname.startsWith("/maps") || u.searchParams.has("daddr") || u.searchParams.has("q");
    }
    return false;
  } catch {
    return false;
  }
}

export function parseEndpoint(raw: string | null | undefined): ParsedEndpoint | null {
  if (!raw) return null;
  const cleaned = decodeURIComponent(raw.replaceAll("+", " ")).trim();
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

function mapTravelMode(raw: string | null | undefined): TravelMode {
  const v = (raw || "").toLowerCase().trim();
  if (v === "walking" || v === "walk" || v === "foot" || v === "w") return "foot";
  if (v === "bicycling" || v === "bicycle" || v === "bike" || v === "b") return "bike";
  if (v === "two_wheeler" || v === "two-wheeler" || v === "two_wheel" || v === "motorcycle" || v === "9") {
    return "two_wheeler";
  }
  return "driving";
}

function mapDataTravelMode(href: string): TravelMode | null {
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

  // Multiple waypoint coords: pair first with from (if missing) and last with to (if missing).
  if (missingFrom && nextFrom) {
    nextFrom = { ...nextFrom, lat: coords[0].lat, lon: coords[0].lon };
  }
  if (missingTo && nextTo) {
    const last = coords[coords.length - 1];
    nextTo = { ...nextTo, lat: last.lat, lon: last.lon };
  }
  return { from: nextFrom, to: nextTo };
}

function safeDecodeSegment(seg: string): string {
  try {
    return decodeURIComponent(seg.replaceAll("+", " ")).trim();
  } catch {
    return seg.replaceAll("+", " ").trim();
  }
}

/**
 * Extracts origin, destination, coordinates, and travel mode from standard
 * Google Maps direction/place/search URLs (or direct lat,lon pairs).
 */
export function parseGoogleMapsInput(input: string): ParsedGmapsRoute | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Bare coordinate pair? Treat as a destination pin.
  const directCoord = parseEndpoint(trimmed);
  if (directCoord && directCoord.lat !== undefined && directCoord.lon !== undefined && !trimmed.startsWith("http")) {
    return {
      from: null,
      to: directCoord,
      mode: "driving",
      isShortLink: false,
      originalUrl: trimmed,
    };
  }

  let url: URL;
  try {
    url = new URL(trimmed.startsWith("http") ? trimmed : `https://${trimmed}`);
  } catch {
    return null;
  }

  if (isShortGoogleMapsUrl(url.toString())) {
    return {
      from: null,
      to: null,
      mode: "driving",
      isShortLink: true,
      originalUrl: url.toString(),
    };
  }

  const sp = url.searchParams;
  const mode = mapDataTravelMode(url.href) ?? mapTravelMode(sp.get("travelmode") || sp.get("dirflg") || sp.get("mode"));
  const dataCoords = extractDataCoords(url.href);

  // Format 1: /maps/dir/?api=1&origin=...&destination=...
  const originParam = sp.get("origin") || sp.get("saddr");
  const destParam = sp.get("destination") || sp.get("daddr");
  if (originParam || destParam) {
    const patched = applyDataCoords(parseEndpoint(originParam), parseEndpoint(destParam), dataCoords);
    return {
      from: patched.from,
      to: patched.to,
      mode,
      isShortLink: false,
      originalUrl: url.toString(),
    };
  }

  // Format 2: /maps/dir/<origin>/<destination>/@lat,lon,zoom/data=...
  const dirMatch = url.pathname.match(/\/maps\/dir\/(.+)/i);
  if (dirMatch) {
    const rawSegments = dirMatch[1].split("/").filter(Boolean);
    const placeSegments: string[] = [];
    for (const seg of rawSegments) {
      if (seg.startsWith("@") || seg.startsWith("data=") || seg.startsWith("am=")) break;
      placeSegments.push(safeDecodeSegment(seg));
    }
    if (placeSegments.length >= 2) {
      const patched = applyDataCoords(
        parseEndpoint(placeSegments[0]),
        parseEndpoint(placeSegments[placeSegments.length - 1]),
        dataCoords,
      );
      return {
        from: patched.from,
        to: patched.to,
        mode,
        isShortLink: false,
        originalUrl: url.toString(),
      };
    }
    if (placeSegments.length === 1) {
      const patched = applyDataCoords(null, parseEndpoint(placeSegments[0]), dataCoords);
      return {
        from: null,
        to: patched.to,
        mode,
        isShortLink: false,
        originalUrl: url.toString(),
      };
    }
  }

  // Format 3: /maps/search/?api=1&query=... or ?q=...
  const queryParam = sp.get("query") || sp.get("q") || sp.get("destination");
  if (queryParam) {
    return {
      from: null,
      to: parseEndpoint(queryParam),
      mode,
      isShortLink: false,
      originalUrl: url.toString(),
    };
  }

  // Format 4: /maps/place/<name>/@lat,lon,zoom
  const placeMatch = url.pathname.match(/\/maps\/place\/([^/]+)/i);
  const atMatch = url.pathname.match(AT_COORD_RE) || url.href.match(AT_COORD_RE);
  if (placeMatch && atMatch) {
    const lat = Number(atMatch[1]);
    const lon = Number(atMatch[2]);
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      return {
        from: null,
        to: { raw: safeDecodeSegment(placeMatch[1]), lat, lon, query: safeDecodeSegment(placeMatch[1]) },
        mode,
        isShortLink: false,
        originalUrl: url.toString(),
      };
    }
  }

  if (atMatch) {
    const lat = Number(atMatch[1]);
    const lon = Number(atMatch[2]);
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      return {
        from: null,
        to: { raw: `${lat.toFixed(5)},${lon.toFixed(5)}`, lat, lon },
        mode,
        isShortLink: false,
        originalUrl: url.toString(),
      };
    }
  }

  return null;
}

export function endpointToDirectPlace(ep: ParsedEndpoint, fallbackLabel: string): Place | null {
  if (ep.lat === undefined || ep.lon === undefined) return null;
  const label = ep.query || fallbackLabel;
  return {
    id: `gm_${ep.lat.toFixed(5)}_${ep.lon.toFixed(5)}`,
    name: label.slice(0, 40),
    subtitle: `${ep.lat.toFixed(4)}, ${ep.lon.toFixed(4)}`,
    lat: ep.lat,
    lon: ep.lon,
  };
}

export function buildDirectWidgetShareUrl(baseUrl: string, parsed: ParsedGmapsRoute): string {
  const target = new URL(baseUrl);
  target.hash = "";
  target.search = "";
  if (parsed.from) {
    target.searchParams.set("from", parsed.from.lat !== undefined && parsed.from.lon !== undefined ? `${parsed.from.lat},${parsed.from.lon}` : parsed.from.raw);
  }
  if (parsed.to) {
    target.searchParams.set("to", parsed.to.lat !== undefined && parsed.to.lon !== undefined ? `${parsed.to.lat},${parsed.to.lon}` : parsed.to.raw);
  }
  target.searchParams.set("mode", parsed.mode);
  return target.toString();
}
