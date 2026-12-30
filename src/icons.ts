export function maneuverIconSvg(type: string, modifier: string): string {
  const mod = modifier.toLowerCase();
  const base = 'width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';

  if (type === "arrive") {
    return `<svg ${base}><path d="M12 21s-6-5.2-6-10a6 6 0 1 1 12 0c0 4.8-6 10-6 10Z"/><circle cx="12" cy="11" r="2.2" fill="currentColor" stroke="none"/></svg>`;
  }
  if (type === "depart") {
    return `<svg ${base}><circle cx="12" cy="12" r="4.5" fill="currentColor" stroke="none"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/></svg>`;
  }
  if (type === "roundabout" || type === "rotary") {
    return `<svg ${base}><circle cx="12" cy="13" r="4.5"/><path d="M12 17.5V22M12 8.5V3l3 3M12 3 9 6"/></svg>`;
  }
  if (mod === "uturn") {
    return `<svg ${base}><path d="M16 20V9a4 4 0 0 0-8 0v8"/><path d="m4.5 14 3.5 3.5L11.5 14"/></svg>`;
  }
  if (mod === "left" || mod === "sharp left" || mod === "slight left") {
    if (mod === "slight left") {
      return `<svg ${base}><path d="M15 20v-7L8 6"/><path d="M8 12V6h6"/></svg>`;
    }
    return `<svg ${base}><path d="M16 20v-9H6"/><path d="m10 7-4 4 4 4"/></svg>`;
  }
  if (mod === "right" || mod === "sharp right" || mod === "slight right") {
    if (mod === "slight right") {
      return `<svg ${base}><path d="M9 20v-7l7-7"/><path d="M10 6h6v6"/></svg>`;
    }
    return `<svg ${base}><path d="M8 20v-9h10"/><path d="m14 7 4 4-4 4"/></svg>`;
  }
  return `<svg ${base}><path d="M12 20V5"/><path d="m7 10 5-5 5 5"/></svg>`;
}

export function uiIcon(kind: "from" | "to" | "map" | "swap" | "star" | "drive" | "walk" | "bike" | "search"): string {
  const base = 'width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
  switch (kind) {
    case "from":
      return `<svg ${base}><circle cx="12" cy="12" r="6" fill="#00E676" stroke="#07111F" stroke-width="2"/></svg>`;
    case "to":
      return `<svg ${base}><path d="M12 21s-6-5.2-6-10a6 6 0 1 1 12 0c0 4.8-6 10-6 10Z" fill="#FF5722" stroke="#07111F" stroke-width="1.8"/><circle cx="12" cy="11" r="2.2" fill="#FFFFFF" stroke="none"/></svg>`;
    case "map":
      return `<svg ${base}><path d="m3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3V6Z"/><path d="M9 3v15M15 6v15"/></svg>`;
    case "swap":
      return `<svg ${base}><path d="m7 3-4 4 4 4M3 7h14M17 21l4-4-4-4M21 17H7"/></svg>`;
    case "star":
      return `<svg ${base}><polygon points="12 2 15.1 8.3 22 9.3 17 14.1 18.2 21 12 17.7 5.8 21 7 14.1 2 9.3 8.9 8.3 12 2" fill="#FFD600" stroke="#07111F" stroke-width="1.4"/></svg>`;
    case "search":
      return `<svg ${base}><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>`;
    case "drive":
      return `<svg ${base}><path d="M5 13l1.5-5h11L19 13v5h-2v-2H7v2H5v-5Z"/><circle cx="8" cy="14" r="1" fill="currentColor"/><circle cx="16" cy="14" r="1" fill="currentColor"/></svg>`;
    case "walk":
      return `<svg ${base}><circle cx="13" cy="4.5" r="2"/><path d="m11 8 3 2 3 2M12 9l-2 6 4 6M10 15l-4 5"/></svg>`;
    case "bike":
      return `<svg ${base}><circle cx="6" cy="17" r="3.5"/><circle cx="18" cy="17" r="3.5"/><path d="M6 17 10 9h5l3 8M10 9l-2-3M14 9l-3 8"/></svg>`;
  }
}
