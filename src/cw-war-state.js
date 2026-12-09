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

export function parseCWWarBattle(payload) {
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
export function classifyCWWar(row, now = unixNow()) {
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
export async function refreshCWWarState(env) {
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
export async function readCWWarState(env, now = unixNow()) {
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
