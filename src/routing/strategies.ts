/**
 * Pure rep-selection strategies. Each returns reps in order of preference; the
 * transactional assignment service walks that list and takes the first rep whose
 * capacity reservation succeeds. Keeping them pure makes them exhaustively testable.
 */
export interface Candidate {
  id: string;
  name: string;
  weight: number;
  openLeadCount: number;
  maxOpenLeads: number;
}

export interface Pick {
  order: Candidate[];
  /** Strategy state to persist on the rotation cursor (e.g. weighted current weights). */
  state?: Record<string, unknown>;
  /** Short explanation fragment, e.g. "Round robin → next in rotation after Sara". */
  reason: (chosen: Candidate) => string;
}

/** Stable, human-readable rotation order (by name, id as tie-breaker), independent of query order. */
export const byId = (a: Candidate, b: Candidate) =>
  a.name.localeCompare(b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function roundRobin(candidates: Candidate[], lastAssignedUserId: string | null): Pick {
  const sorted = [...candidates].sort(byId);
  const lastIndex = lastAssignedUserId ? sorted.findIndex((c) => c.id === lastAssignedUserId) : -1;
  // If the last rep is no longer eligible, continue with the next one in id order after them.
  const start =
    lastIndex >= 0
      ? lastIndex + 1
      : lastAssignedUserId
        ? sorted.findIndex((c) => c.id > lastAssignedUserId)
        : 0;
  const offset = start < 0 ? 0 : start % Math.max(sorted.length, 1);
  const order = [...sorted.slice(offset), ...sorted.slice(0, offset)];
  return { order, reason: (c) => `Round robin → ${c.name} (next in rotation)` };
}

/**
 * Smooth weighted round-robin (the nginx algorithm): every pick, each rep's current weight
 * grows by its weight; the highest wins and drops by the total. Over any window the share
 * converges exactly to weight / Σweights, without bursts.
 */
export function weighted(candidates: Candidate[], state: Record<string, unknown>): Pick {
  const current = { ...((state.current as Record<string, number> | undefined) ?? {}) };
  const sorted = [...candidates].sort(byId);
  const total = sorted.reduce((n, c) => n + Math.max(1, c.weight), 0);
  for (const c of sorted) current[c.id] = (current[c.id] ?? 0) + Math.max(1, c.weight);
  const order = [...sorted].sort((a, b) => current[b.id]! - current[a.id]! || byId(a, b));
  const winner = order[0];
  if (winner) current[winner.id] = current[winner.id]! - total;
  // Drop reps that left the team so state doesn't grow forever.
  for (const id of Object.keys(current)) if (!sorted.some((c) => c.id === id)) delete current[id];
  return {
    order,
    state: { current },
    reason: (c) => `Weighted → ${c.name} (weight ${c.weight} of ${total})`,
  };
}

export function leastLoaded(candidates: Candidate[]): Pick {
  const order = [...candidates].sort(
    (a, b) => a.openLeadCount - b.openLeadCount || a.openLeadCount / a.maxOpenLeads - b.openLeadCount / b.maxOpenLeads || byId(a, b),
  );
  return { order, reason: (c) => `Least loaded → ${c.name} (${c.openLeadCount} open leads)` };
}

/**
 * Territory: the rep mapped to the lead's country goes first; if they can't take it
 * (inactive, off hours, at capacity), the rest of the team follows in round-robin order.
 */
export function territory(
  candidates: Candidate[],
  territories: Record<string, string>,
  country: string | null | undefined,
  lastAssignedUserId: string | null,
): Pick {
  const ownerId = country ? territories[country.toUpperCase()] : undefined;
  const rr = roundRobin(candidates, lastAssignedUserId);
  const owner = candidates.find((c) => c.id === ownerId);
  const order = owner ? [owner, ...rr.order.filter((c) => c.id !== owner.id)] : rr.order;
  return {
    order,
    reason: (c) =>
      c.id === ownerId
        ? `Territory → ${c.name} (owns ${country})`
        : ownerId
          ? `Territory owner unavailable → round robin → ${c.name}`
          : `No territory owner for ${country ?? 'unknown country'} → round robin → ${c.name}`,
  };
}

/** Is the rep inside their working hours right now (in their own timezone)? */
export function isWithinWorkingHours(
  rep: { timezone: string; workStart: string; workEnd: string; workDays: number[] },
  now: Date,
): boolean {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: rep.timezone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const weekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(get('weekday')) + 1;
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  const toMin = (hhmm: string) => {
    const [h, m] = hhmm.split(':').map(Number);
    return h! * 60 + (m ?? 0);
  };
  const start = toMin(rep.workStart);
  const end = toMin(rep.workEnd);
  if (!rep.workDays.includes(weekday)) return false;
  // Shifts that cross midnight (e.g. 22:00–06:00) wrap around.
  return start <= end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}
