/**
 * Adesão e completude de UM paciente (protocolo 5.11 — desfecho PRIMÁRIO) —
 * função PURA, fonte única da conta.
 *
 * Usada pela tela/CSV de Adesão (services/adherenceService.ts) e pelo
 * "Resumo por paciente" da exportação do estudo (lib/studyExport.ts). Antes
 * desta extração a conta vivia dentro do service; a exportação precisava do
 * mesmo número, e duas cópias da regra divergiriam na primeira mudança.
 *
 * Adesão = coletas enviadas / coletas esperadas (2×/dia × dias decorridos,
 * até o teto de 10 dias). Meta do protocolo: ≥80% (20 coletas em 10 dias).
 * Completude = % dos campos centrais preenchidos nas medições enviadas
 * (proxy operacional — o wizard já exige os campos por período, então baixa
 * completude normalmente indica registro antigo/parcial).
 *
 * ASSUNÇÃO (documentar/confirmar com o time do estudo — sem definição
 * numérica exata no protocolo): "perda de seguimento" = janela de 10 dias
 * encerrada com adesão < 50%. Ver docs/PONTOS_PENDENTES.md.
 */
import { daysSinceDischarge } from '@vitalsync/shared';
import { adherenceWindow } from './adherenceWindow';

export const ADHERENCE_TARGET_PCT = 80;
export const LOST_TO_FOLLOWUP_THRESHOLD_PCT = 50;

/** Campos centrais de uma medição (nomes das colunas de vital_sign_records). */
export interface RecordCoreFields {
  temperature: number | null;
  oxygen_saturation: number | null;
  systolic_pressure: number | null;
  diastolic_pressure: number | null;
  heart_rate: number | null;
  pain_level: number | null;
  dyspnea_level: number | null;
  water_intake_ok: boolean | null;
}

export const CORE_FIELDS: Array<keyof RecordCoreFields> = [
  'temperature',
  'oxygen_saturation',
  'systolic_pressure',
  'diastolic_pressure',
  'heart_rate',
  'pain_level',
  'dyspnea_level',
  'water_intake_ok',
];

export function recordCompleteness(r: RecordCoreFields): number {
  const filled = CORE_FIELDS.filter((f) => r[f] != null).length;
  return (filled / CORE_FIELDS.length) * 100;
}

export interface AdherenceResult {
  monitoringWindowClosed: boolean;
  effectiveDays: number;
  expectedCollections: number;
  actualCollections: number;
  adherencePct: number;
  meetsAdherenceTarget: boolean;
  completenessPct: number;
  lostToFollowUp: boolean;
}

/**
 * @param dischargeDate data da alta ('AAAA-MM-DD'), a alta REAL.
 * @param startsNextDay regra da janela do paciente (monitoring_starts_next_day).
 * @param records medições do paciente.
 * @param reference "hoje" da conta (padrão: hoje). A exportação passa a data
 *   em que foi gerada, para a planilha ser reproduzível.
 */
export function computeAdherence(
  dischargeDate: string,
  startsNextDay: boolean,
  records: RecordCoreFields[],
  reference?: Date,
): AdherenceResult {
  const dsd = daysSinceDischarge(new Date(dischargeDate), reference);
  const { effectiveDays, closed: monitoringWindowClosed } = adherenceWindow(dsd, startsNextDay);
  const expectedCollections = effectiveDays * 2;
  const actualCollections = records.length;
  const adherencePct = expectedCollections > 0
    ? Math.min(100, Math.round((actualCollections / expectedCollections) * 100))
    : 0;
  const completenessPct = actualCollections > 0
    ? Math.round(records.reduce((sum, r) => sum + recordCompleteness(r), 0) / actualCollections)
    : 0;
  return {
    monitoringWindowClosed,
    effectiveDays,
    expectedCollections,
    actualCollections,
    adherencePct,
    meetsAdherenceTarget: adherencePct >= ADHERENCE_TARGET_PCT,
    completenessPct,
    lostToFollowUp: monitoringWindowClosed && adherencePct < LOST_TO_FOLLOWUP_THRESHOLD_PCT,
  };
}
