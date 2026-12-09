const API_BASE = "https://petsuniverse.org/api/public.php";
const PUBLIC_BASE_URL = "https://snot-hatch-tracker.sprizas15.workers.dev";

const MAX_NOTIFICATIONS_PER_CYCLE = 5;
const LOCK_SECONDS = 180;
// One-time migration/quota outage cutoff: 2026-12-10 00:00 UTC.
// This is an absolute timestamp, not a rolling expiry for future outages.
const NOTIFY_FROM = 1796860800;
const MAX_SUPPRESSED_PER_CYCLE = 100;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      try {
        const pending = await env.DB.prepare(`
          SELECT COUNT(*) AS count
          FROM hatch_notification_deliveries d
          JOIN hatches h ON h.id = d.hatch_id
          WHERE d.status = 'pending' AND h.hatched_at >= ?
        `).bind(NOTIFY_FROM).first();
        const configuredGuilds = await env.DB.prepare(`
          SELECT COUNT(*) AS count FROM hatch_guild_settings
        `).first();
        return json({
          ok: true,
          service: "snot-hatch-dispatcher",
          pendingNotifications: Number(pending?.count || 0),
          configuredGuilds: Number(configuredGuilds?.count || 0),
          notifyFrom: NOTIFY_FROM
        });
      } catch (error) {
        return json({ok: false, service: "snot-hatch-dispatcher", error: error.message}, 500);
      }
    }
    return json({ok: true, service: "snot-hatch-dispatcher"});
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runDispatcher(env).catch(error => {
      console.error("Dispatcher failed:", error.message);
    }));
  }
};

async function acquireLock(env) {
  const owner = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const result = await env.DB.prepare(`
    INSERT INTO hatch_tracker_state (key, value, updated_at)
    VALUES ('dispatcher_lock', ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value, updated_at = excluded.updated_at
    WHERE CAST(json_extract(hatch_tracker_state.value, '$.expiresAt') AS INTEGER) < ?
  `).bind(JSON.stringify({owner, expiresAt: now + LOCK_SECONDS}), now, now).run();
  return (result.meta?.changes || 0) > 0 ? owner : null;
}

async function releaseLock(env, owner) {
  await env.DB.prepare(`
    DELETE FROM hatch_tracker_state
    WHERE key = 'dispatcher_lock' AND json_extract(value, '$.owner') = ?
  `).bind(owner).run();
}

async function getPingPreference(env, guildId, discordId) {
  if (!guildId || !discordId) return false;
  const key = `toggle_ping:${guildId}:${discordId}`;
  const row = await env.DB.prepare(`
    SELECT value FROM hatch_tracker_state WHERE key = ? LIMIT 1
  `).bind(key).first();
  if (!row || row.value === null || row.value === undefined) return true;
  try { return Boolean(JSON.parse(row.value)); }
  catch {
    console.error("Invalid ping preference stored for:", guildId, discordId);
    return true;
  }
}

async function fetchValueItems() {
  try {
    const url = new URL(API_BASE);
    url.searchParams.set("r", "values");
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Values API failed (HTTP ${response.status})`);
    const result = await response.json();
    if (!result.ok || !Array.isArray(result.items)) throw new Error("Unexpected values response");
    return result.items;
  } catch (error) {
    console.error("Values lookup failed:", error.message);
    return [];
  }
}

function findPetValue(items, hatch) {
  const raw = hatch.raw || {};
  const name = String(raw.pretty || hatch.pretty || hatch.pet || "").trim();
  if (!name) return null;
  return items.find(item => item.k === `P:${name}` || (item.name === name && item.cat === "Unique")) || null;
}

function formatMultiplier(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return `${Math.ceil(number).toLocaleString("en-US")}x`;
}

function formatChance(value) {
  const chance = Number(value);
  if (!Number.isFinite(chance) || chance <= 0) return null;
  const denominator = 1 / chance;
  if (denominator >= 1) return `1 in ${Math.round(denominator).toLocaleString("en-US")}`;
  return `${(chance * 100).toLocaleString("en-US", {maximumFractionDigits: 6})}%`;
}

function formatValue(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.ceil(number).toLocaleString("en-US");
}

function getMutations(raw, hatch) {
  const mutations = [];
  if (raw.aura === true) mutations.push("Aura");
  if (raw.dust !== null && raw.dust !== undefined && raw.dust !== false && raw.dust !== "") {
    mutations.push(`Dust: ${String(raw.dust)}`);
  }
  const pet = String(hatch.pet || "").trim();
  const pretty = String(raw.pretty || hatch.pretty || "").trim();
  if (pretty && pet && pretty !== pet) mutations.push(pretty);
  return mutations.length ? mutations.join(", ") : null;
}

async function sendNotification(env, hatch, discordId, guildId, channelId, values) {
  if (!env.DISCORD_BOT_TOKEN) throw new Error("DISCORD_BOT_TOKEN is missing");
  if (!channelId) throw new Error("No notification channel is configured for this server");
  const raw = hatch.raw || {};
  const valueItem = findPetValue(values, hatch);
  const fields = [];
  if (hatch.rarity) fields.push({name: "Rarity", value: String(hatch.rarity), inline: true});
  if (hatch.serial != null) fields.push({name: "Serial", value: `#${hatch.serial}`, inline: true});
  if (hatch.source) fields.push({name: "Egg", value: String(hatch.source), inline: true});
  const luck = formatMultiplier(raw.luck);
  if (luck) fields.push({name: "Luck", value: luck, inline: true});
  const secretLuck = formatMultiplier(raw.sluck);
  if (secretLuck) fields.push({name: "Secret Luck", value: secretLuck, inline: true});
  const chance = formatChance(raw.chance ?? hatch.chance);
  if (chance) fields.push({name: "Hatch Chance", value: chance, inline: true});
  if (valueItem) {
    const rap = formatValue(valueItem.rap);
    if (rap) fields.push({name: "Trading Value (RAP)", value: rap, inline: true});
  }
  const mutations = getMutations(raw, hatch);
  if (mutations) fields.push({name: "Variant / Mutation", value: mutations, inline: false});
  const opened = Number(raw.opened);
  if (Number.isFinite(opened) && opened > 0) {
    fields.push({name: raw.opened_label || "Eggs Opened", value: opened.toLocaleString("en-US"), inline: true});
  }
  const assetId = raw.icon;
  const imageUrl = assetId && /^\d+$/.test(String(assetId))
    ? `${PUBLIC_BASE_URL}/api/pet-image?assetId=${encodeURIComponent(assetId)}` : null;
  const playerName = hatch.display_name || hatch.username || "Unknown";
  const pingEnabled = discordId ? await getPingPreference(env, guildId, discordId) : false;
  const shouldPing = Boolean(discordId) && Boolean(pingEnabled);
  const mention = shouldPing ? `<@${discordId}>` : `**${playerName}**`;
  const embed = {
    title: `New Hatch: ${hatch.pretty || hatch.pet || "Unknown Pet"}`,
    description: `**Player:** ${mention}\n**Roblox:** ${hatch.username || "Unknown"}`,
    color: 0xF1C40F,
    fields,
    timestamp: new Date(Number(hatch.hatched_at) * 1000).toISOString(),
    footer: {text: "SNOT Hatch Tracker"}
  };
  if (imageUrl) embed.image = {url: imageUrl};
  const response = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
    method: "POST",
    headers: {Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json"},
    body: JSON.stringify({
      content: shouldPing ? `<@${discordId}>` : `New hatch by ${playerName}!`,
      embeds: [embed],
      allowed_mentions: shouldPing ? {parse: [], users: [discordId]} : {parse: []}
    })
  });
  if (!response.ok) {
    const details = await response.text();
    throw new Error(`Discord error ${response.status}: ${details.slice(0, 500)}`);
  }
}

// Discard only pending delivery jobs, never hatch history or sent records.
// Newly rediscovered old hatches are subject to the same cutoff on every run.
async function suppressOldDeliveries(env) {
  const result = await env.DB.prepare(`
    DELETE FROM hatch_notification_deliveries
    WHERE status = 'pending' AND (hatch_id, guild_id) IN (
      SELECT d.hatch_id, d.guild_id
      FROM hatch_notification_deliveries d
      JOIN hatches h ON h.id = d.hatch_id
      WHERE d.status = 'pending' AND h.hatched_at < ?
      ORDER BY d.created_at ASC
      LIMIT ?
    )
  `).bind(NOTIFY_FROM, MAX_SUPPRESSED_PER_CYCLE).run();
  return Number(result.meta?.changes || 0);
}

async function dispatchNotifications(env) {
  const now = Math.floor(Date.now() / 1000);
  // Filter old jobs in the send query even if more remain than the cleanup limit.
  const result = await env.DB.prepare(`
    SELECT d.hatch_id, d.guild_id, d.discord_id, d.payload_json,
      d.attempts, s.channel_id, h.hatched_at AS saved_hatched_at
    FROM hatch_notification_deliveries d
    INNER JOIN hatch_guild_settings s ON s.guild_id = d.guild_id
    INNER JOIN hatches h ON h.id = d.hatch_id
    WHERE d.status = 'pending' AND d.next_attempt_at <= ?
      AND h.hatched_at >= ?
    ORDER BY d.created_at ASC
    LIMIT ?
  `).bind(now, NOTIFY_FROM, MAX_NOTIFICATIONS_PER_CYCLE).all();
  const rows = result.results || [];
  if (!rows.length) return {sent: 0, errors: []};
  const values = await fetchValueItems();
  let sent = 0;
  const errors = [];
  for (const row of rows) {
    try {
      const hatch = JSON.parse(row.payload_json);
      // Independent check against the canonical saved hatch timestamp.
      const hatchTime = Number(row.saved_hatched_at);
      if (!Number.isFinite(hatchTime) || hatchTime < NOTIFY_FROM) continue;
      hatch.hatched_at = hatchTime;
      await sendNotification(env, hatch, String(row.discord_id), String(row.guild_id), String(row.channel_id), values);
      await env.DB.prepare(`
        UPDATE hatch_notification_deliveries
        SET status = 'sent', sent_at = ?, last_error = NULL
        WHERE hatch_id = ? AND guild_id = ? AND status = 'pending'
      `).bind(Math.floor(Date.now() / 1000), String(row.hatch_id), String(row.guild_id)).run();
      sent++;
    } catch (error) {
      const attempts = Number(row.attempts || 0) + 1;
      const delay = Math.min(1800, 30 * (2 ** Math.min(attempts - 1, 6)));
      const message = String(error.message || "Unknown notification error").slice(0, 1000);
      await env.DB.prepare(`
        UPDATE hatch_notification_deliveries
        SET attempts = ?, next_attempt_at = ?, last_error = ?
        WHERE hatch_id = ? AND guild_id = ? AND status = 'pending'
      `).bind(attempts, Math.floor(Date.now() / 1000) + delay, message, String(row.hatch_id), String(row.guild_id)).run();
      errors.push({hatchId: String(row.hatch_id), guildId: String(row.guild_id), attempts, error: message});
      console.error("Notification retry scheduled:", row.guild_id, message);
    }
  }
  return {sent, errors};
}

async function runDispatcher(env) {
  const owner = await acquireLock(env);
  if (!owner) return {status: "busy"};
  try {
    const suppressedOldNotifications = await suppressOldDeliveries(env);
    const result = await dispatchNotifications(env);
    const output = {...result, suppressedOldNotifications, notifyFrom: NOTIFY_FROM};
    console.log("Dispatcher result:", JSON.stringify(output));
    return output;
  } finally {
    await releaseLock(env, owner);
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {"content-type": "application/json; charset=utf-8", "cache-control": "no-store"}
  });
}
