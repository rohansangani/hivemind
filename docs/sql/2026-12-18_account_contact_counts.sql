-- account_contact_counts: one narrow row per account that has >=1 non-irrelevant contact (contacts.account_id).
-- "No contacts found" = the account has no row here. Used by the Accounts filter "Has contacts" (PostgREST embed
-- account_contact_counts(contact_count) + is.null / not.is.null) and the Contacts column. Kept live by triggers on contacts.
-- (A contact_count column on accounts was tried first and dropped: updating 297k wide rows took hours.)
CREATE TABLE IF NOT EXISTS account_contact_counts (
  account_id uuid PRIMARY KEY,
  contact_count integer NOT NULL
);
-- NOT VALID: skip the slow full-table check (triggers keep it consistent); PostgREST only needs the FK to embed.
ALTER TABLE account_contact_counts ADD CONSTRAINT account_contact_counts_account_fk
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE NOT VALID;
ALTER TABLE account_contact_counts ENABLE ROW LEVEL SECURITY;
CREATE POLICY service_role_all ON account_contact_counts FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY anon_read ON account_contact_counts FOR SELECT TO anon USING (true);
GRANT SELECT ON account_contact_counts TO anon, authenticated;
GRANT ALL ON account_contact_counts TO service_role;

CREATE OR REPLACE FUNCTION trg_contacts_bump_account_count() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.account_id IS NOT NULL AND OLD.marked_irrelevant IS NOT TRUE THEN
    UPDATE account_contact_counts SET contact_count = contact_count - 1 WHERE account_id = OLD.account_id;
    DELETE FROM account_contact_counts WHERE account_id = OLD.account_id AND contact_count <= 0;
  END IF;
  IF TG_OP IN ('UPDATE', 'INSERT') AND NEW.account_id IS NOT NULL AND NEW.marked_irrelevant IS NOT TRUE
     AND EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id) THEN
    INSERT INTO account_contact_counts (account_id, contact_count) VALUES (NEW.account_id, 1)
      ON CONFLICT (account_id) DO UPDATE SET contact_count = account_contact_counts.contact_count + 1;
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS trg_contacts_count_ins ON contacts;
CREATE TRIGGER trg_contacts_count_ins AFTER INSERT ON contacts FOR EACH ROW
  WHEN (NEW.account_id IS NOT NULL AND NEW.marked_irrelevant IS NOT TRUE) EXECUTE FUNCTION trg_contacts_bump_account_count();
DROP TRIGGER IF EXISTS trg_contacts_count_del ON contacts;
CREATE TRIGGER trg_contacts_count_del AFTER DELETE ON contacts FOR EACH ROW
  WHEN (OLD.account_id IS NOT NULL AND OLD.marked_irrelevant IS NOT TRUE) EXECUTE FUNCTION trg_contacts_bump_account_count();
DROP TRIGGER IF EXISTS trg_contacts_count_upd ON contacts;
CREATE TRIGGER trg_contacts_count_upd AFTER UPDATE OF account_id, marked_irrelevant ON contacts FOR EACH ROW
  WHEN (OLD.account_id IS DISTINCT FROM NEW.account_id OR OLD.marked_irrelevant IS DISTINCT FROM NEW.marked_irrelevant)
  EXECUTE FUNCTION trg_contacts_bump_account_count();

