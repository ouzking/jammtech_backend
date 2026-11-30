import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { cacheKey, parseMaptiler, parseNominatim } from "../_shared/geocode.ts";
import type { PushMessage, PushResult, PushTarget } from "../_shared/push.ts";
import type { SmsResult } from "../_shared/sms.ts";
import { type DispatchDeps, dispatchSosAlert, type SosStartResult } from "../_shared/sos.ts";
import { verifyAnyTrackToken } from "../_shared/track-token.ts";
import { callbackTwiml, sosCallTwiml, twilioSignature, xmlEscape } from "../_shared/voice.ts";

Deno.test("géocodage : normalisation de la clé de cache et lecture des réponses", () => {
  assertEquals(
    cacheKey({ kind: "search", q: "  Rond-Point  JET d'eau ", country: "sn", limit: 5 }, "nominatim"),
    "nominatim|search|sn|5|rond-point jet d'eau",
  );
  assertEquals(parseNominatim([{ display_name: "Mermoz, Dakar", lat: "14.71", lon: "-17.46", type: "suburb" }]), [
    { label: "Mermoz, Dakar", lat: 14.71, lng: -17.46, type: "suburb" },
  ]);
  assertEquals(
    parseNominatim({ display_name: "Rue 10", lat: "14.7", lon: "-17.4", category: "highway" })[0].lng,
    -17.4,
  );
  assertEquals(parseNominatim({ error: "Unable to geocode" }), []);
  assertEquals(
    parseMaptiler({ features: [{ place_name: "Plateau", center: [-17.44, 14.67], place_type: ["place"] }] }),
    [
      { label: "Plateau", lat: 14.67, lng: -17.44, type: "place" },
    ],
  );
});

Deno.test("appel vocal : TwiML échappé, wolof puis français, touche 1", () => {
  const xml = sosCallTwiml("Awa <script>", "https://x/voice-callback?t=a&b", "https://cdn/wo.mp3");
  assertStringIncludes(xml, "Awa &lt;script&gt; a besoin d'aide");
  assertStringIncludes(xml, 'action="https://x/voice-callback?t=a&amp;b"');
  assert(xml.indexOf("<Play>") < xml.indexOf("<Say"), "wolof d'abord");
  assertEquals(xmlEscape(`"'&`), "&quot;&apos;&amp;");
  assertStringIncludes(callbackTwiml("+221771234567", "+33100000000"), '<Dial callerId="+33100000000"');
  assertStringIncludes(callbackTwiml(null, "+33100000000"), "<Hangup/>");
});

Deno.test("appel vocal : signature Twilio (exemple de la documentation Twilio)", async () => {
  const params = new URLSearchParams({
    CallSid: "CA1234567890ABCDE",
    Caller: "+12349013030",
    Digits: "1234",
    From: "+12349013030",
    To: "+18005551212",
  });
  const sig = await twilioSignature("12345", "https://mycompany.com/myapp.php?foo=1&bar=2", params);
  assertEquals(sig, "0/KCTR6DLpKmkAf8muzZqo1nDgQ=");
});

function result(silent: boolean): SosStartResult {
  const withApp = { token: "t", platform: "android" as const };
  return {
    created: true,
    location_shared: true,
    event: { id: crypto.randomUUID(), status: "active", trigger: "button", silent, started_at: "", client_key: "" },
    owner: { id: crypto.randomUUID(), full_name: "Awa", phone: "+221770000001" },
    owner_push_tokens: [],
    recipients: [
      {
        contact_id: crypto.randomUUID(),
        name: "App",
        phone: "+221770000002",
        contact_user_id: crypto.randomUUID(),
        push_tokens: [withApp],
        notifications: [{ id: crypto.randomUUID(), channel: "push", status: "queued" }],
      },
      {
        contact_id: crypto.randomUUID(),
        name: "Sans app",
        phone: "+221760000003",
        contact_user_id: null,
        push_tokens: [],
        notifications: [{ id: crypto.randomUUID(), channel: "sms", status: "queued" }],
      },
    ],
  };
}

function deps(calls: { to: string; token: string }[]): DispatchDeps {
  return {
    trackSecret: "s3cret",
    trackBaseUrl: "https://suivi.jammtech.sn/",
    sendPush: (t: PushTarget, _m: PushMessage): Promise<PushResult> => Promise.resolve({ ok: true, token: t.token }),
    sendSms: (): Promise<SmsResult> => Promise.resolve({ ok: true, provider: "test" }),
    placeCall: (to: string, _name: string, token: string) => {
      calls.push({ to, token });
      return Promise.resolve({ ok: true, provider: "twilio-voice", callId: "CA1" });
    },
  };
}

Deno.test("SOS : appel vocal uniquement vers les proches sans l'app, avec un jeton valide", async () => {
  const calls: { to: string; token: string }[] = [];
  const r = result(false);
  const { voiceCalls } = await dispatchSosAlert(r, deps(calls));
  assertEquals(calls.map((c) => c.to), ["+221760000003"]);
  assertEquals(voiceCalls.length, 1);
  assertEquals(voiceCalls[0].status, "sent");
  const claims = await verifyAnyTrackToken("s3cret", calls[0].token);
  assertEquals(claims?.kind, "sos");
  assertEquals(claims?.contactId, r.recipients[1].contact_id);
});

Deno.test("SOS silencieux : jamais d'appel vocal (le proche ne doit pas rappeler)", async () => {
  const calls: { to: string; token: string }[] = [];
  const { voiceCalls } = await dispatchSosAlert(result(true), deps(calls));
  assertEquals(calls.length, 0);
  assertEquals(voiceCalls.length, 0);
});
