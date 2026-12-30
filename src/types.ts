export type TravelMode = "driving" | "two_wheeler" | "foot" | "bike";

export type MapStyle = "street" | "hot";

export type MapProvider = "auto" | "google" | "osm";

export type ViewName = "home" | "search" | "map" | "steps" | "places" | "import";

export interface Place {
  id: string;
  name: string;
  subtitle: string;
  lat: number;
  lon: number;
}

export interface SavedPlace extends Place {
  label: string;
  pinnedAt: number;
}

export interface RouteStep {
  index: number;
  instruction: string;
  road: string;
  distance: number; // meters
  duration: number; // seconds
  lat: number;
  lon: number;
  maneuverType: string;
  modifier: string;
}

export interface RouteData {
  from: Place;
  to: Place;
  mode: TravelMode;
  distance: number; // meters
  duration: number; // seconds
  geometry: Array<[number, number]>; // [lon, lat]
  encodedPolyline?: string;
  steps: RouteStep[];
  isFallback: boolean;
  sourceLabel: string;
  fetchedAt: number;
}

export interface RecentRoute {
  id: string;
  from: Place;
  to: Place;
  mode: TravelMode;
  distance: number;
  duration: number;
  usedAt: number;
}

export interface StoredState {
  from: Place | null;
  to: Place | null;
  mode: TravelMode;
  mapStyle: MapStyle;
  mapProvider: MapProvider;
  savedPlaces: SavedPlace[];
  recentRoutes: RecentRoute[];
  lastCenter: { lat: number; lon: number; zoom: number };
}

export interface MenuOption {
  id: string;
  label: string;
  hint?: string;
  danger?: boolean;
  action: () => void;
}

export interface ModalAction {
  id: string;
  label: string;
  primary?: boolean;
  danger?: boolean;
  onSelect: (inputValue?: string) => void;
}

export interface ModalConfig {
  title: string;
  message: string;
  inputPlaceholder?: string;
  inputValue?: string;
  actions: ModalAction[];
}
