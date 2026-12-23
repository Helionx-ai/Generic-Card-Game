import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const authorization = req.headers.get("Authorization");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!authorization || !supabaseUrl || !anonKey || !serviceKey) return Response.json({ error: "Server configuration missing" }, { status: 500 });

  const userClient = createClient(supabaseUrl, anonKey, { global: { headers: { Authorization: authorization } } });
  const { data: { user }, error: authError } = await userClient.auth.getUser();
  if (authError || !user) return Response.json({ error: "Unauthorized", detail: authError?.message }, { status: 401 });

  const body = await req.json();
  const roundId = typeof body.roundId === "string" ? body.roundId : "";
  const roomId = typeof body.roomId === "string" ? body.roomId : null;
  const playerIds = Array.isArray(body.playerIds) ? body.playerIds.filter((id: unknown) => typeof id === "string") : [];
  const results = Array.isArray(body.results) ? body.results : [];
  if (!/^[A-Z0-9][A-Z0-9:._-]*$/i.test(roundId) || playerIds.length < 2 || !playerIds.includes(user.id)) {
    return Response.json({ error: "Invalid round or membership" }, { status: 400 });
  }
  if (!/^([a-f0-9]{64})$/.test(body.commitHash || "") || typeof body.canonical !== "string") {
    return Response.json({ error: "Invalid commit" }, { status: 400 });
  }
  const canonicalHash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body.canonical))))
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  if (canonicalHash !== body.commitHash) return Response.json({ error: "Commit mismatch" }, { status: 400 });

  const admin = createClient(supabaseUrl, serviceKey);
  const { data: existing } = await admin.from("matches").select("round_id").eq("round_id", roundId).maybeSingle();
  if (existing) return Response.json({ error: "Round replay rejected", roundId }, { status: 409 });

  const winnerId = typeof body.winnerId === "string" ? body.winnerId : null;
  if (!winnerId || !playerIds.includes(winnerId)) return Response.json({ error: "Invalid winner" }, { status: 400 });
  const { error: matchError } = await admin.from("matches").insert({
    round_id: roundId,
    room_id: roomId,
    host_id: user.id,
    winner_id: winnerId,
    commit_hash: body.commitHash,
    canonical: JSON.parse(body.canonical),
    created_by: user.id
  });
  if (matchError) return Response.json({ error: "Match insert failed", detail: matchError.message, code: matchError.code }, { status: 409 });

  const audits = results.filter((r: any) => typeof r.id === "string" && playerIds.includes(r.id)).map((r: any) => ({
    round_id: roundId,
    player_id: r.id,
    score: typeof r.score === "number" ? r.score : null,
    won: r.id === winnerId,
    payload: r
  }));
  if (audits.length) {
    const { error: auditError } = await admin.from("round_audit_logs").insert(audits);
    if (auditError) return Response.json({ error: "Audit insert failed", detail: auditError.message, code: auditError.code }, { status: 500 });
  }

  for (const audit of audits) {
    const { data: profile } = await admin.from("trio_profiles").select("elo,wins,games_played,shards").eq("id", audit.player_id).maybeSingle();
    const elo = profile?.elo ?? 1200;
    const won = audit.won;
    const { error: profileError } = await admin.from("trio_profiles").update({
      elo: Math.max(100, elo + (won ? 16 : -16)),
      wins: (profile?.wins ?? 0) + (won ? 1 : 0),
      games_played: (profile?.games_played ?? 0) + 1,
      shards: (profile?.shards ?? 75) + (won ? 30 : 10),
      updated_at: new Date().toISOString()
    }).eq("id", audit.player_id);
    if (profileError) return Response.json({ error: "Profile update failed", detail: profileError.message, code: profileError.code }, { status: 500 });
  }
  return Response.json({ ok: true, roundId, replaySafe: true });
});
