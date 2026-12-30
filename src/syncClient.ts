import type { ParsedGmapsRoute } from "./gmapsParser";

export interface SyncShareResponse {
  code: string;
  expiresInSeconds: number;
  route: ParsedGmapsRoute;
}

export interface SyncLookupResponse {
  code: string;
  route: ParsedGmapsRoute;
}

export async function createShareCode(
  apiBase: string,
  url: string,
  signal?: AbortSignal,
): Promise<SyncShareResponse> {
  const res = await fetch(`${apiBase}/share`, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ url }),
  });
  const body = (await res.json().catch(() => ({}))) as Partial<SyncShareResponse> & { error?: string };
  if (!res.ok || !body.code || !body.route) {
    throw new Error(body.error || `Sync failed (${res.status})`);
  }
  return body as SyncShareResponse;
}

export async function fetchShareCode(
  apiBase: string,
  code: string,
  signal?: AbortSignal,
): Promise<SyncLookupResponse> {
  const clean = code.replace(/\D/g, "").slice(0, 4);
  if (clean.length !== 4) {
    throw new Error("Enter a 4-digit code.");
  }
  const res = await fetch(`${apiBase}/code/${clean}`, {
    method: "GET",
    signal,
    headers: { Accept: "application/json" },
  });
  const body = (await res.json().catch(() => ({}))) as Partial<SyncLookupResponse> & { error?: string };
  if (!res.ok || !body.route) {
    throw new Error(body.error || (res.status === 404 ? "Code expired or not found." : `Lookup failed (${res.status})`));
  }
  return body as SyncLookupResponse;
}
