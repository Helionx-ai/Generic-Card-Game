import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) return new Response("Server configuration missing", { status: 500 });

  const auth = req.headers.get("Authorization");
  if (auth !== `Bearer ${serviceRoleKey}`) return new Response("Unauthorized", { status: 401 });
  const body = await req.json().catch(() => ({}));
  const kind = body.kind === "daily" ? "daily" : "leaderboard";
  const webhook = Deno.env.get(kind === "daily" ? "DISCORD_DAILY_WEBHOOK" : "DISCORD_LEADERBOARD_WEBHOOK");
  if (!webhook) return new Response("Webhook not configured", { status: 500 });

  const supabase = createClient(supabaseUrl, serviceRoleKey);
  let rows: any[] = [];
  if (kind === "daily") {
    const today = new Date().toISOString().slice(0, 10);
    const { data, error } = await supabase
      .from("trio_daily_scores")
      .select("player_id,elo_delta,wins,games_played")
      .eq("day", today)
      .order("elo_delta", { ascending: false })
      .limit(10);
    if (error) return new Response(error.message, { status: 500 });
    const daily = data || [];
    const ids = daily.map((row) => row.player_id);
    const { data: profiles } = await supabase.from("trio_profiles").select("id,callsign").in("id", ids);
    const names = new Map((profiles || []).map((profile) => [profile.id, profile.callsign]));
    rows = daily.map((row) => ({ ...row, callsign: names.get(row.player_id) }));
  } else {
    const { data, error } = await supabase
      .from("trio_profiles")
      .select("callsign,elo,wins,games_played")
      .order("elo", { ascending: false })
      .limit(10);
    if (error) return new Response(error.message, { status: 500 });
    rows = data || [];
  }

  const title = kind === "daily" ? "TRIO — Daily Top 10" : "TRIO — Leaderboard";
  const description = rows.length
    ? rows.map((row, i) => {
        const name = row.callsign || "Unknown";
        const score = kind === "daily" ? `${row.elo_delta >= 0 ? "+" : ""}${row.elo_delta} Elo · ${row.wins}W` : `${row.elo} Elo · ${row.wins}W`;
        return `**${i + 1}.** ${name} — ${score}`;
      }).join("\n")
    : "No scores yet.";
  const discordResponse = await fetch(webhook, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ embeds: [{ title, description, color: kind === "daily" ? 0xff62c0 : 0x61dafb }] })
  });
  if (!discordResponse.ok) return new Response(await discordResponse.text(), { status: 502 });
  return Response.json({ ok: true, kind, count: rows.length });
});
