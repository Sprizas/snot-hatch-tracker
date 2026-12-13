// Clan Wars and Rubies: consolidated schedule, collector, settings, reports and commands.
// Each original module keeps its private scope to avoid identifier collisions.
// Database schema, command definitions and cron behavior unchanged.
import { UI_COLORS, uiCard, uiReply, uiText, uiTextBlocks, uiDivider, uiButton, uiRow, uiContainer, uiMessage } from "./discord-ui.js";

import { resolveSmartAccountName } from "./player-stats.js";

// Keep the full result, with a separate compact footer. No database changes.
const ARCHIVE_NOTE = "Historical gains may use archived observations up to 10 minutes before the requested baseline.";
const CW_DETAILS_PREFIX = "cwdetails:";
const CW_DETAIL_NOTES = Object.freeze({
  rank: "Ranks use recorded points of current clan members in the confirmed active war.",
  hourly: "Hourly gain compares the latest recorded points with the last eligible observation at or before one hour earlier. Only the current war counts.",
  stats: "Hourly and daily gains compare the latest recorded points with eligible observations at or before 1 hour and 24 hours earlier. Only the current war counts.",
  hourlyrank: "Members are ranked by recorded hourly points gain in the current war. Members without a usable baseline are shown as Collecting data.",
  clanhourly: "Top-10 clan member gains compare five-minute observations one hour apart in the same war. Members without a matching baseline are shown as Collecting data.",
  rubies: "Hourly and daily changes use recorded clan-member Rubies totals at or before the 1-hour and 24-hour boundaries. Today starts at midnight in Europe/Vilnius. These are net changes, not verified individual donations.",
  rubiesrank: "Members are ranked by their latest recorded clan-member Rubies totals. This is not a ranking of personal inventory Rubies.",
  rubiesstats: "Hourly and daily changes compare the latest recorded clan Rubies total with observations at or before 1 hour and 24 hours earlier. Today starts at midnight in Europe/Vilnius.",
  rubiesdonations: "Today's increase compares recorded member Rubies totals with the latest available baseline at or before midnight Europe/Vilnius. This is a net change, not a verified donation ledger.",
  daily: "Today's Rubies increase is the net change since the baseline at or before midnight Europe/Vilnius, not a verified donation transaction."
});
function cwCard(content, color, defaultTitle, options = {}) {
  const lines = String(content ?? "").trim().split("\n");
  const heading = /^(.*?)\*\*(.+)\*\*$/.exec(lines[0] || "");
  const title = heading ? (heading[1] + heading[2]).trim() : defaultTitle;
  if (heading) lines.shift();
  const main = [], foot = [];
  for (const line of lines) {
    // Warnings stay visible, even when their historical explanation is hidden.
    if (/^\*(?:Updated <t:|Historical gains may use archived|\d+ unidentified member\(s\)|War: |Based on balance changes, not verified donations\.)/.test(line) && line.endsWith("*")) {
      foot.push("-# " + line.slice(1, -1));
    } else if (line.startsWith("⚠️ Collection is delayed.")) {
      foot.push(line);
    } else main.push(line);
  }
  const sections = main.join("\n").trim().split(/\n{2,}/).filter(Boolean);
  const parts = [];
  if (defaultTitle === "Clan Wars Configuration" && sections.length > 1) {
    parts.push(...uiTextBlocks([`## ${title}`, sections[0]].join("\n")));
    for (const section of sections.slice(1)) parts.push(uiDivider(), ...uiTextBlocks(section));
  } else {
    parts.push(...uiTextBlocks([`## ${title}`, sections.join("\n\n")].filter(Boolean).join("\n")));
  }
  if (foot.length) parts.push(uiDivider(), ...uiTextBlocks(foot.join("\n")));
  return uiMessage([uiContainer(color, parts)], options);
}
function cwDetailsId(action, command, archived) {
  return `${CW_DETAILS_PREFIX}${action}:${command}:${archived ? 1 : 0}`;
}
function cwDetailsText(command, archived) {
  return "**How these statistics are calculated**\n" + CW_DETAIL_NOTES[command] + (archived ? "\n\n" + ARCHIVE_NOTE : "");
}
function cwDetailsRow(action, command, archived) {
  return uiRow(uiButton(action === "show" ? "Details" : "Hide details", cwDetailsId(action, command, archived)));
}
// Do not expose buttons until the main worker explicitly enables the route.
// This also permits deploying this file independently of merged.js.
function withCWDetails(payload, command) {
  if (!Object.hasOwn(CW_DETAIL_NOTES, command) || payload.components?.length !== 1) return payload;
  const card = payload.components[0];
  if (card?.type !== 17 || card.accent_color === UI_COLORS.error || !Array.isArray(card.components)) return payload;
  let archived = false;
  const parts = [];
  for (const component of card.components) {
    if (component.type !== 10) { parts.push(component); continue; }
    const lines = component.content.split("\n").filter(line => {
      if (line === "-# " + ARCHIVE_NOTE) { archived = true; return false; }
      return true;
    });
    if (lines.join("\n").trim()) parts.push(uiText(lines.join("\n")));
  }
  if (parts.at(-1)?.type === 14) parts.pop();
  parts.push(cwDetailsRow("show", command, archived));
  return uiMessage([uiContainer(card.accent_color, parts)]);
}
export function isCWDetailsInteraction(interaction) {
  return interaction?.type === 3 && String(interaction.data?.custom_id || "").startsWith(CW_DETAILS_PREFIX);
}
// The entry point verifies Discord signatures. Only edit a public bot-authored
// card with the clicked button as its final component. All original numbers
// stay intact; no database read, network fetch, cache or extra ping is needed.
export function handleCWDetailsInteraction(interaction, env) {
  const id = String(interaction.data?.custom_id || "");
  const match = /^cwdetails:(show|hide):([a-z]+):([01])$/.exec(id);
  const app = String(interaction.application_id || env.DISCORD_APPLICATION_ID || "");
  const fail = () => uiReply({color: UI_COLORS.error, title: "Details unavailable", body: "Run the command again to view its details."}, {ephemeral: true});
  if (!match || !Object.hasOwn(CW_DETAIL_NOTES, match[2]) || !interaction.guild_id || !app || String(interaction.message?.author?.id || "") !== app) return fail();
  const [, action, command, legacy] = match;
  const archived = legacy === "1";
  const message = interaction.message;
  if ((Number(message.flags) & 64) !== 0 || !Array.isArray(message.components) || message.components.length !== 1) return fail();
  const card = message.components[0];
  if (card?.type !== 17 || ![UI_COLORS.clanWars, UI_COLORS.rubies].includes(card.accent_color) || !Array.isArray(card.components)) return fail();
  const row = card.components.at(-1);
  if (row?.type !== 1 || row.components?.length !== 1 || row.components[0]?.type !== 2 || row.components[0]?.custom_id !== id) return fail();
  try {
    const parts = card.components.slice(0, -1).map(component => {
      if (component.type === 10) return uiText(component.content);
      if (component.type === 14) return uiDivider({divider: component.divider ?? true, spacing: component.spacing ?? 1});
      throw new Error("Unexpected statistics component");
    });
    const details = cwDetailsText(command, archived);
    if (action === "show") {
      if (parts.some(c => c.type === 10 && c.content === details)) return fail();
      parts.push(uiDivider(), uiText(details));
    } else {
      if (parts.at(-1)?.type !== 10 || parts.at(-1).content !== details || parts.at(-2)?.type !== 14) return fail();
      parts.splice(-2);
    }
    parts.push(cwDetailsRow(action === "show" ? "hide" : "show", command, archived));
    return Response.json({type: 7, data: uiMessage([uiContainer(card.accent_color, parts)])});
  } catch { return fail(); }
}
function settingsColor(content, subcommand) {
  if (/^(Clan Wars command failed:|Unknown Clan Wars command\.|Run `\/cw setup` first\.|Clan Wars is not configured\.|The server configuration changed\.)/.test(content)) return UI_COLORS.error;
  if (["setup", "start", "end"].includes(subcommand) &&
      /^(\*\*)?(Clan Wars configured successfully|Hourly CW reports (already enabled|enabled|disabled|are already disabled))/.test(content)) return UI_COLORS.success;
  return UI_COLORS.clanWars;
}
function statsColor(content, command) {
  if (/^(⚠️|Clan Wars is not configured|Clan data is still being collected|⚔️|Today's Rubies leaderboard requires history|Unknown Clan Wars command)/.test(content)) return UI_COLORS.error;
  return ["rank", "hourly", "stats", "hourlyrank", "clanhourly"].includes(command) ? UI_COLORS.clanWars : UI_COLORS.rubies;
}

// --- cw-war-state.js ---
const { parseCWWarBattle, classifyCWWar, refreshCWWarState, readCWWarState } = (() => {
// Shared Clan War schedule detection. Does not change clan snapshots.
const BATTLE_URL = "https://petsuniverse.org/api/public.php?r=clans&sort=season";
const MAX_STATE_AGE_SECONDS = 600;
const STATE_KEY = 1;

function unixNow() {
  return Math.floor(Date.now() / 1000);
}

function timestamp(value) {
  if ((typeof value !== "number" && typeof value !== "string") ||
      (typeof value === "string" && !/^\d+$/.test(value.trim()))) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function shortText(value, fallback = "") {
  return typeof value === "string" && value.trim()
    ? value.trim().slice(0, 200) : fallback;
}

function parseCWWarBattle(payload) {
  if (!payload || payload.ok !== true) throw new Error("War API did not return ok: true");
  const battle = payload.battle;
  const id = shortText(battle?.id);
  const start = timestamp(battle?.start);
  const end = timestamp(battle?.end);
  if (!id || !start || !end || end <= start) {
    throw new Error("Missing or invalid Clan War schedule");
  }
  const nextStart = timestamp(battle.next?.start);
  if (nextStart !== null && nextStart < end) {
    throw new Error("Next Clan War overlaps the current schedule");
  }
  return {
    battle_id: id,
    battle_name: shortText(battle.name, id),
    start_at: start,
    end_at: end,
    settled: battle.settled === true || battle.settled === 1 ? 1 : 0,
    next_name: shortText(battle.next?.name) || null,
    next_start_at: nextStart,
    source_at: timestamp(battle.at)
  };
}

function unknown(reason, row = {}) {
  return { ...row, phase: "unknown", active: false, reason };
}

// Evaluate timestamps again at read time, so cached state cannot extend a war
// past its scheduled end. Never infer a new war ID from the next-war name.
function classifyCWWar(row, now = unixNow()) {
  if (!row) return unknown("No confirmed battle schedule");
  if (row.last_error) return unknown(String(row.last_error), row);
  const checkedAt = timestamp(row.checked_at);
  if (!checkedAt || checkedAt > now + 60 || now - checkedAt > MAX_STATE_AGE_SECONDS) {
    return unknown("Battle schedule has not been checked recently", row);
  }
  const start = timestamp(row.start_at);
  const end = timestamp(row.end_at);
  const next = timestamp(row.next_start_at);
  if (!shortText(row.battle_id) || !start || !end || end <= start) {
    return unknown("Invalid stored battle schedule", row);
  }
  if (next !== null && now >= next && now >= end) {
    return unknown("Awaiting the API's new battle ID and time window", row);
  }
  if (now < start) return { ...row, phase: "upcoming", active: false, reason: null };
  if (now >= end || Number(row.settled) === 1) {
    return { ...row, phase: "inactive", active: false, reason: null };
  }
  return { ...row, phase: "active", active: true, reason: null };
}

async function ensureWarTable(db) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS cw_war_state (
      singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
      battle_id TEXT,
      battle_name TEXT,
      start_at INTEGER,
      end_at INTEGER,
      settled INTEGER,
      next_name TEXT,
      next_start_at INTEGER,
      source_at INTEGER,
      checked_at INTEGER NOT NULL,
      last_error TEXT
    )
  `).run();
}

// Called once per collector cycle, not once per clan. API failure must never
// interrupt Rubies collection. On failure, CW tracking/reporting fails closed.
async function refreshCWWarState(env) {
  const db = env?.DB;
  if (!db) return unknown("Missing D1 database binding");
  let tableReady = false;
  try {
    await ensureWarTable(db);
    tableReady = true;
    const response = await fetch(BATTLE_URL, {
      headers: { Accept: "application/json", "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new Error(`War API HTTP ${response.status}`);
    const battle = parseCWWarBattle(await response.json());
    const checkedAt = unixNow();
    await db.prepare(`
      INSERT INTO cw_war_state (
        singleton_id, battle_id, battle_name, start_at, end_at,
        settled, next_name, next_start_at, source_at, checked_at, last_error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(singleton_id) DO UPDATE SET
        battle_id = excluded.battle_id,
        battle_name = excluded.battle_name,
        start_at = excluded.start_at,
        end_at = excluded.end_at,
        settled = excluded.settled,
        next_name = excluded.next_name,
        next_start_at = excluded.next_start_at,
        source_at = excluded.source_at,
        checked_at = excluded.checked_at,
        last_error = NULL
      WHERE excluded.checked_at >= cw_war_state.checked_at
    `).bind(STATE_KEY, battle.battle_id, battle.battle_name,
      battle.start_at, battle.end_at, battle.settled, battle.next_name,
      battle.next_start_at, battle.source_at, checkedAt).run();
    const row = { ...battle, checked_at: checkedAt, last_error: null };
    const state = classifyCWWar(row, checkedAt);
    console.log("CW war state:", JSON.stringify(state));
    return state;
  } catch (error) {
    const message = String(error?.message ?? error).slice(0, 500);
    const checkedAt = unixNow();
    console.error("CW schedule check failed:", message);
    if (tableReady) {
      try {
        await db.prepare(`
          INSERT INTO cw_war_state (singleton_id, checked_at, last_error)
          VALUES (?, ?, ?)
          ON CONFLICT(singleton_id) DO UPDATE SET
            checked_at = excluded.checked_at,
            last_error = excluded.last_error
          WHERE excluded.checked_at >= cw_war_state.checked_at
        `).bind(STATE_KEY, checkedAt, message).run();
      } catch (saveError) {
        console.error("CW schedule error could not be saved:", String(saveError?.message ?? saveError));
      }
    }
    return unknown(message, { checked_at: checkedAt });
  }
}

// Reports and commands use stored state, avoiding extra requests to the website.
async function readCWWarState(env, now = unixNow()) {
  if (!env?.DB) return unknown("Missing D1 database binding");
  try {
    const row = await env.DB.prepare(`
      SELECT * FROM cw_war_state WHERE singleton_id = ? LIMIT 1
    `).bind(STATE_KEY).first();
    return classifyCWWar(row, now);
  } catch (error) {
    return unknown(String(error?.message ?? error).slice(0, 500));
  }
}

return { parseCWWarBattle, classifyCWWar, refreshCWWarState, readCWWarState };
})();

// --- cw-collector.js ---
const { runCWCollector, readTopTenHourly } = ((refreshCWWarState) => {
const API_URL = "https://petsuniverse.org/api/public.php";
const COLLECTION_INTERVAL = 300;

function unixNow() {
  return Math.floor(Date.now() / 1000);
}

function firstValue(object, keys) {
  for (const key of keys) {
    const value = object?.[key];
    if (value !== null && value !== undefined && value !== "") return value;
  }
  return null;
}

function numberValue(value, field, optional = false) {
  if (value === null || value === undefined || value === "") {
    if (optional) return null;
    throw new Error(`Missing API field: ${field}`);
  }
  if ((typeof value !== "number" && typeof value !== "string") ||
      (typeof value === "string" && !value.trim())) {
    throw new Error(`Invalid API field: ${field}`);
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new Error(`Invalid API field: ${field}`);
  }
  return number;
}

function optionalNumber(value) {
  try { return numberValue(value, "optional API field", true); }
  catch { return null; }
}

function userIdValue(member) {
  for (const key of ["u", "id", "user_id", "userid", "userId", "uid"]) {
    const value = member?.[key];
    if (typeof value === "number" && !Number.isSafeInteger(value)) continue;
    if (typeof value !== "number" && typeof value !== "string") continue;
    const id = String(value).trim();
    if (/^[1-9]\d*$/.test(id)) return id;
  }
  return null;
}

async function fetchClan(clanId) {
  const url = new URL(API_URL);
  url.searchParams.set("r", "clan");
  url.searchParams.set("id", clanId);
  const response = await fetch(url.toString(), {
    headers: { Accept: "application/json", "Cache-Control": "no-cache" },
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error(`Pets Universe HTTP ${response.status}`);
  const payload = await response.json();
  const data = payload?.data ?? payload;
  const clan = data?.clan ?? payload?.clan ?? data;
  const members = clan?.members ?? data?.members ?? payload?.members;
  if (payload?.ok === false || data?.ok === false || !clan || !Array.isArray(members)) {
    throw new Error("Unexpected clan API response: missing member list");
  }
  if (clan.id && String(clan.id) !== String(clanId)) throw new Error("API returned the wrong clan");
  return {
    ...clan,
    points: firstValue(clan, ["points", "clan_points", "war_points"]) ?? firstValue(data, ["clan_points", "points"]),
    rubies: firstValue(clan, ["rubies"]) ?? firstValue(data, ["rubies"]),
    rank_global: firstValue(clan, ["rank_global", "global_rank"]) ?? firstValue(data, ["rank_global", "global_rank"]),
    rank_season: firstValue(clan, ["rank_season", "season_rank", "clan_rank", "rank"]) ?? firstValue(data, ["rank_season", "season_rank", "clan_rank"]),
    at: firstValue(clan, ["at"]) ?? firstValue(data, ["at"]),
    members
  };
}

// The clan endpoint retains old points between wars. Only accept points if
// the battle is active AND the clan observation belongs to its time window.
// A missing/invalid observation timestamp fails closed for points, not Rubies.
function pointsContext(clan, war, capturedAt) {
  const sourceAt = optionalNumber(clan.at);
  const active = war?.active === true &&
    typeof war.battle_id === "string" && war.battle_id.length > 0 &&
    capturedAt >= war.start_at && capturedAt < war.end_at &&
    capturedAt - war.checked_at <= 600;
  if (!active) return { id: null, reason: war?.phase === "unknown" ? "war_unknown" : "war_inactive" };
  if (sourceAt === null || sourceAt < war.start_at || sourceAt >= war.end_at || sourceAt > capturedAt + 60) {
    return { id: null, reason: "clan_observation_outside_war" };
  }
  return { id: war.battle_id, reason: null };
}

function normalizeClan(clan, context) {
  const skippedMembers = [];
  const members = clan.members.flatMap((member, index) => {
    const userId = userIdValue(member);
    if (!userId) {
      skippedMembers.push(index + 1);
      return [];
    }
    const username = String(firstValue(member, ["n", "username", "name"]) ?? "");
    const displayName = String(firstValue(member, ["d", "display_name", "displayName"]) ?? username);
    const label = `member ${index + 1} (${userId})`;
    const joined = firstValue(member, ["j", "joined_at", "joinedAt"]);
    return [{
      user_id: userId,
      username,
      display_name: displayName,
      points: context.id ? optionalNumber(firstValue(member, ["p", "points", "war_points"])) : null,
      rubies: numberValue(firstValue(member, ["c", "rubies", "balance"]), `${label} rubies`),
      payload_json: JSON.stringify({
        rank: optionalNumber(firstValue(member, ["r", "rank"])),
        joined_at: typeof joined === "number" || typeof joined === "string" ? joined : null,
        war_id: context.id
      })
    }];
  });
  const memberIds = members.map(member => member.user_id);
  if (new Set(memberIds).size !== memberIds.length) throw new Error("Duplicate clan members in API response");
  memberIds.sort();
  const memberCount = numberValue(firstValue(clan, ["mc", "member_count", "memberCount"]), "clan member count", true) ?? clan.members.length;
  if (memberCount !== clan.members.length) throw new Error(`Incomplete clan member list: expected ${memberCount}, received ${clan.members.length}`);
  return {
    clan_points: context.id ? optionalNumber(clan.points) : null,
    rubies: numberValue(clan.rubies, "clan rubies"),
    global_rank: numberValue(clan.rank_global, "clan global rank", true),
    // Keep the API's published season rank available to Rubies commands.
    season_rank: numberValue(clan.rank_season, "clan season rank", true),
    member_count: memberCount,
    payload_json: JSON.stringify({
      name: String(clan.name ?? ""),
      tag: String(clan.tag ?? ""),
      member_ids: memberIds,
      unidentified_member_count: skippedMembers.length,
      war_id: context.id
    }),
    skippedMembers,
    members
  };
}

function clanChanged(previous, current) {
  if (!previous) return true;
  return previous.clan_points !== current.clan_points || previous.rubies !== current.rubies ||
    previous.global_rank !== current.global_rank || previous.season_rank !== current.season_rank ||
    previous.member_count !== current.member_count || previous.payload_json !== current.payload_json;
}

function memberChanged(previous, current) {
  if (!previous) return true;
  return previous.username !== current.username || previous.display_name !== current.display_name ||
    previous.points !== current.points || previous.rubies !== current.rubies || previous.payload_json !== current.payload_json;
}

async function collectClan(env, clanId, war) {
  const db = env.DB;
  const rawClan = await fetchClan(clanId);
  const capturedAt = unixNow();
  const context = pointsContext(rawClan, war, capturedAt);
  const clan = normalizeClan(rawClan, context);
  if (clan.skippedMembers.length) {
    console.warn(`CW collection for ${clanId}: skipping ${clan.skippedMembers.length} unidentified member(s) at API positions ${clan.skippedMembers.join(", ")}. Clan totals will still be saved.`);
  }
  const previousClan = await db.prepare(`
    SELECT * FROM cw_clan_snapshots
    WHERE clan_id = ? ORDER BY captured_at DESC, id DESC LIMIT 1
  `).bind(clanId).first();
  let previousMemberIds = new Set();
  if (previousClan?.payload_json) {
    try { previousMemberIds = new Set((JSON.parse(previousClan.payload_json).member_ids ?? []).map(String)); }
    catch { previousMemberIds = new Set(); }
  }
  const memberIds = clan.members.map(member => member.user_id);
  const previousMembersResult = await db.prepare(`
    SELECT snapshot.* FROM json_each(?) AS member
    JOIN cw_member_snapshots AS snapshot ON snapshot.id = (
      SELECT id FROM cw_member_snapshots
      WHERE clan_id = ? AND user_id = CAST(member.value AS TEXT)
      ORDER BY captured_at DESC, id DESC LIMIT 1
    )
  `).bind(JSON.stringify(memberIds), clanId).all();
  const previousMembers = new Map((previousMembersResult.results || []).map(member => [String(member.user_id), member]));
  const statements = [];
  const clanSaved = clanChanged(previousClan, clan);
  if (clanSaved) {
    statements.push(db.prepare(`
      INSERT INTO cw_clan_snapshots (
        clan_id, captured_at, clan_points, rubies, global_rank, season_rank, member_count, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(clanId, capturedAt, clan.clan_points, clan.rubies, clan.global_rank, clan.season_rank, clan.member_count, clan.payload_json));
  }
  const changedMembers = clan.members.filter(member =>
    !previousMemberIds.has(member.user_id) || memberChanged(previousMembers.get(member.user_id), member)
  );
  // One parameterized bulk insert instead of one D1 statement per member.
  // The batch remains atomic with the clan snapshot and collection state.
  if (changedMembers.length) {
    statements.push(db.prepare(`
      INSERT INTO cw_member_snapshots (
        clan_id, user_id, username, display_name, captured_at, points, rubies, payload_json
      )
      SELECT ?, json_extract(value, '$.user_id'), json_extract(value, '$.username'),
        json_extract(value, '$.display_name'), ?, json_extract(value, '$.points'),
        json_extract(value, '$.rubies'), json_extract(value, '$.payload_json')
      FROM json_each(?)
    `).bind(clanId, capturedAt, JSON.stringify(changedMembers)));
  }
  const pointsCollected = context.id !== null && clan.clan_points !== null;
  statements.push(db.prepare(`
    INSERT INTO cw_collection_state (
      clan_id, last_points_collection_at, last_rubies_collection_at, last_success_at, last_error
    ) VALUES (?, ?, ?, ?, NULL)
    ON CONFLICT(clan_id) DO UPDATE SET
      last_points_collection_at = COALESCE(excluded.last_points_collection_at, cw_collection_state.last_points_collection_at),
      last_rubies_collection_at = excluded.last_rubies_collection_at,
      last_success_at = excluded.last_success_at,
      last_error = NULL
  `).bind(clanId, pointsCollected ? capturedAt : null, capturedAt, capturedAt));
  await db.batch(statements);
  return {
    clan_id: clanId,
    status: "success",
    captured_at: capturedAt,
    war_phase: war?.phase ?? "unknown",
    war_id: context.id,
    points_tracking: pointsCollected ? "active" : "paused",
    points_pause_reason: pointsCollected ? null : context.reason || "missing_clan_points",
    clan_points: clan.clan_points,
    rubies: clan.rubies,
    member_count: clan.member_count,
    clan_snapshot_saved: clanSaved,
    member_snapshots_saved: changedMembers.length,
    identified_members: clan.members.length,
    skipped_members: clan.skippedMembers.length,
    unchanged_members: clan.members.length - changedMembers.length
  };
}

async function saveCollectionError(env, clanId, error) {
  const message = String(error?.message ?? error).slice(0, 1000);
  await env.DB.prepare(`
    INSERT INTO cw_collection_state (clan_id, last_error) VALUES (?, ?)
    ON CONFLICT(clan_id) DO UPDATE SET last_error = excluded.last_error
  `).bind(clanId, message).run();
}

// Dedicated points-only rolling snapshots for the current season top ten.
// This does not register competing clans for automatic reports or rubies tracking.
async function ensureTopTenTable(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS cw_top10_hourly (
    war_id TEXT NOT NULL, bucket INTEGER NOT NULL, captured_at INTEGER NOT NULL,
    roster_json TEXT NOT NULL, PRIMARY KEY (war_id, bucket)
  )`).run();
}

function parseTopTen(payload, war) {
  if (payload?.ok !== true || String(payload?.battle?.id ?? "") !== war.battle_id) {
    throw new Error("Top-ten leaderboard does not match the active war");
  }
  const data = payload.data ?? payload;
  const rows = [data.clans, payload.clans, data.leaderboard, payload.leaderboard,
    data.items, data.rows, data.list, payload.list, data.results, data].find(Array.isArray);
  if (!rows || !rows.length) throw new Error("Unrecognized season leaderboard format");
  const entries = rows.map((row) => {
    const clan = row?.clan ?? row;
    return { id: String(firstValue(clan, ["id", "clan_id", "clanId", "cid", "i"]) ?? ""),
      tag: String(firstValue(clan, ["tag", "t"]) ?? ""),
      name: String(firstValue(clan, ["name", "n"]) ?? ""),
      rank: optionalNumber(firstValue(row, ["rank_season", "season_rank", "rank", "position"]) ??
        firstValue(clan, ["rank_season", "season_rank", "rank", "position"])) };
  });
  // The endpoint is requested with sort=season. Use explicit ranks when present;
  // otherwise preserve its leaderboard order rather than sorting by global rank.
  const explicit = entries.some(entry => entry.rank !== null);
  const top = explicit ? entries.filter(entry => entry.rank >= 1 && entry.rank <= 10)
    .sort((a,b) => a.rank - b.rank) : entries.slice(0,10).map((entry,i) => ({...entry, rank:i+1}));
  if (!top.length || top.length !== Math.min(10, entries.length) ||
      top.some((entry,i) => entry.rank !== i+1 || !/^[A-Za-z0-9_-]{1,128}$/.test(entry.id) || !entry.tag) ||
      new Set(top.map(entry => entry.id)).size !== top.length) {
    throw new Error("Could not verify the current top-ten clan IDs and ranks");
  }
  return top;
}

async function collectTopTen(env, war) {
  if (!war?.active) return {status:"paused"};
  const db = env.DB;
  await ensureTopTenTable(db);
  const bucket = Math.floor(unixNow()/COLLECTION_INTERVAL);
  const existing = await db.prepare(`SELECT bucket FROM cw_top10_hourly WHERE war_id=? AND bucket=?`)
    .bind(war.battle_id,bucket).first();
  if (existing) return {status:"already_collected"};
  const url = new URL(API_URL);
  url.searchParams.set("r","clans"); url.searchParams.set("sort","season");
  const response = await fetch(url.toString(), {headers:{Accept:"application/json","Cache-Control":"no-cache"},signal:AbortSignal.timeout(15000)});
  if (!response.ok) throw new Error(`Top-ten leaderboard HTTP ${response.status}`);
  const top = parseTopTen(await response.json(), war);
  // At most five concurrent clan requests, each isolated from other failures.
  const snapshots = [];
  for (let i=0;i<top.length;i+=5) {
    snapshots.push(...await Promise.all(top.slice(i,i+5).map(async entry => {
      try {
        const clan = await fetchClan(entry.id);
        const at = unixNow();
        if (!pointsContext(clan,war,at).id) throw new Error("Clan observation outside the current war");
        const rank = optionalNumber(clan.rank_season);
        if (rank !== null && rank > 10) throw new Error("Clan has moved outside top ten");
        const members = clan.members.map((member,index) => ({
          user_id:userIdValue(member),
          display_name:String(firstValue(member,["d","display_name","displayName","n","username","name"]) ?? `Unknown member ${index+1}`),
          points:optionalNumber(firstValue(member,["p","points","war_points"]))
        }));
        const count = optionalNumber(firstValue(clan,["mc","member_count","memberCount"])) ?? members.length;
        if (count !== members.length) throw new Error("Incomplete clan roster");
        const ids = members.filter(m=>m.user_id).map(m=>m.user_id);
        if (new Set(ids).size !== ids.length) throw new Error("Duplicate clan member IDs");
        return {...entry,at,points:optionalNumber(clan.points),members};
      } catch (error) {
        console.error(`Top-ten clan ${entry.id}: ${String(error?.message ?? error)}`);
        return {...entry,error:true};
      }
    })));
  }
  const capturedAt=unixNow();
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO cw_top10_hourly (war_id,bucket,captured_at,roster_json) VALUES (?,?,?,?)`)
      .bind(war.battle_id,bucket,capturedAt,JSON.stringify(snapshots)),
    db.prepare(`DELETE FROM cw_top10_hourly WHERE bucket < ?`).bind(bucket-36)
  ]);
  return {status:"complete",clans:top.length,successful:snapshots.filter(s=>!s.error).length};
}

async function readTopTenHourly(env,war,input) {
  await ensureTopTenTable(env.DB);
  const latest = await env.DB.prepare(`SELECT * FROM cw_top10_hourly WHERE war_id=? ORDER BY bucket DESC LIMIT 1`)
    .bind(war.battle_id).first();
  if (!latest || unixNow()-latest.captured_at>600) return {status:"unavailable"};
  const top=JSON.parse(latest.roster_json);
  const query=String(input ?? "").trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();
  const matches=top.filter(c=>[c.tag,c.name,c.id].some(value=>String(value).toLowerCase()===query));
  if (matches.length!==1) return {status:matches.length?"ambiguous":"not_top_ten",top};
  const clan=matches[0];
  if (clan.error || !Array.isArray(clan.members)) return {status:"clan_unavailable",clan};
  const baseline=await env.DB.prepare(`SELECT roster_json FROM cw_top10_hourly WHERE war_id=? AND bucket=?`)
    .bind(war.battle_id,latest.bucket-12).first();
  const previous=baseline ? JSON.parse(baseline.roster_json).find(c=>c.id===clan.id && !c.error) : null;
  const validPrevious=previous && Array.isArray(previous.members) && Math.abs(clan.at-previous.at-3600)<=300 ? previous : null;
  const oldMembers=new Map((validPrevious?.members ?? []).filter(m=>m.user_id).map(m=>[m.user_id,m]));
  // Membership must be present in both observations; missing values are never zero.
  const members=clan.members.map(m=>{
    const old=m.user_id?oldMembers.get(m.user_id):null;
    return {...m,hourly_points:m.points!==null && old?.points!=null && m.points>=old.points ? m.points-old.points:null};
  });
  const gain=clan.points!==null && validPrevious?.points!=null && clan.points>=validPrevious.points ? clan.points-validPrevious.points:null;
  return {status:"success",clan,members,gain,updated_at:clan.at};
}

async function runCWCollector(env) {
  if (!env.DB) throw new Error("Missing D1 database binding: DB");
  const currentBucket = Math.floor(unixNow() / COLLECTION_INTERVAL);
  const configuredClans = await env.DB.prepare(`
    SELECT DISTINCT settings.clan_id, state.last_rubies_collection_at
    FROM cw_guild_settings AS settings
    LEFT JOIN cw_collection_state AS state ON state.clan_id = settings.clan_id
    WHERE settings.clan_id IS NOT NULL AND settings.clan_id != ''
  `).all();
  const entries = configuredClans.results || [];
  const due = entries.filter(entry => Math.floor(Number(entry.last_rubies_collection_at ?? 0) / COLLECTION_INTERVAL) < currentBucket);
  let war;
  try { war = await refreshCWWarState(env); }
  catch (error) {
    console.error("CW schedule refresh failed:", String(error?.message ?? error));
    war = { phase: "unknown", active: false };
  }
  const results = [];
  for (const entry of due) {
    const clanId = String(entry.clan_id);
    try {
      const result = await collectClan(env, clanId, war);
      results.push(result);
      console.log("CW collection:", JSON.stringify(result));
    } catch (error) {
      const message = String(error?.message ?? error);
      try { await saveCollectionError(env, clanId, error); }
      catch (databaseError) { console.error(`Failed to save CW collection error for ${clanId}: ${String(databaseError?.message ?? databaseError)}`); }
      results.push({ clan_id: clanId, status: "error", error: message });
      console.error(`CW collection failed for ${clanId}: ${message}`);
    }
  }
  let top10;
  try { top10 = await collectTopTen(env,war); }
  catch (error) { console.error("CW top-ten collection failed:", String(error?.message ?? error)); top10={status:"error",error:String(error?.message ?? error)}; }
  return { status: "complete", configured_clans: entries.length, processed_clans: results.length, war_phase: war?.phase ?? "unknown", results, top10 };
}

return { runCWCollector, readTopTenHourly };
})(refreshCWWarState);

// --- cw-settings.js ---
const { CW_COMMAND, getCWGuildSettings, handleCWCommand } = ((readCWWarState) => {
const DISCORD_API = "https://discord.com/api/v10";
const PETS_API = "https://petsuniverse.org/api/public.php";
const REPORT_INTERVAL = 3600;
const COLLECTION_MAX_AGE = 600;

const CW_COMMAND = {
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
  return uiReply({ color: UI_COLORS.error, title: "Clan Wars", body: content }, { ephemeral: true });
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
async function getCWGuildSettings(env, guildId) {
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
async function editOriginalResponse(interaction, env, content, subcommand) {
  const applicationId = interaction.application_id ?? env.DISCORD_APPLICATION_ID;
  const url = `${DISCORD_API}/webhooks/${applicationId}/${interaction.token}/messages/@original`;
  const response = await fetch(url, {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(cwCard(content, settingsColor(content, subcommand), "Clan Wars Configuration")),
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
  try { await editOriginalResponse(interaction, env, content, subcommand.name); }
  catch (error) { console.error("CW interaction response failed:", String(error?.message ?? error)); }
}
function handleCWCommand(interaction, env, ctx) {
  if (!interaction.guild_id) return reply("This command must be used inside a Discord server.");
  if (!isAdministrator(interaction)) return reply("Only server administrators can manage Clan Wars.");
  if (!env.DB) return reply("The database is not configured.");
  const subcommand = interaction.data?.options?.find(option => option.type === 1);
  if (!subcommand) return reply("Select a valid Clan Wars subcommand.");
  ctx.waitUntil(processCWCommand(interaction, env, subcommand));
  return json({ type: 5, data: { flags: 64 } });
}

return { CW_COMMAND, getCWGuildSettings, handleCWCommand };
})(readCWWarState);

// --- cw-reports.js ---
const { buildCWHourlyReport, runCWReports } = ((readCWWarState, classifyCWWar) => {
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
async function buildCWHourlyReport(env, clanId, reportHour, cachedWar = null) {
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
  const lines = report.members.filter(member => member.gain !== null).slice(0,3)
    .map((member,index) => `**${index+1}.** ${safeName(member.display_name)} — ${formatGain(member.gain)}`);
  if (!lines.length) lines.push("Collecting history…");
  const footer = ["", `**Period:** <t:${report.start_time}:t> – <t:${report.end_time}:t>`,
    `**Updated:** <t:${report.end_time}:R>`, "", report.history_available
      ? "Gains are based on recorded five-minute snapshots from this war."
      : "Collecting history. Hourly gains are not available yet."].join("\n");
  return header + "\n" + lines.join("\n") + "\n" + footer;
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
    body: JSON.stringify(uiCard({
      color: UI_COLORS.clanWars,
      title: `${name} — Hourly Clan Wars Report`,
      body: buildDescription(report),
      footer: "Clan Wars Tracker"
    }, { nonce: createNonce(settings.guild_id, report.report_hour), enforceNonce: true })),
    signal: AbortSignal.timeout(15000)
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

async function runCWReports(env) {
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

return { buildCWHourlyReport, runCWReports };
})(readCWWarState, classifyCWWar);

// --- cw-commands.js ---
const { CW_STATS_COMMANDS, CW_STATS_COMMAND_NAMES, handleCWStatsCommand } = ((getCWGuildSettings, readCWWarState, classifyCWWar) => {
const DISCORD_API = "https://discord.com/api/v10";
const TIME_ZONE = "Europe/Vilnius";
const LEGACY_CLAN_ID = "c1iikx0cgf14";
const LEGACY_TOLERANCE_MS = 10 * 60 * 1000;
const POINTS_COMMANDS = new Set(["rank", "hourly", "stats", "hourlyrank", "clanhourly"]);

const MEMBER_OPTIONS = [
  { name: "user", description: "Select a linked Discord user", type: 6, required: false },
  { name: "name", description: "Roblox or Discord username; select a clan member", type: 3, required: false, max_length: 100, autocomplete: true }
];

const CW_STATS_COMMANDS = [
  { name: "rank", description: "Check a clan member's position", options: MEMBER_OPTIONS },
  { name: "hourly", description: "Check a clan member's hourly gain", options: MEMBER_OPTIONS },
  { name: "stats", description: "Check a clan member's full CW stats", options: MEMBER_OPTIONS },
  { name: "hourlyrank", description: "Show the hourly Clan Points leaderboard" },
  { name: "clanhourly", description: "Show hourly points for every member of a top 10 clan", options: [{name:"clan",description:"Clan tag, name or ID",type:3,required:true,max_length:100}] },
  { name: "rubies", description: "Check a member's Rubies balance and gains", options: MEMBER_OPTIONS },
  { name: "rubiesrank", description: "Show the clan's Rubies leaderboard" },
  { name: "rubiesstats", description: "Show the clan's Rubies statistics" },
  { name: "rubiesdonations", description: "Show today's Rubies increase leaderboard" },
  { name: "daily", description: "Check a member's Rubies increase today", options: MEMBER_OPTIONS }
].map(command => ({ ...command, dm_permission: false }));

const CW_STATS_COMMAND_NAMES = new Set(CW_STATS_COMMANDS.map(command => command.name));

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
  const explicitUserId = options.find(option => option.name === "user")?.value;
  const manualName = options.find(option => option.name === "name")?.value;
  const ownDefault = !explicitUserId && !manualName;
  const selectedUserId = explicitUserId || (ownDefault ? (interaction.member?.user?.id || interaction.user?.id) : null);
  if (ownDefault && !selectedUserId) throw new Error("Could not identify your Discord account.");
  if (selectedUserId) {
    const result = await env.DB.prepare(`SELECT user_id, username FROM discord_links WHERE discord_id = ? ORDER BY linked_at ASC, user_id ASC`)
      .bind(String(selectedUserId)).all();
    // Keep the database link order, not the clan leaderboard order.
    const membersById = new Map(members.map(member => [String(member.user_id), member]));
    const linkedIds = [...new Set((result.results || []).map(account => String(account.user_id)))];
    const matches = linkedIds.map(id => membersById.get(id)).filter(Boolean);
    if (matches.length) {
      if (manualName) {
        const selected = findMember(matches, manualName);
        if (!selected) throw new Error("That Roblox account is not a linked clan member for this user.");
        return selected;
      }
      return matches[0];
    }
    if (ownDefault) throw new Error("You are not in this server's clan, or none of your linked Roblox accounts belong to it. Use /link if you are a clan member, or use the user or name option to check another member.");
    if (!manualName) throw new Error("No linked Roblox account for this user was found in this clan. Select another user or enter a Roblox username manually.");
  }
  if (!manualName) throw new Error("Enter a Roblox or Discord username, or select a linked Discord user.");
  const input = String(manualName).trim();
  // Preserve direct Roblox username and display-name lookups. A leading @
  // explicitly requests Discord-name lookup, even when a Roblox name collides.
  const direct = input.startsWith("@") ? null : findMember(members, input);
  if (direct) return direct;
  const resolved = await resolveSmartAccountName(interaction, env, input);
  // Never let a Discord-name lookup escape this guild's current clan roster.
  const member = resolved.userId
    ? members.find(m => String(m.user_id) === String(resolved.userId))
    : findMember(members, resolved.username);
  if (!member) throw new Error(`Could not find ${safeName(input)} in this server's clan.`);
  return member;
}

function updatedFooter(data, showLegacy = true) {
  let footer = `\n\n*Updated <t:${data.updated_at}:R>*`;
  if (data.stale) footer += "\n⚠️ Collection is delayed. These are the last recorded values.";
  if (showLegacy && data.uses_legacy) footer += `\n*${ARCHIVE_NOTE}*`;
  if (data.unidentified_members) footer += `\n*${data.unidentified_members} unidentified member(s) omitted from individual rankings.*`;
  return footer;
}
// Keep all clan members visible, including members without a baseline.
// Shared V2 text blocks split long lists at line boundaries.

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
  const emptyNote = sorted.length ? "" : "Data is still being collected.\n\n";
  const missingNote = missing.length ? `\n\n${missing.length} member(s) have insufficient history.` : "";
  return cwCard(heading + "\n\n" + emptyNote + rows.join("\n") + missingNote + footer,
    field === "hourly_points" ? UI_COLORS.clanWars : UI_COLORS.rubies, "Clan Leaderboard");
}

async function processStatsCommand(interaction, env) {
  const command = interaction.data.name;
  if (command === "clanhourly") {
    const war = await readCWWarState(env);
    if (!war.active) return warUnavailable(war);
    const input=interaction.data.options?.find(option=>option.name==="clan")?.value;
    const result=await readTopTenHourly(env,war,input);
    if (result.status==="unavailable") return "⚠️ Top 10 clan data is not available yet. Try again after a successful collection.";
    if (result.status==="clan_unavailable") return "⚠️ This clan's latest member data is unavailable. Try again after the next collection.";
    if (result.status!=="success") return "⚠️ " + (result.status==="ambiguous"?"Multiple clans match. Use the clan ID.":"That clan is not currently in the tracked top 10.") + "\n\n**Current top 10:**\n" + result.top.map(c=>`**#${c.rank}** — ${safeName(c.tag)}`).join("\n");
    if (!classifyCWWar(war).active) return warUnavailable(classifyCWWar(war));
    const clan=result.clan;
    const footer=`\n\n*Updated <t:${result.updated_at}:R>*\n*War: ${safeName(war.battle_name || war.battle_id)}*`;
    return leaderboard(`📈 **${safeName(clan.tag)} Hourly Member Leaderboard**\n\n**Season rank:** #${clan.rank}\n**Members:** ${result.members.length}\n**Clan hourly gain:** ${formatGain(result.gain)}`, result.members,"hourly_points",formatGain,footer);
  }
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
    `### ${formatNumber(data.rubies)} Rubies`,
    `Global **${formatRank(data.global_rank)}** · Season **${formatRank(data.season_rank)}**`,
    `Members: **${formatNumber(data.member_count)}**`, "",
    `**Hourly:** ${formatGain(data.hourly_rubies)}`,
    `**Daily:** ${formatGain(data.daily_rubies)}`,
    `**Today:** ${formatGain(data.today_rubies)}`, footer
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
      `📊 **${clan} Member Stats: ${name}**`, "", `### ${formatNumber(member.points)} Points`,
      `**Rank:** ${formatRank(member.points_rank)}`, "",
      `**Hourly gain:** ${formatGain(member.hourly_points)}`,
      `**Daily gain:** ${formatGain(member.daily_points)}`, footer
    ].join("\n");
    case "rubies": return [
      `💎 **${name} — Rubies Stats**`, "", `### ${formatNumber(member.rubies)} Rubies`,
      `**Rank:** ${formatRank(member.rubies_rank)}`, "",
      `**Hourly:** ${formatGain(member.hourly_rubies)}`,
      `**Daily:** ${formatGain(member.daily_rubies)}`, `**Today:** ${formatGain(member.today_rubies)}`, footer
    ].join("\n");
    case "daily": return [
      `📅 **${name} — Today's Rubies Increase**`, "", `💎 ${formatGain(member.today_rubies)} Rubies`,
      "Since 00:00 Europe/Vilnius", "", "*Based on balance changes, not verified donations.*", footer
    ].join("\n");
    default: return "Unknown Clan Wars command.";
  }
}
async function editOriginal(interaction, env, content, detailsButtons = false) {
  const applicationId = interaction.application_id || env.DISCORD_APPLICATION_ID;
  const url = `${DISCORD_API}/webhooks/${applicationId}/${interaction.token}/messages/@original`;
  const command = interaction.data.name;
  let payload = content && typeof content === "object" && Array.isArray(content.components)
    ? content
    : cwCard(content, statsColor(String(content), command),
      POINTS_COMMANDS.has(command) ? "Clan Wars" : "Rubies");
  if (detailsButtons) payload = withCWDetails(payload, command);
  const response = await fetch(url, {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error(`Discord response failed: HTTP ${response.status}`);
}
async function executeCommand(interaction, env, detailsButtons = false) {
  let content;
  try { content = await processStatsCommand(interaction, env); }
  catch (error) {
    console.error("CW statistics command failed:", String(error?.message ?? error));
    content = "⚠️ " + String(error?.message || "Command failed.");
  }
  try { await editOriginal(interaction, env, content, detailsButtons); }
  catch (error) { console.error("CW statistics response failed:", String(error?.message ?? error)); }
}
function handleCWStatsCommand(interaction, env, ctx, { detailsButtons = false } = {}) {
  if (!interaction.guild_id) return uiReply({ color: UI_COLORS.error, title: "Command unavailable", body: "Use this command inside a Discord server." }, { ephemeral: true });
  if (!env.DB) return uiReply({ color: UI_COLORS.error, title: "Command unavailable", body: "Database binding is missing." }, { ephemeral: true });
  ctx.waitUntil(executeCommand(interaction, env, detailsButtons));
  return Response.json({ type: 5 });
}

return { CW_STATS_COMMANDS, CW_STATS_COMMAND_NAMES, handleCWStatsCommand };
})(getCWGuildSettings, readCWWarState, classifyCWWar);

export {
  parseCWWarBattle,
  classifyCWWar,
  refreshCWWarState,
  readCWWarState,
  runCWCollector,
  CW_COMMAND,
  getCWGuildSettings,
  handleCWCommand,
  buildCWHourlyReport,
  runCWReports,
  CW_STATS_COMMANDS,
  CW_STATS_COMMAND_NAMES,
  handleCWStatsCommand
};
