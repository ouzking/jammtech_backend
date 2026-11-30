-- V1 Transport : code secret réinitialisé après OTP, limiteur, cache de
-- géocodage, contexte d'appel vocal.
begin;
create extension if not exists pgtap with schema extensions;
set search_path = public, extensions;

-- ---------------------------------------------------------------- helpers ---
create function pg_temp.new_user(p_phone text, p_name text default 'Test', p_confirmed boolean default true)
returns uuid language plpgsql as $$
declare uid uuid := gen_random_uuid();
begin
  insert into auth.users (id, aud, role, phone, phone_confirmed_at, raw_user_meta_data, created_at, updated_at)
  values (uid, 'authenticated', 'authenticated', ltrim(p_phone, '+'), case when p_confirmed then now() end,
          jsonb_build_object('full_name', p_name), now(), now());
  return uid;
end $$;
-- p_otp_age : âge de la vérification OTP de la session (null = connexion sans OTP).
create function pg_temp.as_user(p_id uuid, p_otp_age interval default null) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', jsonb_build_object(
    'sub', p_id, 'role', 'authenticated',
    'amr', case when p_otp_age is null then jsonb_build_array(jsonb_build_object('method', 'password',
                  'timestamp', extract(epoch from now())::bigint))
           else jsonb_build_array(jsonb_build_object('method', 'otp',
                  'timestamp', extract(epoch from now() - p_otp_age)::bigint)) end)::text, true);
  perform set_config('request.jwt.claim.sub', p_id::text, true);
  perform set_config('role', 'authenticated', true);
end $$;
grant execute on all functions in schema pg_temp to authenticated;
-- ----------------------------------------------------------------------------

select plan(12);

create temp table ids as select pg_temp.new_user('+221778880001', 'Fatou') as u, pg_temp.new_user('+221778880002', 'Proche') as c;
grant select on ids to public;
insert into security_codes (user_id, disarm_code_hash, duress_code_hash)
values ((select u from ids), crypt('1234', gen_salt('bf', 4)), crypt('9999', gen_salt('bf', 4)));

-- Code secret oublié
select pg_temp.as_user((select u from ids));
select throws_ok($$ select reset_secret_code_after_otp('4321') $$, '42501', null,
                 'réinitialisation refusée sans vérification SMS');
reset role;
select pg_temp.as_user((select u from ids), interval '20 minutes');
select throws_ok($$ select reset_secret_code_after_otp('4321') $$, '42501', null,
                 'réinitialisation refusée si le SMS date de plus de 10 min');
reset role;
select pg_temp.as_user((select u from ids), interval '1 minute');
select throws_ok($$ select reset_secret_code_after_otp('12') $$, '22023', null, 'code trop court refusé');
select is(reset_secret_code_after_otp('4321'), '{"has_disarm_code": true, "has_duress_code": false}'::jsonb,
          'nouveau code secret ; code de détresse effacé (à redéfinir)');
reset role;
set local role service_role;
select is(svc_verify_disarm_code((select u from ids), '4321'), 'ok', 'le nouveau code secret fonctionne');
select is(svc_verify_disarm_code((select u from ids), '9999'), 'invalid', 'l''ancien code de détresse ne fonctionne plus');

-- Limiteur de débit
select is(svc_rate_limit('test:k', 2, 60), true, 'limiteur : 1er appel autorisé');
select is(svc_rate_limit('test:k', 2, 60), true, 'limiteur : 2e appel autorisé');
select is(svc_rate_limit('test:k', 2, 60), false, 'limiteur : 3e appel refusé');

-- Cache de géocodage
select svc_geocode_cache_put('nominatim|search|sn|5|mermoz', '{"places": [{"label": "Mermoz"}]}');
select is(svc_geocode_cache_get('nominatim|search|sn|5|mermoz') -> 'places' -> 0 ->> 'label', 'Mermoz', 'cache de géocodage');

-- Appel vocal : numéro à rappeler pour un SOS visible, jamais pour un SOS silencieux
insert into trusted_contacts (owner_id, name, phone) values ((select u from ids), 'Proche', '+221778880002');
create temp table s as select svc_sos_start((select u from ids), gen_random_uuid()) as j;
select is(svc_sos_voice_context((select (j -> 'event' ->> 'id')::uuid from s),
                                (select id from trusted_contacts where owner_id = (select u from ids))) ->> 'phone',
          '+221778880001', 'appel vocal : numéro de la personne à rappeler');
select is(svc_sos_voice_context((select (j -> 'event' ->> 'id')::uuid from s), gen_random_uuid()), null,
          'appel vocal : contact étranger au SOS refusé');
reset role;

select * from finish();
rollback;
