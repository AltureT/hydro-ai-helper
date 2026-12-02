import { toProblemInfo } from '../../../frontend/student/types';

describe('toProblemInfo', () => {
  it('reads the problem card from a problem-status response', () => {
    expect(toProblemInfo({ hasAccepted: false, problem: { problemId: 'P1001', title: '两数之和' } }))
      .toEqual({ problemId: 'P1001', title: '两数之和' });
  });

  it('drops extra fields', () => {
    expect(toProblemInfo({ problem: { problemId: 'P1', title: 'T', content: 'x' } })).toEqual({ problemId: 'P1', title: 'T' });
  });

  it.each([
    ['no problem field (not viewable or older server)', { hasAccepted: true }],
    ['empty title', { problem: { problemId: 'P1', title: '  ' } }],
    ['missing problemId', { problem: { title: 'T' } }],
    ['non-object response', null],
  ])('returns null for %s', (_label, data) => {
    expect(toProblemInfo(data)).toBeNull();
  });
});
