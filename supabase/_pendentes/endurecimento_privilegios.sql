-- ============================================================================
-- PENDENTE (adiada em 01/12/2026): renumere para a próxima migration livre e mova para supabase/migrations/ quando for aplicar.
-- Migration: endurecimento_privilegios
--
-- Responde aos avisos do Security Advisor do Supabase (10/nov/2026):
--   • 0028  95 funções SECURITY DEFINER executáveis por `anon`
--   • 0029  funções de TRIGGER e de CRON executáveis por `authenticated`
--   • 0011  4 funções sem search_path fixo
--   • 0024  client_error_logs_insert com WITH CHECK (true)
--   • 0025  bucket público profile-avatars listável
--   • 0008  public_access_attempts com RLS e sem policy
--
-- O QUE MUDA NO COMPORTAMENTO DO APP: nada do que o app usa hoje.
--   • O paciente (sem login) não chama RPC direto — passa pelas Edge Functions
--     `validate-patient-access` / `submit-vital-record`, que usam service_role.
--   • A ÚNICA RPC que o front chama sem sessão é `get_invite_by_token`
--     (tela /convite/:token) — ela continua liberada para `anon`.
--   • `authenticated` mantém exatamente o que tinha, menos as funções de
--     trigger e de cron (que ninguém chama pela API).
--
-- A 0022 já tinha fechado o `anon` em submit_vital_record/get_patient_by_token;
-- a 0048 criou uma assinatura nova de submit_vital_record e reabriu para
-- `anon` sem querer. Esta migration fecha de novo, agora para todas.
--
-- O QUE CONTINUA APARECENDO NO ADVISOR (esperado, não é pendência):
--   • 0029 para as RPCs do app e os helpers de RLS (is_admin, is_team_member…):
--     `authenticated` PRECISA executá-las. A autorização é a guarda interna de
--     cada função.
--   • 0028 para get_invite_by_token (intencional).
--   • auth_leaked_password_protection: é configuração do painel, não SQL.
--
-- ADITIVA e IDEMPOTENTE. Segura com o frontend atual (não exige deploy junto).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Fecha `anon`/`public` em TODA função SECURITY DEFINER do schema public.
--    Dinâmico de propósito: pega a assinatura VIVA de cada função (várias
--    foram recriadas com assinatura nova ao longo das migrations) e não deixa
--    nenhuma de fora. `authenticated` e `service_role` são preservados: se a
--    função só era alcançável por eles via PUBLIC, o grant direto é recriado.
-- ----------------------------------------------------------------------------
do $$
declare
  r record;
  v_auth boolean;
begin
  for r in
    select p.oid, p.oid::regprocedure as sig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.prokind = 'f'
       and p.prosecdef
       and not exists (                       -- ignora funções de extensão
         select 1 from pg_depend d
          where d.classid = 'pg_proc'::regclass
            and d.objid = p.oid and d.deptype = 'e')
  loop
    v_auth := has_function_privilege('authenticated', r.oid, 'execute');
    execute format('revoke execute on function %s from public, anon', r.sig);
    if v_auth then
      execute format('grant execute on function %s to authenticated', r.sig);
    end if;
    execute format('grant execute on function %s to service_role', r.sig);
  end loop;
end $$;

-- ----------------------------------------------------------------------------
-- 2) Reabre para `anon` SÓ o que o fluxo sem login chama de verdade.
--    Ao criar uma RPC pública nova, acrescente o grant na migration dela.
-- ----------------------------------------------------------------------------
grant execute on function public.get_invite_by_token(text) to anon;

-- ----------------------------------------------------------------------------
-- 3) Funções de TRIGGER: ninguém as chama pela API. O trigger continua
--    disparando normalmente (o Postgres não checa EXECUTE ao disparar).
-- ----------------------------------------------------------------------------
do $$
declare
  r record;
begin
  for r in
    select p.oid::regprocedure as sig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.prokind = 'f'
       and p.prorettype = 'pg_catalog.trigger'::regtype
       and not exists (
         select 1 from pg_depend d
          where d.classid = 'pg_proc'::regclass
            and d.objid = p.oid and d.deptype = 'e')
  loop
    execute format('revoke execute on function %s from public, anon, authenticated', r.sig);
  end loop;
end $$;

-- ----------------------------------------------------------------------------
-- 4) Funções de CRON: quem executa é o pg_cron (dono do banco), não o app.
-- ----------------------------------------------------------------------------
revoke execute on function public.alarm_exhausted_notifications() from public, anon, authenticated;
revoke execute on function public.check_unanswered_escalations()  from public, anon, authenticated;
revoke execute on function public.release_stale_alert_locks()     from public, anon, authenticated;
revoke execute on function public.reoffer_expired_alerts()        from public, anon, authenticated;
revoke execute on function public.retry_failed_notifications()    from public, anon, authenticated;
revoke execute on function public.sample_yellow_for_review()      from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 5) Funções FUTURAS já nascem fechadas para `anon`.
--    `authenticated` e `service_role` seguem recebendo o grant padrão do
--    Supabase — nada muda no jeito de escrever migration, exceto que uma RPC
--    pública (sem login) passa a exigir `grant ... to anon` explícito.
-- ----------------------------------------------------------------------------
alter default privileges in schema public revoke execute on functions from anon;
alter default privileges revoke execute on functions from public;

-- ----------------------------------------------------------------------------
-- 6) search_path fixo nas 4 funções apontadas. Todas usam só funções de
--    pg_catalog (sempre visível) ou nomes já qualificados (storage.foldername).
-- ----------------------------------------------------------------------------
alter function public.touch_updated_at()          set search_path = '';
alter function public.normalize_phone(text)       set search_path = '';
alter function public.normalize_first_name(text)  set search_path = '';
alter function public.storage_patient_id(text)    set search_path = '';

-- ----------------------------------------------------------------------------
-- 7) client_error_logs: o INSERT continua aberto (a tela do paciente é
--    anônima), mas com limites — sem isso qualquer um enche a tabela de lixo
--    ou grava erro em nome de outro profissional.
--    Limites folgados em relação ao que errorReporting.ts envia
--    (stack ≤ 4000, user_agent ≤ 500).
-- ----------------------------------------------------------------------------
drop policy if exists client_error_logs_insert on public.client_error_logs;
create policy client_error_logs_insert on public.client_error_logs for insert to anon, authenticated
  with check (
    (profile_id is null or profile_id = auth.uid())
    and char_length(contexto) <= 200
    and char_length(coalesce(message, '')) <= 20000
    and char_length(coalesce(stack, '')) <= 8000
    and char_length(coalesce(route_pattern, '')) <= 500
    and char_length(coalesce(user_agent, '')) <= 1000
    and char_length(coalesce(app_version, '')) <= 100
  );

-- ----------------------------------------------------------------------------
-- 8) Bucket profile-avatars: a policy de SELECT aberta permitia LISTAR os
--    avatares de todo mundo. A foto continua abrindo pela URL pública (bucket
--    público não passa por RLS). O dono mantém SELECT na própria pasta porque
--    o upload usa upsert e o remove() precisa enxergar o objeto.
-- ----------------------------------------------------------------------------
drop policy if exists avatars_public_read on storage.objects;
drop policy if exists avatars_own_read on storage.objects;
create policy avatars_own_read on storage.objects for select to authenticated
  using (bucket_id = 'profile-avatars' and (storage.foldername(name))[1] = auth.uid()::text);

-- ----------------------------------------------------------------------------
-- 9) public_access_attempts: só a Edge Function (service_role) mexe nela.
--    Policy explícita de negação deixa a intenção registrada no banco.
-- ----------------------------------------------------------------------------
revoke all on public.public_access_attempts from anon, authenticated;
drop policy if exists public_access_attempts_sem_acesso_cliente on public.public_access_attempts;
create policy public_access_attempts_sem_acesso_cliente on public.public_access_attempts
  for all to anon, authenticated
  using (false) with check (false);

-- ============================================================================
-- VERIFICAÇÃO (rode após aplicar — local: Studio; produção: SQL Editor)
--
--   -- (a) `anon` só executa get_invite_by_token:
--   select p.oid::regprocedure
--     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--    where n.nspname = 'public' and p.prosecdef
--      and has_function_privilege('anon', p.oid, 'execute');
--   --> 1 linha: get_invite_by_token(text)
--
--   -- (b) nenhuma função de trigger/cron executável por `authenticated`:
--   select p.oid::regprocedure
--     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--    where n.nspname = 'public'
--      and has_function_privilege('authenticated', p.oid, 'execute')
--      and (p.prorettype = 'trigger'::regtype
--           or p.proname in ('alarm_exhausted_notifications','check_unanswered_escalations',
--                            'release_stale_alert_locks','reoffer_expired_alerts',
--                            'retry_failed_notifications','sample_yellow_for_review'));
--   --> 0 linhas
--
--   -- (c) as RPCs do app seguem liberadas para quem está logado:
--   select has_function_privilege('authenticated', 'public.alert_mark_attended'::regproc, 'execute'),
--          has_function_privilege('authenticated', 'public.is_team_member(uuid)', 'execute');
--   --> true, true
--
--   -- (d) service_role (Edge Functions) executa o fluxo do paciente:
--   select has_function_privilege('service_role', 'public.get_patient_by_token(text)', 'execute');
--   --> true
--
--   -- (e) search_path fixo:
--   select proname, proconfig from pg_proc
--    where proname in ('touch_updated_at','normalize_phone','normalize_first_name','storage_patient_id');
--   --> proconfig = {search_path=""} nas 4
--
--   -- (f) policies:
--   select policyname from pg_policies
--    where policyname in ('avatars_public_read','avatars_own_read',
--                         'public_access_attempts_sem_acesso_cliente');
--   --> avatars_own_read e public_access_attempts_sem_acesso_cliente (sem avatars_public_read)
-- ============================================================================
