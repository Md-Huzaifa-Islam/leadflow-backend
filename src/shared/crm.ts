import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Stage } from './enums';

/**
 * Pipeline stage ↔ HubSpot contact fields. NEW and CONTACTED both live in lifecycle stage
 * `lead` (told apart by `hs_lead_status`), so a pulled `lead` without a status is ambiguous
 * and never moves a lead backwards.
 */
export const STAGE_TO_CRM: Record<Stage, { lifecycleStage: string; leadStatus: string }> = {
  NEW: { lifecycleStage: 'lead', leadStatus: 'NEW' },
  CONTACTED: { lifecycleStage: 'lead', leadStatus: 'CONNECTED' },
  QUALIFIED: { lifecycleStage: 'salesqualifiedlead', leadStatus: 'OPEN_DEAL' },
  PROPOSAL: { lifecycleStage: 'opportunity', leadStatus: 'OPEN_DEAL' },
  WON: { lifecycleStage: 'customer', leadStatus: 'OPEN_DEAL' },
  LOST: { lifecycleStage: 'other', leadStatus: 'UNQUALIFIED' },
};

export function crmToStage(lifecycleStage?: string | null, leadStatus?: string | null): Stage | null {
  switch ((lifecycleStage ?? '').toLowerCase()) {
    case 'customer':
      return 'WON';
    case 'opportunity':
      return 'PROPOSAL';
    case 'salesqualifiedlead':
      return 'QUALIFIED';
    case 'other':
      return leadStatus === 'UNQUALIFIED' ? 'LOST' : null;
    case 'lead':
    case 'marketingqualifiedlead':
      return leadStatus === 'NEW' ? 'NEW' : leadStatus === 'CONNECTED' || leadStatus === 'ATTEMPTED_TO_CONTACT' ? 'CONTACTED' : null;
    default:
      return null;
  }
}

/**
 * Outbound webhook signature: `X-LeadFlow-Signature: t=<unix seconds>,v1=<hex>` where
 * v1 = HMAC-SHA256(secret, `${t}.${rawBody}`). Receivers recompute it and reject
 * timestamps older than a few minutes (replay protection).
 */
export function signWebhook(secret: string, body: string, timestamp = Math.floor(Date.now() / 1000)) {
  const v1 = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return { header: `t=${timestamp},v1=${v1}`, timestamp, v1 };
}

export function verifyWebhook(secret: string, body: string, header: string, toleranceSeconds = 300, now = Date.now()): boolean {
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=') as [string, string]));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !parts.v1 || Math.abs(now / 1000 - t) > toleranceSeconds) return false;
  const expected = Buffer.from(signWebhook(secret, body, t).v1, 'hex');
  const given = Buffer.from(parts.v1, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}
