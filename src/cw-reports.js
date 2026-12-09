import { readCWWarState, classifyCWWar } from "./cw-war-state.js";

const DISCORD_API = "https://discord.com/api/v10";
const COLLECTION_INTERVAL = 300;
const REPORT_INTERVAL = 3600;

function unixNow() { return Math.floor(Date.now() / 1000); }
function numeric(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !value.trim()) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}
function formatNumber(value) {
  return value == null || !Number.isFinite(Number(value)) ? "Unavailable" : Number(value).toLocaleString("en-US");
}
function formatGain(value) {
  return value == null || !Number.isFinite(Number(value)) ? "Unavailable" : `${value >= 0 ? "+" : ""}${formatNumber(value)}`;
}
function calculateGain(current, previous) {
  const a = numeric(current), b = numeric(previous);
  return a === null || b === null ? null : a - b;
}
function safeName(value) {
  return String(value || "Unknown").replace(/[\r\n\t]/g, " ")
    .slice(0, 100).replace(/[\\`*_~|<>\[\]]/g, "\\$&");
}
function readPayload(snapshot) {
  try { return JSON.parse(snapshot?.payload_json || "{}") || {}; }
  catch { return {}; }
}
function readMemberIds(snapshot) {
  const ids = readPayload(snapshot).member_ids;
  return Array.isArray(ids) ? [...new Set(ids.map(String))] : [];
}
function belongsToWar(snapshot, war, cutoff) {
  return Boolean(snapshot && readPayload(snapshot).war_id === war.battle_id &&
    Number(snapshot.captured_at) >= war.start_at &&
    Number(snapshot.captured_at) < war.end_at && Number(snapshot.captured_at) <= cutoff);
}
async function getClanSnapshot(env, clanId, cutoff) {
  return env.DB.prepare(`
    SELECT * FROM cw_clan_snapshots
    WHERE clan_id = ? AND captured_at <= ?
    ORDER BY captured_at DESC, id DESC LIMIT 1
  `).bind(clanId, cutoff).first();
}
async function getMemberSnapshots(env, clanId, memberIds, cutoff) {
  if (!memberIds.length) return new Map();
  const result = await env.DB.prepare(`
    SELECT snapshot.* FROM json_each(?) AS member
    JOIN cw_member_snapshots AS snapshot ON snapshot.id = (
      SELECT id FROM cw_member_snapshots
      WHERE clan_id = ? AND user_id = CAST(member.value AS TEXT)
        AND captured_at <= ?
      ORDER BY captured_at DESC, id DESC LIMIT 1
    )
  `).bind(JSON.stringify(memberIds), clanId, cutoff).all();
  return new Map((result.results || []).map(snapshot => [String(snapshot.user_id), snapshot]));
}

// Use the latest as-of snapshot, NOT the latest matching-war snapshot. This
// respects null markers written when points tracking was paused or uncertain.
export async function buildCWHourlyReport(env, clanId, reportHour, cachedWar = null) {
  const now = unixNow();
  const war = cachedWar ? classifyCWWar(cachedWar, now) : await readCWWarState(env, now);
  if (!war.active) return null;
  const reportBoundary = reportHour * REPORT_INTERVAL;
  if (reportHour !== Math.floor(now / REPORT_INTERVAL) ||
      reportBoundary < war.start_at + REPORT_INTERVAL || reportBoundary >= war.end_at) return null;

  const state = await env.DB.prepare(`
    SELECT * FROM cw_collection_state WHERE clan_id = ? LIMIT 1
  `).bind(clanId).first();
  const endTime = numeric(state?.last_success_at);
  const pointsTime = numeric(state?.last_points_collection_at);
  if (!endTime || pointsTime !== endTime || endTime < reportBoundary ||
      endTime < war.start_at || endTime >= war.end_at ||
      endTime > now || now - endTime > COLLECTION_INTERVAL * 2) return null;

  const currentBucket = Math.floor(endTime / COLLECTION_INTERVAL) * COLLECTION_INTERVAL;
  const startTime = currentBucket - REPORT_INTERVAL;
  const startCutoff = startTime + COLLECTION_INTERVAL - 1;
  if (startTime < war.start_at) return null;

  const [currentClan, candidatePrevious] = await Promise.all([
    getClanSnapshot(env, clanId, endTime), getClanSnapshot(env, clanId, startCutoff)
  ]);
  if (!belongsToWar(currentClan, war, endTime) || numeric(currentClan.clan_points) === null) return null;
  const previousClan = belongsToWar(candidatePrevious, war, startCutoff) &&
    numeric(candidatePrevious.clan_points) !== null ? candidatePrevious : null;
  const currentPayload = readPayload(currentClan);
  const currentMemberIds = readMemberIds(currentClan);
  const previousMemberIds = new Set(readMemberIds(previousClan));
  const [currentMembers, previousMembers] = await Promise.all([
    getMemberSnapshots(env, clanId, currentMemberIds, endTime),
    getMemberSnapshots(env, clanId, currentMemberIds.filter(id => previousMemberIds.has(id)), startCutoff)
  ]);
  const members = currentMemberIds.map(userId => {
    const current = currentMembers.get(userId);
    const previous = previousMembers.get(userId);
    const points = belongsToWar(current, war, endTime) ? numeric(current.points) : null;
    const existedPreviously = previousMemberIds.has(userId);
    const previousPoints = existedPreviously && belongsToWar(previous, war, startCutoff) ? numeric(previous.points) : null;
    return {
      user_id: userId, username: current?.username || userId,
      display_name: current?.display_name || current?.username || userId,
      points, gain: calculateGain(points, previousPoints),
      newly_joined: Boolean(previousClan) && !existedPreviously
    };
  });
  members.sort((a, b) => {
    if (a.gain === null && b.gain !== null) return 1;
    if (a.gain !== null && b.gain === null) return -1;
    if (a.gain !== null && b.gain !== null && a.gain !== b.gain) return b.gain - a.gain;
    return Number(b.points ?? 0) - Number(a.points ?? 0);
  });
  return {
    clan_id: clanId, clan_name: currentPayload.name || clanId, clan_tag: currentPayload.tag || "",
    war_id: war.battle_id, war_name: war.battle_name || war.battle_id,
    report_hour: reportHour, start_time: startTime, end_time: endTime,
    clan_points: currentClan.clan_points, clan_gain: calculateGain(currentClan.clan_points, previousClan?.clan_points),
    global_rank: currentClan.global_rank, season_rank: currentClan.season_rank,
    member_count: currentClan.member_count, history_available: Boolean(previousClan), members
  };
}

function buildDescription(report) {
  const header = [
    `**War:** ${safeName(report.war_name)}`,
    `**Clan points:** ${formatNumber(report.clan_points)}`,
    `**Hourly gain:** ${formatGain(report.clan_gain)}`,
    `**Season rank:** ${formatNumber(report.season_rank)}`,
    `**Global rank:** ${formatNumber(report.global_rank)}`,
    `**Members:** ${formatNumber(report.member_count)}`, "", "**Hourly Member Leaderboard**", ""
  ].join("\n");
  let rankedCount = 0;
  const lines = report.members.map(member => {
    const name = safeName(member.display_name);
    if (member.gain === null) return `• ${name} — ${member.newly_joined ? "New member" : "Insufficient history"}`;
    return `**${++rankedCount}.** ${name} — ${formatGain(member.gain)}`;
  });
  if (!lines.length) lines.push("No member data available.");
  const footer = ["", `**Period:** <t:${report.start_time}:t> – <t:${report.end_time}:t>`,
    `**Updated:** <t:${report.end_time}:R>`, "", report.history_available
      ? "Gains are based on recorded five-minute snapshots from this war."
      : "Collecting history. Hourly gains are not available yet."].join("\n");
  let description = header + "\n", included = 0;
  for (const line of lines) {
    if (description.length + line.length + footer.length + 100 > 4096) break;
    description += line + "\n";
    included++;
  }
  if (included < lines.length) description += `\n${lines.length - included} additional members not displayed.\n`;
  return description + footer;
}
function createNonce(guildId, reportHour) {
  return `cw${BigInt(guildId).toString(36)}-${Number(reportHour).toString(36)}`;
}
async function sendReport(env, settings, report) {
  if (!env.DISCORD_BOT_TOKEN) throw new Error("Missing DISCORD_BOT_TOKEN");
  const name = safeName(report.clan_tag || report.clan_name || settings.clan_name);
  const response = await fetch(`${DISCORD_API}/channels/${settings.report_channel_id}/messages`, {
    method: "POST",
    headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      nonce: createNonce(settings.guild_id, report.report_hour), enforce_nonce: true,
      allowed_mentions: { parse: [] }, embeds: [{
        title: `${name} — Hourly Clan Wars Report`, description: buildDescription(report),
        color: 3447003, timestamp: new Date(report.end_time * 1000).toISOString(), footer: { text: "Clan Wars Tracker" }
      }]
    }), signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error(`Discord HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return response.json();
}
async function getCurrentSettings(env, guildId) {
  return env.DB.prepare(`SELECT * FROM cw_guild_settings WHERE guild_id = ? LIMIT 1`).bind(guildId).first();
}
async function markReportSent(env, settings, reportHour) {
  await env.DB.prepare(`
    UPDATE cw_guild_settings SET last_report_hour = ?
    WHERE guild_id = ? AND clan_id = ? AND report_channel_id = ? AND reporting_enabled = 1
      AND (last_report_hour IS NULL OR last_report_hour < ?)
  `).bind(reportHour, settings.guild_id, settings.clan_id, settings.report_channel_id, reportHour).run();
}

export async function runCWReports(env) {
  if (!env.DB) throw new Error("Missing D1 database binding: DB");
  const reportHour = Math.floor(unixNow() / REPORT_INTERVAL);
  const war = await readCWWarState(env);
  if (!war.active) {
    const result = { status: "paused", reason: war.phase === "unknown" ? "war_unknown" : "war_inactive",
      war_phase: war.phase, war_id: war.battle_id ?? null, report_hour: reportHour,
      eligible_servers: 0, sent: 0, results: [] };
    console.log("CW reports paused:", JSON.stringify(result));
    return result;
  }
  const enabledServers = await env.DB.prepare(`
    SELECT * FROM cw_guild_settings WHERE reporting_enabled = 1
      AND (last_report_hour IS NULL OR last_report_hour < ?)
    ORDER BY clan_id, guild_id
  `).bind(reportHour).all();
  const reportCache = new Map(), results = [];
  for (const server of enabledServers.results || []) {
    const guildId = String(server.guild_id), clanId = String(server.clan_id);
    try {
      if (!reportCache.has(clanId)) reportCache.set(clanId, await buildCWHourlyReport(env, clanId, reportHour, war));
      const report = reportCache.get(clanId);
      if (!report) {
        results.push({ guild_id: guildId, clan_id: clanId, status: "waiting_for_collection" });
        continue;
      }
      const settings = await getCurrentSettings(env, guildId);
      if (!settings || Number(settings.reporting_enabled) !== 1 || String(settings.clan_id) !== clanId ||
          Number(settings.last_report_hour ?? 0) >= reportHour) continue;
      // Recheck stored state just before posting: war end, API errors, or a
      // concurrent schedule update must not permit an outdated report.
      const latestWar = await readCWWarState(env);
      if (!latestWar.active || latestWar.battle_id !== report.war_id ||
          Math.floor(unixNow() / REPORT_INTERVAL) !== reportHour ||
          !classifyCWWar(latestWar).active) {
        results.push({ guild_id: guildId, clan_id: clanId, status: "war_changed_or_paused" });
        continue;
      }
      const message = await sendReport(env, settings, report);
      await markReportSent(env, settings, reportHour);
      results.push({ guild_id: guildId, clan_id: clanId, status: "sent", message_id: message.id });
      console.log(`CW report sent to server ${guildId}`);
    } catch (error) {
      console.error(`CW report failed for ${guildId}:`, error);
      results.push({ guild_id: guildId, clan_id: clanId, status: "error", error: String(error?.message ?? error) });
    }
  }
  return { status: "complete", war_phase: war.phase, war_id: war.battle_id, report_hour: reportHour,
    eligible_servers: (enabledServers.results || []).length, sent: results.filter(result => result.status === "sent").length, results };
}
