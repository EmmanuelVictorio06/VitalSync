/**
 * Exportação do estudo: conversão de valores, montagem das abas e CONTRATO
 * com a RPC `admin_export_study_data`.
 *
 * O contrato lê a migration viva da RPC (mesma técnica de
 * alertTrigger.contract.test.ts): toda chave de coluna declarada em
 * STUDY_SHEETS precisa existir como alias (`as <chave>`) no SQL, e todo alias
 * do SQL precisa estar declarado aqui. Assim uma coluna nova no banco não some
 * em silêncio da planilha, e uma coluna renomeada não vira coluna vazia.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  STUDY_SHEETS,
  buildPatientSummary,
  buildStudyWorkbook,
  cellValue,
  median,
  sheetsFor,
  type StudyColumn,
} from './studyExport';

/** Abas que vêm da RPC (a derivada é calculada no front). */
const DA_RPC = STUDY_SHEETS.filter((s) => !s.derived);

const MIGRATIONS_DIR = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));

function rpcSql(): string {
  const arquivos = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  const viva = arquivos
    .filter((f) =>
      /create\s+(or\s+replace\s+)?function\s+public\.admin_export_study_data\b/.test(
        readFileSync(MIGRATIONS_DIR + f, 'utf8'),
      ),
    )
    .pop();
  if (!viva) throw new Error('Nenhuma migration define public.admin_export_study_data');
  return readFileSync(MIGRATIONS_DIR + viva, 'utf8');
}

describe('contrato SQL ↔ STUDY_SHEETS', () => {
  const sql = rpcSql()
    .split('\n')
    .map((l) => l.replace(/--.*$/, ''))
    .join('\n');
  const aliases = new Set([...sql.matchAll(/\bas[ \t]+([a-z_][a-z0-9_]*)\b/g)].map((m) => m[1]));
  // Aliases internos que não viram coluna.
  const internos = new Set(['primeira_acao_em']);

  it('o parser achou os aliases (sanidade)', () => {
    expect(aliases.size).toBeGreaterThan(50);
  });

  it('toda aba declarada sai da RPC', () => {
    for (const s of DA_RPC) expect(sql, `aba ${s.key}`).toContain(`'${s.key}'`);
  });

  it('toda coluna declarada existe no SQL', () => {
    const faltando = DA_RPC.flatMap((s) => s.columns.map((c) => `${s.key}.${c.key}`)).filter(
      (k) => !aliases.has(k.split('.')[1]),
    );
    expect(faltando).toEqual([]);
  });

  it('toda coluna do SQL está declarada no TS', () => {
    const declaradas = new Set(DA_RPC.flatMap((s) => s.columns.map((c) => c.key)));
    const sobrando = [...aliases].filter((a) => !declaradas.has(a) && !internos.has(a));
    expect(sobrando).toEqual([]);
  });
});

describe('STUDY_SHEETS', () => {
  it('nomes de aba únicos e dentro do limite do Excel', () => {
    const nomes = STUDY_SHEETS.map((s) => s.name);
    expect(new Set(nomes).size).toBe(nomes.length);
    for (const n of nomes) expect(n.length).toBeLessThanOrEqual(31);
  });

  it('colunas únicas dentro de cada aba', () => {
    for (const s of STUDY_SHEETS) {
      const keys = s.columns.map((c) => c.key);
      expect(new Set(keys).size, s.key).toBe(keys.length);
    }
  });
});

const col = (type: StudyColumn['type'], values?: Record<string, string>): StudyColumn => ({
  key: 'k',
  header: 'K',
  type,
  desc: '',
  values,
});

describe('cellValue', () => {
  it('traduz códigos e deixa passar o desconhecido', () => {
    expect(cellValue(col('text', { RED: 'Vermelho' }), 'RED')).toBe('Vermelho');
    expect(cellValue(col('text', { RED: 'Vermelho' }), 'NOVO')).toBe('NOVO');
  });

  it('booleano vira Sim/Não e vazio vira célula vazia', () => {
    expect(cellValue(col('bool'), true)).toBe('Sim');
    expect(cellValue(col('bool'), false)).toBe('Não');
    expect(cellValue(col('bool'), null)).toBeNull();
    expect(cellValue(col('text'), '')).toBeNull();
  });

  it('número e data viram tipos da planilha', () => {
    expect(cellValue(col('num'), '26.9')).toBe(26.9);
    expect(cellValue(col('date'), '2026-11-04')).toEqual({ kind: 'date', serial: 46330 });
    expect(cellValue(col('datetime'), '2026-11-04T12:00:00')).toEqual({ kind: 'datetime', serial: 46330.5 });
    expect(cellValue(col('datetime'), 'lixo')).toBe('lixo');
  });

  it('papel do banco vira rótulo PT-BR', () => {
    expect(cellValue(col('role'), 'NURSING_PROFESSIONAL')).not.toBe('NURSING_PROFESSIONAL');
  });
});

describe('buildStudyWorkbook', () => {
  const payload = {
    gerado_em: '2026-12-01T15:09:05',
    parametros: { incluir_teste: false, incluir_arquivados: false, identificado: false },
    pacientes: [{ paciente: 'P-1', sexo: 'M', imc: 26.9, data_alta: '2026-11-03', paciente_teste: false }],
    acoes: [{ alerta: 'A-1', evento: 'ESCALATED', origem: 'Profissional' }],
  };

  it('abre com Leia-me e Dicionário e não traz abas de identificação', () => {
    const abas = buildStudyWorkbook(payload);
    expect(abas[0].name).toBe('Leia-me');
    expect(abas[1].name).toBe('Dicionário');
    expect(abas[2].name).toBe('Resumo por paciente');
    expect(abas.some((a) => a.name.includes('sigiloso'))).toBe(false);
    expect(abas[0].rows[0][1]).toBe('01/12/2026 15:09 (horário de Brasília)');
  });

  it('linha de dados segue a ordem das colunas e converte valores', () => {
    const pac = buildStudyWorkbook(payload).find((a) => a.name === 'Pacientes')!;
    const iSexo = pac.header.indexOf('Sexo');
    const iAlta = pac.header.indexOf('Data da alta');
    expect(pac.rows[0][0]).toBe('P-1');
    expect(pac.rows[0][iSexo]).toBe('Masculino');
    expect(pac.rows[0][iAlta]).toEqual({ kind: 'date', serial: 46329 });
    const acoes = buildStudyWorkbook(payload).find((a) => a.name === 'Ações')!;
    expect(acoes.rows[0][acoes.header.indexOf('Evento')]).toBe('Escalado ao médico');
  });

  it('aba sem dados sai só com cabeçalho', () => {
    const med = buildStudyWorkbook(payload).find((a) => a.name === 'Medições')!;
    expect(med.rows).toEqual([]);
    expect(med.header.length).toBeGreaterThan(10);
  });

  it('identificação só entra quando a RPC mandou', () => {
    const id = { ...payload, identificacao_pacientes: [], identificacao_profissionais: [] };
    expect(sheetsFor(payload).some((s) => s.identification)).toBe(false);
    expect(sheetsFor(id).filter((s) => s.identification)).toHaveLength(2);
  });

  it('dicionário tem uma linha por coluna exportada', () => {
    const dic = buildStudyWorkbook(payload)[1];
    const total = sheetsFor(payload).reduce((n, s) => n + s.columns.length, 0);
    expect(dic.rows).toHaveLength(total);
  });
});

describe('median', () => {
  it('ímpar, par e vazio', () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([10, 1, 4, 2])).toBe(3);
    expect(median([])).toBeNull();
  });
});

describe('buildPatientSummary', () => {
  const base = {
    gerado_em: '2026-11-20T10:00:00', // janela já encerrada para alta em 03/11
    pacientes: [
      { paciente: 'P-1', sexo: 'M', data_alta: '2026-11-03', regra_janela: 'DIA_SEGUINTE', arquivado_em: null },
      { paciente: 'P-2', sexo: 'F', data_alta: null, regra_janela: 'DIA_DA_ALTA' },
    ],
    medicoes: [
      ...Array.from({ length: 18 }, () => ({ paciente: 'P-1', status_clinico: 'GREEN', temperatura: 36.5 })),
      { paciente: 'P-1', status_clinico: 'YELLOW', temperatura: 38.1 },
      { paciente: 'P-1', status_clinico: 'RED', temperatura: 39 },
    ],
    alertas: [
      { paciente: 'P-1', severidade_algoritmo: 'YELLOW', severidade_efetiva: 'RED', escalado_em: '2026-11-05T08:00:00',
        situacao_atendimento: 'ATTENDED', minutos_ate_primeira_acao: 10, minutos_ate_finalizar: 60 },
      { paciente: 'P-1', severidade_algoritmo: 'RED', severidade_efetiva: 'RED', escalado_em: null,
        situacao_atendimento: 'PENDING', minutos_ate_primeira_acao: 30, minutos_ate_finalizar: null },
    ],
    acoes: [{ paciente: 'P-1', evento: 'CONTACT' }, { paciente: 'P-1', evento: 'ESCALATED' }],
    avaliacao_30d: [{ paciente: 'P-1', reinternado: false, satisfacao_geral: 5 }],
  };

  it('cruza as abas numa linha por paciente', () => {
    const [p1] = buildPatientSummary(base);
    expect(p1).toMatchObject({
      paciente: 'P-1',
      janela_encerrada: true,
      dias_contados: 10,
      coletas_esperadas: 20,
      coletas_realizadas: 20,
      adesao_pct: 100,
      atingiu_meta_adesao: true,
      perda_seguimento: false,
      medicoes_amarelas: 1,
      medicoes_vermelhas: 1,
      alertas_total: 2,
      alertas_amarelos: 1,
      alertas_vermelhos: 1,
      alertas_escalados: 1,
      alertas_vermelho_efetivo: 2,
      alertas_atendidos: 1,
      alertas_em_aberto: 1,
      mediana_min_primeira_acao: 20,
      mediana_min_finalizar: 60,
      contatos_enfermagem: 1,
      avaliacao_30d_feita: true,
      reinternado: false,
      satisfacao_geral: 5,
      arquivado: false,
    });
  });

  it('paciente sem alta nem dados sai com adesão vazia e contagens zeradas', () => {
    const p2 = buildPatientSummary(base)[1]!;
    expect(p2.adesao_pct).toBeNull();
    expect(p2.alertas_total).toBe(0);
    expect(p2.mediana_min_primeira_acao).toBeNull();
    expect(p2.avaliacao_30d_feita).toBe(false);
  });

  it('cada chave do resumo tem coluna declarada (e vice-versa)', () => {
    const declaradas = STUDY_SHEETS.find((s) => s.key === 'resumo_pacientes')!.columns.map((c) => c.key).sort();
    expect(Object.keys(buildPatientSummary(base)[0]!).sort()).toEqual(declaradas);
  });
});
