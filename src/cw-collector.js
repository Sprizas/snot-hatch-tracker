import { refreshCWWarState } from "./cw-war-state.js";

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

export async function runCWCollector(env) {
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
  if (!due.length) return { status: "complete", configured_clans: entries.length, processed_clans: 0, results: [] };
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
  return { status: "complete", configured_clans: entries.length, processed_clans: results.length, war_phase: war?.phase ?? "unknown", results };
}
