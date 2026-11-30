// Géocodage OpenStreetMap derrière un proxy (Nominatim par défaut, MapTiler si
// MAPTILER_API_KEY est défini). Politique Nominatim respectée : 1 requête/s au
// total, User-Agent identifiant l'application, cache des recherches.
import { optionalEnv } from "./env.ts";

export interface Place {
  label: string;
  lat: number;
  lng: number;
  type: string | null;
}

export type GeocodeQuery =
  | { kind: "search"; q: string; country: string; limit: number }
  | { kind: "reverse"; lat: number; lng: number };

export function provider(): "maptiler" | "nominatim" {
  return optionalEnv("MAPTILER_API_KEY") ? "maptiler" : "nominatim";
}

/** Clé de cache d'une recherche (les recherches inverses ne sont jamais mises en cache). */
export function cacheKey(q: Extract<GeocodeQuery, { kind: "search" }>, prov = provider()): string {
  const norm = q.q.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  return `${prov}|search|${q.country}|${q.limit}|${norm}`;
}

// deno-lint-ignore no-explicit-any
export function parseNominatim(data: any): Place[] {
  const rows = Array.isArray(data) ? data : data ? [data] : [];
  return rows
    .filter((r) => r && r.lat !== undefined && r.lon !== undefined)
    .map((r) => ({
      label: String(r.display_name ?? r.name ?? ""),
      lat: Number(r.lat),
      lng: Number(r.lon),
      type: r.type ?? r.category ?? null,
    }));
}

interface MaptilerFeature {
  place_name?: string;
  text?: string;
  center?: [number, number];
  place_type?: string[];
}

export function parseMaptiler(data: { features?: MaptilerFeature[] } | null): Place[] {
  return (data?.features ?? []).map((f) => ({
    label: String(f.place_name ?? f.text ?? ""),
    lat: Number(f.center?.[1]),
    lng: Number(f.center?.[0]),
    type: f.place_type?.[0] ?? null,
  }));
}

export async function fetchPlaces(q: GeocodeQuery, f: typeof fetch = fetch): Promise<Place[]> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    if (provider() === "maptiler") {
      const key = optionalEnv("MAPTILER_API_KEY")!;
      const path = q.kind === "search" ? encodeURIComponent(q.q) : `${q.lng},${q.lat}`;
      const params = new URLSearchParams({ key, language: "fr" });
      if (q.kind === "search") {
        params.set("country", q.country);
        params.set("limit", String(q.limit));
      }
      const res = await f(`https://api.maptiler.com/geocoding/${path}.json?${params}`, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`maptiler ${res.status}`);
      return parseMaptiler(await res.json());
    }
    const base = optionalEnv("NOMINATIM_URL") ?? "https://nominatim.openstreetmap.org";
    const params = new URLSearchParams({ format: "jsonv2", "accept-language": "fr" });
    let url: string;
    if (q.kind === "search") {
      params.set("q", q.q);
      params.set("countrycodes", q.country);
      params.set("limit", String(q.limit));
      url = `${base}/search?${params}`;
    } else {
      params.set("lat", String(q.lat));
      params.set("lon", String(q.lng));
      params.set("zoom", "18");
      url = `${base}/reverse?${params}`;
    }
    const contact = optionalEnv("GEOCODER_CONTACT_EMAIL") ?? "contact@jammtech.sn";
    const res = await f(url, {
      headers: { "User-Agent": `JammTech/1.0 (${contact})`, Accept: "application/json" },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`nominatim ${res.status}`);
    return parseNominatim(await res.json());
  } finally {
    clearTimeout(timer);
  }
}
