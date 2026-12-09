import { readCWWarState } from "./cw-war-state.js";

const DISCORD_API = "https://discord.com/api/v10";
const PETS_API = "https://petsuniverse.org/api/public.php";
const REPORT_INTERVAL = 3600;
const COLLECTION_MAX_AGE = 600;

export const CW_COMMAND = {
  name: "cw",
  description: "Manage Clan Wars tracking",
  default_member_permissions: "8",
  dm_permission: false,
  options: [
    {
      type: 1, name: "setup", description: "Configure Clan Wars for this server",
      options: [
        { type: 3, name: "clan", description: "Pets Universe clan ID or clan website URL", required: true, max_length: 250 },
        { type: 7, name: "channel", description: "Channel for hourly Clan Wars reports", required: true, channel_types: [0, 5] }
      ]
    },
    { type: 1, name: "start", description: "Enable hourly Clan Wars reports" },
    { type: 1, name: "end", description: "Disable hourly Clan Wars reports" },
    { type: 1, name: "status", description: "View this server's Clan Wars configuration" }
  ]
};

function unixNow() { return Math.floor(Date.now() / 1000); }
function hourNow() { return Math.floor(unixNow() / REPORT_INTERVAL); }
function json(data) { return Response.json(data); }
function reply(content) {
  return json({ type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } });
}
function isAdministrator(interaction) {
  try { return (BigInt(interaction.member?.permissions ?? "0") & 8n) === 8n; }
  catch { return false; }
}
function timestamp(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
function relative(value, fallback = "Not recorded yet") {
  const t = timestamp(value);
  return t === null ? fallback : `<t:${t}:R>`;
}
function absolute(value) {
  const t = timestamp(value);
  return t === null ? "Unknown" : `<t:${t}:F> (<t:${t}:R>)`;
}
function safeName(value) {
  return String(value || "Unknown").replace(/[\r\n\t]/g, " ")
    .slice(0, 100).replace(/[\\`*_~|<>\[\]]/g, "\\$&");
}
function parseClanId(input) {
  const value = String(input ?? "").trim();
  if (!value) throw new Error("Enter a clan ID or clan URL.");
  let clanId = value;
  if (value.includes("://")) {
    const url = new URL(value);
    if (url.protocol !== "https:" || !["petsuniverse.org", "www.petsuniverse.org"].includes(url.hostname)) {
      throw new Error("Use a valid Pets Universe clan URL.");
    }
    const match = url.pathname.match(/^\/clan\/([A-Za-z0-9_-]+)\/?$/);
    if (!match) throw new Error("Invalid clan URL.");
    clanId = match[1];
  }
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(clanId)) throw new Error("Invalid clan ID.");
  return clanId;
}
async function validateClan(clanId) {
  const url = new URL(PETS_API);
  url.searchParams.set("r", "clan");
  url.searchParams.set("id", clanId);
  const response = await fetch(url.toString(), {
    headers: { Accept: "application/json", "Cache-Control": "no-cache" },
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error(`Could not verify clan: HTTP ${response.status}`);
  const payload = await response.json();
  const data = payload?.data ?? payload;
  const clan = data?.clan ?? payload?.clan;
  if (payload?.ok === false || data?.ok === false || !clan || !clan.name || !Array.isArray(clan.members)) {
    throw new Error("Clan not found or API response is invalid.");
  }
  if (clan.id && String(clan.id) !== clanId) throw new Error("The API returned a different clan.");
  return { id: clanId, name: String(clan.name).slice(0, 100), tag: String(clan.tag ?? "").slice(0, 30) };
}
async function validateChannel(env, guildId, channelId) {
  if (!env.DISCORD_BOT_TOKEN) throw new Error("Discord bot token is missing.");
  if (!/^\d{15,25}$/.test(channelId)) throw new Error("Invalid report channel.");
  const response = await fetch(`${DISCORD_API}/channels/${channelId}`, {
    headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }, signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error("I cannot access that channel. Check bot permissions.");
  const channel = await response.json();
  if (String(channel.guild_id ?? "") !== guildId) throw new Error("Choose a channel belonging to this server.");
  if (![0, 5].includes(Number(channel.type))) throw new Error("Choose a text or announcement channel.");
  return channel;
}
export async function getCWGuildSettings(env, guildId) {
  return env.DB.prepare(`SELECT * FROM cw_guild_settings WHERE guild_id = ? LIMIT 1`).bind(guildId).first();
}
async function getCollectionState(env, clanId) {
  return env.DB.prepare(`SELECT * FROM cw_collection_state WHERE clan_id = ? LIMIT 1`).bind(clanId).first();
}
function warLines(war, now = unixNow()) {
  if (war?.active) return [
    `**Clan War:** Active — ${safeName(war.battle_name || war.battle_id)}`,
    `**War ends:** ${absolute(war.end_at)}`
  ];
  if (!war || war.phase === "unknown") return [
    "**Clan War:** Status unavailable — CW points and reports paused"
  ];
  const next = war.phase === "upcoming" ? timestamp(war.start_at) : timestamp(war.next_start_at);
  const nextName = war.phase === "upcoming" ? war.battle_name : war.next_name;
  return [
    "**Clan War:** Inactive",
    ...(next !== null && next > now ? [`**Next war:** ${safeName(nextName || "Clan War")} — ${absolute(next)}`] : [])
  ];
}
function pointsReady(state, war, now = unixNow()) {
  const pointsAt = timestamp(state?.last_points_collection_at);
  const successAt = timestamp(state?.last_success_at);
  return Boolean(war?.active && !state?.last_error && pointsAt !== null &&
    pointsAt === successAt && pointsAt >= war.start_at && pointsAt < war.end_at &&
    pointsAt <= now && now - pointsAt <= COLLECTION_MAX_AGE);
}
function reportsLabel(enabled, war, state) {
  if (!enabled) return "Disabled";
  if (!war?.active) return war?.phase === "unknown"
    ? "Enabled — paused (war status unavailable)" : "Enabled — paused between wars";
  if (!pointsReady(state, war)) return "Enabled — waiting for valid points collection";
  if (hourNow() * REPORT_INTERVAL < Number(war.start_at) + REPORT_INTERVAL) {
    return "Enabled — waiting for first full hour of the war";
  }
  return "Enabled — active war";
}
function rubiesLabel(state, now = unixNow()) {
  const at = timestamp(state?.last_rubies_collection_at);
  if (state?.last_error) return "Collection error — check Worker logs";
  if (at === null) return "Waiting for first collection";
  if (at > now || now - at > COLLECTION_MAX_AGE) return "Collection delayed";
  return "Collecting";
}
async function setupCW(interaction, env, options) {
  const guildId = String(interaction.guild_id);
  const actorId = String(interaction.member?.user?.id ?? "");
  if (!actorId) throw new Error("Discord user ID is missing.");
  const clanId = parseClanId(options.find(option => option.name === "clan")?.value);
  const channelId = String(options.find(option => option.name === "channel")?.value ?? "");
  const [clan] = await Promise.all([validateClan(clanId), validateChannel(env, guildId, channelId)]);
  await env.DB.prepare(`
    INSERT INTO cw_guild_settings (
      guild_id, clan_id, clan_name, report_channel_id, reporting_enabled,
      configured_by, configured_at, last_report_hour
    ) VALUES (?, ?, ?, ?, 0, ?, ?, NULL)
    ON CONFLICT(guild_id) DO UPDATE SET
      reporting_enabled = CASE WHEN cw_guild_settings.clan_id = excluded.clan_id
        THEN cw_guild_settings.reporting_enabled ELSE 0 END,
      last_report_hour = CASE WHEN cw_guild_settings.clan_id = excluded.clan_id
        THEN cw_guild_settings.last_report_hour ELSE NULL END,
      clan_id = excluded.clan_id, clan_name = excluded.clan_name,
      report_channel_id = excluded.report_channel_id,
      configured_by = excluded.configured_by, configured_at = excluded.configured_at
  `).bind(guildId, clan.id, clan.name, channelId, actorId, unixNow()).run();
  const [settings, war, state] = await Promise.all([
    getCWGuildSettings(env, guildId), readCWWarState(env), getCollectionState(env, clanId)
  ]);
  const enabled = Number(settings.reporting_enabled) === 1;
  return [
    "**Clan Wars configured successfully**", "",
    `**Clan:** ${safeName(clan.name)}`, `**Tag:** ${safeName(clan.tag)}`,
    `**Clan ID:** \`${clan.id}\``, `**Report channel:** <#${channelId}>`,
    `**Hourly reports:** ${reportsLabel(enabled, war, state)}`, ...warLines(war), "",
    enabled ? "Hourly reports remain enabled." : "Use `/cw start` to enable hourly reports."
  ].join("\n");
}
async function startCW(env, guildId) {
  const settings = await getCWGuildSettings(env, guildId);
  if (!settings) return "Run `/cw setup` first.";
  const alreadyEnabled = Number(settings.reporting_enabled) === 1;
  if (!alreadyEnabled) {
    await env.DB.prepare(`
      UPDATE cw_guild_settings SET
        last_report_hour = CASE WHEN reporting_enabled = 0 THEN ? ELSE last_report_hour END,
        reporting_enabled = 1
      WHERE guild_id = ? AND clan_id = ?
    `).bind(hourNow(), guildId, settings.clan_id).run();
  }
  const [current, war, state] = await Promise.all([
    getCWGuildSettings(env, guildId), readCWWarState(env), getCollectionState(env, settings.clan_id)
  ]);
  if (!current || String(current.clan_id) !== String(settings.clan_id) || Number(current.reporting_enabled) !== 1) {
    return "The server configuration changed. Run `/cw status` and try again.";
  }
  return [
    alreadyEnabled ? "**Hourly CW reports already enabled**" : "**Hourly CW reports enabled**", "",
    `**Clan:** ${safeName(current.clan_name || current.clan_id)}`,
    `**Channel:** <#${current.report_channel_id}>`,
    `**Hourly reports:** ${reportsLabel(true, war, state)}`, ...warLines(war), "",
    "Reports run on full-hour boundaries during active wars, after at least one full hour of war time and a valid points collection.",
    "Reports automatically pause between wars and resume when conditions are met. This setting only affects this server.",
    "Rubies tracking continues independently."
  ].join("\n");
}
async function endCW(env, guildId) {
  const settings = await getCWGuildSettings(env, guildId);
  if (!settings) return "Run `/cw setup` first.";
  if (Number(settings.reporting_enabled) === 0) return "Hourly CW reports are already disabled.";
  await env.DB.prepare(`UPDATE cw_guild_settings SET reporting_enabled = 0 WHERE guild_id = ? AND clan_id = ?`)
    .bind(guildId, settings.clan_id).run();
  return [
    "**Hourly CW reports disabled**", "",
    "CW points collection continues during active wars. Rubies tracking continues independently.",
    "Existing history has been preserved. Other Discord servers are unaffected.", "",
    "Use `/cw start` to enable hourly reports again."
  ].join("\n");
}
async function statusCW(env, guildId) {
  const settings = await getCWGuildSettings(env, guildId);
  if (!settings) return "Clan Wars is not configured. Run `/cw setup`.";
  const [state, war] = await Promise.all([getCollectionState(env, settings.clan_id), readCWWarState(env)]);
  const enabled = Number(settings.reporting_enabled) === 1;
  const pointsLabel = war.active ? (pointsReady(state, war) ? "Collecting" : "Waiting for valid points collection")
    : war.phase === "unknown" ? "Paused — war status unavailable" : "Paused between wars";
  return [
    "**Clan Wars Configuration**", "",
    `**Clan:** ${safeName(settings.clan_name || settings.clan_id)}`,
    `**Clan ID:** \`${settings.clan_id}\``, `**Report channel:** <#${settings.report_channel_id}>`,
    `**Hourly reports:** ${reportsLabel(enabled, war, state)}`, ...warLines(war), "",
    `**CW points tracking:** ${pointsLabel}`, `**Rubies tracking:** ${rubiesLabel(state)}`,
    `**Last successful collection:** ${relative(state?.last_success_at, "No successful collection yet")}`,
    `**Last points collection:** ${relative(state?.last_points_collection_at)}`,
    `**Last Rubies collection:** ${relative(state?.last_rubies_collection_at)}`,
    `**Collection error:** ${state?.last_error ? "Yes — check Worker logs" : "None recorded"}`,
    `**War schedule checked:** ${relative(war.checked_at)}`, "",
    `**Configured:** ${relative(settings.configured_at)}`, `**Configured by:** <@${settings.configured_by}>`
  ].join("\n");
}
async function editOriginalResponse(interaction, env, content) {
  const applicationId = interaction.application_id ?? env.DISCORD_APPLICATION_ID;
  const url = `${DISCORD_API}/webhooks/${applicationId}/${interaction.token}/messages/@original`;
  const response = await fetch(url, {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: String(content).slice(0, 2000), allowed_mentions: { parse: [] } }),
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error(`Discord response failed: HTTP ${response.status}`);
}
async function processCWCommand(interaction, env, subcommand) {
  const guildId = String(interaction.guild_id);
  let content;
  try {
    switch (subcommand.name) {
      case "setup": content = await setupCW(interaction, env, subcommand.options ?? []); break;
      case "start": content = await startCW(env, guildId); break;
      case "end": content = await endCW(env, guildId); break;
      case "status": content = await statusCW(env, guildId); break;
      default: content = "Unknown Clan Wars command.";
    }
  } catch (error) {
    console.error("CW settings command failed:", String(error?.message ?? error));
    content = `Clan Wars command failed: ${String(error?.message ?? error)}`;
  }
  try { await editOriginalResponse(interaction, env, content); }
  catch (error) { console.error("CW interaction response failed:", String(error?.message ?? error)); }
}
export function handleCWCommand(interaction, env, ctx) {
  if (!interaction.guild_id) return reply("This command must be used inside a Discord server.");
  if (!isAdministrator(interaction)) return reply("Only server administrators can manage Clan Wars.");
  if (!env.DB) return reply("The database is not configured.");
  const subcommand = interaction.data?.options?.find(option => option.type === 1);
  if (!subcommand) return reply("Select a valid Clan Wars subcommand.");
  ctx.waitUntil(processCWCommand(interaction, env, subcommand));
  return json({ type: 5, data: { flags: 64 } });
}
