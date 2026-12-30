import "./styles.css";
import {
  checkGoogleMapsEnabled,
  fetchRoute,
  formatDistance,
  formatDuration,
  isGoogleMapsKnownEnabled,
  modeLabel,
  nextMode,
  searchPlaces,
} from "./api";
import { getSyncApiBase, setSyncApiBase } from "./config";
import { FocusManager } from "./focusManager";
import {
  buildDirectWidgetShareUrl,
  endpointToDirectPlace,
  isAllowedGoogleMapsUrl,
  isShortGoogleMapsUrl,
  parseEndpoint,
  parseGoogleMapsInput,
  type ParsedEndpoint,
  type ParsedGmapsRoute,
} from "./gmapsParser";
import { maneuverIconSvg, uiIcon } from "./icons";
import { computeFitView, MapRenderer } from "./mapEngine";
import { createShareCode, fetchShareCode } from "./syncClient";
import {
  clearAllStorage,
  createDefaultState,
  DEFAULT_CENTER,
  loadState,
  pushRecentRoute,
  saveState,
  upsertSavedPlace,
} from "./storage";
import type { MenuOption, ModalConfig, Place, RouteData, StoredState, ViewName } from "./types";

const MAP_PAN_PX = 64;
const appRoot = document.getElementById("app") as HTMLElement;

let state: StoredState = loadState();
let currentView: ViewName = "home";
let previousView: ViewName = "home";
let searchTarget: "from" | "to" | "save" = "to";
let searchQuery = "";
let searchResults: Place[] = [];
let searchStatus: { text: string; kind: "info" | "warn" | "error" } | null = null;
let searchAbort: AbortController | null = null;
let routeAbort: AbortController | null = null;
let isRouting = false;

let activeRoute: RouteData | null = null;
let focusPin: Place | null = null;
let highlightedStep: { lat: number; lon: number; label: string } | null = null;
let mapRenderer: MapRenderer | null = null;

let importCodeValue = "";
let importUrlValue = "";
let importStatus: { text: string; kind: "info" | "warn" | "error" } | null = null;
let isImporting = false;
let menuOpen = false;
let menuOptions: MenuOption[] = [];
let activeModal: ModalConfig | null = null;
let toastTimer: number | null = null;
let toastText = "";
let historyReady = false;
let sentinelPushed = false;
let isExiting = false;

// Restore prior focus when closing overlays
let preOverlayScopeView: ViewName = "home";
let preOverlayFocusId: string | null = null;

let googleMapsReady = false;

function shouldUseGoogle(): boolean {
  if (state.mapProvider === "osm") return false;
  if (state.mapProvider === "google") return googleMapsReady || isGoogleMapsKnownEnabled();
  return googleMapsReady || isGoogleMapsKnownEnabled();
}

function getEffectiveProviderLabel(): string {
  return shouldUseGoogle() ? "Google" : "OSM";
}

function esc(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function showToast(message: string, ms = 2200): void {
  toastText = message;
  const existing = appRoot.querySelector(".toast");
  if (existing) {
    existing.textContent = message;
  } else {
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = message;
    appRoot.appendChild(el);
  }
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastText = "";
    appRoot.querySelector(".toast")?.remove();
    toastTimer = null;
  }, ms);
}

function persist(): void {
  saveState(state);
}

function pushSentinelHistory(): void {
  if (isExiting) return;
  if (!historyReady) {
    window.history.replaceState({ cpMaps: "root" }, "");
    historyReady = true;
  }
  if ((currentView !== "home" || menuOpen || activeModal) && !sentinelPushed) {
    window.history.pushState({ cpMaps: "sub" }, "");
    sentinelPushed = true;
  }
}

window.addEventListener("popstate", () => {
  if (isExiting) return;
  sentinelPushed = false;
  // Desktop DevTools Back button simulates Cloud Phone RSK.
  handleBack();
  if (!isExiting && (currentView !== "home" || menuOpen || activeModal) && !sentinelPushed) {
    window.history.pushState({ cpMaps: "sub" }, "");
    sentinelPushed = true;
  }
});

const focus = new FocusManager({
  onMenuToggle: () => {
    if (activeModal) {
      closeModal();
      return;
    }
    if (menuOpen) {
      closeMenu();
    } else {
      openMenu();
    }
  },
  onBack: () => handleBack(),
});

function getHeaderTitle(): string {
  if (activeModal) return activeModal.title;
  if (menuOpen) return "Options";
  switch (currentView) {
    case "home":
      return "Maps";
    case "search":
      return searchTarget === "from" ? "Start" : searchTarget === "save" ? "Save Place" : "Destination";
    case "map":
      if (activeRoute) return activeRoute.to.name;
      if (focusPin) return focusPin.name;
      return "Map";
    case "steps":
      return "Steps";
    case "places":
      return "Saved";
    case "import":
      return "Import";
  }
}

function getSoftKeys(): { left: string; center: string; right: string } {
  if (activeModal) return { left: "Close", center: "Select", right: "Back" };
  if (menuOpen) return { left: "Close", center: "Select", right: "Back" };
  switch (currentView) {
    case "home":
      return { left: "Menu", center: "Open", right: "Exit" };
    case "search":
      return { left: "Menu", center: "Select", right: "Back" };
    case "map":
      return { left: "Menu", center: activeRoute ? "Steps" : "Find", right: "Back" };
    case "steps":
      return { left: "Menu", center: "Show", right: "Back" };
    case "places":
      return { left: "Menu", center: "Select", right: "Back" };
    case "import":
      return { left: "Menu", center: "Load", right: "Back" };
  }
}

function updateHeaderAndSoftKeys(): void {
  const titleEl = appRoot.querySelector(".header-title") as HTMLElement | null;
  const wrapEl = appRoot.querySelector(".header-title-wrap") as HTMLElement | null;
  if (titleEl && wrapEl) {
    titleEl.textContent = getHeaderTitle();
    titleEl.classList.remove("is-marquee");
    // Activate hardware-accelerated transform marquee only if text overflows header width.
    requestAnimationFrame(() => {
      if (titleEl.scrollWidth > wrapEl.clientWidth + 2) {
        titleEl.classList.add("is-marquee");
      }
    });
  }

  const keys = getSoftKeys();
  const lEl = appRoot.querySelector(".sk-left");
  const cEl = appRoot.querySelector(".sk-center");
  const rEl = appRoot.querySelector(".sk-right");
  if (lEl) lEl.textContent = keys.left;
  if (cEl) cEl.textContent = keys.center;
  if (rEl) rEl.textContent = keys.right;
}

function navigate(view: ViewName, rememberPrevious = true): void {
  if (rememberPrevious && currentView !== view) {
    previousView = currentView;
  }
  currentView = view;
  menuOpen = false;
  pushSentinelHistory();
  renderApp();
}

function exitWidget(): void {
  isExiting = true;
  activeModal = null;
  menuOpen = false;
  // Stop intercepting "back" so Cloud Phone's native RSK handler closes the widget immediately.
  focus.detach();
  const hadSentinel = sentinelPushed;
  sentinelPushed = false;

  if (hadSentinel && window.history.length > 2) {
    window.history.go(-2);
  } else {
    window.history.back();
  }

  // Fallback for environments where history.back() stays inside the widget.
  window.setTimeout(() => {
    try {
      window.close();
    } catch {
      // Ignore if host disallows window.close()
    }
  }, 120);

  // If the host didn't close the tab immediately, leave an unblocked state so one more RSK exits natively.
  window.setTimeout(() => {
    appRoot.innerHTML = `
      <header class="app-header"><div class="header-title-wrap"><span class="header-title">Maps</span></div></header>
      <main class="view-body" style="justify-content:center;align-items:center;text-align:center;">
        <div class="status-banner" style="width:100%;">Closing Maps...<br/>Press Back (RSK) or End key to exit.</div>
      </main>
      <footer class="softkey-bar"><span class="sk-label sk-left"></span><span class="sk-label sk-center"></span><span class="sk-label sk-right">Exit</span></footer>
    `;
  }, 260);
}

function handleBack(): void {
  if (isExiting) return;
  if (activeModal) {
    closeModal();
    return;
  }
  if (menuOpen) {
    closeMenu();
    return;
  }
  if (currentView === "home") {
    openModal({
      title: "Exit Maps?",
      message: "Close this widget and return to Cloud Phone?",
      actions: [
        { id: "cancel", label: "Stay", primary: true, onSelect: () => closeModal() },
        {
          id: "exit",
          label: "Exit",
          danger: true,
          onSelect: () => exitWidget(),
        },
      ],
    });
    return;
  }
  if (currentView === "steps") {
    currentView = "map";
    renderApp();
    return;
  }
  if (currentView === "map" && previousView === "steps" && activeRoute) {
    currentView = "steps";
    renderApp();
    return;
  }
  currentView = "home";
  renderApp();
}

function buildMenuOptions(): MenuOption[] {
  const opts: MenuOption[] = [];

  if (currentView === "map") {
    if (activeRoute) {
      opts.push({
        id: "m-steps",
        label: "Turn Steps",
        hint: `${activeRoute.steps.length}`,
        action: () => {
          closeMenu();
          navigate("steps");
        },
      });
      opts.push({
        id: "m-fit",
        label: "Fit Route",
        hint: "Key 5",
        action: () => {
          closeMenu();
          highlightedStep = null;
          mapRenderer?.fitActive();
          syncLastCenterFromMap();
        },
      });
    }
    opts.push({
      id: "m-zin",
      label: "Zoom In",
      hint: "Key *",
      action: () => {
        closeMenu();
        mapRenderer?.zoomBy(1);
        syncLastCenterFromMap();
      },
    });
    opts.push({
      id: "m-zout",
      label: "Zoom Out",
      hint: "Key #",
      action: () => {
        closeMenu();
        mapRenderer?.zoomBy(-1);
        syncLastCenterFromMap();
      },
    });
    opts.push({
      id: "m-provider",
      label: "Map Provider",
      hint: getEffectiveProviderLabel(),
      action: () => {
        if (!googleMapsReady && state.mapProvider !== "google") {
          closeMenu();
          showToast("Add GOOGLE_MAPS_API_KEY on Worker");
          return;
        }
        state.mapProvider = shouldUseGoogle() ? "osm" : "google";
        persist();
        closeMenu();
        showToast(`Provider: ${getEffectiveProviderLabel()}`);
        if (currentView === "map") {
          if (state.from && state.to) {
            void startRouteAndOpenMap();
          } else {
            renderApp();
          }
        }
      },
    });
    opts.push({
      id: "m-style",
      label: "Map Style",
      hint: state.mapStyle === "street" ? "Street" : "HOT",
      action: () => {
        state.mapStyle = state.mapStyle === "street" ? "hot" : "street";
        persist();
        closeMenu();
        mapRenderer?.update({ style: state.mapStyle });
        showToast(`Style: ${state.mapStyle === "street" ? "Street" : "HOT OSM"}`);
      },
    });
  }

  if (state.from && state.to) {
    opts.push({
      id: "m-swap",
      label: "Swap A ↔ B",
      action: () => {
        const tmp = state.from;
        state.from = state.to;
        state.to = tmp;
        persist();
        closeMenu();
        if (currentView === "map" || currentView === "steps") {
          void startRouteAndOpenMap();
        } else {
          renderApp();
        }
      },
    });
  }

  if (state.to) {
    opts.push({
      id: "m-save-to",
      label: "Save Dest",
      action: () => {
        closeMenu();
        if (state.to) promptSavePlace(state.to);
      },
    });
  }

  if (state.from) {
    opts.push({
      id: "m-save-from",
      label: "Save Start",
      action: () => {
        closeMenu();
        if (state.from) promptSavePlace(state.from);
      },
    });
  }

  if (currentView !== "home") {
    opts.push({
      id: "m-home",
      label: "Route Planner",
      action: () => {
        closeMenu();
        navigate("home", false);
      },
    });
  }

  if (currentView !== "places") {
    opts.push({
      id: "m-places",
      label: "Saved Places",
      hint: `${state.savedPlaces.length}`,
      action: () => {
        closeMenu();
        navigate("places");
      },
    });
  }

  if (currentView !== "import") {
    opts.push({
      id: "m-import",
      label: "Import Route",
      hint: "Code/URL",
      action: () => {
        closeMenu();
        openImportView();
      },
    });
  }

  opts.push({
    id: "m-relay",
    label: "Sync Relay",
    hint: getSyncApiBase() ? "Set" : "Off",
    action: () => {
      closeMenu();
      promptSyncRelayUrl();
    },
  });

  opts.push({
    id: "m-help",
    label: "Key Controls",
    action: () => {
      closeMenu();
      showHelpModal();
    },
  });

  opts.push({
    id: "m-clear",
    label: "Clear Data",
    danger: true,
    action: () => {
      closeMenu();
      confirmClearData();
    },
  });

  return opts;
}

function openMenu(): void {
  if (menuOpen) return;
  preOverlayScopeView = currentView;
  preOverlayFocusId = focus.getActiveId();
  menuOptions = buildMenuOptions();
  menuOpen = true;
  pushSentinelHistory();
  renderOverlays();
  updateHeaderAndSoftKeys();
}

function closeMenu(): void {
  if (!menuOpen) return;
  menuOpen = false;
  menuOptions = [];
  renderOverlays();
  updateHeaderAndSoftKeys();
  restoreFocusAfterOverlay();
}

function openModal(config: ModalConfig): void {
  if (!menuOpen && !activeModal) {
    preOverlayScopeView = currentView;
    preOverlayFocusId = focus.getActiveId();
  }
  activeModal = config;
  pushSentinelHistory();
  renderOverlays();
  updateHeaderAndSoftKeys();
}

function closeModal(): void {
  if (!activeModal) return;
  activeModal = null;
  renderOverlays();
  updateHeaderAndSoftKeys();
  if (menuOpen) {
    bindMenuFocus();
  } else {
    restoreFocusAfterOverlay();
  }
}

function restoreFocusAfterOverlay(): void {
  const targetId = preOverlayScopeView === currentView ? preOverlayFocusId : null;
  bindCurrentViewFocus(targetId);
}

function syncLastCenterFromMap(): void {
  if (!mapRenderer) return;
  const s = mapRenderer.getState();
  state.lastCenter = { lat: s.lat, lon: s.lon, zoom: s.zoom };
  persist();
}

function promptSavePlace(place: Place): void {
  openModal({
    title: "Save Place",
    message: `Label for ${place.name}:`,
    inputPlaceholder: "Home, Work, Station",
    inputValue: place.name.slice(0, 14),
    actions: [
      {
        id: "save-custom",
        label: "Save Label",
        primary: true,
        onSelect: (val) => {
          const label = (val || place.name).trim();
          state.savedPlaces = upsertSavedPlace(state.savedPlaces, place, label);
          persist();
          closeModal();
          showToast(`Saved: ${label}`);
          if (currentView === "places") renderApp();
        },
      },
      {
        id: "save-home",
        label: "Save as Home",
        onSelect: () => {
          state.savedPlaces = upsertSavedPlace(state.savedPlaces, place, "Home");
          persist();
          closeModal();
          showToast("Saved as Home");
          if (currentView === "places") renderApp();
        },
      },
      {
        id: "save-work",
        label: "Save as Work",
        onSelect: () => {
          state.savedPlaces = upsertSavedPlace(state.savedPlaces, place, "Work");
          persist();
          closeModal();
          showToast("Saved as Work");
          if (currentView === "places") renderApp();
        },
      },
      { id: "cancel", label: "Cancel", onSelect: () => closeModal() },
    ],
  });
}

function promptSyncRelayUrl(): void {
  const current = getSyncApiBase();
  openModal({
    title: "Sync Relay URL",
    message: "Optional Cloudflare Worker HTTPS URL for 4-digit codes & maps.app.goo.gl links:",
    inputPlaceholder: "https://...workers.dev",
    inputValue: current,
    actions: [
      {
        id: "save-relay",
        label: "Save Relay",
        primary: true,
        onSelect: (val) => {
          const clean = (val || "").trim();
          if (clean && !/^https:\/\//i.test(clean)) {
            showToast("Must start with https://");
            return;
          }
          setSyncApiBase(clean);
          closeModal();
          showToast(clean ? "Sync relay saved" : "Sync relay cleared");
          if (currentView === "import") renderApp();
        },
      },
      {
        id: "clear-relay",
        label: "Disable Relay",
        onSelect: () => {
          setSyncApiBase("");
          closeModal();
          showToast("Relay disabled");
          if (currentView === "import") renderApp();
        },
      },
      { id: "cancel", label: "Cancel", onSelect: () => closeModal() },
    ],
  });
}

function openImportView(): void {
  importStatus = getSyncApiBase()
    ? { text: "Enter 4-digit code or paste a Google Maps link.", kind: "info" }
    : { text: "Paste a full Google Maps link, or set Sync Relay in Menu for 4-digit codes.", kind: "warn" };
  navigate("import");
}

async function resolveEndpointToPlace(ep: ParsedEndpoint, fallbackLabel: string): Promise<Place | null> {
  // Always trust exact coordinates (e.g., from Google Maps !3d!4d data=) instead of re-geocoding text.
  const direct = endpointToDirectPlace(ep, fallbackLabel);
  if (direct) return direct;
  if (ep.query) {
    const matches = await searchPlaces(ep.query, state.lastCenter, undefined, shouldUseGoogle());
    if (matches.length > 0) return matches[0];
  }
  return null;
}

async function applyParsedRoute(parsed: ParsedGmapsRoute): Promise<void> {
  isImporting = true;
  importStatus = { text: "Resolving route places...", kind: "info" };
  if (currentView === "import") renderImportStatusOnly();

  try {
    const [fromPlace, toPlace] = await Promise.all([
      parsed.from ? resolveEndpointToPlace(parsed.from, "Start") : Promise.resolve(null),
      parsed.to ? resolveEndpointToPlace(parsed.to, "Destination") : Promise.resolve(null),
    ]);

    if (!fromPlace && !toPlace) {
      importStatus = { text: "Could not find those locations.", kind: "error" };
      isImporting = false;
      if (currentView === "import") renderImportStatusOnly();
      else showToast("Route places not found");
      return;
    }

    if (fromPlace) state.from = fromPlace;
    if (toPlace) state.to = toPlace;
    state.mode = parsed.mode;
    persist();
    isImporting = false;
    importStatus = null;
    await startRouteAndOpenMap();
  } catch {
    isImporting = false;
    importStatus = { text: "Failed to resolve route. Retry.", kind: "error" };
    if (currentView === "import") renderImportStatusOnly();
    else showToast("Import failed");
  }
}

async function handleImportCode(rawCode: string): Promise<void> {
  const clean = rawCode.replace(/\D/g, "").slice(0, 4);
  importCodeValue = clean;
  if (clean.length !== 4) {
    importStatus = { text: "Enter a 4-digit numeric code.", kind: "warn" };
    renderImportStatusOnly();
    return;
  }
  const relay = getSyncApiBase();
  if (!relay) {
    importStatus = { text: "Set Sync Relay URL in Menu first (for 4-digit codes).", kind: "warn" };
    renderImportStatusOnly();
    return;
  }
  isImporting = true;
  importStatus = { text: `Loading code ${clean}...`, kind: "info" };
  renderImportStatusOnly();
  try {
    const resp = await fetchShareCode(relay, clean);
    importCodeValue = "";
    await applyParsedRoute(resp.route);
  } catch (err) {
    isImporting = false;
    importStatus = { text: err instanceof Error ? err.message : "Code lookup failed.", kind: "error" };
    renderImportStatusOnly();
  }
}

async function handleImportUrl(rawUrl: string): Promise<void> {
  const clean = rawUrl.trim();
  importUrlValue = clean;
  if (!clean) {
    importStatus = { text: "Paste a Google Maps link or lat,lon.", kind: "warn" };
    renderImportStatusOnly();
    return;
  }

  if (isShortGoogleMapsUrl(clean)) {
    const relay = getSyncApiBase();
    if (!relay) {
      importStatus = { text: "Short links (maps.app.goo.gl) need Sync Relay in Menu.", kind: "warn" };
      renderImportStatusOnly();
      return;
    }
    isImporting = true;
    importStatus = { text: "Expanding short link...", kind: "info" };
    renderImportStatusOnly();
    try {
      const resp = await createShareCode(relay, clean);
      importUrlValue = "";
      await applyParsedRoute(resp.route);
    } catch (err) {
      isImporting = false;
      importStatus = { text: err instanceof Error ? err.message : "Could not expand link.", kind: "error" };
      renderImportStatusOnly();
    }
    return;
  }

  const parsed = parseGoogleMapsInput(clean);
  if (!parsed || (!parsed.from && !parsed.to)) {
    importStatus = { text: "Link not recognized. Use a Google Maps directions link or lat,lon.", kind: "error" };
    renderImportStatusOnly();
    return;
  }
  importUrlValue = "";
  await applyParsedRoute(parsed);
}

function renderImportStatusOnly(): void {
  const el = appRoot.querySelector("#import-status");
  if (!el) return;
  if (!importStatus) {
    el.innerHTML = "";
    return;
  }
  const cls =
    importStatus.kind === "error"
      ? "status-banner is-error"
      : importStatus.kind === "warn"
        ? "status-banner is-warn"
        : "status-banner";
  el.innerHTML = `<div class="${cls}">${esc(importStatus.text)}</div>`;
}

function renderImportView(body: HTMLElement): void {
  const relaySet = Boolean(getSyncApiBase());
  body.innerHTML = `
    <div id="import-status"></div>
    <div class="section-label">4-Digit Code ${relaySet ? "" : "(Needs Relay)"}</div>
    <input
      id="import-code-input"
      type="tel"
      inputmode="numeric"
      maxlength="4"
      class="text-input"
      data-focusable
      data-focus-id="imp-code"
      value="${esc(importCodeValue)}"
      placeholder="e.g. 4829"
      autocomplete="off"
    />
    <button type="button" class="item-btn primary-btn compact-btn" data-focusable data-focus-id="imp-code-btn" data-action="load-code">
      Load Code
    </button>

    <div class="section-label">Google Maps Link / Coords</div>
    <input
      id="import-url-input"
      type="url"
      class="text-input"
      data-focusable
      data-focus-id="imp-url"
      value="${esc(importUrlValue)}"
      placeholder="google.com/maps/dir/..."
      autocomplete="off"
    />
    <button type="button" class="item-btn compact-btn" data-focusable data-focus-id="imp-url-btn" data-action="load-url">
      Parse & Navigate
    </button>
    <div class="footnote" style="padding:2px;">Tip: Open <b>#send</b> on your phone/PC to generate a code or share link.</div>
  `;
  renderImportStatusOnly();

  const codeEl = body.querySelector("#import-code-input") as HTMLInputElement | null;
  codeEl?.addEventListener("input", () => {
    importCodeValue = codeEl.value.replace(/\D/g, "").slice(0, 4);
    codeEl.value = importCodeValue;
  });
  const urlEl = body.querySelector("#import-url-input") as HTMLInputElement | null;
  urlEl?.addEventListener("input", () => {
    importUrlValue = urlEl.value;
  });
}

function showHelpModal(): void {
  openModal({
    title: "Key Controls",
    message:
      "Arrows / 2-4-6-8: Pan or Move\nEnter: Select / Steps\n* or 1: Zoom In\n# or 3: Zoom Out\n5 or 0: Fit Route\nLSK (Esc): Options Menu\nRSK (Back): Previous / Exit",
    actions: [{ id: "ok", label: "Got It", primary: true, onSelect: () => closeModal() }],
  });
}

function confirmClearData(): void {
  openModal({
    title: "Clear Data?",
    message: "Deletes saved places, recent routes, and current pins from Cloud Phone storage.",
    actions: [
      { id: "cancel", label: "Cancel", primary: true, onSelect: () => closeModal() },
      {
        id: "confirm-clear",
        label: "Clear All",
        danger: true,
        onSelect: () => {
          clearAllStorage();
          state = createDefaultState();
          activeRoute = null;
          focusPin = null;
          highlightedStep = null;
          closeModal();
          currentView = "home";
          renderApp();
          showToast("Data cleared");
        },
      },
    ],
  });
}

async function startRouteAndOpenMap(): Promise<void> {
  if (!state.from && !state.to) {
    activeRoute = null;
    focusPin = null;
    highlightedStep = null;
    navigate("map");
    return;
  }

  if (state.from && !state.to) {
    activeRoute = null;
    focusPin = state.from;
    highlightedStep = null;
    state.lastCenter = { lat: state.from.lat, lon: state.from.lon, zoom: 15 };
    persist();
    navigate("map");
    return;
  }

  if (!state.from && state.to) {
    activeRoute = null;
    focusPin = state.to;
    highlightedStep = null;
    state.lastCenter = { lat: state.to.lat, lon: state.to.lon, zoom: 15 };
    persist();
    navigate("map");
    return;
  }

  const from = state.from!;
  const to = state.to!;
  routeAbort?.abort();
  routeAbort = new AbortController();
  isRouting = true;
  highlightedStep = null;
  renderApp();

  try {
    if (state.mapProvider !== "osm" && !googleMapsReady) {
      googleMapsReady = await checkGoogleMapsEnabled();
    }
    const preferGoogle = shouldUseGoogle();
    const route = await fetchRoute(from, to, state.mode, routeAbort.signal, preferGoogle);
    activeRoute = route;
    focusPin = null;
    state.recentRoutes = pushRecentRoute(
      state.recentRoutes,
      from,
      to,
      state.mode,
      route.distance,
      route.duration,
    );
    const bodyW = Math.max(120, appRoot.clientWidth || 240);
    const bodyH = Math.max(100, (appRoot.clientHeight || 320) - 72);
    const fitted = computeFitView(route.geometry, bodyW, bodyH, 28);
    state.lastCenter = fitted;
    persist();
    isRouting = false;
    navigate("map");
    if (route.isFallback) {
      showToast("Offline route: direct line");
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") return;
    isRouting = false;
    renderApp();
    showToast("Routing failed");
  }
}

async function runSearch(query: string): Promise<void> {
  const q = query.trim();
  searchQuery = q;
  if (!q) {
    searchResults = [];
    searchStatus = { text: "Type a city, road, or landmark and press Enter.", kind: "info" };
    renderSearchResultsOnly();
    return;
  }

  searchAbort?.abort();
  searchAbort = new AbortController();
  searchResults = [];
  searchStatus = { text: `Searching "${q}"...`, kind: "info" };
  renderSearchResultsOnly();

  try {
    const bias = state.lastCenter ?? DEFAULT_CENTER;
    const found = await searchPlaces(q, bias, searchAbort.signal, shouldUseGoogle());
    searchResults = found;
    if (found.length === 0) {
      searchStatus = { text: "No places found. Try a broader name.", kind: "warn" };
    } else {
      searchStatus = null;
    }
    renderSearchResultsOnly();
    if (found.length > 0 && currentView === "search" && !menuOpen && !activeModal) {
      focus.refresh("sr-0");
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") return;
    searchStatus = { text: "Search unavailable. Check network and retry.", kind: "error" };
    renderSearchResultsOnly();
  }
}

function selectPlaceForTarget(place: Place): void {
  if (searchTarget === "from") {
    state.from = place;
    persist();
    navigate("home", false);
    showToast(`From: ${place.name}`);
    return;
  }
  if (searchTarget === "to") {
    state.to = place;
    persist();
    navigate("home", false);
    showToast(`To: ${place.name}`);
    return;
  }
  promptSavePlace(place);
}

function openSearch(target: "from" | "to" | "save"): void {
  searchTarget = target;
  searchQuery = "";
  searchResults = [];
  searchStatus = {
    text: "Enter place name, then press OK/Enter.",
    kind: "info",
  };
  navigate("search");
}

function renderHomeView(body: HTMLElement): void {
  const fromName = state.from ? state.from.name : "Set start...";
  const fromSub = state.from ? state.from.subtitle : "No GPS — choose manually";
  const toName = state.to ? state.to.name : "Set destination...";
  const toSub = state.to ? state.to.subtitle : "Search road, city, or place";

  const goLabel = isRouting
    ? "Finding route..."
    : state.from && state.to
      ? "Show Route"
      : state.from || state.to
        ? "Open Pin on Map"
        : "Browse Map";

  const recentHtml =
    state.recentRoutes.length > 0
      ? `
      <div class="section-label">Recent</div>
      ${state.recentRoutes
        .map(
          (r, i) => `
          <button type="button" class="item-btn compact-btn" data-focusable data-focus-id="recent-${i}" data-action="recent" data-index="${i}">
            <span class="item-content">
              <span class="item-main ellipsis">${esc(r.from.name)} → ${esc(r.to.name)}</span>
              <span class="item-sub ellipsis">${esc(modeLabel(r.mode))} · ${esc(formatDistance(r.distance))} · ${esc(formatDuration(r.duration))}</span>
            </span>
          </button>
        `,
        )
        .join("")}
      `
      : "";

  body.innerHTML = `
    <button type="button" class="item-btn hero-btn" data-focusable data-focus-id="home-import" data-action="import">
      <span class="item-content">
        <span class="item-main">Import Route</span>
        <span class="item-sub">4-digit code or Google link</span>
      </span>
    </button>

    <button type="button" class="item-btn" data-focusable data-focus-id="home-from" data-action="pick-from">
      <span class="item-icon">${uiIcon("from")}</span>
      <span class="item-content">
        <span class="item-tag">From</span>
        <span class="item-main ellipsis">${esc(fromName)}</span>
        <span class="item-sub ellipsis">${esc(fromSub)}</span>
      </span>
    </button>

    <button type="button" class="item-btn" data-focusable data-focus-id="home-to" data-action="pick-to">
      <span class="item-icon">${uiIcon("to")}</span>
      <span class="item-content">
        <span class="item-tag">To</span>
        <span class="item-main ellipsis">${esc(toName)}</span>
        <span class="item-sub ellipsis">${esc(toSub)}</span>
      </span>
    </button>

    <button type="button" class="item-btn compact-btn" data-focusable data-focus-id="home-mode" data-action="cycle-mode">
      <span class="item-icon">${uiIcon(state.mode === "driving" ? "drive" : state.mode === "foot" ? "walk" : "bike")}</span>
      <span class="mode-row">
        <span class="item-main">${esc(modeLabel(state.mode))}</span>
        <span class="mode-arrows">◄ ►</span>
      </span>
    </button>

    <button type="button" class="item-btn secondary-cta" data-focusable data-focus-id="home-go" data-action="go" ${isRouting ? 'aria-disabled="true"' : ""}>
      ${esc(goLabel)}
    </button>

    <div class="section-label">Quick Actions</div>
    <div class="quick-grid">
      <button type="button" class="grid-btn" data-focusable data-focus-id="q-saved" data-action="saved">${uiIcon("star")}<span>Saved</span></button>
      <button type="button" class="grid-btn" data-focusable data-focus-id="q-swap" data-action="swap">${uiIcon("swap")}<span>Swap</span></button>
      <button type="button" class="grid-btn" data-focusable data-focus-id="q-browse" data-action="browse">${uiIcon("map")}<span>Map</span></button>
      <button type="button" class="grid-btn" data-focusable data-focus-id="q-keys" data-action="help"><span>Keys</span></button>
    </div>

    ${recentHtml}
  `;
}

function renderSearchView(body: HTMLElement): void {
  body.innerHTML = `
    <div class="search-bar">
      <input
        id="search-input"
        type="text"
        class="text-input"
        data-focusable
        data-focus-id="search-input"
        value="${esc(searchQuery)}"
        placeholder="Type place name..."
        autocomplete="off"
        autocapitalize="words"
        enterkeyhint="search"
      />
      <button type="button" class="item-btn primary-btn compact-btn" data-focusable data-focus-id="search-btn" data-action="do-search">
        ${uiIcon("search")}<span>Search</span>
      </button>
    </div>
    <div id="search-results"></div>
  `;
  renderSearchResultsOnly();

  const input = body.querySelector("#search-input") as HTMLInputElement | null;
  if (input) {
    input.addEventListener("input", () => {
      searchQuery = input.value;
    });
  }
}

function renderSearchResultsOnly(): void {
  const container = appRoot.querySelector("#search-results");
  if (!container) return;

  const chunks: string[] = [];

  if (searchStatus) {
    const cls =
      searchStatus.kind === "error"
        ? "status-banner is-error"
        : searchStatus.kind === "warn"
          ? "status-banner is-warn"
          : "status-banner";
    chunks.push(`<div class="${cls}">${esc(searchStatus.text)}</div>`);
  }

  if (searchResults.length > 0) {
    chunks.push(`<div class="section-label">Results</div>`);
    searchResults.forEach((p, i) => {
      chunks.push(`
        <button type="button" class="item-btn compact-btn" data-focusable data-focus-id="sr-${i}" data-action="pick-result" data-index="${i}">
          <span class="item-content">
            <span class="item-main ellipsis">${esc(p.name)}</span>
            <span class="item-sub ellipsis">${esc(p.subtitle)}</span>
          </span>
        </button>
      `);
    });
  } else if (searchTarget !== "save" && state.savedPlaces.length > 0 && !searchQuery.trim()) {
    chunks.push(`<div class="section-label">Saved Places</div>`);
    state.savedPlaces.forEach((p, i) => {
      chunks.push(`
        <button type="button" class="item-btn compact-btn" data-focusable data-focus-id="sp-${i}" data-action="pick-saved" data-index="${i}">
          <span class="item-icon">${uiIcon("star")}</span>
          <span class="item-content">
            <span class="item-main ellipsis">${esc(p.label)}</span>
            <span class="item-sub ellipsis">${esc(p.name)}</span>
          </span>
        </button>
      `);
    });
  }

  container.innerHTML = chunks.join("");
}

function renderMapView(body: HTMLElement): void {
  body.classList.add("is-map");
  // ToS hygiene: only display Google routes on Google Static Maps (never on OSM/Esri tiles).
  const useGoogleStatic = shouldUseGoogle() && (!activeRoute || activeRoute.sourceLabel === "Google Maps");
  const attribText = state.mapStyle === "street" ? "© Esri · HERE · OSM" : "© OpenStreetMap · HOT";
  body.innerHTML = `
    <div id="map-viewport" class="map-viewport ${useGoogleStatic ? "is-google" : ""}"></div>
    <div class="map-hud">
      <div id="hud-left" class="hud-pill"></div>
      <div id="hud-right" class="hud-pill">Z${state.lastCenter.zoom}</div>
    </div>
    ${highlightedStep ? `<div class="map-step-banner ellipsis">${esc(highlightedStep.label)}</div>` : ""}
    <div class="map-keys-chip">*+ #- 5Fit</div>
    ${useGoogleStatic ? "" : `<div class="map-attrib">${attribText}</div>`}
  `;

  const vp = body.querySelector("#map-viewport") as HTMLElement;
  mapRenderer = new MapRenderer(vp, {
    lat: state.lastCenter.lat,
    lon: state.lastCenter.lon,
    zoom: state.lastCenter.zoom,
    style: state.mapStyle,
    useGoogleStatic,
    route: activeRoute,
    focusPin,
    highlightedStep,
  });

  updateMapHud();
}

function updateMapHud(): void {
  const left = appRoot.querySelector("#hud-left") as HTMLElement | null;
  const right = appRoot.querySelector("#hud-right") as HTMLElement | null;
  if (!left || !right) return;
  const z = mapRenderer?.getState().zoom ?? state.lastCenter.zoom;
  right.textContent = `Z${z}`;
  if (activeRoute) {
    left.textContent = `${formatDistance(activeRoute.distance)} · ${formatDuration(activeRoute.duration)}${activeRoute.isFallback ? " *" : ""}`;
    left.classList.toggle("is-fallback", activeRoute.isFallback);
  } else if (focusPin) {
    left.textContent = focusPin.name;
    left.classList.remove("is-fallback");
  } else {
    left.textContent = modeLabel(state.mode);
    left.classList.remove("is-fallback");
  }
}

function renderStepsView(body: HTMLElement): void {
  if (!activeRoute) {
    body.innerHTML = `
      <div class="status-banner is-warn">No active route yet.</div>
      <button type="button" class="item-btn primary-btn" data-focusable data-focus-id="steps-home" data-action="go-home">
        Plan a Route
      </button>
    `;
    return;
  }

  const r = activeRoute;
  body.innerHTML = `
    <div class="summary-bar">
      <div class="summary-stats">
        <span class="headline">${esc(formatDistance(r.distance))} · ${esc(formatDuration(r.duration))}</span>
        <span class="footnote ellipsis">${esc(modeLabel(r.mode))} · ${esc(r.sourceLabel)}${r.isFallback ? " (offline)" : ""}</span>
      </div>
    </div>
    ${r.steps
      .map(
        (step, i) => `
        <button type="button" class="item-btn step-row" data-focusable data-focus-id="step-${i}" data-action="show-step" data-index="${i}">
          <span class="step-icon">${maneuverIconSvg(step.maneuverType, step.modifier)}</span>
          <span class="item-content">
            <span class="item-main">${esc(step.instruction)}</span>
            ${step.road && !step.instruction.toLowerCase().includes(step.road.toLowerCase()) ? `<span class="item-sub ellipsis">${esc(step.road)}</span>` : ""}
          </span>
          ${step.distance > 0 ? `<span class="step-dist">${esc(formatDistance(step.distance))}</span>` : ""}
        </button>
      `,
      )
      .join("")}
  `;
}

function renderPlacesView(body: HTMLElement): void {
  const list = state.savedPlaces
    .map(
      (p, i) => `
      <button type="button" class="item-btn" data-focusable data-focus-id="saved-${i}" data-action="open-saved" data-index="${i}">
        <span class="item-icon">${uiIcon("star")}</span>
        <span class="item-content">
          <span class="item-main ellipsis">${esc(p.label)}</span>
          <span class="item-sub ellipsis">${esc(p.name)}</span>
        </span>
      </button>
    `,
    )
    .join("");

  body.innerHTML = `
    <button type="button" class="item-btn primary-btn compact-btn" data-focusable data-focus-id="places-add" data-action="add-saved">
      + Add Saved Place
    </button>
    ${list || `<div class="status-banner">No saved places yet. Save Home, Work, or frequent stops.</div>`}
  `;
}

function renderOverlays(): void {
  appRoot.querySelector(".overlay-menu")?.remove();
  appRoot.querySelector(".overlay-modal-backdrop")?.remove();

  if (menuOpen) {
    const el = document.createElement("div");
    el.className = "overlay-menu";
    el.setAttribute("role", "menu");
    el.innerHTML = menuOptions
      .map(
        (opt, i) => `
        <button type="button" class="menu-item ${opt.danger ? "is-danger" : ""}" data-focusable data-focus-id="menu-${esc(opt.id)}" data-index="${i}">
          <span class="ellipsis">${esc(opt.label)}</span>
          ${opt.hint ? `<span class="menu-hint">${esc(opt.hint)}</span>` : ""}
        </button>
      `,
      )
      .join("");
    appRoot.appendChild(el);
    bindMenuFocus();
  }

  if (activeModal) {
    const backdrop = document.createElement("div");
    backdrop.className = "overlay-modal-backdrop";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    const hasInput = activeModal.inputPlaceholder !== undefined;
    backdrop.innerHTML = `
      <div class="modal-card">
        <div class="modal-title">${esc(activeModal.title)}</div>
        <div class="modal-msg">${esc(activeModal.message)}</div>
        ${
          hasInput
            ? `<input id="modal-input" type="text" class="text-input" data-focusable data-focus-id="modal-input" value="${esc(activeModal.inputValue ?? "")}" placeholder="${esc(activeModal.inputPlaceholder ?? "")}" />`
            : ""
        }
        <div class="modal-actions">
          ${activeModal.actions
            .map(
              (a, i) => `
              <button type="button" class="item-btn compact-btn ${a.primary ? "primary-btn" : ""} ${a.danger ? "danger-btn" : ""}" data-focusable data-focus-id="modal-${esc(a.id)}" data-index="${i}">
                <span class="item-content" style="text-align:center;">${esc(a.label)}</span>
              </button>
            `,
            )
            .join("")}
        </div>
      </div>
    `;
    appRoot.appendChild(backdrop);

    const card = backdrop.querySelector(".modal-card") as HTMLElement;
    const input = backdrop.querySelector("#modal-input") as HTMLInputElement | null;
    focus.setScope(
      {
        id: "modal",
        container: card,
        layout: "list",
        wrap: true,
        onActivate: (target) => {
          if (target.id === "modal-input") {
            const firstAction = activeModal?.actions[0];
            firstAction?.onSelect(input?.value ?? "");
            return;
          }
          const idx = Number(target.dataset.index);
          const action = activeModal?.actions[idx];
          action?.onSelect(input?.value);
        },
      },
      hasInput ? "modal-input" : `modal-${activeModal.actions[0]?.id ?? ""}`,
    );
  }
}

function bindMenuFocus(): void {
  const menuEl = appRoot.querySelector(".overlay-menu") as HTMLElement | null;
  if (!menuEl) return;
  focus.setScope(
    {
      id: "menu",
      container: menuEl,
      layout: "list",
      wrap: true,
      onActivate: (el) => {
        const idx = Number(el.dataset.index);
        menuOptions[idx]?.action();
      },
    },
    menuOptions[0] ? `menu-${menuOptions[0].id}` : null,
  );
}

function bindCurrentViewFocus(preferredId?: string | null): void {
  const body = appRoot.querySelector(".view-body") as HTMLElement | null;
  if (!body) return;

  if (currentView === "home") {
    focus.setScope(
      {
        id: "home",
        container: body,
        layout: "list",
        wrap: true,
        onLeftRight: (dir, el) => {
          if (el.dataset.action === "cycle-mode") {
            state.mode = nextMode(state.mode, dir);
            persist();
            renderApp("home-mode");
            return true;
          }
          // Treat the 2x2 quick grid inside Home with clean Z-navigation!
          const gridItems = Array.from(body.querySelectorAll<HTMLElement>(".quick-grid [data-focusable]"));
          const gIdx = gridItems.indexOf(el);
          if (gIdx >= 0) {
            const nextEl = gridItems[(gIdx + dir + gridItems.length) % gridItems.length];
            const allItems = Array.from(body.querySelectorAll<HTMLElement>("[data-focusable]"));
            focus.focusIndex(allItems.indexOf(nextEl), true);
            return true;
          }
          return false;
        },
        onActivate: (el) => {
          const action = el.dataset.action;
          if (action === "pick-from") openSearch("from");
          else if (action === "pick-to") openSearch("to");
          else if (action === "cycle-mode") {
            state.mode = nextMode(state.mode, 1);
            persist();
            renderApp("home-mode");
          } else if (action === "go") {
            if (!isRouting) void startRouteAndOpenMap();
          } else if (action === "saved") {
            navigate("places");
          } else if (action === "swap") {
            const tmp = state.from;
            state.from = state.to;
            state.to = tmp;
            persist();
            renderApp("q-swap");
            showToast("Swapped From ↔ To");
          } else if (action === "browse") {
            activeRoute = null;
            focusPin = state.to ?? state.from ?? null;
            highlightedStep = null;
            navigate("map");
          } else if (action === "import") {
            openImportView();
          } else if (action === "help") {
            showHelpModal();
          } else if (action === "recent") {
            const idx = Number(el.dataset.index);
            const r = state.recentRoutes[idx];
            if (r) {
              state.from = r.from;
              state.to = r.to;
              state.mode = r.mode;
              persist();
              void startRouteAndOpenMap();
            }
          }
        },
      },
      preferredId,
    );
    return;
  }

  if (currentView === "search") {
    focus.setScope(
      {
        id: "search",
        container: body,
        layout: "list",
        wrap: true,
        onActivate: (el) => {
          const action = el.dataset.action;
          if (el.id === "search-input" || action === "do-search") {
            const input = body.querySelector("#search-input") as HTMLInputElement | null;
            void runSearch(input?.value ?? searchQuery);
          } else if (action === "pick-result") {
            const place = searchResults[Number(el.dataset.index)];
            if (place) selectPlaceForTarget(place);
          } else if (action === "pick-saved") {
            const place = state.savedPlaces[Number(el.dataset.index)];
            if (place) selectPlaceForTarget(place);
          }
        },
      },
      preferredId ?? "search-input",
    );
    return;
  }

  if (currentView === "map") {
    focus.setScope({
      id: "map",
      container: body,
      layout: "list",
      onCustomKey: (e) => {
        if (!mapRenderer) return false;
        let handled = false;
        if (e.key === "ArrowUp" || e.key === "2") {
          mapRenderer.panBy(0, -MAP_PAN_PX);
          handled = true;
        } else if (e.key === "ArrowDown" || e.key === "8") {
          mapRenderer.panBy(0, MAP_PAN_PX);
          handled = true;
        } else if (e.key === "ArrowLeft" || e.key === "4") {
          mapRenderer.panBy(-MAP_PAN_PX, 0);
          handled = true;
        } else if (e.key === "ArrowRight" || e.key === "6") {
          mapRenderer.panBy(MAP_PAN_PX, 0);
          handled = true;
        } else if (e.key === "*" || e.key === "1" || e.key === "+" || e.key === "=") {
          mapRenderer.zoomBy(1);
          handled = true;
        } else if (e.key === "#" || e.key === "3" || e.key === "-") {
          mapRenderer.zoomBy(-1);
          handled = true;
        } else if (e.key === "5" || e.key === "0") {
          highlightedStep = null;
          appRoot.querySelector(".map-step-banner")?.remove();
          mapRenderer.fitActive();
          showToast("Centered");
          handled = true;
        } else if (e.key === "Enter") {
          if (activeRoute) {
            navigate("steps");
          } else {
            openSearch("to");
          }
          handled = true;
        }

        if (handled) {
          e.preventDefault();
          updateMapHud();
          syncLastCenterFromMap();
        }
        return handled;
      },
    });
    return;
  }

  if (currentView === "steps") {
    focus.setScope(
      {
        id: "steps",
        container: body,
        layout: "list",
        wrap: true,
        onActivate: (el) => {
          const action = el.dataset.action;
          if (action === "go-home") {
            navigate("home", false);
            return;
          }
          if (action === "show-step" && activeRoute) {
            const idx = Number(el.dataset.index);
            const step = activeRoute.steps[idx];
            if (step) {
              highlightedStep = {
                lat: step.lat,
                lon: step.lon,
                label: `${idx + 1}. ${step.instruction}`,
              };
              state.lastCenter = { lat: step.lat, lon: step.lon, zoom: 16 };
              persist();
              previousView = "steps";
              currentView = "map";
              renderApp();
            }
          }
        },
      },
      preferredId,
    );
    return;
  }

  if (currentView === "import") {
    focus.setScope(
      {
        id: "import",
        container: body,
        layout: "list",
        wrap: true,
        onActivate: (el) => {
          if (isImporting) return;
          const action = el.dataset.action;
          if (el.id === "import-code-input" || action === "load-code") {
            const input = body.querySelector("#import-code-input") as HTMLInputElement | null;
            void handleImportCode(input?.value ?? importCodeValue);
          } else if (el.id === "import-url-input" || action === "load-url") {
            const input = body.querySelector("#import-url-input") as HTMLInputElement | null;
            void handleImportUrl(input?.value ?? importUrlValue);
          }
        },
      },
      preferredId ?? "imp-code",
    );
    return;
  }

  if (currentView === "places") {
    focus.setScope(
      {
        id: "places",
        container: body,
        layout: "list",
        wrap: true,
        onActivate: (el) => {
          const action = el.dataset.action;
          if (action === "add-saved") {
            openSearch("save");
            return;
          }
          if (action === "open-saved") {
            const idx = Number(el.dataset.index);
            const p = state.savedPlaces[idx];
            if (!p) return;
            openModal({
              title: p.label,
              message: `${p.name}\n${p.subtitle}`,
              actions: [
                {
                  id: "use-to",
                  label: "Set as Dest (To)",
                  primary: true,
                  onSelect: () => {
                    state.to = p;
                    persist();
                    closeModal();
                    navigate("home", false);
                    showToast(`To: ${p.label}`);
                  },
                },
                {
                  id: "use-from",
                  label: "Set as Start (From)",
                  onSelect: () => {
                    state.from = p;
                    persist();
                    closeModal();
                    navigate("home", false);
                    showToast(`From: ${p.label}`);
                  },
                },
                {
                  id: "show-map",
                  label: "Show on Map",
                  onSelect: () => {
                    activeRoute = null;
                    focusPin = p;
                    highlightedStep = null;
                    state.lastCenter = { lat: p.lat, lon: p.lon, zoom: 15 };
                    persist();
                    closeModal();
                    navigate("map");
                  },
                },
                {
                  id: "delete",
                  label: "Delete",
                  danger: true,
                  onSelect: () => {
                    state.savedPlaces = state.savedPlaces.filter((item) => item.id !== p.id || item.label !== p.label);
                    persist();
                    closeModal();
                    renderApp();
                    showToast(`Removed ${p.label}`);
                  },
                },
              ],
            });
          }
        },
      },
      preferredId,
    );
  }
}

function renderApp(preferredFocusId?: string | null): void {
  mapRenderer = null;
  const keys = getSoftKeys();

  appRoot.innerHTML = `
    <header class="app-header">
      <div class="header-title-wrap">
        <span class="header-title">${esc(getHeaderTitle())}</span>
      </div>
    </header>
    <main class="view-body"></main>
    <footer class="softkey-bar" aria-label="Soft keys">
      <span class="sk-label sk-left">${esc(keys.left)}</span>
      <span class="sk-label sk-center">${esc(keys.center)}</span>
      <span class="sk-label sk-right">${esc(keys.right)}</span>
    </footer>
  `;

  const body = appRoot.querySelector(".view-body") as HTMLElement;
  switch (currentView) {
    case "home":
      renderHomeView(body);
      break;
    case "search":
      renderSearchView(body);
      break;
    case "map":
      renderMapView(body);
      break;
    case "steps":
      renderStepsView(body);
      break;
    case "places":
      renderPlacesView(body);
      break;
    case "import":
      renderImportView(body);
      break;
  }

  if (toastText) {
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = toastText;
    appRoot.appendChild(el);
  }

  updateHeaderAndSoftKeys();
  renderOverlays();
  if (!menuOpen && !activeModal) {
    bindCurrentViewFocus(preferredFocusId);
  }
}

function renderSendPage(): void {
  const widgetBase = `${window.location.origin}${window.location.pathname}`;
  const currentRelay = getSyncApiBase();

  appRoot.innerHTML = `
    <div class="send-page">
      <div class="send-card">
        <div class="send-heading">Send Route to HMD 110 4G</div>
        <div class="send-desc">
          Paste any Google Maps directions or place link from your phone or PC to send it to your Cloud Phone Maps widget.
        </div>

        <label class="send-label" for="send-url">Google Maps Link</label>
        <input
          id="send-url"
          class="send-input"
          type="url"
          placeholder="https://www.google.com/maps/dir/... or maps.app.goo.gl/..."
        />

        <label class="send-label" for="send-relay">Sync Relay URL (Optional — for 4-digit codes & short links)</label>
        <input
          id="send-relay"
          class="send-input"
          type="url"
          value="${esc(currentRelay)}"
          placeholder="https://cloudphone-maps-sync.<you>.workers.dev"
        />

        <button id="send-submit" type="button" class="send-btn">Create Route Code / Link</button>
        <div id="send-output"></div>
        <a class="send-btn is-secondary" style="text-align:center;text-decoration:none;display:flex;align-items:center;justify-content:center;" href="${esc(widgetBase)}">
          Open Maps Widget
        </a>
      </div>
    </div>
  `;

  const urlInput = appRoot.querySelector("#send-url") as HTMLInputElement;
  const relayInput = appRoot.querySelector("#send-relay") as HTMLInputElement;
  const submitBtn = appRoot.querySelector("#send-submit") as HTMLButtonElement;
  const outEl = appRoot.querySelector("#send-output") as HTMLElement;

  submitBtn.addEventListener("click", async () => {
    const raw = urlInput.value.trim();
    const relay = relayInput.value.trim().replace(/\/+$/, "");
    if (!raw) {
      outEl.innerHTML = `<div class="status-banner is-warn">Paste a Google Maps link first.</div>`;
      return;
    }
    if (relay && /^https:\/\//i.test(relay)) {
      setSyncApiBase(relay);
    }

    submitBtn.disabled = true;
    outEl.innerHTML = `<div class="status-banner">Processing link...</div>`;

    try {
      if (relay) {
        if (!isAllowedGoogleMapsUrl(raw)) {
          outEl.innerHTML = `<div class="status-banner is-error">Please paste a Google Maps URL.</div>`;
          return;
        }
        const resp = await createShareCode(relay, raw);
        const directUrl = buildDirectWidgetShareUrl(widgetBase, resp.route);
        outEl.innerHTML = `
          <div class="send-code-box">
            <div class="send-label">Enter on HMD 110 4G → Import</div>
            <div class="send-code-digits">${esc(resp.code)}</div>
            <div class="send-desc" style="margin-top:4px;">Valid for 24 hours</div>
          </div>
          <div class="send-label" style="margin-top:10px;">Direct Link</div>
          <div class="send-url-out">${esc(directUrl)}</div>
          <button id="copy-direct" type="button" class="send-btn is-secondary" style="width:100%;margin-top:6px;">Copy Direct Link</button>
        `;
        outEl.querySelector("#copy-direct")?.addEventListener("click", async () => {
          await navigator.clipboard?.writeText(directUrl).catch(() => {});
          showToast("Copied link");
        });
        return;
      }

      if (isShortGoogleMapsUrl(raw)) {
        outEl.innerHTML = `
          <div class="status-banner is-warn">
            Shortened <b>maps.app.goo.gl</b> links cannot be expanded in the browser due to CORS.
            Open the link first and copy the full <b>google.com/maps/dir/...</b> URL — or enter your Cloudflare Worker Sync Relay URL above for 4-digit codes.
          </div>
        `;
        return;
      }

      const parsed = parseGoogleMapsInput(raw);
      if (!parsed || (!parsed.from && !parsed.to)) {
        outEl.innerHTML = `<div class="status-banner is-error">Could not find origin or destination in that URL.</div>`;
        return;
      }
      const directUrl = buildDirectWidgetShareUrl(widgetBase, parsed);
      const summary = [
        parsed.from ? `From: ${parsed.from.raw}` : null,
        parsed.to ? `To: ${parsed.to.raw}` : null,
        `Mode: ${parsed.mode}`,
      ]
        .filter(Boolean)
        .join(" · ");
      outEl.innerHTML = `
        <div class="status-banner">${esc(summary)}</div>
        <div class="send-label" style="margin-top:8px;">Direct Widget Link (no server needed)</div>
        <div class="send-url-out">${esc(directUrl)}</div>
        <button id="copy-direct" type="button" class="send-btn is-secondary" style="width:100%;margin-top:6px;">Copy Direct Link</button>
        <div class="send-desc" style="margin-top:6px;">Tip: Deploy <code>worker/</code> on Cloudflare Workers (free) and paste its URL above to get 4-digit codes & short-link support.</div>
      `;
      outEl.querySelector("#copy-direct")?.addEventListener("click", async () => {
        await navigator.clipboard?.writeText(directUrl).catch(() => {});
        showToast("Copied link");
      });
    } catch (err) {
      outEl.innerHTML = `<div class="status-banner is-error">${esc(err instanceof Error ? err.message : "Failed to process link.")}</div>`;
    } finally {
      submitBtn.disabled = false;
    }
  });
}

async function handleInitialQueryImport(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  const code = params.get("code");
  const gmaps = params.get("gmaps");
  const fromRaw = params.get("from");
  const toRaw = params.get("to");
  const modeRaw = params.get("mode");

  if (!code && !gmaps && !fromRaw && !toRaw) return;

  // Clean URL bar so refreshing doesn't re-trigger import forever.
  window.history.replaceState({ cpMaps: "root" }, "", window.location.pathname);

  if (code) {
    importCodeValue = code.replace(/\D/g, "").slice(0, 4);
    openImportView();
    await handleImportCode(importCodeValue);
    return;
  }

  if (gmaps) {
    openImportView();
    await handleImportUrl(gmaps);
    return;
  }

  const parsed: ParsedGmapsRoute = {
    from: parseEndpoint(fromRaw),
    to: parseEndpoint(toRaw),
    mode:
      modeRaw === "two_wheeler"
        ? "two_wheeler"
        : modeRaw === "foot" || modeRaw === "walking"
          ? "foot"
          : modeRaw === "bike" || modeRaw === "bicycling"
            ? "bike"
            : "driving",
    isShortLink: false,
    originalUrl: "",
  };
  if (parsed.from || parsed.to) {
    await applyParsedRoute(parsed);
  }
}

// Boot widget OR #send companion page
window.addEventListener("hashchange", () => {
  if (window.location.hash === "#send") {
    focus.detach();
    document.title = "Send Route · Maps";
    renderSendPage();
  }
});

const spBoot = new URLSearchParams(window.location.search);
if (window.location.hash === "#send" || spBoot.get("send") === "1") {
  document.title = "Send Route · Maps";
  renderSendPage();
} else {
  // Handle resize cleanly (e.g. DevTools viewport toggle 240x320 <-> 128x160).
  window.addEventListener("resize", () => {
    mapRenderer?.render();
    updateHeaderAndSoftKeys();
  });

  focus.attach();
  pushSentinelHistory();
  renderApp();
  void checkGoogleMapsEnabled().then((enabled) => {
    googleMapsReady = enabled;
    void handleInitialQueryImport();
  });
}
