# TRIO

TRIO is a static, pitch-black glassmorphic card game. It runs without a Node/Python/Express backend: open `client/index.html` through a static server, or deploy `client/` to GitHub Pages or Cloudflare Pages.

`client/config.js` is a public-only deployment contract and is intentionally empty in source control. Inject `window.TRIO_CONFIG` at deployment time; never put Supabase service-role, LiveKit API secrets, TURN static credentials, or Discord webhooks in `client/`.

## Run locally

```bash
cd client
python3 -m http.server 4173
```

Open the forwarded HTTPS URL. The app includes a playable solo/bot fallback with no Supabase configuration.

## Supabase setup

1. Copy `client/config.js.example` to `client/config.js`.
2. Set `url` and `anonKey` to the project's public (publishable) values. Never put a service-role key in `client/`.
3. Run `supabase/schema.sql` in the Supabase SQL editor.
4. For production ranked profiles, require email/password and disable Confirm email if instant password access is intended. Do not enable Anonymous sign-in for ranked access; guests may use the explicitly labeled solo fallback only.
5. Deploy `supabase/functions/round_commit` with `supabase functions deploy round_commit`.
6. Deploy `client/` as the static site. Codespaces and GitHub Pages origins are supported; optionally add them to Supabase Auth redirect/allowed origins.

The app uses email/password Supabase Auth and Realtime Presence/Broadcast for lobby and room channels. `/record_trio_round` and `upsert_callsign` are SECURITY DEFINER RPC entry points; a future proof reveal should be submitted through the round_commit Edge Function rather than trusting local host state.

### Production CLI

```bash
supabase login
supabase link --project-ref YOUR_PROJECT_REF
supabase db push
supabase secrets set LIVEKIT_API_KEY=... LIVEKIT_API_SECRET=... \
  DISCORD_LEADERBOARD_WEBHOOK=... DISCORD_DAILY_WEBHOOK=...
supabase functions deploy round_commit
supabase functions deploy livekit_token
supabase functions deploy discord_reports
```

Supabase Edge Functions receive `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and project service context automatically; do not copy private keys into `client/`.

## Account and LiveKit

The static app requires email/password for ranked profiles. Supabase Auth stores credentials securely; this project does not store plaintext passwords. Configure Confirm email off in Supabase Auth for password access without an email-verification step. Supabase's password policy and hashed credential storage still apply.

For LiveKit Cloud, configure `livekitUrl` and `livekitTokenEndpoint` in `config.js`, deploy `supabase/functions/livekit_token`, and set Edge Function secrets `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET`. The token function requires a Supabase user session and issues short-lived LiveKit join credentials. Never place LiveKit API secrets in static `config.js`.

## Discord reports

Deploy `supabase/functions/discord_reports`, then set Edge Function secrets `DISCORD_LEADERBOARD_WEBHOOK` and `DISCORD_DAILY_WEBHOOK` to the two Discord webhook URLs. Run `supabase/cron_reports.sql` once and populate Vault secrets `supabase_url` and `supabase_service_role_key`. This schedules server-side leaderboard and daily-top-10 posts without browser/GitHub involvement. Webhook and LiveKit credentials must only exist in Supabase secrets/Vault.

## Voice TURN

Set optional TURN entries in `window.TRIO_CONFIG.turnUrls`, `turnUsername`, and `turnCredential`. Values must be provisioned through a TURN provider; browser code cannot safely hold short-lived credentials without a server endpoint. Peer cleanup is performed on leave/voice disable.

## GitHub Pages

Deploy the contents of `client/` (not the repository root). Set `config.js` in that directory in the deployment environment. Do not commit prototype or real secrets. Supabase keys in browser applications are public identifiers, but rotate any prototype key that was previously exposed.
