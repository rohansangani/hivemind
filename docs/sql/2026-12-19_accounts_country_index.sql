-- Applied 2026-12-19. Accounts list = ORDER BY name LIMIT 50 + filters; without this, a country filter made Postgres walk
-- the whole name index (random IO): Malta 30 s timeout → 1.1 s, Singapore 25 s → 1.1 s. ~8 MB.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_accounts_country_active ON accounts (country) WHERE marked_irrelevant = false;
