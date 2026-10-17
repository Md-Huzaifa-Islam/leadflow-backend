import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

const DAY = 24 * 3600 * 1000;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/** Dashboard numbers (spec §4.7), computed in SQL over the selected window. */
@Injectable()
export class AnalyticsService {
  constructor(private readonly prisma: PrismaService) {}

  async overview(fromInput?: Date, toInput?: Date) {
    const to = toInput ?? new Date();
    const from = fromInput ?? new Date(to.getTime() - 30 * DAY);
    const [perDay, tiers, speed, workload, conversion, latency, totals] = await Promise.all([
      this.prisma.$queryRaw<Array<{ day: Date; source: string; n: bigint }>>`
        SELECT date_trunc('day', created_at)::date AS day, source, count(*)::bigint AS n
        FROM leads WHERE created_at BETWEEN ${from} AND ${to}
        GROUP BY 1, 2 ORDER BY 1`,
      this.prisma.$queryRaw<Array<{ tier: string | null; n: bigint }>>`
        SELECT tier::text AS tier, count(*)::bigint AS n FROM leads WHERE created_at BETWEEN ${from} AND ${to} GROUP BY 1`,
      this.prisma.$queryRaw<Array<{ median: number | null; p90: number | null; n: bigint }>>`
        SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY m) AS median, percentile_cont(0.9) WITHIN GROUP (ORDER BY m) AS p90, count(*)::bigint AS n
        FROM (SELECT extract(epoch FROM first_contacted_at - created_at) / 60 AS m FROM leads
              WHERE created_at BETWEEN ${from} AND ${to} AND first_contacted_at IS NOT NULL) x`,
      this.prisma.$queryRaw<Array<{ id: string; name: string; active: boolean; open_lead_count: number; max_open_leads: number; teams: string[] | null }>>`
        SELECT u.id, u.name, u.active, u.open_lead_count, u.max_open_leads,
               array_remove(array_agg(t.name ORDER BY t.name), NULL) AS teams
        FROM users u LEFT JOIN team_members tm ON tm.user_id = u.id LEFT JOIN teams t ON t.id = tm.team_id
        WHERE u.role = 'REP' GROUP BY u.id ORDER BY u.name`,
      this.prisma.$queryRaw<Array<{ source: string; total: bigint; won: bigint; lost: bigint }>>`
        SELECT source, count(*)::bigint AS total,
               count(*) FILTER (WHERE stage = 'WON')::bigint AS won, count(*) FILTER (WHERE stage = 'LOST')::bigint AS lost
        FROM leads WHERE created_at BETWEEN ${from} AND ${to} GROUP BY source ORDER BY total DESC`,
      this.prisma.$queryRaw<Array<{ p50: number | null; p95: number | null; n: bigint }>>`
        SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) AS p95, count(*)::bigint AS n
        FROM assignments WHERE created_at BETWEEN ${from} AND ${to} AND rule_id IS NOT NULL AND latency_ms IS NOT NULL`,
      this.prisma.$queryRaw<Array<{ total: bigint; hot: bigint; won: bigint; unassigned_now: bigint; open_now: bigint }>>`
        SELECT count(*) FILTER (WHERE created_at BETWEEN ${from} AND ${to})::bigint AS total,
               count(*) FILTER (WHERE created_at BETWEEN ${from} AND ${to} AND tier = 'HOT')::bigint AS hot,
               count(*) FILTER (WHERE created_at BETWEEN ${from} AND ${to} AND stage = 'WON')::bigint AS won,
               count(*) FILTER (WHERE status = 'UNASSIGNED')::bigint AS unassigned_now,
               count(*) FILTER (WHERE status = 'ASSIGNED')::bigint AS open_now
        FROM leads`,
    ]);

    const sources = [...new Set(perDay.map((r) => r.source))].sort();
    const days = new Map<string, Record<string, number | string>>();
    for (let t = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()); t <= to.getTime(); t += DAY) {
      const day = new Date(t).toISOString().slice(0, 10);
      days.set(day, { day, ...Object.fromEntries(sources.map((s) => [s, 0])) });
    }
    for (const r of perDay) {
      const day = r.day.toISOString().slice(0, 10);
      const row = days.get(day) ?? { day };
      row[r.source] = Number(r.n);
      days.set(day, row);
    }
    const t = totals[0]!;
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      totals: { leads: Number(t.total), hot: Number(t.hot), won: Number(t.won), unassignedNow: Number(t.unassigned_now), openNow: Number(t.open_now) },
      leadsPerDay: { sources, days: [...days.values()] },
      tierDistribution: ['HOT', 'WARM', 'COLD', null].map((tier) => ({ tier: tier ?? 'UNSCORED', count: Number(tiers.find((r) => r.tier === tier)?.n ?? 0) })),
      speedToLead: { medianMinutes: num(speed[0]?.median), p90Minutes: num(speed[0]?.p90), contacted: Number(speed[0]?.n ?? 0) },
      repWorkload: workload.map((r) => ({ id: r.id, name: r.name, active: r.active, teams: r.teams ?? [], open: r.open_lead_count, capacity: r.max_open_leads })),
      conversionBySource: conversion.map((r) => {
        const total = Number(r.total);
        const won = Number(r.won);
        return { source: r.source, total, won, lost: Number(r.lost), rate: total ? won / total : 0 };
      }),
      assignmentLatency: { p50Ms: num(latency[0]?.p50), p95Ms: num(latency[0]?.p95), count: Number(latency[0]?.n ?? 0) },
    };
  }
}
