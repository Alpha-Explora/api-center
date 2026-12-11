-- Stored organization roles use the current names only: operator becomes developer and observer becomes viewer.
BEGIN;
SET LOCAL lock_timeout = '10s';

UPDATE apic_catalog.organization_members SET role = 'developer' WHERE role = 'operator';
UPDATE apic_catalog.organization_members SET role = 'viewer' WHERE role = 'observer';

ALTER TABLE apic_catalog.organization_members DROP CONSTRAINT IF EXISTS organization_members_role_check;
ALTER TABLE apic_catalog.organization_members
  ADD CONSTRAINT organization_members_role_check CHECK (role IN ('owner', 'admin', 'developer', 'viewer'));

COMMIT;
