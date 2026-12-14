ALTER TABLE apic_catalog.cp_project_role_assignments
  DROP CONSTRAINT cp_project_role_assignments_role_check,
  ADD CONSTRAINT cp_project_role_assignments_role_check
    CHECK (role IN ('admin','operator','developer','viewer'));
