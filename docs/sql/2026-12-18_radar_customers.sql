-- Radar Customers tab: parent/child customer mapping (ClickPost customer list) + customer-since tracking.
-- accounts.customer already exists and is auto-set by /api/radar/hubspot-match when the HubSpot lifecycle stage is Customer.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS customer_since timestamptz;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS customer_source text;   -- 'Nov 2026 customer list' | 'HubSpot' | ...

CREATE TABLE IF NOT EXISTS radar_customer_map (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sheet              text NOT NULL,                 -- which customer-list upload this row came from
  parent_slug        text NOT NULL,                 -- ClickPost "customer" (parent)
  parent_name        text,
  parent_domain      text NOT NULL,
  brand_slug         text NOT NULL,                 -- ClickPost "brand" (child account)
  brand_domain       text NOT NULL,
  kind               text NOT NULL,                 -- standalone | child_own_domain | child_on_parent_domain
  parent_account_id  uuid REFERENCES accounts(id) ON DELETE SET NULL,
  account_id         uuid REFERENCES accounts(id) ON DELETE SET NULL,   -- Radar account this brand is linked to
  first_seen_at      timestamptz NOT NULL DEFAULT now(),
  notes              text
);
CREATE UNIQUE INDEX IF NOT EXISTS radar_customer_map_brand_uq ON radar_customer_map (lower(brand_slug));
CREATE INDEX IF NOT EXISTS radar_customer_map_parent_idx ON radar_customer_map (parent_account_id);
CREATE INDEX IF NOT EXISTS radar_customer_map_acct_idx ON radar_customer_map (account_id);
CREATE INDEX IF NOT EXISTS radar_customer_map_pdom_idx ON radar_customer_map (lower(parent_domain));

-- Customers tab reads accounts WHERE customer — partial index keeps that off the 1.18M-row scan.
CREATE INDEX IF NOT EXISTS accounts_customer_partial_idx ON accounts (customer_since) WHERE customer;
