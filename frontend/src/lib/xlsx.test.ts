import { describe, expect, it } from 'vitest';
import { buildXlsx, columnName, crc32, excelSerial, sheetName, xmlEscape, zipStore } from './xlsx';

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Lê de volta um ZIP "store": nome → conteúdo. Confere CRC de cada arquivo. */
function unzip(zip: Uint8Array): Map<string, string> {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const eocd = zip.length - 22;
  expect(v.getUint32(eocd, true)).toBe(0x06054b50);
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const out = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    expect(v.getUint32(p, true)).toBe(0x02014b50);
    const crc = v.getUint32(p + 16, true);
    const size = v.getUint32(p + 20, true);
    const nameLen = v.getUint16(p + 28, true);
    const local = v.getUint32(p + 42, true);
    const name = dec.decode(zip.subarray(p + 46, p + 46 + nameLen));
    const localNameLen = v.getUint16(local + 26, true);
    const data = zip.subarray(local + 30 + localNameLen, local + 30 + localNameLen + size);
    expect(crc32(data)).toBe(crc);
    out.set(name, dec.decode(data));
    p += 46 + nameLen;
  }
  return out;
}

describe('crc32', () => {
  it('bate com o valor de referência', () => {
    expect(crc32(enc.encode('123456789'))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array())).toBe(0);
  });
});

describe('zipStore', () => {
  it('gera um ZIP legível, com nomes UTF-8', () => {
    const files = unzip(zipStore([
      { name: 'a.txt', data: enc.encode('olá') },
      { name: 'pasta/ç.xml', data: enc.encode('<x/>') },
    ]));
    expect([...files.keys()]).toEqual(['a.txt', 'pasta/ç.xml']);
    expect(files.get('a.txt')).toBe('olá');
  });
});

describe('excelSerial', () => {
  it('converte data e data-hora sem mexer em fuso', () => {
    expect(excelSerial('1900-03-01')).toBe(61);
    expect(excelSerial('2026-11-04')).toBe(46330);
    expect(excelSerial('2026-11-04T12:00:00')).toBe(46330.5);
    expect(excelSerial('2026-11-04T06:00')).toBe(46330.25);
  });

  it('recusa texto que não é data', () => {
    expect(excelSerial('2026-02-30')).toBeNull();
    expect(excelSerial('ontem')).toBeNull();
    expect(excelSerial('')).toBeNull();
    expect(excelSerial(null)).toBeNull();
  });
});

describe('helpers', () => {
  it('nomeia colunas como o Excel', () => {
    expect([0, 25, 26, 27, 51, 52, 701, 702].map(columnName)).toEqual(['A', 'Z', 'AA', 'AB', 'AZ', 'BA', 'ZZ', 'AAA']);
  });

  it('escapa XML e remove caracteres de controle', () => {
    expect(xmlEscape('a & b <c> "d"\u0001')).toBe('a &amp; b &lt;c&gt; &quot;d&quot;');
  });

  it('limpa nome de aba', () => {
    expect(sheetName('A/B:C?')).toBe('A B C');
    expect(sheetName('x'.repeat(40))).toHaveLength(31);
  });
});

describe('buildXlsx', () => {
  it('monta workbook com abas, estilos e células tipadas', () => {
    const files = unzip(buildXlsx([
      {
        name: 'Dados',
        header: ['Nome', 'Idade', 'Quando'],
        rows: [
          ['Ana & Bia', 30, { kind: 'datetime', serial: 46330.5 }],
          [null, undefined, ''],
        ],
      },
      { name: 'Dados', header: ['Só cabeçalho'], rows: [] },
    ]));

    expect(files.has('[Content_Types].xml')).toBe(true);
    expect(files.has('xl/styles.xml')).toBe(true);
    const wb = files.get('xl/workbook.xml')!;
    expect(wb).toContain('name="Dados"');
    expect(wb).toContain('name="Dados (2)"');

    const s1 = files.get('xl/worksheets/sheet1.xml')!;
    expect(s1).toContain('<c r="A1" t="inlineStr" s="1">');
    expect(s1).toContain('Ana &amp; Bia');
    expect(s1).toContain('<c r="B2"><v>30</v></c>');
    expect(s1).toContain('<c r="C2" s="3"><v>46330.5</v></c>');
    expect(s1).toContain('<row r="3"></row>'); // linha vazia não gera célula
    expect(s1).toContain('state="frozen"');
  });

  it('exige pelo menos uma aba', () => {
    expect(() => buildXlsx([])).toThrow();
  });
});
