import crypto from "node:crypto";

async function redisCommand(command) {
  const url = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!url || !token) throw new Error("Redis environment variables are not configured");
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(command)
  });
  const data = await response.json();
  if (!response.ok || data.error) throw new Error(data.error || "Redis command failed");
  return data.result;
}

function validSecret(received, expected) {
  if (!received || !expected) return false;
  const a = Buffer.from(String(received));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function sendMetaSubscribe(attribution, eventTime, eventId, telegramUserId) {
  const accessToken = process.env.META_CAPI_ACCESS_TOKEN;
  const pixelId = "2126703098121806";
  const apiVersion = process.env.META_GRAPH_API_VERSION || "v24.0";
  if (!accessToken) throw new Error("META_CAPI_ACCESS_TOKEN is not configured");

  const userData = {};
  if (attribution?.fbp) userData.fbp = attribution.fbp;
  if (attribution?.fbc) userData.fbc = attribution.fbc;
  const externalId = attribution?.click_id || (telegramUserId ? String(telegramUserId) : null);
  if (externalId) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(externalId.trim().toLowerCase()));
    userData.external_id = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
  }

  const event = {
    event_name: "Subscribe",
    event_time: Number(eventTime) || Math.floor(Date.now() / 1000),
    event_id: eventId,
    action_source: "website",
    event_source_url: attribution?.landing_url || "https://lotusnew.vercel.app/",
    user_data: userData
  };
  const payload = { data: [event] };
  if (process.env.META_TEST_EVENT_CODE) payload.test_event_code = process.env.META_TEST_EVENT_CODE;

  const response = await fetch(`https://graph.facebook.com/${apiVersion}/${pixelId}/events?access_token=${encodeURIComponent(accessToken)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  const data = await response.json();
  if (!response.ok || data.error) throw new Error(data.error?.message || "Meta CAPI request failed");
  return data;
}

export default async function handler(req, res) {
  console.log("Lotus Telegram webhook hit", { method: req.method, hasSecretHeader: !!req.headers["x-telegram-bot-api-secret-token"] });
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });

  const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!validSecret(req.headers["x-telegram-bot-api-secret-token"], expectedSecret)) {
    console.error("Lotus Telegram webhook rejected: secret mismatch or missing TELEGRAM_WEBHOOK_SECRET");
    return res.status(401).json({ ok: false, error: "Unauthorized webhook" });
  }

  try {
    const update = req.body || {};
    console.log("Lotus Telegram update received", { update_id: update.update_id ?? null, has_join_request: !!update.chat_join_request });
    if (update.chat_join_request) {
      const request = update.chat_join_request;
      const inviteLink = request.invite_link?.invite_link || null;
      let attribution = null;

      if (inviteLink) {
        try {
          const raw = await redisCommand(["GET", `lotus:invite:${inviteLink}`]);
          if (raw) {
            try { attribution = JSON.parse(raw); } catch { attribution = null; }
          }
        } catch (error) {
          console.error("Lotus attribution lookup failed; continuing Subscribe event without attribution:", error?.message || error);
        }
      }

      const subscriber = {
        telegram_user_id: request.from?.id || null,
        telegram_username: request.from?.username || null,
        chat_id: request.chat?.id || null,
        join_request_at: request.date ? new Date(request.date * 1000).toISOString() : new Date().toISOString(),
        invite_link: inviteLink,
        source: attribution?.source || null,
        campaign: attribution?.campaign || null,
        medium: attribution?.medium || null,
        content: attribution?.content || null,
        term: attribution?.term || null,
        click_id: attribution?.click_id || null,
        fbclid: attribution?.fbclid || null,
        fbp: attribution?.fbp || null,
        fbc: attribution?.fbc || null
      };

      const recordId = `${Date.now()}_${request.from?.id || "unknown"}`;
      try {
        await redisCommand(["SET", `lotus:subscriber:${recordId}`, JSON.stringify(subscriber), "EX", 90 * 24 * 60 * 60]);
        console.log("Lotus Telegram join request saved", { chat_id: subscriber.chat_id, user_id: subscriber.telegram_user_id, click_id: subscriber.click_id });
      } catch (error) {
        console.error("Lotus subscriber Redis save failed:", error?.message || error);
      }

      // Fire Subscribe for every received Telegram join request, even if invite attribution is unavailable.
      // Use a stable event_id so Meta can deduplicate retries of the same Telegram update.
      const eventId = `lotus_subscribe_${request.chat?.id || "chat"}_${request.from?.id || "user"}_${request.date || update.update_id || "unknown"}`;
      try {
        const result = await sendMetaSubscribe(attribution || {}, request.date, eventId, request.from?.id);
        console.log("Lotus Meta CAPI Subscribe sent", {
          event_id: eventId,
          events_received: result.events_received ?? null,
          attribution_found: !!attribution?.click_id
        });
      } catch (error) {
        console.error("Lotus Meta CAPI Subscribe failed:", error?.message || error);
      }
    } else {
      console.log("Lotus Telegram webhook: update did not contain chat_join_request");
    }
    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error("Lotus Telegram webhook error:", error);
    return res.status(500).json({ ok: false, error: "Webhook processing failed" });
  }
}
