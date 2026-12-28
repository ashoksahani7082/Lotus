import crypto from "node:crypto";

export default async function handler(req, res) {
  console.log("Lotus create-invite request", { method: req.method });
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  const redisUrl = process.env.KV_REST_API_URL;
  const redisToken = process.env.KV_REST_API_TOKEN;

  if (!token || !chatId) {
    console.error("Lotus create-invite missing Telegram environment", { hasBotToken: !!token, hasChatId: !!chatId });
    return res.status(500).json({ ok: false, error: "Telegram settings missing: check TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in Vercel" });
  }
  if (!redisUrl || !redisToken) {
    console.error("Lotus create-invite missing Redis environment", { hasRedisUrl: !!redisUrl, hasRedisToken: !!redisToken });
    return res.status(500).json({ ok: false, error: "Redis settings missing: check KV_REST_API_URL and KV_REST_API_TOKEN in Vercel" });
  }

  const clean = (value, max = 200) => {
    if (typeof value !== "string") return null;
    const valueTrimmed = value.trim();
    return valueTrimmed ? valueTrimmed.slice(0, max) : null;
  };

  try {
    const body = req.body || {};
    const selectedPixel = "2126703098121806";
    const clickId = crypto.randomUUID().replaceAll("-", "");
    const linkName = `lotus_${clickId.slice(0, 24)}`;
    const attribution = {
      click_id: clickId,
      pixel_id: selectedPixel,
      fbclid: clean(body.fbclid, 500),
      source: clean(body.source),
      campaign: clean(body.campaign),
      medium: clean(body.medium),
      content: clean(body.content),
      term: clean(body.term),
      landing_referrer: clean(body.landing_referrer, 120),
      landing_url: clean(body.landing_url, 1000),
      fbp: clean(body.fbp, 200),
      fbc: clean(body.fbc, 200),
      user_agent: clean(body.user_agent, 500),
      created_at: new Date().toISOString()
    };

    const telegramResponse = await fetch(`https://api.telegram.org/bot${token}/createChatInviteLink`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        name: linkName,
        expire_date: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60,
        creates_join_request: true
      })
    });
    const telegramData = await telegramResponse.json();
    console.log("Lotus Telegram createChatInviteLink response", { ok: telegramData.ok, description: telegramData.description || null });
    if (!telegramResponse.ok || !telegramData.ok || !telegramData.result?.invite_link) {
      console.error("Lotus Telegram invite creation failed", telegramData);
      return res.status(502).json({ ok: false, error: telegramData.description || "Telegram invite creation failed" });
    }

    const inviteLink = telegramData.result.invite_link;
    const redisResponse = await fetch(redisUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${redisToken}`,
        "content-type": "application/json"
      },
      body: JSON.stringify([
        "SET",
        `lotus:invite:${inviteLink}`,
        JSON.stringify({ ...attribution, invite_link: inviteLink, telegram_link_name: linkName }),
        "EX",
        8 * 24 * 60 * 60
      ])
    });
    const redisData = await redisResponse.json();
    console.log("Lotus invite attribution Redis save", { ok: redisResponse.ok && !redisData.error });
    if (!redisResponse.ok || redisData.error) {
      console.error("Lotus Redis mapping save failed", redisData);
      return res.status(502).json({ ok: false, error: "Could not save invite attribution" });
    }

    console.log("Lotus invite created successfully", { click_id: clickId });
    return res.status(200).json({ ok: true, invite_link: inviteLink, click_id: clickId });
  } catch (error) {
    console.error("Lotus create-invite error:", error?.stack || error?.message || error);
    return res.status(500).json({ ok: false, error: "Server error" });
  }
}
