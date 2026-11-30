-- Precomputed dashboard numbers (overview + each segment tab), refreshed by /api/radar/stats-refresh (cron).
create table if not exists radar_stats_cache (key text primary key, data jsonb not null, updated_at timestamptz not null default now(), compute_ms int);
alter table radar_stats_cache enable row level security;
