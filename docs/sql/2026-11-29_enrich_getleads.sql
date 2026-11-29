-- Enrich v2: GetLeads.io email step (after Blitz, before Anymail). Progress marker per person.
ALTER TABLE enrich2_people ADD COLUMN IF NOT EXISTS getleads_tried boolean NOT NULL DEFAULT false;
