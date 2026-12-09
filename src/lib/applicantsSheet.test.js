/** Unit tests for lib/applicantsSheet.js parseApplicants. */
import { describe, expect, it } from 'vitest';
import { parseApplicants, parseCsv } from './applicantsSheet.js';

describe('parseApplicants', () => {
  it('maps columns by header name in any order and numbers rows from 1', () => {
    const { applicants } = parseApplicants([
      ['Notes', ' applicant ', 'Ironman Type', 'Time (24:00 + Time Zone)', 'Referral'],
      ['hi', ' Bob ', 'Grey', '18:00 EST', 'Alice'],
    ]);
    expect(applicants).toEqual([
      {
        row: 2,
        applicant: 'Bob',
        referral: 'Alice',
        ironmanType: 'Grey',
        reachedOut: '',
        reachedOutBy: '',
        time: '18:00 EST',
        notes: 'hi',
      },
    ]);
  });

  it('tolerates a missing optional column and ignores unknown headers', () => {
    const { applicants } = parseApplicants([
      ['Applicant', 'Column 1', '', 'Reached Out To?'],
      ['Zed', 'junk', 'junk', 'Yes'],
    ]);
    expect(applicants[0]).toMatchObject({ applicant: 'Zed', reachedOut: 'Yes', notes: '' });
    expect(applicants[0]).not.toHaveProperty('Column 1');
  });

  it('skips blank-applicant rows but keeps real sheet row numbers', () => {
    const { applicants } = parseApplicants([
      ['Applicant', 'Notes'],
      ['', 'filler'],
      ['A', ''],
      [],
      ['B'],
    ]);
    expect(applicants.map((a) => [a.row, a.applicant])).toEqual([
      [3, 'A'],
      [5, 'B'],
    ]);
  });

  it('returns no applicants for an empty sheet', () => {
    expect(parseApplicants([])).toEqual({ applicants: [] });
    expect(parseApplicants(undefined)).toEqual({ applicants: [] });
  });
});

describe('parseCsv', () => {
  it('splits plain rows on LF and CRLF, with or without a trailing newline', () => {
    expect(parseCsv('a,b\nc,d\n')).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
    expect(parseCsv('a,b\r\nc,d')).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
  });
  it('handles quoted commas, escaped quotes and newlines inside quotes', () => {
    expect(parseCsv('"a,1","say ""hi""","x\r\ny"\n')).toEqual([['a,1', 'say "hi"', 'x\r\ny']]);
  });
  it('keeps empty fields, including a trailing one', () => {
    expect(parseCsv('a,,\n,b,')).toEqual([
      ['a', '', ''],
      ['', 'b', ''],
    ]);
  });
});
