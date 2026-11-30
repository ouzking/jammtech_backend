// POST /functions/v1/app-unlock
// Déverrouillage de l'application par le « code secret » (= code de
// désarmement de `set_security_codes`).
//
// CODE DE DÉTRESSE (= code de contrainte) : la réponse est STRICTEMENT
// identique à un déverrouillage normal (statut, corps, temps : deux
// comparaisons bcrypt systématiques, alerte en tâche de fond). Un SOS silencieux
// part chez les proches ; rien n'apparaît sur le téléphone.
//
// Corps : { code: string, lat?: number, lng?: number, accuracy_m?: number }
//   L'app DOIT toujours envoyer sa position si elle l'a.
// Réponse 200 : { ok: true }   401 code incorrect · 429 trop d'essais
//             · 412 no_secret_code (aucun code défini : proposer de le créer)
import { handler, HttpError, json, readJson, runInBackground } from "../_shared/http.ts";
import { errors } from "../_shared/messages.ts";
import { startAndDispatchSos } from "../_shared/sos.ts";
import { requireUser, rpc } from "../_shared/supabase.ts";
import { accuracy, lat, lng, parse, z } from "../_shared/validation.ts";

const Body = z.object({
  code: z.string().max(16),
  lat: lat.optional(),
  lng: lng.optional(),
  accuracy_m: accuracy.optional(),
}).strict();

Deno.serve(handler(["POST"], async (req) => {
  const user = await requireUser(req);
  const body = parse(Body, await readJson(req));

  const check = await rpc<string>("svc_verify_disarm_code", { p_user_id: user.id, p_code: body.code });
  if (check === "locked") throw new HttpError(429, "locked", errors.locked);
  if (check === "invalid") throw new HttpError(401, "invalid_code", errors.invalidCode);
  if (check === "no_code") throw new HttpError(412, "no_secret_code", "Aucun code secret défini");

  if (check === "duress") {
    runInBackground(startAndDispatchSos({
      userId: user.id,
      clientKey: crypto.randomUUID(),
      trigger: "duress_code",
      silent: true,
      lat: body.lat,
      lng: body.lng,
      accuracy: body.accuracy_m,
    }));
  }
  return json(req, { ok: true });
}));
