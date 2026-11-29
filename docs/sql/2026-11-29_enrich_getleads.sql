-- Enrich v2: GetLeads.io email step (after Blitz, before Anymail). Progress marker per person.
ALTER TABLE enrich2_people ADD COLUMN IF NOT EXISTS getleads_tried boolean NOT NULL DEFAULT false;
-- GetLeads ICP search (step 2b): per-company marker so each company is checked once.
ALTER TABLE enrich2_companies ADD COLUMN IF NOT EXISTS getleads_icp_tried boolean NOT NULL DEFAULT false;
-- GetLeads phone step (after Blitz phone): per-person marker + where the phone came from.
ALTER TABLE enrich2_people ADD COLUMN IF NOT EXISTS getleads_phone_tried boolean NOT NULL DEFAULT false;
ALTER TABLE enrich2_people ADD COLUMN IF NOT EXISTS phone_source text;
-- GetLeads-first mode: how many ICP people GetLeads found per company (Blitz searches only the companies below the job's threshold).
ALTER TABLE enrich2_companies ADD COLUMN IF NOT EXISTS gl_people int;
