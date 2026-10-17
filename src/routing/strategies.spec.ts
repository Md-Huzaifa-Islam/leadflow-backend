import { isWithinWorkingHours, leastLoaded, roundRobin, territory, weighted, type Candidate } from './strategies';

const rep = (id: string, extra: Partial<Candidate> = {}): Candidate => ({ id, name: id.toUpperCase(), weight: 1, openLeadCount: 0, maxOpenLeads: 10, ...extra });
const ids = (cs: Candidate[]) => cs.map((c) => c.id);

describe('roundRobin', () => {
  const reps = [rep('c'), rep('a'), rep('b')];

  it('starts at the first rep and continues after the last assignee', () => {
    expect(ids(roundRobin(reps, null).order)).toEqual(['a', 'b', 'c']);
    expect(ids(roundRobin(reps, 'a').order)).toEqual(['b', 'c', 'a']);
    expect(ids(roundRobin(reps, 'c').order)).toEqual(['a', 'b', 'c']);
  });

  it('continues from the right place when the last assignee is no longer eligible', () => {
    expect(ids(roundRobin([rep('a'), rep('c')], 'b').order)).toEqual(['c', 'a']);
    expect(ids(roundRobin([rep('a'), rep('b')], 'z').order)).toEqual(['a', 'b']);
  });

  it('distributes evenly over many picks', () => {
    const counts: Record<string, number> = {};
    let last: string | null = null;
    for (let i = 0; i < 300; i++) {
      last = roundRobin(reps, last).order[0]!.id;
      counts[last] = (counts[last] ?? 0) + 1;
    }
    expect(counts).toEqual({ a: 100, b: 100, c: 100 });
  });
});

describe('weighted (smooth weighted round robin)', () => {
  it('converges exactly to the weight ratio without bursts', () => {
    const reps = [rep('a', { weight: 5 }), rep('b', { weight: 1 }), rep('c', { weight: 1 })];
    let state: Record<string, unknown> = {};
    const sequence: string[] = [];
    for (let i = 0; i < 70; i++) {
      const pick = weighted(reps, state);
      sequence.push(pick.order[0]!.id);
      state = pick.state!;
    }
    const count = (id: string) => sequence.filter((s) => s === id).length;
    expect([count('a'), count('b'), count('c')]).toEqual([50, 10, 10]);
    // Smoothness: the heavy rep never gets more than 5 in a row (nginx SWRR property).
    expect(sequence.join('')).not.toMatch(/a{6}/);
  });

  it('forgets reps that left the team', () => {
    const pick = weighted([rep('a')], { current: { a: 0, gone: 99 } });
    expect(Object.keys(pick.state!.current as object)).toEqual(['a']);
  });
});

describe('leastLoaded', () => {
  it('orders by open leads, then by utilisation', () => {
    const order = leastLoaded([rep('a', { openLeadCount: 5 }), rep('b', { openLeadCount: 2 }), rep('c', { openLeadCount: 2, maxOpenLeads: 4 })]).order;
    expect(ids(order)).toEqual(['b', 'c', 'a']);
  });
});

describe('territory', () => {
  const reps = [rep('a'), rep('b'), rep('c')];

  it('puts the territory owner first', () => {
    const pick = territory(reps, { DE: 'c' }, 'de', null);
    expect(ids(pick.order)).toEqual(['c', 'a', 'b']);
    expect(pick.reason(reps[2]!)).toBe('Territory → C (owns de)');
  });

  it('falls back to round robin when there is no owner or they are unavailable', () => {
    expect(ids(territory(reps, { FR: 'x' }, 'FR', 'a').order)).toEqual(['b', 'c', 'a']);
    expect(territory(reps, {}, 'IT', null).reason(reps[0]!)).toMatch(/No territory owner for IT/);
  });
});

describe('isWithinWorkingHours', () => {
  const nineToFive = { timezone: 'Europe/Berlin', workStart: '09:00', workEnd: '17:00', workDays: [1, 2, 3, 4, 5] };

  it('uses the rep’s own timezone', () => {
    // Wed 2026-07-15 07:30 UTC = 09:30 in Berlin (CEST)
    expect(isWithinWorkingHours(nineToFive, new Date('2026-07-15T07:30:00Z'))).toBe(true);
    // 06:30 UTC = 08:30 Berlin
    expect(isWithinWorkingHours(nineToFive, new Date('2026-07-15T06:30:00Z'))).toBe(false);
  });

  it('handles the DST change (CET in winter)', () => {
    // Wed 2026-01-14 08:30 UTC = 09:30 in Berlin (CET, UTC+1)
    expect(isWithinWorkingHours(nineToFive, new Date('2026-01-14T08:30:00Z'))).toBe(true);
    expect(isWithinWorkingHours(nineToFive, new Date('2026-01-14T07:30:00Z'))).toBe(false);
  });

  it('respects working days and overnight shifts', () => {
    // Saturday
    expect(isWithinWorkingHours(nineToFive, new Date('2026-07-18T10:00:00Z'))).toBe(false);
    const night = { timezone: 'UTC', workStart: '22:00', workEnd: '06:00', workDays: [1, 2, 3, 4, 5, 6, 7] };
    expect(isWithinWorkingHours(night, new Date('2026-07-15T23:00:00Z'))).toBe(true);
    expect(isWithinWorkingHours(night, new Date('2026-07-15T05:59:00Z'))).toBe(true);
    expect(isWithinWorkingHours(night, new Date('2026-07-15T12:00:00Z'))).toBe(false);
  });

  it('supports round-the-clock availability', () => {
    const always = { timezone: 'UTC', workStart: '00:00', workEnd: '24:00', workDays: [1, 2, 3, 4, 5, 6, 7] };
    expect(isWithinWorkingHours(always, new Date('2026-07-18T23:59:00Z'))).toBe(true);
  });
});
