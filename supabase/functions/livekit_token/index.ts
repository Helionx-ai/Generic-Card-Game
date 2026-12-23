function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function hmac(key: string, value: string) {
  const cryptoKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(value)));
}

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const authorization = req.headers.get("Authorization");
  if (supabaseUrl && supabaseAnonKey) {
    if (!authorization) return new Response("Authentication required", { status: 401 });
    const supabase = createClient(supabaseUrl, supabaseAnonKey, { global: { headers: { Authorization: authorization } } });
    const { data: { user }, error } = await supabase.auth.getUser();
    if (error || !user) return new Response("Authentication required", { status: 401 });
  }
  const apiKey = Deno.env.get("LIVEKIT_API_KEY");
  const apiSecret = Deno.env.get("LIVEKIT_API_SECRET");
  if (!apiKey || !apiSecret) return new Response("LiveKit is not configured", { status: 500 });
  const body = await req.json();
  const room = String(body.room || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  const identity = String(body.identity || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  if (!room || !identity) return new Response("room and identity are required", { status: 400 });
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(new TextEncoder().encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = base64url(new TextEncoder().encode(JSON.stringify({
    iss: apiKey,
    sub: identity,
    iat: now,
    nbf: now - 10,
    exp: now + 3600,
    name: String(body.name || identity).slice(0, 80),
    video: { roomJoin: true, room, canPublish: true, canSubscribe: true }
  })));
  const unsigned = `${header}.${payload}`;
  const signature = base64url(await hmac(apiSecret, unsigned));
  return Response.json({ token: `${unsigned}.${signature}` });
});
