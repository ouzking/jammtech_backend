// POST /functions/v1/geocode
// Recherche d'adresses et géocodage inverse pour l'app (OpenStreetMap), à la
// place des appels directs à Nominatim depuis les téléphones (interdits en
// usage intensif par la politique de Nominatim).
//
// Corps : { q: string, country?: "sn", limit?: 1..10 }        → recherche (mise en cache 30 j)
//      ou { lat: number, lng: number }                        → adresse d'une position (jamais en cache)
// Réponse 200 : { places: [{ label, lat, lng, type }], cached: boolean }
// 429 : 30 recherches par minute et par utilisateur · 503 : service saturé, réessayer.
import { handler, HttpError, json, readJson } from "../_shared/http.ts";
import { cacheKey, fetchPlaces, type GeocodeQuery, provider } from "../_shared/geocode.ts";
import { requireUser, rpc } from "../_shared/supabase.ts";
import { lat, lng, parse, z } from "../_shared/validation.ts";

const Body = z.union([
  z.object({
    q: z.string().trim().min(2).max(200),
    country: z.string().regex(/^[a-z]{2}(,[a-z]{2})*$/).default("sn"),
    limit: z.number().int().min(1).max(10).default(5),
  }).strict(),
  z.object({ lat, lng }).strict(),
]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

Deno.serve(handler(["POST"], async (req) => {
  const user = await requireUser(req);
  const body = parse(Body, await readJson(req));
  const query: GeocodeQuery = "q" in body
    ? { kind: "search", q: body.q, country: body.country, limit: body.limit }
    : { kind: "reverse", lat: body.lat, lng: body.lng };

  if (!await rpc<boolean>("svc_rate_limit", { p_key: `geocode:${user.id}`, p_limit: 30, p_window_seconds: 60 })) {
    throw new HttpError(429, "rate_limited", "Trop de recherches. Patientez une minute.");
  }

  const key = query.kind === "search" ? cacheKey(query) : null;
  if (key) {
    const hit = await rpc<{ places: unknown } | null>("svc_geocode_cache_get", { p_key: key });
    if (hit) return json(req, { ...hit, cached: true });
  }

  // Nominatim : 1 requête par seconde pour toute l'application.
  if (provider() === "nominatim") {
    let allowed = false;
    for (let i = 0; i < 3 && !allowed; i++) {
      allowed = await rpc<boolean>("svc_rate_limit", { p_key: "nominatim", p_limit: 1, p_window_seconds: 1 });
      if (!allowed) await sleep(1000);
    }
    if (!allowed) throw new HttpError(503, "busy", "Recherche momentanément saturée. Réessayez.");
  }

  let places;
  try {
    places = await fetchPlaces(query);
  } catch (e) {
    console.error("geocode_failed", e instanceof Error ? e.message : String(e));
    throw new HttpError(503, "geocoder_unavailable", "Recherche d'adresse indisponible. Réessayez.");
  }
  if (key) await rpc("svc_geocode_cache_put", { p_key: key, p_response: { places } });
  return json(req, { places, cached: false });
}));
