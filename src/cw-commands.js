import { getCWGuildSettings } from "./cw-settings.js";
import { readCWWarState, classifyCWWar } from "./cw-war-state.js";

const DISCORD_API = "https://discord.com/api/v10";
const TIME_ZONE = "Europe/Vilnius";
const LEGACY_CLAN_ID = "c1iikx0cgf14";
const LEGACY_TOLERANCE_MS = 10 * 60 * 1000;
const POINTS_COMMANDS = new Set(["rank", "hourly", "stats", "hourlyrank"]);

const MEMBER_OPTIONS = [
  { name: "user", description: "Select a linked Discord user", type: 6, required: false },
  { name: "name", description: "Roblox username or display name", type: 3, required: false, max_length: 100 }
];

export const CW_STATS_COMMANDS = [
  { name: "rank", description: "Check a clan member's position", options: MEMBER_OPTIONS },
  { name: "hourly", description: "Check a clan member's hourly gain", options: MEMBER_OPTIONS },
  { name: "stats", description: "Check a clan member's full CW stats", options: MEMBER_OPTIONS },
  { name: "hourlyrank", description: "Show the hourly Clan Points leaderboard" },
  { name: "rubies", description: "Check a member's Rubies balance and gains", options: MEMBER_OPTIONS },
  { name: "rubiesrank", description: "Show the clan's Rubies leaderboard" },
  { name: "rubiesstats", description: "Show the clan's Rubies statistics" },
  { name: "rubiesdonations", description: "Show today's Rubies increase leaderboard" },
  { name: "daily", description: "Check a member's Rubies increase today", options: MEMBER_OPTIONS }
].map(command => ({ ...command, dm_permission: false }));

export const CW_STATS_COMMAND_NAMES = new Set(CW_STATS_COMMANDS.map(command => command.name));

const dateFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit"
});

function unixNow() { return Math.floor(Date.now() / 1000); }
function localDate(timestamp) { return dateFormatter.format(new Date(timestamp * 1000)); }
function localMidnight(timestamp) {
  const targetDate = localDate(timestamp);
  let low = timestamp - 129600;
  let high = timestamp;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (localDate(middle) === targetDate) high = middle;
    else low = middle + 1;
  }
  return low;
}

function numeric(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !value.trim()) return null;
  const result = Number(value);
  return Number.isSafeInteger(result) && result >= 0 ? result : null;
}
function formatNumber(value) {
  return value == null || !Number.isFinite(Number(value))
    ? "Collecting data" : Number(value).toLocaleString("en-US");
}
function formatRank(value) { return value == null ? "Unknown" : `#${formatNumber(value)}`; }
function formatGain(value) {
  if (value == null || !Number.isFinite(Number(value))) return "Collecting data";
  return `${Number(value) >= 0 ? "+" : ""}${formatNumber(value)}`;
}
function calculateGain(current, previous) {
  const a = numeric(current), b = numeric(previous);
  return a === null || b === null ? null : a - b;
}
function safeName(value) {
  return String(value || "Unknown").replace(/[\r\n\t]/g, " ")
    .slice(0, 100).replace(/[\\`*_~|<>\[\]]/g, "\\$&");
}
function normalizeName(value) { return String(value ?? "").trim().toLowerCase(); }
function displayName(member) { return safeName(member.display_name || member.username || member.user_id); }
function readPayload(snapshot) {
  try { return JSON.parse(snapshot?.payload_json || "{}"); } catch { return {}; }
}
function readMemberIds(snapshot) {
  const ids = readPayload(snapshot)?.member_ids;
  return Array.isArray(ids) ? [...new Set(ids.map(String))] : [];
}

// Only explicitly tagged snapshots within the confirmed current war count.
// Untagged archived CW points remain preserved, but never enter new-war gains.
function belongsToWar(snapshot, war, cutoff) {
  const capturedAt = numeric(snapshot?.captured_at);
  return Boolean(war?.active && snapshot && capturedAt !== null &&
    readPayload(snapshot)?.war_id === war.battle_id &&
    capturedAt >= war.start_at && capturedAt < war.end_at && capturedAt <= cutoff);
}

function warUnavailable(war) {
  if (!war || war.phase === "unknown") {
    return "⚠️ **Clan War status unavailable.** CW points statistics are paused until the schedule is confirmed. Rubies tracking continues.";
  }
  const next = war.phase === "upcoming" ? numeric(war.start_at) : numeric(war.next_start_at);
  const name = war.phase === "upcoming" ? war.battle_name : war.next_name;
  return "⚔️ **No Clan War is currently active.**\nCW points tracking is paused between wars." +
    (next !== null && next > unixNow() ? `\nNext war: ${safeName(name || "Clan War")} — <t:${next}:F> (<t:${next}:R>)` : "") +
    "\nRubies tracking continues.";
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
  return new Map((result.results || []).map(row => [String(row.user_id), row]));
}

function emptyBaseline() {
  return { points: null, rubies: null, members: new Map(), legacy: false };
}

// The archive is specific to PIETSNOT. Its observations have independent
// timestamps and are NOT inserted into or merged with the live tables.
// A historical observation must be at or before the requested boundary,
// no more than ten minutes old. Never extend the December 4 points history
// across the multi-day tracking gap.
async function getLegacyBaseline(env, clanId, cutoff, memberIds) {
  const baseline = emptyBaseline();
  if (clanId !== LEGACY_CLAN_ID) return baseline;
  const cutoffMs = cutoff * 1000;
  const wanted = new Set(memberIds);
  const result = await env.DB.prepare(`
    SELECT source_sheet, captured_at_ms, row_json
    FROM cw_legacy_history_snot
    WHERE source_sheet IN ('RubiesHistory', 'MemberRubiesHistory')
      AND captured_at_ms BETWEEN ? AND ?
    ORDER BY captured_at_ms DESC, id DESC
  `).bind(cutoffMs - LEGACY_TOLERANCE_MS, cutoffMs).all();

  const seenClan = new Set();
  const seenMember = new Set();
  for (const record of result.results || []) {
    let row;
    try { row = JSON.parse(record.row_json); } catch { continue; }
    if (!Array.isArray(row)) continue;
    const field = "rubies";
    if (record.source_sheet === "RubiesHistory") {
      if (seenClan.has(field)) continue;
      seenClan.add(field);
      baseline[field] = numeric(row[1]);
      if (baseline[field] !== null) baseline.legacy = true;
      continue;
    }
    if (typeof row[1] !== "string" && typeof row[1] !== "number") continue;
    if (typeof row[1] === "number" && !Number.isSafeInteger(row[1])) continue;
    const id = String(row[1]).trim();
    if (!/^[1-9]\d*$/.test(id) || !wanted.has(id)) continue;
    const key = `${id}:${field}`;
    if (seenMember.has(key)) continue;
    seenMember.add(key);
    const member = baseline.members.get(id) || { points: null, rubies: null };
    member[field] = numeric(row[4]);
    baseline.members.set(id, member);
    if (member[field] !== null) baseline.legacy = true;
  }
  return baseline;
}

async function getBaseline(env, clanId, cutoff, memberIds, endTime, war) {
  if (cutoff > endTime) return emptyBaseline();
  const clan = await getClanSnapshot(env, clanId, cutoff);
  if (!clan) return getLegacyBaseline(env, clanId, cutoff, memberIds);
  // Live snapshots are change-only, so the latest recorded value at the
  // boundary can be older than the boundary itself. Respect roster changes.
  const eligible = new Set(readMemberIds(clan));
  const members = await getMemberSnapshots(env, clanId, memberIds.filter(id => eligible.has(id)), cutoff);
  const sameWar = belongsToWar(clan, war, cutoff);
  const baselineMembers = new Map();
  for (const [id, member] of members) {
    baselineMembers.set(id, {
      points: sameWar && belongsToWar(member, war, cutoff) ? numeric(member.points) : null,
      rubies: numeric(member.rubies)
    });
  }
  return { points: sameWar ? numeric(clan.clan_points) : null,
    rubies: numeric(clan.rubies), members: baselineMembers, legacy: false };
}

function sortByValue(members, field) {
  return [...members].filter(member => member[field] != null && Number.isFinite(Number(member[field])))
    .sort((a, b) => Number(b[field]) - Number(a[field]) || String(a.username).localeCompare(String(b.username)));
}
function assignRanks(members, field, rankField) {
  sortByValue(members, field).forEach((member, index) => { member[rankField] = index + 1; });
}

async function loadClanData(env, settings, war = null) {
  const clanId = String(settings.clan_id);
  const state = await env.DB.prepare(`SELECT * FROM cw_collection_state WHERE clan_id = ? LIMIT 1`).bind(clanId).first();
  if (!state?.last_success_at) return null;
  const endTime = Number(state.last_success_at);
  const todayCutoff = localMidnight(unixNow());
  const currentClan = await getClanSnapshot(env, clanId, endTime);
  if (!currentClan) return null;
  const ids = readMemberIds(currentClan);
  const pointsReady = Boolean(war?.active &&
    numeric(state.last_points_collection_at) === endTime &&
    endTime >= war.start_at && endTime < war.end_at &&
    belongsToWar(currentClan, war, endTime) && numeric(currentClan.clan_points) !== null); 
  const pointsWar = pointsReady ? war : null;
  const [currentMembers, hourly, daily, today] = await Promise.all([
    getMemberSnapshots(env, clanId, ids, endTime),
    getBaseline(env, clanId, endTime - 3600, ids, endTime, pointsWar),
    getBaseline(env, clanId, endTime - 86400, ids, endTime, pointsWar),
    getBaseline(env, clanId, todayCutoff, ids, endTime, pointsWar)
  ]);
  const members = [];
  for (const id of ids) {
    const current = currentMembers.get(id);
    if (!current) continue;
    const h = hourly.members.get(id), d = daily.members.get(id), t = today.members.get(id);
    const points = belongsToWar(current, pointsWar, endTime) ? numeric(current.points) : null;
    members.push({
      user_id: id, username: current.username, display_name: current.display_name,
      points, rubies: numeric(current.rubies),
      hourly_points: calculateGain(points, h?.points),
      daily_points: calculateGain(points, d?.points),
      hourly_rubies: calculateGain(current.rubies, h?.rubies),
      daily_rubies: calculateGain(current.rubies, d?.rubies),
      today_rubies: calculateGain(current.rubies, t?.rubies),
      points_rank: null, rubies_rank: null
    });
  }
  assignRanks(members, "points", "points_rank");
  assignRanks(members, "rubies", "rubies_rank");
  const payload = readPayload(currentClan);
  return {
    clan_id: clanId, clan_name: payload.name || settings.clan_name || clanId,
    clan_tag: payload.tag || "", points: pointsReady ? currentClan.clan_points : null, rubies: currentClan.rubies,
    points_ready: pointsReady,
    global_rank: currentClan.global_rank, season_rank: currentClan.season_rank,
    member_count: currentClan.member_count,
    unidentified_members: Math.max(0, Number(currentClan.member_count || 0) - members.length),
    hourly_points: calculateGain(pointsReady ? currentClan.clan_points : null, hourly.points),
    daily_points: calculateGain(pointsReady ? currentClan.clan_points : null, daily.points),
    hourly_rubies: calculateGain(currentClan.rubies, hourly.rubies),
    daily_rubies: calculateGain(currentClan.rubies, daily.rubies),
    today_rubies: calculateGain(currentClan.rubies, today.rubies),
    today_available: endTime >= todayCutoff && (today.rubies != null || members.some(m => m.today_rubies != null)),
    uses_legacy: hourly.legacy || daily.legacy || today.legacy,
    updated_at: endTime, stale: unixNow() - endTime > 600, members
  };
}

function findMember(members, name) {
  const search = normalizeName(name);
  if (!search) return null;
  const usernames = members.filter(m => normalizeName(m.username) === search);
  if (usernames.length === 1) return usernames[0];
  const matches = members.filter(m => normalizeName(m.display_name) === search);
  if (matches.length > 1 || usernames.length > 1) {
    throw new Error("Multiple members match that name. Use their exact Roblox username.");
  }
  return matches[0] || null;
}
async function resolveMember(env, interaction, members) {
  const options = interaction.data?.options || [];
  const selectedUserId = options.find(option => option.name === "user")?.value;
  const manualName = options.find(option => option.name === "name")?.value;
  if (selectedUserId) {
    const result = await env.DB.prepare(`SELECT user_id, username FROM discord_links WHERE discord_id = ? ORDER BY linked_at ASC`)
      .bind(String(selectedUserId)).all();
    const linkedIds = new Set((result.results || []).map(account => String(account.user_id)));
    const matches = members.filter(member => linkedIds.has(String(member.user_id)));
    if (matches.length) {
      if (manualName) {
        const selected = findMember(matches, manualName);
        if (!selected) throw new Error("That Roblox account is not a linked clan member for this user.");
        return selected;
      }
      if (matches.length === 1) return matches[0];
      throw new Error("This user has multiple linked clan accounts. Select one using the name option.");
    }
    if (!manualName) throw new Error("No linked Roblox account for this user was found in this clan. Use /link or enter a Roblox username manually.");
  }
  if (!manualName) throw new Error("Select a Discord user or enter a Roblox username.");
  const member = findMember(members, manualName);
  if (!member) throw new Error(`Could not find ${safeName(manualName)} in this server's clan.`);
  return member;
}

function updatedFooter(data, showLegacy = true) {
  let footer = `\n\n*Updated <t:${data.updated_at}:R>*`;
  if (data.stale) footer += "\n⚠️ Collection is delayed. These are the last recorded values.";
  if (showLegacy && data.uses_legacy) footer += "\n*Historical gains may use archived observations up to 10 minutes before the requested baseline.*";
  if (data.unidentified_members) footer += `\n*${data.unidentified_members} unidentified member(s) omitted from individual rankings.*`;
  return footer;
}
// Discord embeds allow a longer description than plain message content.
// Keep all 25 clan members visible, including members without a baseline.
const LEADERBOARD_DESCRIPTION_LIMIT = 4096;

function leaderboardName(member) {
  const name = String(member.display_name || member.username || member.user_id || "Unknown");
  const chars = Array.from(name);
  return safeName(chars.length > 48 ? chars.slice(0, 48).join("") + "…" : name);
}

function leaderboard(heading, members, field, formatter, footer = "") {
  const sorted = sortByValue(members, field);
  const ranked = new Set(sorted);
  const missing = members.filter(member => !ranked.has(member));
  const rows = sorted.map((member, index) =>
    `**${index + 1}.** ${leaderboardName(member)} — ${formatter(member[field])}`);
  for (const member of missing) {
    rows.push(`• ${leaderboardName(member)} — Collecting data`);
  }
  const prefix = heading + "\n\n";
  const emptyNote = sorted.length ? "" : "Data is still being collected.\n\n";
  const missingNote = missing.length ? `\n\n${missing.length} member(s) have insufficient history.` : "";
  const suffix = missingNote + footer;
  let body = emptyNote;
  let included = 0;
  for (const line of rows) {
    // Reserve room for a count if a future, unusually large roster exceeds
    // the embed limit. Normal clans do not need truncation or pagination.
    if (prefix.length + body.length + line.length + 1 + suffix.length + 100 > LEADERBOARD_DESCRIPTION_LIMIT) break;
    body += line + "\n";
    included++;
  }
  const count = included < rows.length
    ? `\nShowing ${included} of ${rows.length} members.\n` : "";
  return { embeds: [{
    description: prefix + body.trimEnd() + count + suffix,
    color: field === "hourly_points" ? 3447003 : 10181046
  }] };
}

async function processStatsCommand(interaction, env) {
  const command = interaction.data.name;
  const settings = await getCWGuildSettings(env, String(interaction.guild_id));
  if (!settings) return "Clan Wars is not configured in this server. Ask an administrator to run `/cw setup`.";
  // Rubies commands do not depend on war state or the schedule endpoint.
  const isPointsCommand = POINTS_COMMANDS.has(command);
  const war = isPointsCommand ? await readCWWarState(env) : null;
  if (isPointsCommand && !war.active) return warUnavailable(war);
  const data = await loadClanData(env, settings, war);
  if (!data) return "Clan data is still being collected. Try again after the first successful collection.";
  const clan = safeName(data.clan_tag || data.clan_name);
  if (isPointsCommand) {
    const latest = classifyCWWar(war);
    if (!latest.active) return warUnavailable(latest);
    if (!data.points_ready) return "⚔️ **" + safeName(war.battle_name || war.battle_id) + "**\nWaiting for the first valid points collection for this war.";
  }
  const footer = updatedFooter(data, !isPointsCommand) + (isPointsCommand ? `\n*War: ${safeName(war.battle_name || war.battle_id)}*` : "");
  if (command === "hourlyrank") return leaderboard(`📈 **${clan} Hourly Points Leaderboard**`, data.members, "hourly_points", formatGain, footer);
  if (command === "rubiesrank") return leaderboard(`💎 **${clan} Rubies Leaderboard**`, data.members, "rubies", formatNumber, footer);
  if (command === "rubiesstats") return [
    `💎 **${clan} Rubies Statistics**`, "",
    `💰 Clan Rubies: ${formatNumber(data.rubies)}`,
    `🌍 Global Rank: ${formatRank(data.global_rank)}`,
    `🏆 Season Rank: ${formatRank(data.season_rank)}`,
    `👥 Members: ${formatNumber(data.member_count)}`,
    `📈 Hourly increase: ${formatGain(data.hourly_rubies)}`,
    `📅 Daily increase: ${formatGain(data.daily_rubies)}`,
    `🌅 Today's increase: ${formatGain(data.today_rubies)}`, footer
  ].join("\n");
  if (command === "rubiesdonations") {
    if (!data.today_available) return "Today's Rubies leaderboard requires history from midnight Europe/Vilnius." + footer;
    return leaderboard(`📅 **${clan} Today's Rubies Increase**\nSince 00:00 Europe/Vilnius`, data.members, "today_rubies", formatGain,
      "\n*Based on balance changes, not verified donations.*" + footer);
  }
  const member = await resolveMember(env, interaction, data.members);
  const name = displayName(member);
  switch (command) {
    case "rank": return `🏆 **${name}** is ranked ${formatRank(member.points_rank)} in ${clan}.` + footer;
    case "hourly": return `📈 **${name} — Hourly CW Gain**\n\n⭐ Points: ${formatGain(member.hourly_points)}` + footer;
    case "stats": return [
      `📊 **${clan} Member Stats: ${name}**`, "", `🏆 Rank: ${formatRank(member.points_rank)}`,
      `⭐ Points: ${formatNumber(member.points)}`, `📈 Hourly gain: ${formatGain(member.hourly_points)}`,
      `📅 Daily gain: ${formatGain(member.daily_points)}`, footer
    ].join("\n");
    case "rubies": return [
      `💎 **${name} — Rubies Stats**`, "", `🏆 Rubies Rank: ${formatRank(member.rubies_rank)}`,
      `💰 Balance: ${formatNumber(member.rubies)}`, `📈 Hourly increase: ${formatGain(member.hourly_rubies)}`,
      `📅 Daily increase: ${formatGain(member.daily_rubies)}`, `🌅 Today's increase: ${formatGain(member.today_rubies)}`, footer
    ].join("\n");
    case "daily": return [
      `📅 **${name} — Today's Rubies Increase**`, "", `💎 ${formatGain(member.today_rubies)} Rubies`,
      "Since 00:00 Europe/Vilnius", "", "*Based on balance changes, not verified donations.*", footer
    ].join("\n");
    default: return "Unknown Clan Wars command.";
  }
}
async function editOriginal(interaction, env, content) {
  const applicationId = interaction.application_id || env.DISCORD_APPLICATION_ID;
  const url = `${DISCORD_API}/webhooks/${applicationId}/${interaction.token}/messages/@original`;
  const response = await fetch(url, {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...(content && typeof content === "object" && Array.isArray(content.embeds)
        ? { content: "", embeds: content.embeds }
        : { content: String(content).slice(0, 2000), embeds: [] }),
      allowed_mentions: { parse: [] }
    }),
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error(`Discord response failed: HTTP ${response.status}`);
}
async function executeCommand(interaction, env) {
  let content;
  try { content = await processStatsCommand(interaction, env); }
  catch (error) {
    console.error("CW statistics command failed:", String(error?.message ?? error));
    content = "⚠️ " + String(error?.message || "Command failed.");
  }
  try { await editOriginal(interaction, env, content); }
  catch (error) { console.error("CW statistics response failed:", String(error?.message ?? error)); }
}
export function handleCWStatsCommand(interaction, env, ctx) {
  if (!interaction.guild_id) return Response.json({ type: 4, data: { content: "Use this command inside a Discord server.", flags: 64 } });
  if (!env.DB) return Response.json({ type: 4, data: { content: "Database binding is missing.", flags: 64 } });
  ctx.waitUntil(executeCommand(interaction, env));
  return Response.json({ type: 5 });
}
