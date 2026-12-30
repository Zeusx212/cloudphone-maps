export type FocusLayout = "list" | "grid";

export interface FocusScopeConfig {
  id: string;
  container: HTMLElement;
  layout?: FocusLayout;
  columns?: number;
  wrap?: boolean;
  selector?: string;
  onFocusChange?: (el: HTMLElement | null, index: number) => void;
  onActivate?: (el: HTMLElement, index: number) => void;
  onLeftRight?: (dir: -1 | 1, el: HTMLElement, index: number) => boolean;
  onCustomKey?: (e: KeyboardEvent) => boolean;
}

export interface GlobalKeyHandlers {
  onMenuToggle: () => void;
  onBack: () => void;
}

/**
 * Centralized keypad/D-pad focus manager for Cloud Phone (HMD 110 4G).
 * Ensures exactly one element is focused, supports list wrap-around and
 * grid Z-navigation, restores prior focus across overlays/views, and
 * handles LSK (Escape) + RSK ("back" event).
 */
export class FocusManager {
  private scope: FocusScopeConfig | null = null;
  private memory = new Map<string, string>();
  private activeIndex = -1;
  private handlers: GlobalKeyHandlers;
  private boundKeyDown: (e: KeyboardEvent) => void;
  private boundBack: (e: Event) => void;

  constructor(handlers: GlobalKeyHandlers) {
    this.handlers = handlers;
    this.boundKeyDown = this.handleKeyDown.bind(this);
    this.boundBack = this.handleBackEvent.bind(this);
  }

  attach(): void {
    window.addEventListener("keydown", this.boundKeyDown, true);
    window.addEventListener("back", this.boundBack);
  }

  detach(): void {
    window.removeEventListener("keydown", this.boundKeyDown, true);
    window.removeEventListener("back", this.boundBack);
  }

  setScope(config: FocusScopeConfig, preferredId?: string | null): void {
    // Save current element id before switching scope
    this.saveCurrentFocus();
    this.clearVisualFocus();

    this.scope = config;
    const items = this.getItems();
    if (items.length === 0) {
      this.activeIndex = -1;
      config.onFocusChange?.(null, -1);
      return;
    }

    const wantedId = preferredId ?? this.memory.get(config.id) ?? null;
    let idx = wantedId ? items.findIndex((el) => this.getItemId(el) === wantedId) : 0;
    if (idx < 0) idx = 0;

    this.focusIndex(idx, false);
  }

  refresh(preferredId?: string | null): void {
    if (!this.scope) return;
    const items = this.getItems();
    if (items.length === 0) {
      this.activeIndex = -1;
      this.scope.onFocusChange?.(null, -1);
      return;
    }
    const wantedId = preferredId ?? this.memory.get(this.scope.id) ?? null;
    let idx = wantedId ? items.findIndex((el) => this.getItemId(el) === wantedId) : this.activeIndex;
    if (idx < 0 || idx >= items.length) idx = Math.max(0, Math.min(idx, items.length - 1));
    this.focusIndex(idx, false);
  }

  saveCurrentFocus(): void {
    if (!this.scope) return;
    const items = this.getItems();
    const current = items[this.activeIndex];
    if (current) {
      const id = this.getItemId(current);
      if (id) this.memory.set(this.scope.id, id);
    }
  }

  rememberId(scopeId: string, itemId: string): void {
    this.memory.set(scopeId, itemId);
  }

  getActiveElement(): HTMLElement | null {
    const items = this.getItems();
    return items[this.activeIndex] ?? null;
  }

  getActiveId(): string | null {
    const el = this.getActiveElement();
    return el ? this.getItemId(el) : null;
  }

  private getItems(): HTMLElement[] {
    if (!this.scope) return [];
    const selector = this.scope.selector ?? "[data-focusable]";
    return Array.from(this.scope.container.querySelectorAll<HTMLElement>(selector)).filter(
      (el) => !el.hasAttribute("disabled") && el.getAttribute("aria-disabled") !== "true",
    );
  }

  private getItemId(el: HTMLElement): string {
    return el.dataset.focusId || "";
  }

  private clearVisualFocus(): void {
    document.querySelectorAll(".is-focused").forEach((el) => el.classList.remove("is-focused"));
  }

  focusIndex(index: number, scroll = true): void {
    if (!this.scope) return;
    const items = this.getItems();
    if (items.length === 0) return;

    const clamped = Math.max(0, Math.min(index, items.length - 1));
    this.clearVisualFocus();
    this.activeIndex = clamped;

    const el = items[clamped];
    el.classList.add("is-focused");

    const id = this.getItemId(el);
    if (id) this.memory.set(this.scope.id, id);

    // Focus DOM element so inputs accept T9 typing and Enter works naturally.
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      el.focus({ preventScroll: true });
    } else if (document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement) {
      document.activeElement.blur();
    }

    if (scroll) {
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
    }

    this.scope.onFocusChange?.(el, clamped);
  }

  private handleBackEvent(event: Event): void {
    event.preventDefault();
    this.handlers.onBack();
  }

  private isTypingInTextInput(target: EventTarget | null): target is HTMLInputElement | HTMLTextAreaElement {
    return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
  }

  private handleKeyDown(e: KeyboardEvent): void {
    // Never touch OS EndCall key if ever surfaced.
    if (e.key === "EndCall" || e.key === "Call") return;

    // Left Soft Key (LSK): Escape toggles Options/Menu or closes modal.
    if (e.key === "Escape" || e.key === "SoftLeft") {
      e.preventDefault();
      this.handlers.onMenuToggle();
      return;
    }

    // Some emulators/devices dispatch SoftRight/BrowserBack as keydown fallback
    // in addition to the Cloud Phone "back" event.
    if (e.key === "SoftRight" || e.key === "BrowserBack") {
      e.preventDefault();
      this.handlers.onBack();
      return;
    }

    if (!this.scope) return;

    // Let active scope intercept keys first (e.g., Map panning & numeric shortcuts).
    if (this.scope.onCustomKey?.(e)) {
      return;
    }

    const activeEl = this.getActiveElement();
    const typing = this.isTypingInTextInput(document.activeElement) && document.activeElement === activeEl;
    const items = this.getItems();
    if (items.length === 0) return;

    if (e.key === "Enter") {
      // Allow Enter on focused element to activate cleanly.
      e.preventDefault();
      if (activeEl) {
        if (this.scope.onActivate) {
          this.scope.onActivate(activeEl, this.activeIndex);
        } else {
          activeEl.click();
        }
      }
      return;
    }

    const layout = this.scope.layout ?? "list";
    const cols = Math.max(1, this.scope.columns ?? (layout === "grid" ? 2 : 1));
    const wrap = this.scope.wrap ?? true;

    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "ArrowLeft" || e.key === "ArrowRight") {
      // Inside text input, allow Left/Right cursor editing unless input is empty.
      if (typing && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        return;
      }

      if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && layout === "list") {
        if (activeEl && this.scope.onLeftRight) {
          const handled = this.scope.onLeftRight(e.key === "ArrowRight" ? 1 : -1, activeEl, this.activeIndex);
          if (handled) {
            e.preventDefault();
            return;
          }
        }
        return;
      }

      e.preventDefault();
      let next = this.activeIndex;

      if (layout === "list") {
        if (e.key === "ArrowDown") {
          next = next + 1;
          if (next >= items.length) next = wrap ? 0 : items.length - 1;
        } else if (e.key === "ArrowUp") {
          next = next - 1;
          if (next < 0) next = wrap ? items.length - 1 : 0;
        }
      } else {
        // Grid with Z-navigation: ArrowRight at row end -> next row first item;
        // ArrowLeft at row start -> previous row last item.
        if (e.key === "ArrowRight") {
          next = next + 1;
          if (next >= items.length) next = wrap ? 0 : items.length - 1;
        } else if (e.key === "ArrowLeft") {
          next = next - 1;
          if (next < 0) next = wrap ? items.length - 1 : 0;
        } else if (e.key === "ArrowDown") {
          if (next + cols < items.length) {
            next = next + cols;
          } else if (Math.floor(next / cols) < Math.floor((items.length - 1) / cols)) {
            next = items.length - 1;
          } else if (wrap) {
            next = next % cols;
          }
        } else if (e.key === "ArrowUp") {
          if (next - cols >= 0) {
            next = next - cols;
          } else if (wrap) {
            const col = next % cols;
            const lastRowStart = Math.floor((items.length - 1) / cols) * cols;
            next = Math.min(lastRowStart + col, items.length - 1);
          }
        }
      }

      this.focusIndex(next, true);
    }
  }
}
