-- =============================================================================
-- V1 « JammTech — Transport sécurisé »
--   * connexion par SMS sans mot de passe : réinitialisation du code secret
--     après une vérification OTP récente ;
--   * limiteur de débit générique (géocodage, déverrouillage) ;
--   * cache du géocodage (proxy OpenStreetMap / Nominatim) ;
--   * canal « voice » (appel vocal SOS, désactivé tant qu'aucun fournisseur
--     n'est configuré) ;
--   * préchauffage des fonctions critiques (pg_cron).
-- La maison sécurisée (V2) reste intacte : rien n'est supprimé.
-- =============================================================================

alter type public.notification_channel add value if not exists 'voice';

-- -----------------------------------------------------------------------------
-- Code secret oublié : sans mot de passe, la preuve d'identité est un OTP SMS
-- vérifié il y a moins de 10 minutes (claim `amr` du JWT). Le nouveau code
-- remplace l'ancien sans le connaître ; le code de détresse est effacé (à
-- redéfinir), pour qu'un voleur ayant la SIM ne puisse pas le découvrir.
-- -----------------------------------------------------------------------------
create or replace function private.recent_otp_login(p_max_age interval default interval '10 minutes')
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from jsonb_array_elements(coalesce(auth.jwt() -> 'amr', '[]'::jsonb)) a
    where a ->> 'method' in ('otp', 'sms')
      and to_timestamp((a ->> 'timestamp')::double precision) > now() - p_max_age
  );
$$;

create or replace function public.reset_secret_code_after_otp(p_new_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
begin
  if uid is null then
    raise exception 'Authentification requise' using errcode = '42501';
  end if;
  if not private.recent_otp_login() then
    raise exception 'Confirmez d''abord votre numéro par SMS' using errcode = '42501';
  end if;
  if p_new_code is null or p_new_code !~ '^[0-9]{4,8}$' then
    raise exception 'Le code doit contenir de 4 à 8 chiffres' using errcode = '22023';
  end if;
  insert into public.security_codes (user_id) values (uid) on conflict do nothing;
  update public.security_codes
     set disarm_code_hash = extensions.crypt(p_new_code, extensions.gen_salt('bf', 10)),
         duress_code_hash = null,
         failed_attempts = 0,
         locked_until = null
   where user_id = uid;
  perform private.audit('security_codes.reset_after_otp', uid, 'security_codes', uid::text, '{}'::jsonb);
  return public.get_security_codes_status();
end;
$$;

-- -----------------------------------------------------------------------------
-- Limiteur de débit (fenêtre fixe). Renvoie vrai si l'appel est autorisé.
-- -----------------------------------------------------------------------------
create table private.rate_limits (
  key text not null,
  window_start timestamptz not null,
  hits int not null default 0,
  primary key (key, window_start)
);
grant all on private.rate_limits to service_role;

create or replace function public.svc_rate_limit(p_key text, p_limit int, p_window_seconds int)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  w timestamptz := to_timestamp(floor(extract(epoch from clock_timestamp()) / p_window_seconds) * p_window_seconds);
  n int;
begin
  insert into private.rate_limits (key, window_start, hits) values (p_key, w, 1)
  on conflict (key, window_start) do update set hits = private.rate_limits.hits + 1
  returning hits into n;
  return n <= p_limit;
end;
$$;

-- -----------------------------------------------------------------------------
-- Cache du géocodage (adresses publiques, aucune donnée personnelle : la
-- requête est normalisée, sans lien avec l'utilisateur). 30 jours.
-- -----------------------------------------------------------------------------
create table private.geocode_cache (
  key text primary key,
  response jsonb not null,
  created_at timestamptz not null default now()
);
create index geocode_cache_created_idx on private.geocode_cache (created_at);
grant all on private.geocode_cache to service_role;

create or replace function public.svc_geocode_cache_get(p_key text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select response from private.geocode_cache where key = p_key and created_at > now() - interval '30 days';
$$;

create or replace function public.svc_geocode_cache_put(p_key text, p_response jsonb)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into private.geocode_cache (key, response) values (p_key, p_response)
  on conflict (key) do update set response = excluded.response, created_at = now();
$$;

create or replace function private.purge_v1_caches()
returns void
language sql
security definer
set search_path = ''
as $$
  delete from private.geocode_cache where created_at < now() - interval '30 days';
  delete from private.rate_limits where window_start < now() - interval '1 day';
$$;
select cron.schedule('jammtech-v1-caches', '37 * * * *', $$select private.purge_v1_caches()$$);

-- -----------------------------------------------------------------------------
-- Appel vocal SOS : numéro de la personne à rappeler (touche 1), via le jeton
-- du lien de suivi. Jamais pour un SOS silencieux.
-- -----------------------------------------------------------------------------
create or replace function public.svc_sos_voice_context(p_event_id uuid, p_contact_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('status', e.status, 'silent', e.silent, 'name', p.full_name, 'phone', p.phone)
  from public.sos_events e
  join public.profiles p on p.id = e.user_id
  where e.id = p_event_id
    and exists (select 1 from public.trusted_contacts tc where tc.id = p_contact_id and tc.owner_id = e.user_id);
$$;

-- -----------------------------------------------------------------------------
-- Préchauffage : évite le démarrage à froid des fonctions dont la latence
-- compte (hook OTP limité à 5 s par Supabase Auth, SOS < 3 s, check-in).
-- Un GET suffit : chaque fonction répond 405 sans travail.
-- -----------------------------------------------------------------------------
create or replace function private.warm_edge_functions()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  base_url text := private.get_secret('project_url');
  fn text;
begin
  if base_url is null then
    return;
  end if;
  foreach fn in array array['auth-send-sms', 'sos-trigger', 'trip-checkin', 'app-unlock'] loop
    perform net.http_get(url := rtrim(base_url, '/') || '/functions/v1/' || fn, timeout_milliseconds := 5000);
  end loop;
end;
$$;
select cron.schedule('jammtech-warm-functions', '*/4 * * * *', $$select private.warm_edge_functions()$$);

-- -----------------------------------------------------------------------------
-- Droits
-- -----------------------------------------------------------------------------
revoke execute on function private.recent_otp_login(interval), private.purge_v1_caches(),
  private.warm_edge_functions() from public, anon, authenticated;
revoke execute on function public.reset_secret_code_after_otp(text) from public, anon;
grant execute on function public.reset_secret_code_after_otp(text) to authenticated;
revoke execute on function public.svc_rate_limit(text, int, int), public.svc_geocode_cache_get(text),
  public.svc_geocode_cache_put(text, jsonb), public.svc_sos_voice_context(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.svc_rate_limit(text, int, int), public.svc_geocode_cache_get(text),
  public.svc_geocode_cache_put(text, jsonb), public.svc_sos_voice_context(uuid, uuid) to service_role;
grant execute on all functions in schema private to service_role;
