/**
 * Adesão e completude (protocolo 5.11 — desfecho PRIMÁRIO do estudo).
 *
 * A conta (meta de 80%, completude, perda de seguimento) mora em
 * lib/adherence.ts — fonte única, também usada pelo "Resumo por paciente" da
 * exportação do estudo. Este service só busca os dados e aplica a conta.
 */
import { computeAdherence, type RecordCoreFields } from '../lib/adherence';
import { supabase } from '../lib/supabase';

export interface PatientAdherence {
  patientId: string;
  name: string;
  monitoringWindowClosed: boolean;
  effectiveDays: number;
  expectedCollections: number;
  actualCollections: number;
  adherencePct: number;
  meetsAdherenceTarget: boolean;
  completenessPct: number;
  lostToFollowUp: boolean;
}

export interface AdherenceSummary {
  totalPatients: number;
  meetingTarget: number;
  avgAdherencePct: number;
  avgCompletenessPct: number;
  lostToFollowUpCount: number;
}

type RecordRow = RecordCoreFields & { patient_id: string };

export const adherenceService = {
  /** Adesão/completude por paciente (RLS já limita ao escopo do usuário). */
  async getPatientAdherence(): Promise<PatientAdherence[]> {
    const { data: patients, error } = await supabase
      .from('patients')
      .select('id, name, hospital_discharge_date, status, monitoring_starts_next_day')
      .eq('status', 'ACTIVE')
      .is('deleted_at', null)
      .not('hospital_discharge_date', 'is', null);
    if (error) throw new Error(error.message);
    const list = (patients ?? []) as Array<{
      id: string;
      name: string;
      hospital_discharge_date: string;
      monitoring_starts_next_day?: boolean;
    }>;
    if (list.length === 0) return [];

    const { data: records, error: recErr } = await supabase
      .from('vital_sign_records')
      .select(
        'patient_id, temperature, oxygen_saturation, systolic_pressure, diastolic_pressure, heart_rate, pain_level, dyspnea_level, water_intake_ok',
      )
      .in('patient_id', list.map((p) => p.id));
    if (recErr) throw new Error(recErr.message);
    const byPatient = new Map<string, RecordRow[]>();
    for (const r of (records ?? []) as RecordRow[]) {
      const arr = byPatient.get(r.patient_id) ?? [];
      arr.push(r);
      byPatient.set(r.patient_id, arr);
    }

    return list.map((p): PatientAdherence => ({
      patientId: p.id,
      name: p.name,
      ...computeAdherence(p.hospital_discharge_date, p.monitoring_starts_next_day ?? false, byPatient.get(p.id) ?? []),
    }));
  },

  summarize(rows: PatientAdherence[]): AdherenceSummary {
    if (rows.length === 0) {
      return { totalPatients: 0, meetingTarget: 0, avgAdherencePct: 0, avgCompletenessPct: 0, lostToFollowUpCount: 0 };
    }
    const meetingTarget = rows.filter((r) => r.meetsAdherenceTarget).length;
    const lostToFollowUpCount = rows.filter((r) => r.lostToFollowUp).length;
    const avgAdherencePct = Math.round(rows.reduce((s, r) => s + r.adherencePct, 0) / rows.length);
    const avgCompletenessPct = Math.round(rows.reduce((s, r) => s + r.completenessPct, 0) / rows.length);
    return { totalPatients: rows.length, meetingTarget, avgAdherencePct, avgCompletenessPct, lostToFollowUpCount };
  },
};
