DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM apic_catalog.cp_resource_owner_mappings) THEN
    RAISE EXCEPTION 'cp_resource_owner_mappings still has rows: run the owner remap of migration 20261119000300 for them first';
  END IF;
END $$;

DROP TABLE apic_catalog.cp_resource_owner_mappings;
