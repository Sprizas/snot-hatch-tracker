import { UI_COLORS, uiEscape, uiTextBlocks, uiThumbnail, uiDivider, uiButton, uiRow, uiContainer, uiMessage } from "./discord-ui.js";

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

// Per-player, per-server notification preferences. Missing entries mean ON.
// This is separate from the existing personal ping preference.
export function hatchNotificationPreferenceKey(guildId, discordId, rarity) {
  const kind = String(rarity ?? "").trim().toLowerCase();
  if (!["secret", "exclusive"].includes(kind)) throw new Error("Unsupported hatch rarity");
  return `hatch_notify:${guildId}:${discordId}:${kind}`;
}

function hatchNotificationEnabled(rarity, storedValue) {
  const kind = String(rarity ?? "").trim().toLowerCase();
  if (!["secret", "exclusive"].includes(kind)) return false;
  if (storedValue == null) return true;
  try { return JSON.parse(storedValue) !== false; }
  catch { return true; }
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
  if (value == null || String(value).trim() === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return `${Math.ceil(number).toLocaleString("en-US")}x`;
}

function formatChance(value) {
  // Pets Universe reports chance in percentage points, as in hatch commands.
  const chance = Number(value) / 100;
  if (!Number.isFinite(chance) || chance <= 0) return null;
  const denominator = 1 / chance;
  if (denominator >= 1) return `1 in ${Math.round(denominator).toLocaleString("en-US")}`;
  return `${(chance * 100).toLocaleString("en-US", {maximumFractionDigits: 6})}%`;
}

function formatValue(value) {
  if (value == null || String(value).trim() === "") return null;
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

// A compact public notification with a reversible Details button. The button
// carries the original rounded RAP, not a new value fetched when it is clicked.
const HATCH_DETAILS_PREFIX = "hatchdetails:";
const DISCORD_API = "https://discord.com/api/v10";
const snowflake = value => /^[1-9]\d{0,19}$/.test(String(value ?? ""));
function label(value, max = 160) {
  return uiEscape(Array.from(String(value ?? "")).slice(0, max).join(""));
}
function detailId(hatchId, expanded, shouldPing, rap) {
  const id = String(hatchId ?? "");
  if (!id || /[\u0000-\u001f\u007f]/.test(id)) return null;
  const value = typeof rap === "string" && /^-?[0-9,]+$/.test(rap) && rap.length <= 30 ? rap : "na";
  const result = `${HATCH_DETAILS_PREFIX}${expanded ? "hide" : "show"}:${shouldPing ? 1 : 0}:${value}:${id}`;
  return result.length <= 100 ? result : null;
}
function parseDetailsId(value) {
  const text = String(value ?? "");
  if (text.length > 100) return null;
  const match = /^hatchdetails:(show|hide):([01]):(na|-?[0-9,]{1,30}):([^\u0000-\u001f\u007f]+)$/.exec(text);
  return match ? { expand: match[1] === "show", ping: match[2] === "1", rap: match[3] === "na" ? null : match[3], hatchId: match[4] } : null;
}
function hatchDetailsText(hatch, rap) {
  const raw = hatch.raw || {};
  const lines = [];
  const field = (name, value) => {
    if (value !== null && value !== undefined && String(value).trim()) lines.push(`**${label(name, 70)}:** ${label(value, 220)}`);
  };
  field("Roblox", hatch.username);
  field("Rarity", hatch.rarity);
  if (hatch.serial != null) field("Serial", `#${hatch.serial}`);
  field("Egg", hatch.source);
  field("Luck", formatMultiplier(raw.luck));
  field("Secret Luck", formatMultiplier(raw.sluck));
  field("Trading Value (RAP)", rap);
  field("Variant / Mutation", getMutations(raw, hatch));
  const opened = Number(raw.opened);
  if (Number.isFinite(opened) && opened > 0) field(raw.opened_label || "Eggs Opened", opened.toLocaleString("en-US"));
  const at = Number(hatch.hatched_at);
  if (Number.isSafeInteger(at) && at > 0) lines.push(`**Hatched:** <t:${at}:F> (<t:${at}:R>)`);
  return lines.length ? lines.join("\n") : "No additional details available.";
}
function buildHatchNotification(hatch, { hatchId, discordId, shouldPing = false, expanded = false, rap = null, notify = false } = {}) {
  const raw = hatch.raw || {};
  const pet = label(hatch.pretty || hatch.pet || "Unknown Pet", 180);
  const rarity = hatch.rarity ? label(hatch.rarity, 40) : "";
  const playerName = label(hatch.display_name || hatch.username || "Unknown");
  shouldPing = Boolean(shouldPing && snowflake(discordId));
  const player = shouldPing ? `<@${discordId}>` : playerName;
  const chance = formatChance(raw.chance ?? hatch.chance);
  const heading = `## 🎉 New${rarity ? ` ${rarity}` : ""} Hatch!`;
  const summary = `${heading}\n**${pet}**\n**Player:** ${player}\n**Odds:** ${chance || "Unavailable"}`;
  const assetId = raw.icon;
  const image = assetId && /^\d+$/.test(String(assetId))
    ? `${PUBLIC_BASE_URL}/api/pet-image?assetId=${encodeURIComponent(assetId)}` : null;
  const parts = image ? [uiThumbnail(summary, image, String(hatch.pretty || hatch.pet || "Pet").slice(0, 1024))] : uiTextBlocks(summary);
  const id = detailId(hatchId, expanded, shouldPing, rap);
  // Very long provider IDs cannot fit Discord's 100-character custom ID limit.
  // Show their complete details instead of silently losing information.
  if (expanded || !id) parts.push(uiDivider(), ...uiTextBlocks(hatchDetailsText(hatch, rap)));
  if (id) parts.push(uiRow(uiButton(expanded ? "Hide details" : "Details", id)));
  return uiMessage([uiContainer(UI_COLORS.hatching, parts)], {
    mentionUsers: notify && shouldPing ? [String(discordId)] : []
  });
}

async function sendNotification(env, hatch, discordId, guildId, channelId, values) {
  if (!env.DISCORD_BOT_TOKEN) throw new Error("DISCORD_BOT_TOKEN is missing");
  if (!channelId) throw new Error("No notification channel is configured for this server");
  const valueItem = findPetValue(values, hatch);
  const rap = valueItem ? formatValue(valueItem.rap) : null;
  const shouldPing = snowflake(discordId) && await getPingPreference(env, guildId, discordId);
  const payload = buildHatchNotification(hatch, {
    hatchId: hatch.id, discordId, shouldPing, rap, notify: true
  });
  const response = await fetch(`${DISCORD_API}/channels/${channelId}/messages`, {
    method: "POST",
    headers: {Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json"},
    body: JSON.stringify(payload)
  });
  if (!response.ok) {
    const details = await response.text();
    throw new Error(`Discord error ${response.status}: ${details.slice(0, 500)}`);
  }
}

// Export the interaction handler for the main worker. The main entry point
// must verify Discord's signature before invoking it. Anyone in the channel
// may expand or collapse a public notification. No new mention is allowed.
export function isHatchDetailsInteraction(interaction) {
  return interaction?.type === 3 && String(interaction.data?.custom_id || "").startsWith(HATCH_DETAILS_PREFIX);
}
async function updateHatchDetails(interaction, env, state) {
  const row = await env.DB.prepare(`
    SELECT d.payload_json, d.discord_id, h.hatched_at AS saved_hatched_at
    FROM hatch_notification_deliveries d
    INNER JOIN hatches h ON h.id = d.hatch_id
    WHERE d.hatch_id = ? AND d.guild_id = ?
    LIMIT 1
  `).bind(state.hatchId, String(interaction.guild_id)).first();
  if (!row) throw new Error("Recorded notification details are no longer available.");
  const hatch = JSON.parse(row.payload_json);
  hatch.hatched_at = Number(row.saved_hatched_at);
  const payload = buildHatchNotification(hatch, {
    hatchId: state.hatchId, discordId: row.discord_id, shouldPing: state.ping,
    expanded: state.expand, rap: state.rap, notify: false
  });
  const app = interaction.application_id || env.DISCORD_APPLICATION_ID;
  const response = await fetch(`${DISCORD_API}/webhooks/${app}/${interaction.token}/messages/@original`, {
    method: "PATCH", headers: {"Content-Type": "application/json"},
    body: JSON.stringify(payload), signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error(`Discord update HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
}
async function reportDetailsError(interaction, env, error) {
  console.error("Hatch details update failed:", String(error?.message || error));
  const app = interaction.application_id || env.DISCORD_APPLICATION_ID;
  // Only transient failure notices are private; the actual details are public.
  const payload = uiMessage([uiContainer(UI_COLORS.error, uiTextBlocks("Could not load hatch details. Please try again later."))], {ephemeral: true});
  try {
    const response = await fetch(`${DISCORD_API}/webhooks/${app}/${interaction.token}`, {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify(payload), signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) console.error("Hatch details error response rejected:", response.status);
  } catch (failure) { console.error("Hatch details error response failed:", String(failure?.message || failure)); }
}
export function handleHatchDetailsInteraction(interaction, env, ctx) {
  const state = parseDetailsId(interaction.data?.custom_id);
  const app = String(interaction.application_id || env.DISCORD_APPLICATION_ID || "");
  if (!state || !snowflake(interaction.guild_id) || !env.DB || !snowflake(app) || String(interaction.message?.author?.id || "") !== app) {
    return Response.json({type: 4, data: uiMessage([uiContainer(UI_COLORS.error, uiTextBlocks("These hatch details are unavailable."))], {ephemeral: true})});
  }
  ctx.waitUntil(updateHatchDetails(interaction, env, state).catch(error => reportDetailsError(interaction, env, error)));
  return Response.json({type: 6});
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
      d.attempts, s.channel_id, h.hatched_at AS saved_hatched_at,
      h.rarity AS saved_rarity, p.value AS notification_preference
    FROM hatch_notification_deliveries d
    INNER JOIN hatch_guild_settings s ON s.guild_id = d.guild_id
    INNER JOIN hatches h ON h.id = d.hatch_id
    LEFT JOIN hatch_tracker_state p
      ON p.key = 'hatch_notify:' || d.guild_id || ':' || d.discord_id || ':' || LOWER(TRIM(h.rarity))
    WHERE d.status = 'pending' AND d.next_attempt_at <= ?
      AND h.hatched_at >= ?
    ORDER BY d.created_at ASC
    LIMIT ?
  `).bind(now, NOTIFY_FROM, MAX_NOTIFICATIONS_PER_CYCLE).all();
  const rows = result.results || [];
  if (!rows.length) return {sent: 0, suppressedByPreference: 0, errors: []};
  let values;
  let sent = 0;
  let suppressedByPreference = 0;
  const errors = [];
  for (const row of rows) {
    try {
      // Suppress only the selected server's pending delivery, never hatch history.
      // Do not replay notifications that were intentionally disabled when processed.
      if (!hatchNotificationEnabled(row.saved_rarity, row.notification_preference)) {
        const removed = await env.DB.prepare(`
          DELETE FROM hatch_notification_deliveries
          WHERE hatch_id = ? AND guild_id = ? AND status = 'pending'
        `).bind(String(row.hatch_id), String(row.guild_id)).run();
        suppressedByPreference += Number(removed.meta?.changes || 0);
        continue;
      }
      const hatch = JSON.parse(row.payload_json);
      // Independent check against the canonical saved hatch timestamp.
      const hatchTime = Number(row.saved_hatched_at);
      if (!Number.isFinite(hatchTime) || hatchTime < NOTIFY_FROM) continue;
      hatch.hatched_at = hatchTime;
      hatch.id = String(row.hatch_id);
      hatch.rarity = String(row.saved_rarity).trim();
      // Fetch values only if at least one notification is actually eligible.
      if (values === undefined) values = await fetchValueItems();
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
  return {sent, suppressedByPreference, errors};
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
