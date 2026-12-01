import { createClient } from "npm:@supabase/supabase-js@2";
import webPush from "npm:web-push@3.6.7";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const origin = Deno.env.get("APP_ORIGIN");
const headers = {
  "Access-Control-Allow-Origin": origin ?? "null",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Vary": "Origin",
};
const reply = (status: number, body: object) => new Response(JSON.stringify(body), { status, headers });

function trustedEndpoint(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.port && !url.username && !url.password &&
      (url.hostname.endsWith(".push.apple.com") || url.hostname === "fcm.googleapis.com" ||
       url.hostname === "updates.push.services.mozilla.com" || url.hostname.endsWith(".notify.windows.com"));
  } catch { return false; }
}

Deno.serve(async (request) => {
  if (request.headers.get("origin") !== origin || !origin) return reply(403, {});
  if (request.method === "OPTIONS") return new Response(null, { headers });
  if (request.method !== "POST") return reply(405, {});
  const bearer = request.headers.get("authorization");
  if (!bearer?.startsWith("Bearer ")) return reply(401, {});
  const { data: { user } } = await admin.auth.getUser(bearer.slice(7));
  if (!user?.email_confirmed_at) return reply(401, {});
  const payload = await request.json().catch(() => null);
  if (typeof payload?.id !== "string" || !/^[0-9a-f-]{36}$/.test(payload.id)) return reply(400, {});

  const { data: msg, error } = await admin.from("messages")
    .select("sender,created_at,chats(first_user,second_user)").eq("id", payload.id).maybeSingle();
  if (error) return reply(500, {});
  if (!msg || msg.sender !== user.id || Date.now() - Date.parse(msg.created_at) > 5 * 60_000) {
    return reply(404, {});
  }
  const chat = Array.isArray(msg.chats) ? msg.chats[0] : msg.chats;
  if (!chat) return reply(404, {});
  const recipient = user.id === chat.first_user ? chat.second_user : chat.first_user;
  const { data: devices, error: deviceError } = await admin.from("push_devices")
    .select("endpoint,p256dh,auth").eq("user_id", recipient).limit(20);
  if (deviceError) return reply(500, {});
  const publicKey = Deno.env.get("VAPID_PUBLIC_KEY");
  const privateKey = Deno.env.get("VAPID_PRIVATE_KEY");
  const subject = Deno.env.get("VAPID_SUBJECT");
  if (!publicKey || !privateKey || !subject) return reply(503, {});
  const { error: claimError } = await admin.from("push_sent").insert({ message_id: payload.id });
  if (claimError?.code === "23505") return reply(200, {});
  if (claimError) return reply(500, {});
  await Promise.all((devices ?? []).filter(device => trustedEndpoint(device.endpoint)).map(async device => {
    try {
      await webPush.sendNotification(
        { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } },
        JSON.stringify({ title: "Мессенджер", body: "Новое сообщение" }),
        { vapidDetails: { subject, publicKey, privateKey }, TTL: 120, timeout: 5000 }
      );
    } catch (failure) {
      if (failure?.statusCode === 404 || failure?.statusCode === 410) {
        await admin.from("push_devices").delete().eq("endpoint", device.endpoint).eq("user_id", recipient);
      }
    }
  }));
  return reply(200, {});
});
