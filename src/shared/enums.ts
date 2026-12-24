export const ROLES = ['ADMIN', 'MANAGER', 'REP'] as const;
export type Role = (typeof ROLES)[number];

export const TIERS = ['HOT', 'WARM', 'COLD'] as const;
export type Tier = (typeof TIERS)[number];

export const STAGES = ['NEW', 'CONTACTED', 'QUALIFIED', 'PROPOSAL', 'WON', 'LOST'] as const;
export type Stage = (typeof STAGES)[number];
export const CLOSED_STAGES: readonly Stage[] = ['WON', 'LOST'];

export const LEAD_STATUSES = ['NEW', 'UNASSIGNED', 'ASSIGNED', 'CLOSED'] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];

export const STRATEGIES = ['ROUND_ROBIN', 'WEIGHTED', 'LEAST_LOADED', 'TERRITORY'] as const;
export type Strategy = (typeof STRATEGIES)[number];

export const SIZE_BANDS = ['1-10', '11-50', '51-200', '201-1000', '1000+'] as const;
export type SizeBand = (typeof SIZE_BANDS)[number];

export const WEBHOOK_EVENTS = ['lead.created', 'lead.assigned', 'lead.status_changed', 'lead.replied', 'lead.meeting_booked', 'lead.opted_out'] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];
