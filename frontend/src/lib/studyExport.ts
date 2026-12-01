/**
 * Exportação do ESTUDO — definição das abas e colunas (FONTE ÚNICA).
 *
 * O banco entrega os dados pela RPC `admin_export_study_data` (migration
 * 0085_exportacao_estudo), uma lista de linhas por aba, com as chaves em
 * snake_case. Este módulo diz, para cada aba: a ordem das colunas, o cabeçalho
 * em português, o tipo (para a planilha tratar data como data e número como
 * número), a tradução dos códigos e a DESCRIÇÃO que vai para o dicionário de
 * dados. Planilha e dicionário saem da mesma tabela, então não divergem.
 *
 * Contrato com o SQL: studyExport.test.ts lê a migration viva da RPC e falha
 * se uma chave declarada aqui não existir lá (ou vice-versa). Ao acrescentar
 * uma coluna no SQL, acrescente aqui também.
 *
 * Função PURA (sem DOM) — o download fica em services/exportService.ts.
 */
import { dbRoleLabelPt } from './roles';
import { DYSPNEA_LABEL } from './alertTrigger';
import { ADHERENCE_TARGET_PCT, LOST_TO_FOLLOWUP_THRESHOLD_PCT, computeAdherence } from './adherence';
import { excelSerial, type XlsxSheet, type XlsxValue } from './xlsx';

export type StudyColumnType = 'text' | 'int' | 'num' | 'bool' | 'date' | 'datetime' | 'role';

export interface StudyColumn {
  /** Chave no JSON da RPC. */
  key: string;
  header: string;
  type: StudyColumnType;
  /** Descrição para o dicionário de dados. */
  desc: string;
  /** Tradução dos códigos gravados no banco (o que não estiver aqui sai cru). */
  values?: Record<string, string>;
  width?: number;
}

export interface StudySheet {
  /** Chave da lista no JSON da RPC. */
  key: string;
  name: string;
  desc: string;
  columns: StudyColumn[];
  /** Só aparece quando a exportação é identificada. */
  identification?: boolean;
  /** Calculada no frontend a partir das outras abas (não vem da RPC). */
  derived?: boolean;
}

// ─── Vocabulário ────────────────────────────────────────────────────────────

const SEVERITY = { GREEN: 'Verde', YELLOW: 'Amarelo', RED: 'Vermelho' };
const PERIOD = { MORNING: 'Manhã', NIGHT: 'Noite' };
const ACTIVE = { ACTIVE: 'Ativo', INACTIVE: 'Inativo' };
const COHORT = { INTERVENTION: 'Intervenção', HISTORICAL_CONTROL: 'Controle histórico' };
const SEX = { M: 'Masculino', F: 'Feminino' };
const SOURCE = { PATIENT: 'Paciente (link)', STAFF: 'Equipe (lançamento manual)' };
const PHOTO = { SURGICAL_WOUND: 'Ferida operatória', DRAIN: 'Dreno' };
const TEAM_ROLE = {
  MAIN_SURGEON: 'Cirurgião principal',
  ASSOCIATED_DOCTOR: 'Médico associado',
  NURSING_PROFESSIONAL: 'Enfermagem',
};
const ATTENDANCE = {
  PENDING: 'Pendente',
  IN_ANALYSIS: 'Em análise',
  ATTENDED: 'Atendido',
  IGNORED: 'Ignorado',
};
/** Eventos da linha do tempo (`attendance_confirmations.status`). */
const EVENT = {
  OFFERED: 'Oferecido à enfermagem',
  DECLINED: 'Recusado pela enfermagem',
  OFFER_EXPIRED: 'Oferta expirou',
  RELEASED: 'Análise liberada',
  CONTACT: 'Contato registrado',
  ESCALATED: 'Escalado ao médico',
  ESCALATION_UNANSWERED: 'Escalonamento sem resposta',
  ATTENDED: 'Finalizado (atendido)',
  IGNORED: 'Finalizado (ignorado)',
};
const REASSESSMENT_STATUS = { PENDING: 'Pendente', DONE: 'Realizado', CANCELLED: 'Cancelado' };
const REASSESSMENT_OUTCOME = { IMPROVED: 'Melhorou', UNCHANGED: 'Sem mudança', WORSENED: 'Piorou' };
const DIET = { ADEQUADA: 'Adequada', REDUZIDA: 'Reduzida', INTOLERANCIA: 'Intolerância' };
const DYSPNEA = Object.fromEntries(Object.entries(DYSPNEA_LABEL).map(([k, v]) => [k, `${k} = ${v}`]));
const WINDOW_RULE = { DIA_SEGUINTE: 'Dia 1 = dia seguinte à alta', DIA_DA_ALTA: 'Dia 1 = dia da alta' };

const PAC = 'Código pseudonimizado do paciente (igual em todas as abas e em todas as exportações).';
const PRO = 'Código pseudonimizado do profissional (ver aba Profissionais).';
const ALE = 'Código do alerta (liga Alertas, Ações, Recontatos e Notificações).';
const MED = 'Código da medição (liga Medições, Alertas e Fotos).';
const LIVRE = ' Texto livre digitado por profissional: pode conter nomes — revise antes de compartilhar.';

const c = (
  key: string,
  header: string,
  type: StudyColumnType,
  desc: string,
  values?: Record<string, string>,
  width?: number,
): StudyColumn => ({ key, header, type, desc, values, width });

// ─── Abas ───────────────────────────────────────────────────────────────────

export const STUDY_SHEETS: StudySheet[] = [
  {
    key: 'resumo_pacientes',
    name: 'Resumo por paciente',
    derived: true,
    desc: 'UMA LINHA POR PACIENTE com tudo já cruzado: perfil, adesão, alertas, tempos de resposta e desfechos de 30 dias. Comece por aqui (tabela dinâmica).',
    columns: [
      c('paciente', 'Paciente', 'text', PAC, undefined, 13),
      c('coorte', 'Coorte', 'text', 'Grupo do estudo (protocolo 5.10).', COHORT),
      c('sexo', 'Sexo', 'text', 'Sexo informado no cadastro.', SEX),
      c('idade_na_cirurgia', 'Idade na cirurgia', 'int', 'Idade em anos completos na data da cirurgia.'),
      c('imc', 'IMC', 'num', 'Peso / altura² (kg/m²).'),
      c('comorbidades', 'Comorbidades', 'text', 'Lista do cadastro, separada por "; ".', undefined, 30),
      c('tipo_cirurgia', 'Tipo de cirurgia', 'text', 'Tipo de cirurgia cadastrado.', undefined, 30),
      c('hospital', 'Hospital', 'text', 'Hospital da cirurgia.', undefined, 22),
      c('equipe', 'Equipe', 'text', 'Equipe médica responsável.'),
      c('data_alta', 'Data da alta', 'date', 'Data da alta hospitalar.'),
      c('dias_internacao', 'Dias de internação', 'int', 'Tempo de internação informado no cadastro.'),

      c('janela_encerrada', 'Janela de 10 dias encerrada', 'bool', 'Não = paciente ainda em monitoramento na data da exportação (adesão parcial).'),
      c('dias_contados', 'Dias contados', 'int', 'Dias da janela já decorridos na data da exportação (máximo 10).'),
      c('coletas_esperadas', 'Coletas esperadas', 'int', '2 por dia × dias contados.'),
      c('coletas_realizadas', 'Coletas realizadas', 'int', 'Medições registradas.'),
      c('adesao_pct', 'Adesão (%)', 'int', 'Coletas realizadas / esperadas (máx. 100). Desfecho primário, protocolo 5.11. Mesma conta da tela de Adesão.'),
      c('atingiu_meta_adesao', `Atingiu meta (≥${ADHERENCE_TARGET_PCT}%)`, 'bool', `Adesão ≥ ${ADHERENCE_TARGET_PCT}%.`),
      c('completude_pct', 'Completude (%)', 'int', 'Média de campos centrais preenchidos nas medições.'),
      c('perda_seguimento', 'Perda de seguimento', 'bool', `Janela encerrada com adesão < ${LOST_TO_FOLLOWUP_THRESHOLD_PCT}% (critério provisório — ver PONTOS_PENDENTES).`),
      c('medicoes_perdidas_avisadas', 'Medições perdidas (avisos)', 'int', 'Avisos à equipe por medição não feita.'),
      c('medicoes_amarelas', 'Medições amarelas', 'int', 'Medições classificadas como amarelo pelo algoritmo.'),
      c('medicoes_vermelhas', 'Medições vermelhas', 'int', 'Medições classificadas como vermelho pelo algoritmo.'),
      c('fotos_enviadas', 'Fotos enviadas', 'int', 'Fotos de ferida/dreno enviadas.'),

      c('alertas_total', 'Alertas (total)', 'int', 'Alertas gerados.'),
      c('alertas_amarelos', 'Alertas amarelos (algoritmo)', 'int', 'Alertas que o algoritmo classificou como amarelo.'),
      c('alertas_vermelhos', 'Alertas vermelhos (algoritmo)', 'int', 'Alertas que o algoritmo classificou como vermelho.'),
      c('alertas_escalados', 'Alertas escalados', 'int', 'Amarelos que um profissional (ou o sistema) escalou ao médico.'),
      c('alertas_escalados_auto', 'Escalados automaticamente', 'int', 'Escalados pelo sistema por falta de atendimento no prazo.'),
      c('alertas_vermelho_efetivo', 'Alertas vermelhos (efetivo)', 'int', 'Vermelhos do algoritmo + escalados.'),
      c('alertas_atendidos', 'Alertas atendidos', 'int', 'Finalizados como atendidos.'),
      c('alertas_ignorados', 'Alertas ignorados', 'int', 'Finalizados como ignorados.'),
      c('alertas_em_aberto', 'Alertas em aberto', 'int', 'Pendentes ou em análise na data da exportação.'),
      c('mediana_min_primeira_acao', '1ª ação: mediana (min)', 'num', 'Mediana, entre os alertas do paciente, dos minutos até a primeira ação de um profissional.'),
      c('mediana_min_finalizar', 'Finalizar: mediana (min)', 'num', 'Mediana, entre os alertas do paciente, dos minutos até a finalização.'),
      c('contatos_enfermagem', 'Contatos registrados', 'int', 'Eventos "Contato registrado" nos alertas do paciente.'),
      c('recontatos_realizados', 'Recontatos realizados', 'int', 'Reavaliações de enfermagem concluídas.'),
      c('notificacoes_enviadas', 'Notificações (WhatsApp)', 'int', 'Mensagens de alerta disparadas aos profissionais.'),

      c('avaliacao_30d_feita', 'Avaliação 30 dias feita', 'bool', 'Existe registro da avaliação de 30 dias.'),
      c('procurou_pronto_atendimento', 'Procurou pronto atendimento', 'bool', 'Desfecho 5.8 (última avaliação).'),
      c('reinternado', 'Reinternado', 'bool', 'Desfecho 5.8 (última avaliação).'),
      c('avaliacao_nao_programada', 'Avaliação não programada', 'bool', 'Desfecho 5.8 (última avaliação).'),
      c('sintomas_persistentes', 'Sintomas persistentes', 'bool', 'Desfecho 5.8 (última avaliação).'),
      c('satisfacao_geral', 'Satisfação geral', 'int', 'Escala Likert 1 a 5 (última avaliação).'),
      c('paciente_teste', 'Paciente de teste', 'bool', 'Sim = paciente de homologação.'),
      c('arquivado', 'Arquivado', 'bool', 'Sim = paciente excluído (arquivado).'),
    ],
  },
  {
    key: 'pacientes',
    name: 'Pacientes',
    desc: 'Uma linha por paciente: perfil, cirurgia, internação e totais.',
    columns: [
      c('paciente', 'Paciente', 'text', PAC, undefined, 13),
      c('coorte', 'Coorte', 'text', 'Grupo do estudo (protocolo 5.10).', COHORT),
      c('sexo', 'Sexo', 'text', 'Sexo informado no cadastro.', SEX),
      c('idade_na_cirurgia', 'Idade na cirurgia', 'int', 'Idade em anos completos na data da cirurgia (na falta dela, na alta). A data de nascimento não é exportada.'),
      c('peso_kg', 'Peso (kg)', 'num', 'Peso no cadastro.'),
      c('altura_cm', 'Altura (cm)', 'num', 'Altura no cadastro.'),
      c('imc', 'IMC', 'num', 'Peso / altura² (kg/m²), 1 casa decimal. Vazio se faltar peso ou altura.'),
      c('comorbidades', 'Comorbidades', 'text', 'Lista do cadastro, separada por "; ".', undefined, 30),
      c('tipo_cirurgia', 'Tipo de cirurgia', 'text', 'Tipo de cirurgia cadastrado.', undefined, 30),
      c('especialidade_cirurgia', 'Especialidade', 'text', 'Especialidade do tipo de cirurgia.'),
      c('hospital', 'Hospital', 'text', 'Hospital da cirurgia.', undefined, 22),
      c('hospital_cidade_uf', 'Cidade/UF', 'text', 'Cidade e UF do hospital.'),
      c('equipe', 'Equipe', 'text', 'Equipe médica responsável.'),
      c('data_cirurgia', 'Data da cirurgia', 'date', 'Data da cirurgia.'),
      c('data_alta', 'Data da alta', 'date', 'Data da alta hospitalar.'),
      c('dias_internacao', 'Dias de internação', 'int', 'Tempo de internação informado no cadastro.'),
      c('regra_janela', 'Regra da janela', 'text', 'Como foi contado o dia 1 do monitoramento deste paciente (regra antiga = dia da alta; nova = dia seguinte).', WINDOW_RULE, 28),
      c('tcle_aceito_em', 'TCLE aceito em', 'date', 'Data de aceite do termo de consentimento.'),
      c('situacao_cadastro', 'Situação do cadastro', 'text', 'Cadastro ativo ou inativo.', ACTIVE),
      c('status_clinico_atual', 'Status clínico atual', 'text', 'Status clínico do paciente no momento da exportação.', SEVERITY),
      c('resumo_prontuario', 'Resumo do prontuário', 'text', 'Resumo clínico digitado no cadastro.' + LIVRE, undefined, 40),
      c('cadastrado_em', 'Cadastrado em', 'datetime', 'Data/hora do cadastro (horário de Brasília).'),
      c('arquivado_em', 'Arquivado em', 'datetime', 'Preenchido se o paciente foi excluído (arquivado). Só aparece quando a exportação inclui arquivados.'),
      c('paciente_teste', 'Paciente de teste', 'bool', 'Sim = paciente de homologação. Só aparece quando a exportação inclui testes.'),
      c('total_medicoes', 'Total de medições', 'int', 'Quantidade de medições registradas.'),
      c('total_alertas', 'Total de alertas', 'int', 'Quantidade de alertas gerados.'),
    ],
  },
  {
    key: 'medicoes',
    name: 'Medições',
    desc: 'Uma linha por registro de sinais vitais (manhã ou noite).',
    columns: [
      c('medicao', 'Medição', 'text', MED, undefined, 14),
      c('paciente', 'Paciente', 'text', PAC, undefined, 13),
      c('data', 'Data', 'date', 'Data da medição.'),
      c('periodo', 'Período', 'text', 'Período da coleta.', PERIOD),
      c('dia_monitoramento', 'Dia do monitoramento', 'int', 'Dia da janela de 10 dias (1 a 10).'),
      c('temperatura', 'Temperatura (°C)', 'num', 'Temperatura axilar.'),
      c('spo2', 'SpO2 (%)', 'int', 'Saturação de oxigênio.'),
      c('pa_sistolica', 'PA sistólica', 'int', 'Pressão arterial sistólica (mmHg).'),
      c('pa_diastolica', 'PA diastólica', 'int', 'Pressão arterial diastólica (mmHg).'),
      c('frequencia_cardiaca', 'Frequência cardíaca', 'int', 'Batimentos por minuto.'),
      c('dor', 'Dor (0-10)', 'int', 'Escala de dor de 0 a 10.'),
      c('dispneia', 'Dispneia', 'int', 'Código da dispneia (categórico, não é escala).', DYSPNEA),
      c('diurese_vezes', 'Diurese (vezes)', 'int', 'Número de micções informado.'),
      c('urinou_normalmente', 'Urinou normalmente', 'bool', 'Resposta do paciente.'),
      c('vomitos_vezes', 'Vômitos (vezes)', 'int', 'Número de episódios de vômito.'),
      c('teve_vomito', 'Teve vômito', 'bool', 'Resposta do paciente.'),
      c('sangramento', 'Sangramento', 'bool', 'Paciente relatou sangramento.'),
      c('alteracao_ferida', 'Alteração na ferida', 'bool', 'Paciente notou alteração na ferida.'),
      c('ingestao_agua_ok', 'Ingestão de água ok', 'bool', 'Paciente relatou ingestão hídrica adequada.'),
      c('passos', 'Passos', 'int', 'Passos no dia.'),
      c('tem_dreno', 'Tem dreno', 'bool', 'Paciente com dreno.'),
      c('debito_dreno_ml', 'Débito do dreno (mL)', 'int', 'Volume drenado.'),
      c('foto_ferida', 'Foto da ferida', 'bool', 'Enviou foto da ferida (a foto não é exportada).'),
      c('foto_dreno', 'Foto do dreno', 'bool', 'Enviou foto do dreno (a foto não é exportada).'),
      c('status_clinico', 'Status clínico', 'text', 'Classificação calculada pelo algoritmo para esta medição.', SEVERITY),
      c('origem', 'Origem', 'text', 'Quem registrou: o paciente pelo link ou a equipe manualmente.', SOURCE),
      c('lancado_por', 'Lançado por', 'text', 'Profissional que lançou (só quando a origem é a equipe). ' + PRO),
      c('registrado_em', 'Registrado em', 'datetime', 'Data/hora em que a medição entrou no sistema (horário de Brasília).'),
      c('teste', 'Teste', 'bool', 'Registro de homologação.'),
    ],
  },
  {
    key: 'alertas',
    name: 'Alertas',
    desc: 'Uma linha por alerta clínico, com o estado final e os tempos de resposta.',
    columns: [
      c('alerta', 'Alerta', 'text', ALE, undefined, 14),
      c('paciente', 'Paciente', 'text', PAC, undefined, 13),
      c('medicao', 'Medição', 'text', 'Medição que gerou o alerta. ' + MED, undefined, 14),
      c('equipe', 'Equipe', 'text', 'Equipe responsável.'),
      c('severidade_algoritmo', 'Severidade (algoritmo)', 'text', 'O que a regra clínica calculou. Nunca é alterada por decisão humana.', SEVERITY),
      c('severidade_efetiva', 'Severidade efetiva', 'text', 'Vermelho se o algoritmo deu vermelho OU se um profissional escalou. É a severidade que define quem atende (amarelo = enfermagem, vermelho = médico).', SEVERITY),
      c('tipo', 'Tipo', 'text', 'Parâmetro que disparou o alerta.', undefined, 18),
      c('descricao', 'Descrição', 'text', 'Descrição gerada pelo sistema.', undefined, 30),
      c('criado_em', 'Criado em', 'datetime', 'Data/hora do alerta (horário de Brasília).'),
      c('situacao_atendimento', 'Situação', 'text', 'Situação do atendimento no momento da exportação.', ATTENDANCE),
      c('finalizado_por', 'Finalizado por', 'text', 'Quem finalizou (atendeu ou ignorou). ' + PRO),
      c('finalizado_por_papel', 'Papel de quem finalizou', 'role', 'Papel do profissional que finalizou.'),
      c('finalizado_em', 'Finalizado em', 'datetime', 'Data/hora da finalização.'),
      c('minutos_ate_finalizar', 'Minutos até finalizar', 'num', 'Do alerta até a finalização.'),
      c('primeira_acao_humana_em', 'Primeira ação humana em', 'datetime', 'Primeiro evento registrado por um profissional (contato, escalonamento, finalização…).'),
      c('minutos_ate_primeira_acao', 'Minutos até 1ª ação', 'num', 'Do alerta até a primeira ação de um profissional. Ofertas automáticas do sistema não contam.'),
      c('motivo_ignorado', 'Motivo (ignorado)', 'text', 'Justificativa quando o alerta foi ignorado.' + LIVRE, undefined, 30),
      c('escalado_em', 'Escalado em', 'datetime', 'Quando o alerta foi escalado ao médico.'),
      c('escalado_por', 'Escalado por', 'text', 'Quem escalou (vazio se automático). ' + PRO),
      c('motivo_escalonamento', 'Motivo do escalonamento', 'text', 'Justificativa do escalonamento.' + LIVRE, undefined, 30),
      c('escalonamento_automatico', 'Escalonamento automático', 'bool', 'Sim = escalado pelo sistema por falta de atendimento no prazo.'),
      c('escalonamento_sem_resposta_em', 'Escalonamento sem resposta em', 'datetime', 'Quando o sistema registrou que o médico não respondeu ao escalonamento.'),
      c('enfermeiro_atribuido', 'Enfermagem atribuída', 'text', 'Profissional de enfermagem a quem o alerta foi oferecido por último. ' + PRO),
      c('atribuido_em', 'Atribuído em', 'datetime', 'Quando foi oferecido à enfermagem.'),
      c('sla_estourado_em', 'Prazo estourado em', 'datetime', 'Quando o prazo de atendimento foi ultrapassado.'),
      c('reavaliar_ate', 'Reavaliar até', 'datetime', 'Prazo de reavaliação do alerta, quando houver.'),
      c('reavaliado_em', 'Reavaliado em', 'datetime', 'Quando a reavaliação foi feita.'),
      c('em_amostra_revisao', 'Em amostra de revisão', 'bool', 'Alerta amarelo sorteado para revisão médica de qualidade.'),
      c('total_eventos', 'Total de eventos', 'int', 'Quantidade de eventos na aba Ações para este alerta.'),
      c('total_notificacoes', 'Total de notificações', 'int', 'Mensagens de WhatsApp disparadas para este alerta.'),
      c('teste', 'Teste', 'bool', 'Alerta de homologação.'),
    ],
  },
  {
    key: 'acoes',
    name: 'Ações',
    desc: 'Linha do tempo: cada ação de profissional ou do sistema em cada alerta, em ordem cronológica.',
    columns: [
      c('alerta', 'Alerta', 'text', ALE, undefined, 14),
      c('paciente', 'Paciente', 'text', PAC, undefined, 13),
      c('evento', 'Evento', 'text', 'O que aconteceu.', EVENT, 26),
      c('origem', 'Origem', 'text', '"Sistema" para eventos automáticos (oferta, expiração, auto-escalonamento); "Profissional" para ações humanas.'),
      c('profissional', 'Profissional', 'text', PRO),
      c('papel', 'Papel', 'role', 'Papel do profissional (cadastro atual).'),
      c('data_hora', 'Data/hora', 'datetime', 'Momento do evento (horário de Brasília).'),
      c('minutos_desde_alerta', 'Minutos desde o alerta', 'num', 'Tempo entre a criação do alerta e este evento.'),
      c('observacao', 'Observação', 'text', 'Nota registrada com a ação.' + LIVRE, undefined, 40),
      c('teste', 'Teste', 'bool', 'Evento de homologação.'),
    ],
  },
  {
    key: 'recontatos',
    name: 'Recontatos enfermagem',
    desc: 'Reavaliações agendadas pela enfermagem depois de atender um alerta amarelo.',
    columns: [
      c('alerta', 'Alerta', 'text', ALE, undefined, 14),
      c('paciente', 'Paciente', 'text', PAC, undefined, 13),
      c('agendado_por', 'Agendado por', 'text', PRO),
      c('agendado_em', 'Agendado em', 'datetime', 'Quando o recontato foi agendado.'),
      c('prazo', 'Prazo', 'datetime', 'Até quando o recontato deveria ser feito.'),
      c('situacao', 'Situação', 'text', 'Situação do recontato.', REASSESSMENT_STATUS),
      c('resultado', 'Resultado', 'text', 'Evolução do paciente no recontato.', REASSESSMENT_OUTCOME),
      c('realizado_por', 'Realizado por', 'text', PRO),
      c('realizado_em', 'Realizado em', 'datetime', 'Quando foi feito.'),
      c('minutos_apos_prazo', 'Minutos após o prazo', 'num', 'Negativo = feito antes do prazo; positivo = atraso.'),
      c('observacao', 'Observação', 'text', 'Nota do recontato.' + LIVRE, undefined, 40),
      c('motivo_cancelamento', 'Motivo do cancelamento', 'text', 'Por que foi cancelado (ex.: alerta escalado ou finalizado).', undefined, 30),
    ],
  },
  {
    key: 'acompanhamentos',
    name: 'Acompanhamentos',
    desc: 'Ligações de acompanhamento registradas pela equipe.',
    columns: [
      c('paciente', 'Paciente', 'text', PAC, undefined, 13),
      c('realizado_por', 'Realizado por', 'text', PRO),
      c('papel', 'Papel', 'role', 'Papel de quem fez o acompanhamento.'),
      c('realizado_em', 'Realizado em', 'datetime', 'Data/hora do acompanhamento.'),
      c('resultado', 'Resultado', 'text', 'Resultado registrado.', undefined, 30),
      c('aceitacao_dieta', 'Aceitação da dieta', 'text', 'Aceitação alimentar relatada.', DIET),
      c('medicacao_correta', 'Medicação correta', 'bool', 'Paciente usando a medicação corretamente.'),
      c('sintomas_tvp', 'Sintomas de TVP', 'bool', 'Sinais de trombose venosa profunda.'),
      c('ferida_ok', 'Ferida ok', 'bool', 'Ferida sem alteração.'),
    ],
  },
  {
    key: 'avaliacao_30d',
    name: 'Avaliação 30 dias',
    desc: 'Contato telefônico de 30 dias (protocolo 5.8): desfechos e satisfação.',
    columns: [
      c('paciente', 'Paciente', 'text', PAC, undefined, 13),
      c('realizado_por', 'Realizado por', 'text', PRO),
      c('realizado_em', 'Realizado em', 'datetime', 'Data/hora da avaliação.'),
      c('procurou_pronto_atendimento', 'Procurou pronto atendimento', 'bool', 'Desfecho 5.8.'),
      c('reinternado', 'Reinternado', 'bool', 'Desfecho 5.8.'),
      c('avaliacao_nao_programada', 'Avaliação não programada', 'bool', 'Desfecho 5.8.'),
      c('sintomas_persistentes', 'Sintomas persistentes', 'bool', 'Desfecho 5.8.'),
      c('observacoes_desfechos', 'Observações (desfechos)', 'text', 'Notas sobre os desfechos.' + LIVRE, undefined, 40),
      c('satisfacao_seguranca', 'Satisfação: segurança', 'int', 'Escala Likert 1 a 5 (escala a confirmar com o time do estudo — ver PONTOS_PENDENTES).'),
      c('satisfacao_facilidade', 'Satisfação: facilidade', 'int', 'Escala Likert 1 a 5.'),
      c('satisfacao_comunicacao', 'Satisfação: comunicação', 'int', 'Escala Likert 1 a 5.'),
      c('satisfacao_geral', 'Satisfação: geral', 'int', 'Escala Likert 1 a 5.'),
      c('comentario_satisfacao', 'Comentário', 'text', 'Comentário aberto do paciente.' + LIVRE, undefined, 40),
    ],
  },
  {
    key: 'notificacoes',
    name: 'Notificações',
    desc: 'Mensagens de WhatsApp de alerta enviadas aos profissionais (sem telefone nem texto da mensagem).',
    columns: [
      c('alerta', 'Alerta', 'text', ALE, undefined, 14),
      c('paciente', 'Paciente', 'text', PAC, undefined, 13),
      c('destinatario', 'Destinatário', 'text', PRO),
      c('destinatario_enfermagem', 'Destinatário é enfermagem', 'bool', 'Sim = enviada à enfermagem; Não = ao médico.'),
      c('canal', 'Canal', 'text', 'Canal de envio.'),
      c('modelo', 'Modelo', 'text', 'Modelo (template) de mensagem usado.', undefined, 28),
      c('situacao', 'Situação', 'text', 'Situação do envio (SENT, FAILED, SKIPPED_TEST_MODE…).'),
      c('ambiente', 'Ambiente', 'text', 'Ambiente de envio.'),
      c('criada_em', 'Criada em', 'datetime', 'Quando a notificação foi gerada.'),
      c('enviada_em', 'Enviada em', 'datetime', 'Quando foi aceita pelo WhatsApp.'),
      c('entregue_em', 'Entregue em', 'datetime', 'Confirmação de entrega.'),
      c('lida_em', 'Lida em', 'datetime', 'Confirmação de leitura (se o destinatário permitir).'),
      c('tentativas_extras', 'Tentativas extras', 'int', 'Reenvios automáticos após falha.'),
      c('falha_escalada_em', 'Falha escalada em', 'datetime', 'Quando a falha de envio foi escalada.'),
    ],
  },
  {
    key: 'lembretes',
    name: 'Lembretes',
    desc: 'Lembretes de medição enviados ao paciente.',
    columns: [
      c('paciente', 'Paciente', 'text', PAC, undefined, 13),
      c('data', 'Data', 'date', 'Dia do lembrete.'),
      c('periodo', 'Período', 'text', 'Período lembrado.', PERIOD),
      c('modelo', 'Modelo', 'text', 'Modelo de mensagem.', undefined, 28),
      c('situacao', 'Situação', 'text', 'Situação do envio.'),
      c('ambiente', 'Ambiente', 'text', 'Ambiente de envio.'),
      c('criado_em', 'Criado em', 'datetime', 'Quando o lembrete foi gerado.'),
      c('enviado_em', 'Enviado em', 'datetime', 'Quando foi enviado.'),
    ],
  },
  {
    key: 'medicoes_perdidas',
    name: 'Medições perdidas',
    desc: 'Avisos à equipe quando o paciente não registrou a medição do período.',
    columns: [
      c('paciente', 'Paciente', 'text', PAC, undefined, 13),
      c('data', 'Data', 'date', 'Dia da medição não feita.'),
      c('periodo', 'Período', 'text', 'Período não registrado.', PERIOD),
      c('avisado', 'Profissional avisado', 'text', PRO),
      c('avisado_enfermagem', 'Avisado é enfermagem', 'bool', 'Sim = aviso foi para a enfermagem.'),
      c('situacao', 'Situação', 'text', 'Situação do aviso.'),
      c('enviado_em', 'Enviado em', 'datetime', 'Quando o aviso foi enviado.'),
      c('resolvido_em', 'Resolvido em', 'datetime', 'Quando a pendência foi resolvida.'),
      c('resolvido_por', 'Resolvido por', 'text', PRO),
    ],
  },
  {
    key: 'fotos',
    name: 'Fotos',
    desc: 'Metadados das fotos enviadas (a imagem e o caminho não são exportados).',
    columns: [
      c('paciente', 'Paciente', 'text', PAC, undefined, 13),
      c('medicao', 'Medição', 'text', MED, undefined, 14),
      c('tipo', 'Tipo', 'text', 'O que a foto mostra.', PHOTO),
      c('enviada_em', 'Enviada em', 'datetime', 'Data/hora do envio.'),
    ],
  },
  {
    key: 'profissionais',
    name: 'Profissionais',
    desc: 'Todos os usuários do painel, por código. Nome só na aba de identificação.',
    columns: [
      c('profissional', 'Profissional', 'text', PRO, undefined, 13),
      c('papel', 'Papel', 'role', 'Papel no sistema.'),
      c('especialidade', 'Especialidade', 'text', 'Especialidade informada no cadastro.'),
      c('situacao', 'Situação', 'text', 'Usuário ativo ou inativo.', ACTIVE),
      c('cadastrado_em', 'Cadastrado em', 'datetime', 'Data do cadastro do usuário.'),
    ],
  },
  {
    key: 'equipes',
    name: 'Equipes',
    desc: 'Composição de cada equipe médica.',
    columns: [
      c('equipe', 'Equipe', 'text', 'Número da equipe.'),
      c('situacao_equipe', 'Situação da equipe', 'text', 'Equipe ativa ou inativa.', ACTIVE),
      c('profissional', 'Profissional', 'text', PRO),
      c('papel_na_equipe', 'Papel na equipe', 'text', 'Função na equipe.', TEAM_ROLE),
      c('situacao_membro', 'Situação do membro', 'text', 'Vínculo ativo ou inativo.', ACTIVE),
    ],
  },
  {
    key: 'regras_clinicas',
    name: 'Regras clínicas',
    desc: 'Faixas verde/amarelo/vermelho vigentes NO MOMENTO da exportação (podem ter mudado durante o estudo — ver audit_logs).',
    columns: [
      c('ordem', 'Ordem', 'int', 'Ordem de exibição.'),
      c('metrica', 'Métrica', 'text', 'Identificador interno da métrica.'),
      c('descricao', 'Descrição', 'text', 'Nome da métrica.', undefined, 22),
      c('faixas', 'Faixas', 'text', 'Faixas em JSON: cada item tem status e limites min/max.', undefined, 60),
      c('pendente_validacao_medica', 'Pendente de validação médica', 'bool', 'Sim = limiar provisório (ver PONTOS_PENDENTES).'),
      c('nota_pendencia', 'Nota da pendência', 'text', 'Observação sobre a pendência.', undefined, 30),
      c('atualizada_em', 'Atualizada em', 'datetime', 'Última alteração da regra.'),
    ],
  },
  {
    key: 'identificacao_pacientes',
    name: 'ID pacientes (sigiloso)',
    identification: true,
    desc: 'CHAVE DE IDENTIFICAÇÃO. Apague esta aba antes de compartilhar a planilha.',
    columns: [
      c('paciente', 'Paciente', 'text', PAC, undefined, 13),
      c('nome', 'Nome', 'text', 'Nome do paciente.', undefined, 30),
      c('data_nascimento', 'Data de nascimento', 'date', 'Data de nascimento.'),
      c('telefone', 'Telefone', 'text', 'Telefone principal.', undefined, 16),
    ],
  },
  {
    key: 'identificacao_profissionais',
    name: 'ID profissionais (sigiloso)',
    identification: true,
    desc: 'CHAVE DE IDENTIFICAÇÃO. Apague esta aba antes de compartilhar a planilha.',
    columns: [
      c('profissional', 'Profissional', 'text', PRO, undefined, 13),
      c('nome', 'Nome', 'text', 'Nome do profissional.', undefined, 30),
      c('crm', 'CRM', 'text', 'CRM informado.'),
      c('papel', 'Papel', 'role', 'Papel no sistema.'),
    ],
  },
];

// ─── Conversão ──────────────────────────────────────────────────────────────

export interface StudyExportPayload {
  gerado_em?: string;
  parametros?: { incluir_teste?: boolean; incluir_arquivados?: boolean; identificado?: boolean };
  [sheet: string]: unknown;
}

const TYPE_LABEL: Record<StudyColumnType, string> = {
  text: 'Texto',
  int: 'Número inteiro',
  num: 'Número',
  bool: 'Sim/Não',
  date: 'Data',
  datetime: 'Data e hora',
  role: 'Texto (papel)',
};

/** Converte um valor do JSON no que vai para a célula, conforme a coluna. */
export function cellValue(col: StudyColumn, raw: unknown): XlsxValue {
  if (raw === null || raw === undefined || raw === '') return null;
  switch (col.type) {
    case 'bool':
      return raw === true ? 'Sim' : raw === false ? 'Não' : String(raw);
    case 'int':
    case 'num': {
      const n = typeof raw === 'number' ? raw : Number(raw);
      return Number.isFinite(n) ? n : String(raw);
    }
    case 'date':
    case 'datetime': {
      const serial = excelSerial(String(raw));
      return serial === null ? String(raw) : { kind: col.type, serial };
    }
    case 'role':
      return dbRoleLabelPt(String(raw));
    default: {
      const text = typeof raw === 'string' ? raw : String(raw);
      return col.values?.[text] ?? text;
    }
  }
}

function rowsOf(payload: StudyExportPayload, key: string): Record<string, unknown>[] {
  const list = payload[key];
  return Array.isArray(list) ? (list as Record<string, unknown>[]) : [];
}

/** Abas que entram nesta exportação (as de identificação só se vieram no JSON). */
export function sheetsFor(payload: StudyExportPayload): StudySheet[] {
  return STUDY_SHEETS.filter((s) => s.derived || !s.identification || Array.isArray(payload[s.key]));
}

// ─── Resumo por paciente (aba derivada) ─────────────────────────────────────

type Row = Record<string, unknown>;

function groupBy(rows: Row[], key: string): Map<string, Row[]> {
  const m = new Map<string, Row[]>();
  for (const r of rows) {
    const k = r[key];
    if (typeof k !== 'string') continue;
    const arr = m.get(k);
    if (arr) arr.push(r);
    else m.set(k, [r]);
  }
  return m;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Mediana (1 casa decimal); null se não houver valores. */
export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const m = s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
  return Math.round(m * 10) / 10;
}

/** "Hoje" da conta de adesão = dia em que a exportação foi gerada (reproduzível). */
function referenceDate(payload: StudyExportPayload): Date | undefined {
  const m = payload.gerado_em && /^(\d{4}-\d{2}-\d{2})/.exec(payload.gerado_em);
  return m ? new Date(`${m[1]}T00:00:00Z`) : undefined;
}

/**
 * Uma linha por paciente, cruzando as outras abas pelo código do paciente.
 * Linhas no formato cru da RPC (códigos e booleanos), para passarem pela mesma
 * conversão (`cellValue`) das demais abas.
 */
export function buildPatientSummary(payload: StudyExportPayload): Row[] {
  const ref = referenceDate(payload);
  const medicoes = groupBy(rowsOf(payload, 'medicoes'), 'paciente');
  const alertas = groupBy(rowsOf(payload, 'alertas'), 'paciente');
  const acoes = groupBy(rowsOf(payload, 'acoes'), 'paciente');
  const recontatos = groupBy(rowsOf(payload, 'recontatos'), 'paciente');
  const notificacoes = groupBy(rowsOf(payload, 'notificacoes'), 'paciente');
  const perdidas = groupBy(rowsOf(payload, 'medicoes_perdidas'), 'paciente');
  const fotos = groupBy(rowsOf(payload, 'fotos'), 'paciente');
  const av30 = groupBy(rowsOf(payload, 'avaliacao_30d'), 'paciente');

  return rowsOf(payload, 'pacientes').map((p) => {
    const code = String(p.paciente);
    const meds = medicoes.get(code) ?? [];
    const alts = alertas.get(code) ?? [];
    const count = (rows: Row[], pred: (r: Row) => boolean) => rows.filter(pred).length;

    const adesao = typeof p.data_alta === 'string'
      ? computeAdherence(
          p.data_alta,
          p.regra_janela === 'DIA_SEGUINTE',
          meds.map((m) => ({
            temperature: num(m.temperatura),
            oxygen_saturation: num(m.spo2),
            systolic_pressure: num(m.pa_sistolica),
            diastolic_pressure: num(m.pa_diastolica),
            heart_rate: num(m.frequencia_cardiaca),
            pain_level: num(m.dor),
            dyspnea_level: num(m.dispneia),
            water_intake_ok: typeof m.ingestao_agua_ok === 'boolean' ? m.ingestao_agua_ok : null,
          })),
          ref,
        )
      : null;

    // Última avaliação de 30 dias (a RPC ordena por data).
    const ultima30 = (av30.get(code) ?? []).at(-1);

    return {
      paciente: code,
      coorte: p.coorte,
      sexo: p.sexo,
      idade_na_cirurgia: p.idade_na_cirurgia,
      imc: p.imc,
      comorbidades: p.comorbidades,
      tipo_cirurgia: p.tipo_cirurgia,
      hospital: p.hospital,
      equipe: p.equipe,
      data_alta: p.data_alta,
      dias_internacao: p.dias_internacao,

      janela_encerrada: adesao?.monitoringWindowClosed ?? null,
      dias_contados: adesao?.effectiveDays ?? null,
      coletas_esperadas: adesao?.expectedCollections ?? null,
      coletas_realizadas: meds.length,
      adesao_pct: adesao?.adherencePct ?? null,
      atingiu_meta_adesao: adesao?.meetsAdherenceTarget ?? null,
      completude_pct: adesao?.completenessPct ?? null,
      perda_seguimento: adesao?.lostToFollowUp ?? null,
      medicoes_perdidas_avisadas: (perdidas.get(code) ?? []).length,
      medicoes_amarelas: count(meds, (m) => m.status_clinico === 'YELLOW'),
      medicoes_vermelhas: count(meds, (m) => m.status_clinico === 'RED'),
      fotos_enviadas: (fotos.get(code) ?? []).length,

      alertas_total: alts.length,
      alertas_amarelos: count(alts, (a) => a.severidade_algoritmo === 'YELLOW'),
      alertas_vermelhos: count(alts, (a) => a.severidade_algoritmo === 'RED'),
      alertas_escalados: count(alts, (a) => a.escalado_em != null),
      alertas_escalados_auto: count(alts, (a) => a.escalonamento_automatico === true),
      alertas_vermelho_efetivo: count(alts, (a) => a.severidade_efetiva === 'RED'),
      alertas_atendidos: count(alts, (a) => a.situacao_atendimento === 'ATTENDED'),
      alertas_ignorados: count(alts, (a) => a.situacao_atendimento === 'IGNORED'),
      alertas_em_aberto: count(alts, (a) => a.situacao_atendimento === 'PENDING' || a.situacao_atendimento === 'IN_ANALYSIS'),
      mediana_min_primeira_acao: median(alts.map((a) => num(a.minutos_ate_primeira_acao)).filter((v): v is number => v !== null)),
      mediana_min_finalizar: median(alts.map((a) => num(a.minutos_ate_finalizar)).filter((v): v is number => v !== null)),
      contatos_enfermagem: count(acoes.get(code) ?? [], (e) => e.evento === 'CONTACT'),
      recontatos_realizados: count(recontatos.get(code) ?? [], (r) => r.situacao === 'DONE'),
      notificacoes_enviadas: (notificacoes.get(code) ?? []).length,

      avaliacao_30d_feita: ultima30 !== undefined,
      procurou_pronto_atendimento: ultima30?.procurou_pronto_atendimento ?? null,
      reinternado: ultima30?.reinternado ?? null,
      avaliacao_nao_programada: ultima30?.avaliacao_nao_programada ?? null,
      sintomas_persistentes: ultima30?.sintomas_persistentes ?? null,
      satisfacao_geral: ultima30?.satisfacao_geral ?? null,
      paciente_teste: p.paciente_teste,
      arquivado: p.arquivado_em != null,
    };
  });
}

/** Formata 'AAAA-MM-DDTHH:MM:SS' como 'dd/mm/aaaa hh:mm' (para o Leia-me). */
function brDateTime(iso: string | undefined): string {
  const m = iso && /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  return m ? `${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]}` : iso ?? '';
}

/** Monta todas as abas da planilha: Leia-me, Dicionário e os dados. */
export function buildStudyWorkbook(raw: StudyExportPayload): XlsxSheet[] {
  const payload: StudyExportPayload = { ...raw, resumo_pacientes: buildPatientSummary(raw) };
  const sheets = sheetsFor(payload);
  const p = payload.parametros ?? {};
  const yn = (b: boolean | undefined) => (b ? 'Sim' : 'Não');

  const readme: XlsxSheet = {
    name: 'Leia-me',
    header: ['Item', 'Valor'],
    widths: [30, 100],
    rows: [
      ['Gerado em', `${brDateTime(payload.gerado_em)} (horário de Brasília)`],
      ['Inclui pacientes de teste', yn(p.incluir_teste)],
      ['Inclui pacientes arquivados', yn(p.incluir_arquivados)],
      ['Exportação identificada', p.identificado ? 'SIM — contém abas sigilosas com nome e telefone' : 'Não'],
      ['', ''],
      ['Por onde começar', 'A aba "Resumo por paciente" já traz tudo cruzado numa linha por paciente (perfil, adesão, alertas, tempos e desfechos de 30 dias). Selecione-a e use Inserir > Tabela dinâmica.'],
      ['Data de referência da adesão', 'Adesão, dias contados e janela encerrada foram calculados no dia em que a planilha foi gerada. Pacientes ainda em monitoramento aparecem com "Janela encerrada = Não".'],
      ['Como ligar as abas', 'Use as colunas Paciente (P-…), Alerta (A-…), Medição (M-…) e Profissional (PRO-…). Os códigos são estáveis: o mesmo paciente tem o mesmo código em qualquer exportação.'],
      ['Pseudonimização', 'Nome, CPF, telefone, data de nascimento, link de acesso e fotos não saem nas abas de dados. A idade é calculada na data da cirurgia.'],
      ['Texto livre', 'Observações, motivos e resumos foram digitados por profissionais e podem conter nomes. Revise antes de compartilhar fora da equipe do estudo.'],
      ['Horários', 'Todas as datas e horas estão no horário de Brasília.'],
      ['Severidade', 'Severidade (algoritmo) é o que a regra calculou; Severidade efetiva considera também o escalonamento feito por profissional.'],
      ['Dicionário', 'A aba Dicionário descreve cada coluna e os valores possíveis.'],
      ['', ''],
      ...sheets.map((s): XlsxValue[] => [`Aba: ${s.name}`, `${rowsOf(payload, s.key).length} linha(s) — ${s.desc}`]),
    ],
  };

  const dictionary: XlsxSheet = {
    name: 'Dicionário',
    header: ['Aba', 'Coluna', 'Tipo', 'Descrição', 'Valores possíveis'],
    widths: [24, 30, 16, 90, 60],
    rows: sheets.flatMap((s) =>
      s.columns.map((col): XlsxValue[] => [
        s.name,
        col.header,
        TYPE_LABEL[col.type],
        col.desc,
        col.values ? Object.values(col.values).join('; ') : col.type === 'bool' ? 'Sim; Não' : '',
      ]),
    ),
  };

  const data: XlsxSheet[] = sheets.map((s) => ({
    name: s.name,
    header: s.columns.map((col) => col.header),
    widths: s.columns.map((col) => col.width ?? Math.min(Math.max(col.header.length + 2, 12), 40)),
    rows: rowsOf(payload, s.key).map((row) => s.columns.map((col) => cellValue(col, row[col.key]))),
  }));

  return [readme, dictionary, ...data];
}

/** Total de pacientes no pacote (para a mensagem de sucesso da tela). */
export function studyPatientCount(payload: StudyExportPayload): number {
  return rowsOf(payload, 'pacientes').length;
}
