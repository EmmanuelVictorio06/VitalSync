-- ============================================================================
-- Migration: 0085_exportacao_estudo
--
-- Exportação completa para o ESTUDO: pacientes, medições, alertas e TODA a
-- linha do tempo de ações dos profissionais (assumir, liberar, atender,
-- ignorar, escalar, contato, oferta à enfermagem…), recontatos de enfermagem,
-- acompanhamentos, avaliação de 30 dias, notificações/lembretes e as regras
-- clínicas vigentes — tudo ligado por códigos estáveis.
--
-- Uma RPC só: `admin_export_study_data(...)` devolve um jsonb com uma lista de
-- linhas por "aba". Quem monta a planilha é o frontend
-- (frontend/src/lib/studyExport.ts — mesmas chaves, na mesma ordem; o
-- dicionário de dados de cada coluna mora lá). A aba "Resumo por paciente"
-- (uma linha por paciente, tudo cruzado) é derivada no frontend a partir
-- destas listas, porque a conta de adesão é do TS (lib/adherence.ts).
--
-- PRIVACIDADE (LGPD):
--   • Por padrão sai PSEUDONIMIZADO: sem nome, telefone, CPF, data de
--     nascimento (vai a IDADE na cirurgia), token do link nem caminho de foto.
--     Paciente = 'P-XXXXXXXX', profissional = 'PRO-XXXXXX', alerta = 'A-…',
--     medição = 'M-…'. O código é derivado do id (md5), então é o MESMO em
--     toda exportação — dá para juntar exportações de datas diferentes.
--   • `p_identified = true` acrescenta DUAS listas à parte (chave de
--     identificação de pacientes e de profissionais). As abas do estudo não
--     mudam: quem for compartilhar a planilha apaga as abas de identificação.
--   • Campos de texto livre (observações, resumo de prontuário, motivos)
--     seguem no export porque têm valor clínico — podem conter nomes
--     digitados à mão. O dicionário avisa.
--
-- PERMISSÃO: só Admin (`is_admin()`), mesma regra da tela de Exportações.
-- Cada exportação grava `STUDY_EXPORT` em audit_logs.
--
-- HORÁRIOS: datas/horas saem no horário de Brasília (America/Sao_Paulo), em
-- texto ISO sem fuso ('2026-11-10T20:14:00'), para a planilha não deslocar.
--
-- ADITIVA e IDEMPOTENTE. Não altera tabela nenhuma. Segura com o front atual.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Helpers internos (ninguém do app chama: execute revogado de todos).
-- ----------------------------------------------------------------------------
create or replace function public.study_code(p_prefix text, p_id uuid, p_len int)
returns text language sql immutable set search_path = '' as $$
  select case when p_id is null then null
              else p_prefix || '-' || upper(left(md5(lower(p_prefix) || ':' || p_id::text), p_len)) end;
$$;

create or replace function public.study_local_ts(p_ts timestamptz)
returns text language sql stable set search_path = '' as $$
  select to_char(p_ts at time zone 'America/Sao_Paulo', 'YYYY-MM-DD"T"HH24:MI:SS');
$$;

revoke execute on function public.study_code(text, uuid, int)     from public, anon, authenticated;
revoke execute on function public.study_local_ts(timestamptz)     from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 2) A exportação.
-- ----------------------------------------------------------------------------
create or replace function public.admin_export_study_data(
  p_include_test     boolean default false,
  p_include_archived boolean default false,
  p_identified       boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_result jsonb;
  v_n      int;
begin
  if not public.is_admin() then
    raise exception 'Apenas o Administrador pode exportar os dados do estudo.';
  end if;

  -- Pacientes que entram no recorte. Todas as outras abas se limitam a eles.
  create temporary table _pac on commit drop as
    select p.id
      from public.patients p
     where (p_include_test or not coalesce(p.is_test, false))
       and (p_include_archived or p.deleted_at is null);
  select count(*) into v_n from _pac;

  select jsonb_build_object(
    'gerado_em',  public.study_local_ts(now()),
    'parametros', jsonb_build_object(
                    'incluir_teste', p_include_test,
                    'incluir_arquivados', p_include_archived,
                    'identificado', p_identified),

    -- ── Pacientes ───────────────────────────────────────────────────────────
    'pacientes', (select coalesce(jsonb_agg(to_jsonb(x) order by x.cadastrado_em), '[]'::jsonb) from (
      select public.study_code('P', p.id, 8)                            as paciente,
             p.study_group                                              as coorte,
             p.sex                                                      as sexo,
             case when p.birth_date is not null then
               date_part('year', age(coalesce(p.surgery_date, p.hospital_discharge_date, p.created_at::date),
                                     p.birth_date))::int end           as idade_na_cirurgia,
             p.weight_kg                                                as peso_kg,
             p.height_cm                                                as altura_cm,
             case when p.weight_kg > 0 and p.height_cm > 0 then
               round(p.weight_kg / power(p.height_cm / 100.0, 2), 1) end as imc,
             (select string_agg(c, '; ' order by c)
                from jsonb_array_elements_text(
                       case when jsonb_typeof(p.comorbidities) = 'array' then p.comorbidities
                            else '[]'::jsonb end) c)                    as comorbidades,
             st.name                                                    as tipo_cirurgia,
             st.specialty                                               as especialidade_cirurgia,
             h.name                                                     as hospital,
             nullif(concat_ws('/', h.city, h.state), '')                as hospital_cidade_uf,
             'Equipe ' || lpad(mt.team_number::text, 2, '0')            as equipe,
             p.surgery_date                                             as data_cirurgia,
             p.hospital_discharge_date                                  as data_alta,
             p.length_of_stay_days                                      as dias_internacao,
             case when p.monitoring_starts_next_day
                  then 'DIA_SEGUINTE' else 'DIA_DA_ALTA' end           as regra_janela,
             p.tcle_accepted_at                                         as tcle_aceito_em,
             p.status::text                                             as situacao_cadastro,
             p.current_status::text                                     as status_clinico_atual,
             p.medical_record_summary                                   as resumo_prontuario,
             public.study_local_ts(p.created_at)                        as cadastrado_em,
             public.study_local_ts(p.deleted_at)                        as arquivado_em,
             coalesce(p.is_test, false)                                 as paciente_teste,
             (select count(*) from public.vital_sign_records v where v.patient_id = p.id) as total_medicoes,
             (select count(*) from public.clinical_alerts a  where a.patient_id = p.id) as total_alertas
        from public.patients p
        join _pac on _pac.id = p.id
        left join public.surgery_types st on st.id = p.surgery_type_id
        left join public.hospitals     h  on h.id  = p.hospital_id
        left join public.medical_teams mt on mt.id = p.team_id
    ) x),

    -- ── Medições (sinais vitais) ────────────────────────────────────────────
    'medicoes', (select coalesce(jsonb_agg(to_jsonb(x) order by x.paciente, x.registrado_em), '[]'::jsonb) from (
      select public.study_code('M', v.id, 10)                as medicao,
             public.study_code('P', v.patient_id, 8)         as paciente,
             v.record_date                                   as data,
             v.period::text                                  as periodo,
             v.monitoring_day                                as dia_monitoramento,
             v.temperature                                   as temperatura,
             v.oxygen_saturation                             as spo2,
             v.systolic_pressure                             as pa_sistolica,
             v.diastolic_pressure                            as pa_diastolica,
             v.heart_rate                                    as frequencia_cardiaca,
             v.pain_level                                    as dor,
             v.dyspnea_level                                 as dispneia,
             v.urination_count                               as diurese_vezes,
             v.urinated_normally                             as urinou_normalmente,
             v.vomiting_count                                as vomitos_vezes,
             v.had_vomit                                     as teve_vomito,
             v.has_bleeding                                  as sangramento,
             v.noticed_wound_change                          as alteracao_ferida,
             v.water_intake_ok                               as ingestao_agua_ok,
             v.steps                                         as passos,
             v.has_drain                                     as tem_dreno,
             v.drain_output_ml                               as debito_dreno_ml,
             (v.wound_photo_path is not null)                as foto_ferida,
             (v.drain_photo_path is not null)                as foto_dreno,
             v.clinical_status::text                         as status_clinico,
             v.source::text                                  as origem,
             public.study_code('PRO', v.entered_by_profile_id, 6) as lancado_por,
             public.study_local_ts(v.created_at)             as registrado_em,
             coalesce(v.is_test, false)                      as teste
        from public.vital_sign_records v
        join _pac on _pac.id = v.patient_id
    ) x),

    -- ── Alertas (estado final de cada alerta + tempos) ──────────────────────
    'alertas', (select coalesce(jsonb_agg(to_jsonb(x) order by x.criado_em), '[]'::jsonb) from (
      select public.study_code('A', a.id, 10)                      as alerta,
             public.study_code('P', a.patient_id, 8)               as paciente,
             public.study_code('M', a.vital_record_id, 10)         as medicao,
             'Equipe ' || lpad(mt.team_number::text, 2, '0')       as equipe,
             a.status::text                                        as severidade_algoritmo,
             case when a.status = 'RED' or a.escalated_at is not null
                  then 'RED' else a.status::text end               as severidade_efetiva,
             a.type                                                as tipo,
             a.description                                         as descricao,
             public.study_local_ts(a.created_at)                   as criado_em,
             a.attendance_status                                   as situacao_atendimento,
             public.study_code('PRO', a.attended_by, 6)            as finalizado_por,
             fp.role::text                                         as finalizado_por_papel,
             public.study_local_ts(a.attended_at)                  as finalizado_em,
             round(extract(epoch from (a.attended_at - a.created_at)) / 60.0, 1) as minutos_ate_finalizar,
             public.study_local_ts(fa.primeira_acao_em)            as primeira_acao_humana_em,
             round(extract(epoch from (fa.primeira_acao_em - a.created_at)) / 60.0, 1) as minutos_ate_primeira_acao,
             a.ignored_reason                                      as motivo_ignorado,
             public.study_local_ts(a.escalated_at)                 as escalado_em,
             public.study_code('PRO', a.escalated_by, 6)           as escalado_por,
             a.escalation_reason                                   as motivo_escalonamento,
             coalesce(a.auto_escalated, false)                     as escalonamento_automatico,
             public.study_local_ts(a.escalation_unanswered_at)     as escalonamento_sem_resposta_em,
             public.study_code('PRO', a.assigned_nurse_id, 6)      as enfermeiro_atribuido,
             public.study_local_ts(a.assigned_at)                  as atribuido_em,
             public.study_local_ts(a.sla_breached_at)              as sla_estourado_em,
             public.study_local_ts(a.recheck_due_at)               as reavaliar_ate,
             public.study_local_ts(a.recheck_completed_at)         as reavaliado_em,
             coalesce(a.review_pending, false)                     as em_amostra_revisao,
             (select count(*) from public.attendance_confirmations c where c.alert_id = a.id) as total_eventos,
             (select count(*) from public.notification_logs n where n.alert_id = a.id)      as total_notificacoes,
             coalesce(a.is_test, false)                            as teste
        from public.clinical_alerts a
        join _pac on _pac.id = a.patient_id
        left join public.medical_teams mt on mt.id = a.team_id
        left join public.profiles fp on fp.id = a.attended_by
        left join lateral (
          select min(c.attended_at) as primeira_acao_em
            from public.attendance_confirmations c
           where c.alert_id = a.id and c.attended_by is not null
        ) fa on true
    ) x),

    -- ── Linha do tempo: cada ação humana ou do sistema em cada alerta ───────
    'acoes', (select coalesce(jsonb_agg(to_jsonb(x) order by x.data_hora), '[]'::jsonb) from (
      select public.study_code('A', c.alert_id, 10)                as alerta,
             public.study_code('P', c.patient_id, 8)               as paciente,
             c.status                                              as evento,
             case when c.attended_by is null then 'Sistema' else 'Profissional' end as origem,
             public.study_code('PRO', c.attended_by, 6)            as profissional,
             pr.role::text                                         as papel,
             public.study_local_ts(c.attended_at)                  as data_hora,
             round(extract(epoch from (c.attended_at - a.created_at)) / 60.0, 1) as minutos_desde_alerta,
             c.observation                                         as observacao,
             coalesce(c.is_test, false)                            as teste
        from public.attendance_confirmations c
        join _pac on _pac.id = c.patient_id
        left join public.clinical_alerts a on a.id = c.alert_id
        left join public.profiles pr on pr.id = c.attended_by
    ) x),

    -- ── Recontato de enfermagem (reavaliação de 2h) ─────────────────────────
    'recontatos', (select coalesce(jsonb_agg(to_jsonb(x) order by x.agendado_em), '[]'::jsonb) from (
      select public.study_code('A', r.alert_id, 10)                as alerta,
             public.study_code('P', r.patient_id, 8)               as paciente,
             public.study_code('PRO', r.scheduled_by, 6)           as agendado_por,
             public.study_local_ts(r.created_at)                   as agendado_em,
             public.study_local_ts(r.due_at)                       as prazo,
             r.status                                              as situacao,
             r.outcome                                             as resultado,
             public.study_code('PRO', r.performed_by, 6)           as realizado_por,
             public.study_local_ts(r.performed_at)                 as realizado_em,
             round(extract(epoch from (r.performed_at - r.due_at)) / 60.0, 1) as minutos_apos_prazo,
             r.observation                                         as observacao,
             r.cancel_reason                                       as motivo_cancelamento
        from public.nurse_reassessments r
        join _pac on _pac.id = r.patient_id
    ) x),

    -- ── Acompanhamentos (ligações de seguimento) ────────────────────────────
    'acompanhamentos', (select coalesce(jsonb_agg(to_jsonb(x) order by x.realizado_em), '[]'::jsonb) from (
      select public.study_code('P', f.patient_id, 8)               as paciente,
             public.study_code('PRO', f.performed_by, 6)           as realizado_por,
             pr.role::text                                         as papel,
             public.study_local_ts(f.performed_at)                 as realizado_em,
             f.result                                              as resultado,
             f.diet_acceptance                                     as aceitacao_dieta,
             f.medications_correct                                 as medicacao_correta,
             f.dvt_symptoms                                        as sintomas_tvp,
             f.wound_ok                                            as ferida_ok
        from public.patient_followups f
        join _pac on _pac.id = f.patient_id
        left join public.profiles pr on pr.id = f.performed_by
    ) x),

    -- ── Avaliação de 30 dias (desfechos + satisfação) ───────────────────────
    'avaliacao_30d', (select coalesce(jsonb_agg(to_jsonb(x) order by x.realizado_em), '[]'::jsonb) from (
      select public.study_code('P', d.patient_id, 8)               as paciente,
             public.study_code('PRO', d.performed_by, 6)           as realizado_por,
             public.study_local_ts(d.performed_at)                 as realizado_em,
             d.sought_er                                           as procurou_pronto_atendimento,
             d.readmitted                                          as reinternado,
             d.unplanned_visit                                     as avaliacao_nao_programada,
             d.persistent_symptoms                                 as sintomas_persistentes,
             d.outcomes_notes                                      as observacoes_desfechos,
             d.satisfaction_safety                                 as satisfacao_seguranca,
             d.satisfaction_ease                                   as satisfacao_facilidade,
             d.satisfaction_communication                          as satisfacao_comunicacao,
             d.satisfaction_overall                                as satisfacao_geral,
             d.satisfaction_comment                                as comentario_satisfacao
        from public.patient_day30_assessments d
        join _pac on _pac.id = d.patient_id
    ) x),

    -- ── Notificações de alerta (WhatsApp) ───────────────────────────────────
    'notificacoes', (select coalesce(jsonb_agg(to_jsonb(x) order by x.criada_em), '[]'::jsonb) from (
      select public.study_code('A', n.alert_id, 10)                as alerta,
             public.study_code('P', n.patient_id, 8)               as paciente,
             public.study_code('PRO', n.recipient_profile_id, 6)   as destinatario,
             coalesce(n.recipient_is_nurse, false)                 as destinatario_enfermagem,
             n.channel                                             as canal,
             n.template_name                                       as modelo,
             n.status                                              as situacao,
             n.environment                                         as ambiente,
             public.study_local_ts(n.created_at)                   as criada_em,
             public.study_local_ts(n.sent_at)                      as enviada_em,
             public.study_local_ts(n.delivered_at)                 as entregue_em,
             public.study_local_ts(n.read_at)                      as lida_em,
             n.retry_count                                         as tentativas_extras,
             public.study_local_ts(n.escalated_failure_at)         as falha_escalada_em
        from public.notification_logs n
        join _pac on _pac.id = n.patient_id
    ) x),

    -- ── Lembretes de medição enviados ao paciente ───────────────────────────
    'lembretes', (select coalesce(jsonb_agg(to_jsonb(x) order by x.criado_em), '[]'::jsonb) from (
      select public.study_code('P', l.patient_id, 8)               as paciente,
             l.reminder_date                                       as data,
             l.period::text                                        as periodo,
             l.template_name                                       as modelo,
             l.status                                              as situacao,
             l.environment                                         as ambiente,
             public.study_local_ts(l.created_at)                   as criado_em,
             public.study_local_ts(l.sent_at)                      as enviado_em
        from public.reminder_logs l
        join _pac on _pac.id = l.patient_id
    ) x),

    -- ── Medições esquecidas (aviso à equipe) ────────────────────────────────
    'medicoes_perdidas', (select coalesce(jsonb_agg(to_jsonb(x) order by x.data, x.periodo), '[]'::jsonb) from (
      select public.study_code('P', m.patient_id, 8)               as paciente,
             m.missed_date                                         as data,
             m.period::text                                        as periodo,
             public.study_code('PRO', m.recipient_profile_id, 6)   as avisado,
             coalesce(m.recipient_is_nurse, false)                 as avisado_enfermagem,
             m.status                                              as situacao,
             public.study_local_ts(m.sent_at)                      as enviado_em,
             public.study_local_ts(m.resolved_at)                  as resolvido_em,
             public.study_code('PRO', m.resolved_by, 6)            as resolvido_por
        from public.missed_measurement_logs m
        join _pac on _pac.id = m.patient_id
    ) x),

    -- ── Fotos (só metadados; o arquivo e o caminho não saem) ────────────────
    'fotos', (select coalesce(jsonb_agg(to_jsonb(x) order by x.enviada_em), '[]'::jsonb) from (
      select public.study_code('P', ph.patient_id, 8)              as paciente,
             public.study_code('M', ph.vital_record_id, 10)        as medicao,
             ph.photo_type::text                                   as tipo,
             public.study_local_ts(ph.created_at)                  as enviada_em
        from public.measurement_photos ph
        join _pac on _pac.id = ph.patient_id
    ) x),

    -- ── Profissionais (papel e especialidade; nome só na identificação) ─────
    'profissionais', (select coalesce(jsonb_agg(to_jsonb(x) order by x.papel, x.profissional), '[]'::jsonb) from (
      select public.study_code('PRO', pr.id, 6)                    as profissional,
             pr.role::text                                         as papel,
             pr.specialty                                          as especialidade,
             pr.status::text                                       as situacao,
             public.study_local_ts(pr.created_at)                  as cadastrado_em
        from public.profiles pr
    ) x),

    -- ── Composição das equipes ──────────────────────────────────────────────
    'equipes', (select coalesce(jsonb_agg(to_jsonb(x) order by x.equipe, x.papel_na_equipe), '[]'::jsonb) from (
      select 'Equipe ' || lpad(mt.team_number::text, 2, '0')       as equipe,
             mt.status::text                                       as situacao_equipe,
             public.study_code('PRO', tm.doctor_id, 6)             as profissional,
             tm.role_in_team::text                                 as papel_na_equipe,
             tm.status::text                                       as situacao_membro
        from public.medical_teams mt
        left join public.team_members tm on tm.team_id = mt.id
    ) x),

    -- ── Regras clínicas vigentes no momento da exportação ───────────────────
    'regras_clinicas', (select coalesce(jsonb_agg(to_jsonb(x) order by x.ordem), '[]'::jsonb) from (
      select s.sort_order                                          as ordem,
             s.metric_key                                          as metrica,
             s.label                                               as descricao,
             s.rules::text                                         as faixas,
             s.pending_validation                                  as pendente_validacao_medica,
             s.pending_note                                        as nota_pendencia,
             public.study_local_ts(s.updated_at)                   as atualizada_em
        from public.clinical_threshold_settings s
    ) x)
  ) into v_result;

  -- Chave de identificação: só quando pedida, em listas separadas.
  if p_identified then
    v_result := v_result
      || jsonb_build_object('identificacao_pacientes',
           (select coalesce(jsonb_agg(to_jsonb(x) order by x.nome), '[]'::jsonb) from (
              select public.study_code('P', p.id, 8) as paciente,
                     p.name                           as nome,
                     p.birth_date                     as data_nascimento,
                     p.phone                          as telefone
                from public.patients p join _pac on _pac.id = p.id) x))
      || jsonb_build_object('identificacao_profissionais',
           (select coalesce(jsonb_agg(to_jsonb(x) order by x.nome), '[]'::jsonb) from (
              select public.study_code('PRO', pr.id, 6) as profissional,
                     pr.name                             as nome,
                     pr.crm                              as crm,
                     pr.role::text                       as papel
                from public.profiles pr) x));
  end if;

  insert into public.audit_logs (actor_name, actor_role, action, entity)
  select coalesce(p.name, '—'), coalesce(p.role::text, '—'), 'STUDY_EXPORT',
         format('Exportação do estudo: %s paciente(s); testes=%s; arquivados=%s; identificada=%s',
                v_n,
                case when p_include_test     then 'sim' else 'não' end,
                case when p_include_archived then 'sim' else 'não' end,
                case when p_identified       then 'SIM' else 'não' end)
    from (select 1) x
    left join public.profiles p on p.id = auth.uid();

  return v_result;
end;
$$;

-- Funções nascem com EXECUTE para PUBLIC/anon: fecha e libera só para logados
-- (a guarda is_admin() acima decide quem passa).
revoke execute on function public.admin_export_study_data(boolean, boolean, boolean) from public, anon;
grant  execute on function public.admin_export_study_data(boolean, boolean, boolean) to authenticated;

-- ============================================================================
-- VERIFICAÇÃO (rode após aplicar — local: Studio; produção: SQL Editor)
--
--   -- (a) anon não executa; authenticated executa:
--   select has_function_privilege('anon', 'public.admin_export_study_data(boolean,boolean,boolean)', 'execute'),
--          has_function_privilege('authenticated', 'public.admin_export_study_data(boolean,boolean,boolean)', 'execute');
--   --> false, true
--
--   -- (b) logado como NÃO-admin a chamada falha com
--   --     "Apenas o Administrador pode exportar os dados do estudo."
--
--   -- (c) no SQL Editor (sem sessão de usuário) dá para conferir o volume
--   --     simulando o admin:
--   --   set local request.jwt.claim.sub = '<id de um ADMIN>';
--   --   select jsonb_array_length(r->'pacientes') pac, jsonb_array_length(r->'acoes') acoes
--   --     from (select public.admin_export_study_data(true, true, false) r) t;
--
--   -- (d) a exportação ficou auditada:
--   select actor_name, entity, created_at from public.audit_logs
--    where action = 'STUDY_EXPORT' order by created_at desc limit 1;
-- ============================================================================
