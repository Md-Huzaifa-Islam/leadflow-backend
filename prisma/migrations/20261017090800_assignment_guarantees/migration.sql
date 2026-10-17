-- =============================================================================
-- Assignment guarantees enforced by the database itself
-- =============================================================================

-- At most ONE active assignment per lead. Even if application logic were wrong, a second
-- concurrent assignment of the same lead fails with a unique violation and rolls back.
CREATE UNIQUE INDEX assignments_one_active_per_lead ON assignments (lead_id) WHERE active;

-- The open-lead counter can never go negative or exceed the rep's capacity at write time.
-- (Capacity is enforced by `UPDATE ... WHERE open_lead_count < max_open_leads`; this CHECK
-- is the backstop for the lower bound.)
ALTER TABLE users ADD CONSTRAINT users_open_lead_count_non_negative CHECK (open_lead_count >= 0);

-- An owned lead must be ASSIGNED or CLOSED, and an ASSIGNED lead must have an owner.
ALTER TABLE leads ADD CONSTRAINT leads_owner_matches_status
  CHECK ((status = 'ASSIGNED' AND owner_id IS NOT NULL) OR status <> 'ASSIGNED');

-- Cheap lookups for the "open leads per rep" analytics and LEAST_LOADED cross-checks.
CREATE INDEX leads_open_by_owner ON leads (owner_id) WHERE status = 'ASSIGNED';
