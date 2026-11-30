// Appel vocal automatique pour les SOS (proches sans l'app, qui ne lisent pas
// forcément les SMS). DÉSACTIVÉ tant que VOICE_PROVIDER n'est pas défini :
// coût à valider avec le product owner.
//
// Secrets : VOICE_PROVIDER=twilio, TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN,
//           VOICE_FROM (numéro Twilio voix), VOICE_CALLBACK_URL
//           (https://<ref>.supabase.co/functions/v1/voice-callback),
//           VOICE_AUDIO_WO_URL (facultatif : message enregistré en wolof, MP3 public).
// Jamais d'appel pour un SOS silencieux (contrainte) : le proche ne doit pas
// rappeler la victime.
import { env, optionalEnv } from "./env.ts";

export function voiceEnabled(): boolean {
  return optionalEnv("VOICE_PROVIDER") === "twilio" && !!optionalEnv("VOICE_FROM") &&
    !!optionalEnv("VOICE_CALLBACK_URL") && !!optionalEnv("TWILIO_ACCOUNT_SID") && !!optionalEnv("TWILIO_AUTH_TOKEN");
}

export function xmlEscape(s: string): string {
  return s.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]!);
}

/** Message de l'appel : wolof enregistré (si fourni), puis français, touche 1 pour rappeler. */
export function sosCallTwiml(name: string, actionUrl: string, wolofAudioUrl?: string): string {
  const n = xmlEscape(name);
  const say = `Ici JammTech. ${n} a besoin d'aide. Vous allez recevoir sa position par SMS. ` +
    `Appuyez sur 1 pour l'appeler.`;
  return `<?xml version="1.0" encoding="UTF-8"?><Response>` +
    `<Gather numDigits="1" timeout="8" action="${xmlEscape(actionUrl)}" method="POST">` +
    (wolofAudioUrl ? `<Play>${xmlEscape(wolofAudioUrl)}</Play>` : "") +
    `<Say language="fr-FR">${say}</Say><Say language="fr-FR">${say}</Say>` +
    `</Gather><Say language="fr-FR">Merci. Consultez le SMS pour suivre sa position.</Say></Response>`;
}

/** Réponse à la touche pressée : mise en relation avec la victime, sinon fin d'appel. */
export function callbackTwiml(phone: string | null, callerId: string): string {
  if (!phone) {
    return `<?xml version="1.0" encoding="UTF-8"?><Response><Say language="fr-FR">Merci. ` +
      `Consultez le SMS pour suivre sa position.</Say><Hangup/></Response>`;
  }
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say language="fr-FR">Mise en relation.</Say>` +
    `<Dial callerId="${xmlEscape(callerId)}" timeout="30">${xmlEscape(phone)}</Dial></Response>`;
}

export interface VoiceResult {
  ok: boolean;
  provider: string;
  callId?: string;
  error?: string;
}

export async function placeSosCall(
  to: string,
  name: string,
  callbackToken: string,
  f: typeof fetch = fetch,
): Promise<VoiceResult> {
  const sid = env("TWILIO_ACCOUNT_SID");
  const action = `${env("VOICE_CALLBACK_URL")}?t=${encodeURIComponent(callbackToken)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2500);
  try {
    const res = await f(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls.json`, {
      method: "POST",
      headers: {
        Authorization: "Basic " + btoa(`${sid}:${env("TWILIO_AUTH_TOKEN")}`),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        To: to,
        From: env("VOICE_FROM"),
        Twiml: sosCallTwiml(name, action, optionalEnv("VOICE_AUDIO_WO_URL")),
        Timeout: "30",
      }),
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, provider: "twilio-voice", error: `${res.status} ${data?.message ?? ""}`.trim() };
    return { ok: true, provider: "twilio-voice", callId: data.sid };
  } catch (e) {
    return { ok: false, provider: "twilio-voice", error: ctrl.signal.aborted ? "timeout" : String(e) };
  } finally {
    clearTimeout(timer);
  }
}

/** Signature X-Twilio-Signature (HMAC-SHA1 de l'URL + paramètres triés). */
export async function twilioSignature(authToken: string, url: string, params: URLSearchParams): Promise<string> {
  const data = url + [...params.keys()].sort().map((k) => k + params.get(k)).join("");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(authToken),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  return btoa(String.fromCharCode(...sig));
}
