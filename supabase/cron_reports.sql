-- Run once in Supabase SQL editor after storing secrets in Vault.
-- Vault names: supabase_url, supabase_service_role_key.
create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.schedule(
  'trio-leaderboard-discord',
  '*/30 * * * *',
  $cron$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_url') || '/functions/v1/discord_reports',
    headers := jsonb_build_object(
      'Content-Type','application/json',
      'Authorization','Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_service_role_key')
    ),
    body := '{"kind":"leaderboard"}'::jsonb
  );
  $cron$
);

select cron.schedule(
  'trio-daily-discord',
  '5 0 * * *',
  $cron$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_url') || '/functions/v1/discord_reports',
    headers := jsonb_build_object(
      'Content-Type','application/json',
      'Authorization','Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_service_role_key')
    ),
    body := '{"kind":"daily"}'::jsonb
  );
  $cron$
);
