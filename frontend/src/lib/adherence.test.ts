import { describe, expect, it } from 'vitest';
import { computeAdherence, recordCompleteness, type RecordCoreFields } from './adherence';

const full: RecordCoreFields = {
  temperature: 36.5, oxygen_saturation: 97, systolic_pressure: 120, diastolic_pressure: 80,
  heart_rate: 80, pain_level: 2, dyspnea_level: 0, water_intake_ok: true,
};
const ref = (d: string) => new Date(`${d}T00:00:00Z`);

describe('computeAdherence', () => {
  it('regra nova: janela fecha depois do dia 10 após a alta', () => {
    const r = computeAdherence('2026-11-03', true, Array(16).fill(full), ref('2026-11-14'));
    expect(r).toMatchObject({ effectiveDays: 10, monitoringWindowClosed: true, expectedCollections: 20, adherencePct: 80, meetsAdherenceTarget: true });
  });

  it('regra antiga: dia da alta já conta', () => {
    expect(computeAdherence('2026-11-03', false, [], ref('2026-11-03')).effectiveDays).toBe(1);
    expect(computeAdherence('2026-11-03', true, [], ref('2026-11-03')).effectiveDays).toBe(0);
  });

  it('perda de seguimento só com janela encerrada e adesão < 50%', () => {
    expect(computeAdherence('2026-11-03', true, Array(9).fill(full), ref('2026-11-20')).lostToFollowUp).toBe(true);
    expect(computeAdherence('2026-11-03', true, Array(9).fill(full), ref('2026-11-08')).lostToFollowUp).toBe(false);
  });

  it('completude é a média dos campos centrais', () => {
    expect(recordCompleteness(full)).toBe(100);
    const half = { ...full, temperature: null, oxygen_saturation: null, heart_rate: null, pain_level: null };
    expect(computeAdherence('2026-11-03', true, [full, half], ref('2026-11-20')).completenessPct).toBe(75);
  });
});
