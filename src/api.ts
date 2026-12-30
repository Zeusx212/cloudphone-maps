import { getSyncApiBase } from "./config";
import type { Place, RouteData, RouteStep, TravelMode } from "./types";

interface PhotonFeature {
  geometry?: { coordinates?: [number, number] };
  properties?: {
    osm_id?: number;
    osm_type?: string;
    name?: string;
    street?: string;
    housenumber?: string;
    city?: string;
    district?: string;
    county?: string;
    state?: string;
    country?: string;
    postcode?: string;
  };
}

interface OsrmStep {
  name?: string;
  distance?: number;
  duration?: number;
  maneuver?: {
    type?: string;
    modifier?: string;
    location?: [number, number];
    exit?: number;
  };
}

interface OsrmResponse {
  code?: string;
  routes?: Array<{
    distance?: number;
    duration?: number;
    geometry?: { coordinates?: Array<[number, number]> };
    legs?: Array<{ steps?: OsrmStep[] }>;
  }>;
}

const MODE_LABELS: Record<TravelMode, string> = {
  driving: "Drive",
  two_wheeler: "2-Wh",
  foot: "Walk",
  bike: "Bike",
};

const AVERAGE_SPEED_MPS: Record<TravelMode, number> = {
  driving: 9.7, // ~35 km/h urban avg
  two_wheeler: 6.5, // ~23 km/h urban avg
  foot: 1.35, // ~4.9 km/h
  bike: 4.1, // ~14.8 km/h
};

export function modeLabel(mode: TravelMode): string {
  return MODE_LABELS[mode];
}

export function nextMode(mode: TravelMode, dir: 1 | -1 = 1): TravelMode {
  const order: TravelMode[] = ["driving", "two_wheeler", "foot", "bike"];
  const idx = order.indexOf(mode);
  return order[(idx + dir + order.length) % order.length];
}

export function formatDistance(meters: number): string {
  if (!Number.isFinite(meters) || meters < 0) return "--";
  if (meters < 950) return `${Math.round(meters / 10) * 10} m`;
  const km = meters / 1000;
  return km < 10 ? `${km.toFixed(1)} km` : `${Math.round(km)} km`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "--";
  const mins = Math.max(1, Math.round(seconds / 60));
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function bearingDegrees(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = Math.PI / 180;
  const y = Math.sin((lon2 - lon1) * toRad) * Math.cos(lat2 * toRad);
  const x =
    Math.cos(lat1 * toRad) * Math.sin(lat2 * toRad) -
    Math.sin(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.cos((lon2 - lon1) * toRad);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export function compassDirection(degrees: number): string {
  const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  return dirs[Math.round(degrees / 45) % 8];
}

function buildPhotonSubtitle(p: NonNullable<PhotonFeature["properties"]>): string {
  const parts: string[] = [];
  if (p.street && p.name !== p.street) {
    parts.push(p.housenumber ? `${p.housenumber} ${p.street}` : p.street);
  }
  const area = p.district || p.city || p.county;
  if (area && area !== p.name) parts.push(area);
  if (p.state && p.state !== area && p.state !== p.name) parts.push(p.state);
  if (p.country && parts.length < 2) parts.push(p.country);
  return parts.join(", ") || p.postcode || "Location";
}

let cachedGoogleStatus: { base: string; enabled: boolean; checkedAt: number } | null = null;

export async function checkGoogleMapsEnabled(force = false): Promise<boolean> {
  const base = getSyncApiBase();
  if (!base) return false;
  if (!force && cachedGoogleStatus && cachedGoogleStatus.base === base && Date.now() - cachedGoogleStatus.checkedAt < 60_000) {
    return cachedGoogleStatus.enabled;
  }
  try {
    const res = await fetch(`${base}/gmaps/status`, { headers: { Accept: "application/json" } });
    if (!res.ok) return false;
    const data = (await res.json()) as { enabled?: boolean };
    const enabled = Boolean(data.enabled);
    cachedGoogleStatus = { base, enabled, checkedAt: Date.now() };
    return enabled;
  } catch {
    return false;
  }
}

export function isGoogleMapsKnownEnabled(): boolean {
  const base = getSyncApiBase();
  return Boolean(base && cachedGoogleStatus && cachedGoogleStatus.base === base && cachedGoogleStatus.enabled);
}

export async function searchPlaces(
  query: string,
  bias?: { lat: number; lon: number },
  signal?: AbortSignal,
  preferGoogle = false,
): Promise<Place[]> {
  const q = query.trim();
  if (!q) return [];

  const relay = getSyncApiBase();
  if (preferGoogle && relay) {
    try {
      const gRes = await fetch(`${relay}/gmaps/geocode?q=${encodeURIComponent(q)}`, {
        method: "GET",
        signal,
        headers: { Accept: "application/json" },
      });
      if (gRes.ok) {
        const gData = (await gRes.json()) as { places?: Place[] };
        if (Array.isArray(gData.places)) return gData.places;
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") throw err;
    }
  }

  const params = new URLSearchParams({ q, limit: "6", lang: "en" });
  if (bias && Number.isFinite(bias.lat) && Number.isFinite(bias.lon)) {
    params.set("lat", bias.lat.toFixed(4));
    params.set("lon", bias.lon.toFixed(4));
  }

  const res = await fetch(`https://photon.komoot.io/api/?${params.toString()}`, {
    method: "GET",
    signal,
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`Search failed (${res.status})`);
  }

  const data = (await res.json()) as { features?: PhotonFeature[] };
  const features = Array.isArray(data.features) ? data.features : [];
  const results: Place[] = [];
  const seen = new Set<string>();

  for (const f of features) {
    const coords = f.geometry?.coordinates;
    if (!coords || coords.length < 2) continue;
    const [lon, lat] = coords;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const props = f.properties ?? {};
    const name = (props.name || props.street || props.city || props.postcode || q).trim();
    const subtitle = buildPhotonSubtitle(props);
    const id = `${props.osm_type ?? "p"}_${props.osm_id ?? `${lat.toFixed(4)}_${lon.toFixed(4)}`}`;
    const dedupeKey = `${name.toLowerCase()}|${subtitle.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    results.push({ id, name, subtitle, lat, lon });
  }

  return results;
}

function formatModifier(modifier?: string): string {
  if (!modifier) return "";
  switch (modifier) {
    case "left":
      return "left";
    case "right":
      return "right";
    case "slight left":
      return "slight left";
    case "slight right":
      return "slight right";
    case "sharp left":
      return "sharp left";
    case "sharp right":
      return "sharp right";
    case "uturn":
      return "U-turn";
    case "straight":
      return "straight";
    default:
      return modifier;
  }
}

function buildStepInstruction(step: OsrmStep, index: number, isLast: boolean): string {
  const type = step.maneuver?.type ?? "";
  const mod = formatModifier(step.maneuver?.modifier);
  const road = step.name?.trim();
  const onRoad = road ? ` onto ${road}` : "";

  if (index === 0 || type === "depart") {
    return road ? `Start on ${road}` : mod ? `Head ${mod}` : "Start route";
  }
  if (isLast || type === "arrive") {
    return mod === "left" || mod === "right" ? `Arrive on ${mod}` : "Arrive at dest";
  }
  if (type === "roundabout" || type === "rotary") {
    const exit = step.maneuver?.exit;
    return exit ? `Roundabout exit ${exit}${onRoad}` : `Take roundabout${onRoad}`;
  }
  if (type === "fork") {
    return `Keep ${mod || "straight"}${onRoad}`;
  }
  if (type === "merge") {
    return `Merge ${mod || ""}${onRoad}`.replace(/\s+/g, " ").trim();
  }
  if (type === "on ramp" || type === "off ramp") {
    return `Take ramp ${mod || ""}${onRoad}`.replace(/\s+/g, " ").trim();
  }
  if (type === "end of road") {
    return `Turn ${mod || "ahead"}${onRoad}`;
  }
  if (mod === "U-turn") {
    return `Make U-turn${onRoad}`;
  }
  if (type === "new name" || type === "continue") {
    if (mod && mod !== "straight") return `Bear ${mod}${onRoad}`;
    return road ? `Continue on ${road}` : "Continue straight";
  }
  if (type === "turn") {
    return `Turn ${mod || "ahead"}${onRoad}`;
  }
  return road ? `Go ${mod || "ahead"} on ${road}` : `Continue ${mod || "ahead"}`;
}

function buildRoutingEndpoints(from: Place, to: Place, mode: TravelMode): Array<{ label: string; url: string }> {
  const coords = `${from.lon.toFixed(6)},${from.lat.toFixed(6)};${to.lon.toFixed(6)},${to.lat.toFixed(6)}`;
  const qs = "overview=full&geometries=geojson&steps=true";
  if (mode === "driving" || mode === "two_wheeler") {
    return [
      {
        label: mode === "two_wheeler" ? "OSM Car*" : "OSM Car",
        url: `https://routing.openstreetmap.de/routed-car/route/v1/driving/${coords}?${qs}`,
      },
      {
        label: "OSRM",
        url: `https://router.project-osrm.org/route/v1/driving/${coords}?${qs}`,
      },
    ];
  }
  if (mode === "foot") {
    return [
      {
        label: "OSM Walk",
        url: `https://routing.openstreetmap.de/routed-foot/route/v1/foot/${coords}?${qs}`,
      },
    ];
  }
  return [
    {
      label: "OSM Bike",
      url: `https://routing.openstreetmap.de/routed-bike/route/v1/bike/${coords}?${qs}`,
    },
  ];
}

function parseOsrmRoute(data: OsrmResponse, from: Place, to: Place, mode: TravelMode, sourceLabel: string): RouteData | null {
  const route = data.routes?.[0];
  const coords = route?.geometry?.coordinates;
  if (!route || !Array.isArray(coords) || coords.length < 2) return null;

  const rawSteps = route.legs?.flatMap((leg) => leg.steps ?? []) ?? [];
  const steps: RouteStep[] = rawSteps.map((step, i) => {
    const loc = step.maneuver?.location;
    const isLast = i === rawSteps.length - 1;
    return {
      index: i,
      instruction: buildStepInstruction(step, i, isLast),
      road: step.name?.trim() || "",
      distance: step.distance ?? 0,
      duration: step.duration ?? 0,
      lon: loc?.[0] ?? (isLast ? to.lon : from.lon),
      lat: loc?.[1] ?? (isLast ? to.lat : from.lat),
      maneuverType: step.maneuver?.type ?? (i === 0 ? "depart" : isLast ? "arrive" : "turn"),
      modifier: step.maneuver?.modifier ?? "straight",
    };
  });

  if (steps.length === 0) {
    steps.push(
      {
        index: 0,
        instruction: `Start at ${from.name}`,
        road: "",
        distance: route.distance ?? 0,
        duration: route.duration ?? 0,
        lat: from.lat,
        lon: from.lon,
        maneuverType: "depart",
        modifier: "straight",
      },
      {
        index: 1,
        instruction: `Arrive at ${to.name}`,
        road: "",
        distance: 0,
        duration: 0,
        lat: to.lat,
        lon: to.lon,
        maneuverType: "arrive",
        modifier: "straight",
      },
    );
  }

  return {
    from,
    to,
    mode,
    distance: route.distance ?? haversineMeters(from.lat, from.lon, to.lat, to.lon),
    duration: route.duration ?? 0,
    geometry: coords,
    steps,
    isFallback: false,
    sourceLabel,
    fetchedAt: Date.now(),
  };
}

export function buildStraightLineFallback(from: Place, to: Place, mode: TravelMode): RouteData {
  const dist = haversineMeters(from.lat, from.lon, to.lat, to.lon);
  const bearing = bearingDegrees(from.lat, from.lon, to.lat, to.lon);
  const dir = compassDirection(bearing);
  const estDuration = dist / AVERAGE_SPEED_MPS[mode];

  return {
    from,
    to,
    mode,
    distance: dist,
    duration: estDuration,
    geometry: [
      [from.lon, from.lat],
      [to.lon, to.lat],
    ],
    steps: [
      {
        index: 0,
        instruction: `Head ${dir} (${Math.round(bearing)}°)`,
        road: "Direct bearing (offline estimate)",
        distance: dist,
        duration: estDuration,
        lat: from.lat,
        lon: from.lon,
        maneuverType: "depart",
        modifier: "straight",
      },
      {
        index: 1,
        instruction: `Arrive at ${to.name}`,
        road: to.subtitle,
        distance: 0,
        duration: 0,
        lat: to.lat,
        lon: to.lon,
        maneuverType: "arrive",
        modifier: "straight",
      },
    ],
    isFallback: true,
    sourceLabel: "Direct",
    fetchedAt: Date.now(),
  };
}

export async function fetchRoute(
  from: Place,
  to: Place,
  mode: TravelMode,
  signal?: AbortSignal,
  preferGoogle = false,
): Promise<RouteData> {
  const relay = getSyncApiBase();
  if (preferGoogle && relay) {
    try {
      const gRes = await fetch(`${relay}/gmaps/route`, {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          from: { lat: from.lat, lon: from.lon },
          to: { lat: to.lat, lon: to.lon },
          mode,
        }),
      });
      if (gRes.ok) {
        const gData = (await gRes.json()) as {
          distance: number;
          duration: number;
          encodedPolyline?: string;
          geometry: Array<[number, number]>;
          steps: RouteStep[];
          sourceLabel?: string;
        };
        if (Array.isArray(gData.geometry) && gData.geometry.length >= 2) {
          return {
            from,
            to,
            mode,
            distance: gData.distance,
            duration: gData.duration,
            geometry: gData.geometry,
            encodedPolyline: gData.encodedPolyline,
            steps: gData.steps,
            isFallback: false,
            sourceLabel: gData.sourceLabel || "Google Maps",
            fetchedAt: Date.now(),
          };
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        throw err;
      }
    }
  }

  const endpoints = buildRoutingEndpoints(from, to, mode);

  for (const endpoint of endpoints) {
    try {
      const res = await fetch(endpoint.url, {
        method: "GET",
        signal,
        headers: { Accept: "application/json" },
      });
      if (!res.ok) continue;
      const json = (await res.json()) as OsrmResponse;
      if (json.code !== "Ok") continue;
      const parsed = parseOsrmRoute(json, from, to, mode, endpoint.label);
      if (parsed) return parsed;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        throw err;
      }
    }
  }

  return buildStraightLineFallback(from, to, mode);
}
