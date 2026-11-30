// Tests de bout en bout V1 (CI) : déverrouillage par code secret / code de détresse.
import { assertEquals } from "@std/assert";
import { createClient } from "npm:@supabase/supabase-js@2";

const url = Deno.env.get("SUPABASE_URL");
const anon = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

async function signIn(phone: string) {
  const sb = createClient(url!, anon, { auth: { persistSession: false } });
  const { data, error } = await sb.auth.signInWithPassword({ phone, password: "JammTech2026!" });
  if (error) throw error;
  return { sb, token: data.session!.access_token, userId: data.user!.id };
}

async function unlock(token: string, code: string) {
  const res = await fetch(`${url}/functions/v1/app-unlock`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, apikey: anon, "Content-Type": "application/json" },
    body: JSON.stringify({ code, lat: 14.69, lng: -17.44 }),
  });
  return { status: res.status, body: await res.json() };
}

Deno.test({
  name: "e2e app-unlock : code de détresse = réponse identique au code secret, SOS silencieux invisible",
  ignore: !url,
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const moussa = await signIn("+221771234567");
    const ok = await unlock(moussa.token, "1234");
    const duress = await unlock(moussa.token, "9999");
    assertEquals(ok.status, 200);
    assertEquals(duress.status, ok.status, "même statut");
    assertEquals(duress.body, ok.body, "même corps");
    assertEquals((await unlock(moussa.token, "0000")).status, 401);

    await new Promise((r) => setTimeout(r, 2000));
    const { data: visible } = await moussa.sb.from("sos_events").select("id").eq("status", "active");
    assertEquals(visible, [], "rien de visible pour Moussa");
    const admin = createClient(url!, service, { auth: { persistSession: false } });
    const { data: silent } = await admin.from("sos_events").select("silent")
      .eq("user_id", moussa.userId).eq("status", "active");
    assertEquals(silent?.[0]?.silent, true, "SOS silencieux envoyé aux proches");

    // Clôture avec le vrai code pour laisser l'état propre.
    await fetch(`${url}/functions/v1/sos-resolve`, {
      method: "POST",
      headers: { Authorization: `Bearer ${moussa.token}`, apikey: anon, "Content-Type": "application/json" },
      body: JSON.stringify({ code: "1234" }),
    });
  },
});
