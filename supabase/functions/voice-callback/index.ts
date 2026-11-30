// POST /functions/v1/voice-callback?t=<jeton>   (appelé par Twilio Voice)
// Touche pressée pendant l'appel SOS : « 1 » met le proche en relation avec la
// personne en danger, tant que le SOS est actif (jamais pour un SOS silencieux).
// Signature X-Twilio-Signature vérifiée ; jeton = lien de suivi du proche.
import { env, timingSafeEqual } from "../_shared/env.ts";
import { rpc } from "../_shared/supabase.ts";
import { verifyAnyTrackToken } from "../_shared/track-token.ts";
import { callbackTwiml, twilioSignature } from "../_shared/voice.ts";

const xml = (body: string, status = 200) =>
  new Response(body, { status, headers: { "Content-Type": "text/xml; charset=utf-8", "Cache-Control": "no-store" } });

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response(null, { status: 405 });
  const token = new URL(req.url).searchParams.get("t") ?? "";
  const params = new URLSearchParams(await req.text());

  const publicUrl = `${env("VOICE_CALLBACK_URL")}?t=${encodeURIComponent(token)}`;
  const expected = await twilioSignature(env("TWILIO_AUTH_TOKEN"), publicUrl, params);
  if (!timingSafeEqual(req.headers.get("x-twilio-signature") ?? "", expected)) return xml("<Response/>", 401);

  const claims = await verifyAnyTrackToken(env("TRACK_TOKEN_SECRET"), token);
  let phone: string | null = null;
  if (claims?.kind === "sos" && params.get("Digits") === "1") {
    const ctx = await rpc<{ status: string; silent: boolean; phone: string | null } | null>(
      "svc_sos_voice_context",
      { p_event_id: claims.id, p_contact_id: claims.contactId },
    ).catch(() => null);
    if (ctx && ctx.status === "active" && !ctx.silent) phone = ctx.phone;
  }
  return xml(callbackTwiml(phone, env("VOICE_FROM")));
});
