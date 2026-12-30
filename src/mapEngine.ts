import { getSyncApiBase } from "./config";
import type { MapStyle, Place, RouteData } from "./types";

const TILE_SIZE = 256;
const MIN_ZOOM = 2;
const MAX_ZOOM = 18;
const HOT_SUBDOMAINS = ["a", "b"];

export interface MapState {
  lat: number;
  lon: number;
  zoom: number;
  style: MapStyle;
  useGoogleStatic: boolean;
  route: RouteData | null;
  focusPin: Place | null;
  highlightedStep: { lat: number; lon: number; label: string } | null;
}

export function clampLat(lat: number): number {
  return Math.max(-85.0511, Math.min(85.0511, lat));
}

export function wrapLon(lon: number): number {
  let out = lon;
  while (out < -180) out += 360;
  while (out > 180) out -= 360;
  return out;
}

export function latLonToWorldPx(lat: number, lon: number, zoom: number): { x: number; y: number } {
  const scale = TILE_SIZE * 2 ** zoom;
  const x = ((wrapLon(lon) + 180) / 360) * scale;
  const rad = (clampLat(lat) * Math.PI) / 180;
  const y = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * scale;
  return { x, y };
}

export function worldPxToLatLon(x: number, y: number, zoom: number): { lat: number; lon: number } {
  const scale = TILE_SIZE * 2 ** zoom;
  const lon = wrapLon((x / scale) * 360 - 180);
  const n = Math.PI - (2 * Math.PI * y) / scale;
  const lat = clampLat((180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n))));
  return { lat, lon };
}

export function computeFitView(
  points: Array<[number, number]>, // [lon, lat]
  width: number,
  height: number,
  pad = 26,
): { lat: number; lon: number; zoom: number } {
  if (points.length === 0) return { lat: 28.6139, lon: 77.209, zoom: 12 };
  if (points.length === 1) return { lat: points[0][1], lon: points[0][0], zoom: 15 };

  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;

  for (const [lon, lat] of points) {
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
  }

  const usableW = Math.max(60, width - pad * 2);
  const usableH = Math.max(60, height - pad * 2);

  let chosenZoom = MIN_ZOOM;
  for (let z = MAX_ZOOM; z >= MIN_ZOOM; z--) {
    const p1 = latLonToWorldPx(maxLat, minLon, z);
    const p2 = latLonToWorldPx(minLat, maxLon, z);
    const spanX = Math.abs(p2.x - p1.x);
    const spanY = Math.abs(p2.y - p1.y);
    if (spanX <= usableW && spanY <= usableH) {
      chosenZoom = z;
      break;
    }
  }

  const topLeft = latLonToWorldPx(maxLat, minLon, chosenZoom);
  const bottomRight = latLonToWorldPx(minLat, maxLon, chosenZoom);
  const mid = worldPxToLatLon((topLeft.x + bottomRight.x) / 2, (topLeft.y + bottomRight.y) / 2, chosenZoom);

  return { lat: mid.lat, lon: mid.lon, zoom: chosenZoom };
}

function tileUrl(style: MapStyle, z: number, x: number, y: number): string {
  const max = 2 ** z;
  const wrappedX = ((x % max) + max) % max;
  if (style === "hot") {
    const sub = HOT_SUBDOMAINS[(wrappedX + y) % HOT_SUBDOMAINS.length];
    return `https://${sub}.tile.openstreetmap.fr/hot/${z}/${wrappedX}/${y}.png`;
  }
  return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/${z}/${y}/${wrappedX}`;
}

function computeScaleBar(lat: number, zoom: number): { label: string; px: number } {
  const metersPerPx = (156543.03392 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom;
  const targetMeters = metersPerPx * 56;
  const steps = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000, 500000, 1000000];
  let chosen = steps[0];
  for (const s of steps) {
    if (s <= targetMeters * 1.4) chosen = s;
  }
  const px = Math.max(24, Math.min(82, Math.round(chosen / metersPerPx)));
  const label = chosen >= 1000 ? `${chosen / 1000} km` : `${chosen} m`;
  return { label, px };
}

/**
 * Lightweight zero-dependency Web Mercator tile + SVG overlay renderer.
 * Designed for crisp vector streaming inside CloudMosa's Puffin engine.
 */
export class MapRenderer {
  private root: HTMLElement;
  private tileLayer: HTMLElement;
  private staticImg: HTMLImageElement;
  private svgLayer: SVGSVGElement;
  private scaleEl: HTMLElement;
  private tilePool = new Map<string, HTMLImageElement>();
  private state: MapState;

  constructor(root: HTMLElement, initial: MapState) {
    this.root = root;
    this.state = initial;

    this.root.innerHTML = `
      <div class="map-tiles" aria-hidden="true"></div>
      <img class="map-static-img" alt="" aria-hidden="true" />
      <svg class="map-svg" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"></svg>
      <div class="map-crosshair" aria-hidden="true"></div>
      <div class="map-scale" aria-hidden="true">
        <span class="map-scale-label"></span>
        <span class="map-scale-bar"></span>
      </div>
    `;

    this.tileLayer = this.root.querySelector(".map-tiles") as HTMLElement;
    this.staticImg = this.root.querySelector(".map-static-img") as HTMLImageElement;
    this.svgLayer = this.root.querySelector(".map-svg") as SVGSVGElement;
    this.scaleEl = this.root.querySelector(".map-scale") as HTMLElement;
    this.render();
  }

  getState(): MapState {
    return this.state;
  }

  update(patch: Partial<MapState>): void {
    this.state = { ...this.state, ...patch };
    this.state.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(this.state.zoom)));
    this.state.lat = clampLat(this.state.lat);
    this.state.lon = wrapLon(this.state.lon);
    this.render();
  }

  panBy(dx: number, dy: number): void {
    const center = latLonToWorldPx(this.state.lat, this.state.lon, this.state.zoom);
    const next = worldPxToLatLon(center.x + dx, center.y + dy, this.state.zoom);
    this.state.lat = next.lat;
    this.state.lon = next.lon;
    this.render();
  }

  zoomBy(delta: number): void {
    this.update({ zoom: this.state.zoom + delta });
  }

  fitActive(): void {
    const { width, height } = this.getViewportSize();
    if (this.state.route && this.state.route.geometry.length >= 2) {
      const fitted = computeFitView(this.state.route.geometry, width, height, 28);
      this.update({ ...fitted, highlightedStep: null });
      return;
    }
    if (this.state.focusPin) {
      this.update({
        lat: this.state.focusPin.lat,
        lon: this.state.focusPin.lon,
        zoom: 15,
        highlightedStep: null,
      });
    }
  }

  getViewportSize(): { width: number; height: number } {
    const rect = this.root.getBoundingClientRect();
    return {
      width: Math.max(120, Math.round(rect.width || 240)),
      height: Math.max(80, Math.round(rect.height || 220)),
    };
  }

  render(): void {
    const { width, height } = this.getViewportSize();
    const { lat, lon, zoom, style, useGoogleStatic, route, focusPin, highlightedStep } = this.state;
    const relay = getSyncApiBase();

    if (useGoogleStatic && relay) {
      // Google Static Maps mode (100% ToS-compliant: Google route rendered on Google map!)
      this.tileLayer.style.display = "none";
      this.svgLayer.style.display = "none";
      this.staticImg.style.display = "block";

      const params = new URLSearchParams({
        lat: lat.toFixed(6),
        lon: lon.toFixed(6),
        zoom: String(zoom),
        w: String(Math.min(400, width)),
        h: String(Math.min(400, height)),
      });
      if (route) {
        if (route.encodedPolyline && route.encodedPolyline.length < 3400) {
          params.set("path", route.encodedPolyline);
        }
        params.set("a", `${route.from.lat.toFixed(6)},${route.from.lon.toFixed(6)}`);
        params.set("b", `${route.to.lat.toFixed(6)},${route.to.lon.toFixed(6)}`);
      } else if (focusPin) {
        params.set("pin", `${focusPin.lat.toFixed(6)},${focusPin.lon.toFixed(6)}`);
      }
      if (highlightedStep) {
        params.set("step", `${highlightedStep.lat.toFixed(6)},${highlightedStep.lon.toFixed(6)}`);
      }
      const nextSrc = `${relay}/gmaps/static?${params.toString()}`;
      if (this.staticImg.dataset.lastSrc !== nextSrc) {
        this.staticImg.dataset.lastSrc = nextSrc;
        this.staticImg.src = nextSrc;
      }

      const scale = computeScaleBar(lat, zoom);
      const labelEl = this.scaleEl.querySelector(".map-scale-label") as HTMLElement;
      const barEl = this.scaleEl.querySelector(".map-scale-bar") as HTMLElement;
      labelEl.textContent = scale.label;
      barEl.style.width = `${scale.px}px`;
      return;
    }

    this.staticImg.style.display = "none";
    this.tileLayer.style.display = "block";
    this.svgLayer.style.display = "block";

    const centerPx = latLonToWorldPx(lat, lon, zoom);
    const topLeftX = centerPx.x - width / 2;
    const topLeftY = centerPx.y - height / 2;

    const minTileX = Math.floor(topLeftX / TILE_SIZE);
    const maxTileX = Math.floor((topLeftX + width) / TILE_SIZE);
    const minTileY = Math.floor(topLeftY / TILE_SIZE);
    const maxTileY = Math.floor((topLeftY + height) / TILE_SIZE);
    const maxTileCount = 2 ** zoom;

    const activeKeys = new Set<string>();

    for (let ty = minTileY; ty <= maxTileY; ty++) {
      if (ty < 0 || ty >= maxTileCount) continue;
      for (let tx = minTileX; tx <= maxTileX; tx++) {
        const key = `${style}:${zoom}:${tx}:${ty}`;
        activeKeys.add(key);

        let img = this.tilePool.get(key);
        if (!img) {
          img = document.createElement("img");
          img.className = "map-tile";
          img.width = TILE_SIZE;
          img.height = TILE_SIZE;
          img.decoding = "async";
          img.loading = "eager";
          img.alt = "";
          img.referrerPolicy = "strict-origin-when-cross-origin";
          img.src = tileUrl(style, zoom, tx, ty);
          img.addEventListener("error", () => {
            img?.classList.add("is-error");
          });
          this.tilePool.set(key, img);
          this.tileLayer.appendChild(img);
        }

        const left = Math.round(tx * TILE_SIZE - topLeftX);
        const top = Math.round(ty * TILE_SIZE - topLeftY);
        img.style.transform = `translate(${left}px, ${top}px)`;
      }
    }

    // Prune off-screen tiles to keep DOM tiny on Cloud Phone.
    for (const [key, img] of this.tilePool.entries()) {
      if (!activeKeys.has(key)) {
        img.remove();
        this.tilePool.delete(key);
      }
    }

    this.renderSvg(width, height, topLeftX, topLeftY);

    const scale = computeScaleBar(lat, zoom);
    const labelEl = this.scaleEl.querySelector(".map-scale-label") as HTMLElement;
    const barEl = this.scaleEl.querySelector(".map-scale-bar") as HTMLElement;
    labelEl.textContent = scale.label;
    barEl.style.width = `${scale.px}px`;
  }

  private project(lat: number, lon: number, topLeftX: number, topLeftY: number): { x: number; y: number } {
    const p = latLonToWorldPx(lat, lon, this.state.zoom);
    return { x: p.x - topLeftX, y: p.y - topLeftY };
  }

  private renderSvg(width: number, height: number, topLeftX: number, topLeftY: number): void {
    this.svgLayer.setAttribute("viewBox", `0 0 ${width} ${height}`);
    this.svgLayer.setAttribute("width", String(width));
    this.svgLayer.setAttribute("height", String(height));

    const parts: string[] = [];
    const { route, focusPin, highlightedStep } = this.state;

    if (route && route.geometry.length >= 2) {
      const pts: string[] = [];
      for (const [gLon, gLat] of route.geometry) {
        const p = this.project(gLat, gLon, topLeftX, topLeftY);
        pts.push(`${p.x.toFixed(1)},${p.y.toFixed(1)}`);
      }
      const d = `M ${pts.join(" L ")}`;
      if (route.isFallback) {
        parts.push(`<path d="${d}" fill="none" stroke="#07111F" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" opacity="0.7"/>`);
        parts.push(`<path d="${d}" fill="none" stroke="#FF9100" stroke-width="3.5" stroke-dasharray="7 6" stroke-linecap="round" stroke-linejoin="round"/>`);
      } else {
        parts.push(`<path d="${d}" fill="none" stroke="#FFFFFF" stroke-width="7.5" stroke-linecap="round" stroke-linejoin="round" opacity="0.92"/>`);
        parts.push(`<path d="${d}" fill="none" stroke="#0057FF" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/>`);
      }

      const startPt = this.project(route.from.lat, route.from.lon, topLeftX, topLeftY);
      const endPt = this.project(route.to.lat, route.to.lon, topLeftX, topLeftY);

      parts.push(this.drawBadgeMarker(startPt.x, startPt.y, "#00C853", "#07111F", "A"));
      parts.push(this.drawPinMarker(endPt.x, endPt.y, "#FF3D00", "B"));
    } else if (focusPin) {
      const pinPt = this.project(focusPin.lat, focusPin.lon, topLeftX, topLeftY);
      parts.push(this.drawPinMarker(pinPt.x, pinPt.y, "#FF3D00", "•"));
    }

    if (highlightedStep) {
      const s = this.project(highlightedStep.lat, highlightedStep.lon, topLeftX, topLeftY);
      parts.push(`<circle cx="${s.x.toFixed(1)}" cy="${s.y.toFixed(1)}" r="10" fill="#FFD600" fill-opacity="0.35" stroke="#07111F" stroke-width="2.5"/>`);
      parts.push(`<circle cx="${s.x.toFixed(1)}" cy="${s.y.toFixed(1)}" r="4.5" fill="#FFD600" stroke="#07111F" stroke-width="1.8"/>`);
    }

    this.svgLayer.innerHTML = parts.join("");
  }

  private drawBadgeMarker(x: number, y: number, fill: string, textColor: string, label: string): string {
    return `
      <g transform="translate(${x.toFixed(1)}, ${y.toFixed(1)})">
        <circle cx="0" cy="0" r="9.5" fill="${fill}" stroke="#07111F" stroke-width="2.4"/>
        <text x="0" y="3.8" text-anchor="middle" font-family="Roboto, Arial, sans-serif" font-size="11" font-weight="700" fill="${textColor}">${label}</text>
      </g>
    `;
  }

  private drawPinMarker(x: number, y: number, fill: string, label: string): string {
    return `
      <g transform="translate(${x.toFixed(1)}, ${y.toFixed(1)})">
        <path d="M0 0 C-7 -8 -10 -12.5 -10 -17 A10 10 0 1 1 10 -17 C10 -12.5 7 -8 0 0 Z" fill="${fill}" stroke="#07111F" stroke-width="2.2"/>
        <text x="0" y="-13.5" text-anchor="middle" font-family="Roboto, Arial, sans-serif" font-size="11" font-weight="700" fill="#FFFFFF">${label}</text>
      </g>
    `;
  }
}
