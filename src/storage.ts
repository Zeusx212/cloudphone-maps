import type { MapProvider, MapStyle, Place, RecentRoute, SavedPlace, StoredState, TravelMode } from "./types";

const STORAGE_KEY = "cp_maps_state_v1";
const MAX_RECENT = 5;
const MAX_SAVED = 12;

export const DEFAULT_CENTER = { lat: 28.6139, lon: 77.209, zoom: 12 };

function isValidPlace(value: unknown): value is Place {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    typeof v.name === "string" &&
    typeof v.subtitle === "string" &&
    typeof v.lat === "number" &&
    Number.isFinite(v.lat) &&
    typeof v.lon === "number" &&
    Number.isFinite(v.lon)
  );
}

function isValidMode(value: unknown): value is TravelMode {
  return value === "driving" || value === "two_wheeler" || value === "foot" || value === "bike";
}

function isValidMapStyle(value: unknown): value is MapStyle {
  return value === "street" || value === "hot";
}

function isValidMapProvider(value: unknown): value is MapProvider {
  return value === "auto" || value === "google" || value === "osm";
}

export function createDefaultState(): StoredState {
  return {
    from: null,
    to: null,
    mode: "driving",
    mapStyle: "street",
    mapProvider: "auto",
    savedPlaces: [],
    recentRoutes: [],
    lastCenter: { ...DEFAULT_CENTER },
  };
}

export function loadState(): StoredState {
  const fallback = createDefaultState();
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<StoredState> | null;
    if (!parsed || typeof parsed !== "object") return fallback;

    const savedPlaces: SavedPlace[] = Array.isArray(parsed.savedPlaces)
      ? parsed.savedPlaces
          .filter(
            (item): item is SavedPlace =>
              isValidPlace(item) &&
              typeof (item as SavedPlace).label === "string" &&
              typeof (item as SavedPlace).pinnedAt === "number",
          )
          .slice(0, MAX_SAVED)
      : [];

    const recentRoutes: RecentRoute[] = Array.isArray(parsed.recentRoutes)
      ? parsed.recentRoutes
          .filter(
            (item): item is RecentRoute =>
              Boolean(item) &&
              typeof item.id === "string" &&
              isValidPlace(item.from) &&
              isValidPlace(item.to) &&
              isValidMode(item.mode) &&
              typeof item.distance === "number" &&
              typeof item.duration === "number" &&
              typeof item.usedAt === "number",
          )
          .slice(0, MAX_RECENT)
      : [];

    const center =
      parsed.lastCenter &&
      typeof parsed.lastCenter.lat === "number" &&
      Number.isFinite(parsed.lastCenter.lat) &&
      typeof parsed.lastCenter.lon === "number" &&
      Number.isFinite(parsed.lastCenter.lon) &&
      typeof parsed.lastCenter.zoom === "number" &&
      Number.isFinite(parsed.lastCenter.zoom)
        ? {
            lat: Math.max(-85, Math.min(85, parsed.lastCenter.lat)),
            lon: Math.max(-180, Math.min(180, parsed.lastCenter.lon)),
            zoom: Math.max(2, Math.min(18, Math.round(parsed.lastCenter.zoom))),
          }
        : { ...DEFAULT_CENTER };

    return {
      from: isValidPlace(parsed.from) ? parsed.from : null,
      to: isValidPlace(parsed.to) ? parsed.to : null,
      mode: isValidMode(parsed.mode) ? parsed.mode : "driving",
      mapStyle: isValidMapStyle(parsed.mapStyle) ? parsed.mapStyle : "street",
      mapProvider: isValidMapProvider(parsed.mapProvider) ? parsed.mapProvider : "auto",
      savedPlaces,
      recentRoutes,
      lastCenter: center,
    };
  } catch {
    // Cloud Phone Clear Data or restricted storage: degrade gracefully.
    return fallback;
  }
}

export function saveState(state: StoredState): boolean {
  try {
    const trimmed: StoredState = {
      ...state,
      savedPlaces: state.savedPlaces.slice(0, MAX_SAVED),
      recentRoutes: state.recentRoutes.slice(0, MAX_RECENT),
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
    return true;
  } catch {
    return false;
  }
}

export function clearAllStorage(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage removal errors.
  }
}

export function upsertSavedPlace(list: SavedPlace[], place: Place, label: string): SavedPlace[] {
  const cleanLabel = label.trim().slice(0, 18) || place.name.slice(0, 18);
  const next: SavedPlace = { ...place, label: cleanLabel, pinnedAt: Date.now() };
  const filtered = list.filter((p) => p.label.toLowerCase() !== cleanLabel.toLowerCase() && p.id !== place.id);
  return [next, ...filtered].slice(0, MAX_SAVED);
}

export function pushRecentRoute(
  list: RecentRoute[],
  from: Place,
  to: Place,
  mode: TravelMode,
  distance: number,
  duration: number,
): RecentRoute[] {
  const id = `${from.id}|${to.id}|${mode}`;
  const next: RecentRoute = { id, from, to, mode, distance, duration, usedAt: Date.now() };
  return [next, ...list.filter((r) => r.id !== id)].slice(0, MAX_RECENT);
}
