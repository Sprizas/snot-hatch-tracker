import hatchTracker from "./index.js";
import { isHatchDetailsInteraction, handleHatchDetailsInteraction } from "./dispatcher.js";
import {
  runCWCollector,
  CW_COMMAND,
  handleCWCommand,
  runCWReports,
  CW_STATS_COMMANDS,
  CW_STATS_COMMAND_NAMES,
  handleCWStatsCommand,
  isCWDetailsInteraction,
  handleCWDetailsInteraction
} from "./clan-wars.js";
import {
  PLAYER_STATS_COMMAND,
  isPlayerStatsInteraction,
  handlePlayerStatsInteraction
} from "./player-stats.js";

// Consolidated hatch collector. Keep its original private module scope.
const { runHatchCollector } = (() => {
// Batched Hatch Tracker collector. Uses the existing D1 tables and queue lock.
const CLAN_ID = "c1iikx0cgf14";
const API_BASE = "https://petsuniverse.org/api/public.php";
const ROSTER_REFRESH_SECONDS = 300;
const LOCK_SECONDS = 180;
const MAX_ACCOUNTS_PER_CYCLE = 16;
const INITIAL_RATE = 5;
const RATE_INCREASE = 5;
const SOFT_D1_BUDGET = 40;
const CYCLE_BUDGET_MS = 50_000;

const nowSeconds = () => Math.floor(Date.now() / 1000);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const errorMessage = error => String(error?.message ?? error).slice(0, 1000);

function stateValue(row, fallback = null) {
  try { return row ? JSON.parse(row.value) : fallback; }
  catch { return fallback; }
}

function stateStatement(db, key, value) {
  return db.prepare(`
    INSERT INTO hatch_tracker_state (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value, updated_at = excluded.updated_at
  `).bind(key, JSON.stringify(value), nowSeconds());
}

function retryAfter(response) {
  const header = response.headers.get("Retry-After");
  if (!header) return 60;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.max(1, Math.ceil(seconds));
  }
  const date = Date.parse(header);
  return Number.isFinite(date)
    ? Math.max(1, Math.ceil((date - Date.now()) / 1000))
    : 60;
}

async function getApi(params, timeoutMs = 12_000) {
  const url = new URL(API_BASE);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, String(value));
  }
  const response = await fetch(url.toString(), {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(Math.max(1000, Math.floor(timeoutMs)))
  });
  if (response.status === 429) {
    const error = new Error("HTTP 429");
    error.rateLimited = true;
    error.retryAfter = retryAfter(response);
    throw error;
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function refreshRoster(db, call) {
  const data = await getApi({ r: "clan", id: CLAN_ID });
  if (!data?.ok || !Array.isArray(data.clan?.members)) {
    throw new Error("Unexpected clan API response");
  }
  const linkResult = await call(() => db.prepare(`
    SELECT user_id, discord_id, username, linked_at FROM discord_links
  `).all());
  const links = linkResult.results || [];
  const accounts = new Map();
  for (const member of data.clan.members) {
    if (member.u == null || !member.n) continue;
    const userId = String(member.u).trim();
    if (!userId) continue;
    accounts.set(userId, {
      user_id: userId,
      username: String(member.n),
      display_name: String(member.d || member.n),
      is_clan_member: 1,
      discord_id: null,
      linked_at: null
    });
  }
  for (const link of links) {
    const userId = String(link.user_id || "");
    if (!userId) continue;
    const existing = accounts.get(userId);
    if (existing) {
      existing.username = String(link.username || existing.username);
      existing.discord_id = String(link.discord_id);
      existing.linked_at = Number(link.linked_at) || 0;
    } else {
      accounts.set(userId, {
        user_id: userId,
        username: String(link.username),
        display_name: String(link.username),
        is_clan_member: 0,
        discord_id: String(link.discord_id),
        linked_at: Number(link.linked_at) || 0
      });
    }
  }
  const now = nowSeconds();
  const accountJson = JSON.stringify([...accounts.values()]);
  const clanIdsJson = JSON.stringify([...accounts.values()]
    .filter(account => account.is_clan_member === 1)
    .map(account => account.user_id));
  const roster = {
    at: now,
    clan: String(data.clan.name || "Unknown"),
    clanMembersFound: data.clan.members.length,
    accountsFound: accounts.size,
    linkedAccountsFound: links.length
  };
  // One transaction instead of one database request per account/member.
  await call(() => db.batch([
    db.prepare(`
      UPDATE hatch_account_queue SET is_clan_member = 0
      WHERE is_clan_member <> 0
        AND user_id NOT IN (SELECT CAST(value AS TEXT) FROM json_each(?))
    `).bind(clanIdsJson),
    db.prepare(`
      INSERT INTO hatch_account_queue (
        user_id, username, display_name, is_clan_member, discord_id,
        linked_at, last_checked_at, next_check_at, failures, updated_at
      )
      SELECT json_extract(value, '$.user_id'),
        json_extract(value, '$.username'), json_extract(value, '$.display_name'),
        json_extract(value, '$.is_clan_member'), json_extract(value, '$.discord_id'),
        json_extract(value, '$.linked_at'), 0, ?, 0, ?
      FROM json_each(?) WHERE 1
      ON CONFLICT(user_id) DO UPDATE SET
        username = excluded.username,
        display_name = excluded.display_name,
        is_clan_member = excluded.is_clan_member,
        discord_id = excluded.discord_id,
        linked_at = excluded.linked_at,
        updated_at = excluded.updated_at
      WHERE hatch_account_queue.username IS NOT excluded.username
        OR hatch_account_queue.display_name IS NOT excluded.display_name
        OR hatch_account_queue.is_clan_member IS NOT excluded.is_clan_member
        OR hatch_account_queue.discord_id IS NOT excluded.discord_id
        OR hatch_account_queue.linked_at IS NOT excluded.linked_at
    `).bind(now, now, accountJson),
    db.prepare(`
      INSERT INTO members (user_id, username, display_name)
      SELECT json_extract(value, '$.user_id'), json_extract(value, '$.username'),
        json_extract(value, '$.display_name')
      FROM json_each(?) WHERE json_extract(value, '$.is_clan_member') = 1
      ON CONFLICT(user_id) DO UPDATE SET
        username = excluded.username, display_name = excluded.display_name
      WHERE members.username IS NOT excluded.username
        OR members.display_name IS NOT excluded.display_name
    `).bind(accountJson),
    db.prepare(`
      DELETE FROM hatch_account_queue
      WHERE is_clan_member = 0 AND discord_id IS NULL
    `),
    stateStatement(db, "roster_refresh", roster)
  ]));
  return roster;
}

function successfulCheck(db, account, now, nextCheck) {
  return db.prepare(`
    UPDATE hatch_account_queue
    SET last_checked_at = ?, next_check_at = ?, failures = 0,
        last_error = NULL, updated_at = ?
    WHERE user_id = ?
  `).bind(now, nextCheck, now, String(account.user_id));
}

async function scanAccount(db, call, account, accountCount, desiredBudget, timeoutMs) {
  const data = await getApi({ r: "hatches", limit: 60, kind: "pets", q: account.username }, timeoutMs);
  if (!data?.ok || !Array.isArray(data.list)) {
    throw new Error("Unexpected hatch API response");
  }
  const candidates = new Map();
  let ignoredMismatched = 0;
  let ignoredUnidentified = 0;
  for (const hatch of data.list) {
    if (!hatch.id || !Number.isFinite(Number(hatch.at))) continue;
    if (hatch.uid == null || String(hatch.uid).trim() === "") {
      ignoredUnidentified++;
      continue;
    }
    if (String(hatch.uid) !== String(account.user_id)) {
      ignoredMismatched++;
      continue;
    }
    const id = String(hatch.id);
    if (candidates.has(id)) continue;
    const payload = {
      id,
      user_id: String(account.user_id),
      username: hatch.name || account.username,
      display_name: hatch.display || account.display_name || account.username,
      pet: hatch.pet ?? null,
      pretty: hatch.pretty ?? null,
      rarity: hatch.rarity ?? null,
      serial: hatch.serial ?? null,
      source: hatch.source ?? null,
      chance: hatch.chance ?? null,
      hatched_at: Number(hatch.at),
      raw: hatch
    };
    candidates.set(id, {
      ...payload,
      serial: hatch.serial != null && Number.isFinite(Number(hatch.serial))
        ? Number(hatch.serial) : null,
      chance: hatch.chance == null ? null : String(hatch.chance),
      raw_json: JSON.stringify(hatch),
      payload_json: JSON.stringify(payload)
    });
  }
  const checkedAt = nowSeconds();
  const nextCheck = checkedAt + Math.max(1, Math.floor(accountCount * 60 / Math.max(1, desiredBudget)));
  // The existing shared queue lock serializes all automatic and manual hatch scans.
  // Look up IDs in one request, then atomically save only new hatches and their deliveries.
  let fresh = [];
  if (candidates.size) {
    const existing = await call(() => db.prepare(`
      SELECT id FROM hatches
      WHERE id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
    `).bind(JSON.stringify([...candidates.keys()])).all());
    const known = new Set((existing.results || []).map(row => String(row.id)));
    fresh = [...candidates.values()].filter(row => !known.has(row.id));
  }
  if (!fresh.length) {
    await call(() => successfulCheck(db, account, checkedAt, nextCheck).run());
    return { saved: 0, notificationsQueued: 0, ignoredMismatched, ignoredUnidentified };
  }
  const rowsJson = JSON.stringify(fresh);
  const results = await call(() => db.batch([
    db.prepare(`
      INSERT OR IGNORE INTO hatches (
        id, user_id, username, display_name, pet, pretty, rarity, serial,
        source, chance, hatched_at, raw_json
      )
      SELECT json_extract(value, '$.id'), json_extract(value, '$.user_id'),
        json_extract(value, '$.username'), json_extract(value, '$.display_name'),
        json_extract(value, '$.pet'), json_extract(value, '$.pretty'),
        json_extract(value, '$.rarity'), json_extract(value, '$.serial'),
        json_extract(value, '$.source'), json_extract(value, '$.chance'),
        json_extract(value, '$.hatched_at'), json_extract(value, '$.raw_json')
      FROM json_each(?)
    `).bind(rowsJson),
    db.prepare(`
      INSERT OR IGNORE INTO hatch_notification_deliveries (
        hatch_id, guild_id, discord_id, payload_json,
        status, attempts, next_attempt_at, created_at
      )
      SELECT json_extract(h.value, '$.id'), s.guild_id, s.discord_id,
        json_extract(h.value, '$.payload_json'), 'pending', 0, ?, ?
      FROM json_each(?) AS h
      JOIN hatch_guild_subscriptions AS s
        ON s.user_id = json_extract(h.value, '$.user_id')
      JOIN hatch_guild_settings AS g ON g.guild_id = s.guild_id
      JOIN hatches AS saved ON saved.id = json_extract(h.value, '$.id')
      WHERE json_extract(h.value, '$.hatched_at') > COALESCE(s.linked_at, 0)
    `).bind(checkedAt, checkedAt, rowsJson),
    successfulCheck(db, account, checkedAt, nextCheck)
  ]));
  return {
    saved: Number(results[0]?.meta?.changes || 0),
    notificationsQueued: Number(results[1]?.meta?.changes || 0),
    ignoredMismatched,
    ignoredUnidentified
  };
}

async function finishCycle(db, call, adaptive) {
  const now = nowSeconds();
  const [, counts, deliveries] = await call(() => db.batch([
    stateStatement(db, "adaptive_rate", adaptive),
    db.prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN next_check_at <= ? THEN 1 ELSE 0 END) AS due
      FROM hatch_account_queue`).bind(now),
    db.prepare(`SELECT COUNT(*) AS count FROM hatch_notification_deliveries
      WHERE status = 'pending'`)
  ]));
  return {
    accountsDue: Number(counts.results?.[0]?.due || 0),
    pendingNotifications: Number(deliveries.results?.[0]?.count || 0)
  };
}

async function runHatchCollector(env, source = "scheduled") {
  const db = env.DB;
  if (!db) throw new Error("Missing D1 database binding: DB");
  const owner = crypto.randomUUID();
  const started = Date.now();
  const deadline = started + CYCLE_BUDGET_MS;
  const now = nowSeconds();
  let d1Requests = 0;
  let locked = false;
  let stoppedByBudget = false;
  // Keep the final D1 call available for unlocking, even on an error.
  const call = async operation => {
    if (d1Requests >= SOFT_D1_BUDGET - 1) {
      throw new Error("Hatch collector D1 safety budget reached");
    }
    d1Requests++;
    return operation();
  };
  try {
    const lock = await call(() => db.prepare(`
      INSERT INTO hatch_tracker_lock (id, owner, expires_at) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
      WHERE hatch_tracker_lock.expires_at < ?
    `).bind(owner, now + LOCK_SECONDS, now).run());
    locked = Number(lock.meta?.changes || 0) > 0;
    if (!locked) return { status: "busy", source, message: "Another queue cycle is already running." };
    const [rosterResult, adaptiveResult] = await call(() => db.batch([
      db.prepare("SELECT value FROM hatch_tracker_state WHERE key = ?").bind("roster_refresh"),
      db.prepare("SELECT value FROM hatch_tracker_state WHERE key = ?").bind("adaptive_rate")
    ]));
    let roster = stateValue(rosterResult.results?.[0]);
    let adaptive = stateValue(adaptiveResult.results?.[0], {});
    if (!adaptive || typeof adaptive !== "object") adaptive = {};
    let rosterRefreshed = false;
    if (!roster || now - Number(roster.at || 0) >= ROSTER_REFRESH_SECONDS) {
      try {
        roster = await refreshRoster(db, call);
        rosterRefreshed = true;
      } catch (error) {
        if (!error.rateLimited) throw error;
        adaptive.cooldownUntil = nowSeconds() + Math.max(60, Number(error.retryAfter || 60));
        adaptive.total429 = Number(adaptive.total429 || 0) + 1;
        adaptive.last429At = nowSeconds();
        adaptive.requestsPerMinute = Math.max(1, Math.floor(Number(adaptive.requestsPerMinute || INITIAL_RATE) / 2));
        const counts = await finishCycle(db, call, adaptive);
        return { status: "cooldown", source, cooldownUntil: adaptive.cooldownUntil, ...counts };
      }
    }
    const [countResult, dueResult] = await call(() => db.batch([
      db.prepare("SELECT COUNT(*) AS count FROM hatch_account_queue"),
      db.prepare(`SELECT user_id, username, display_name, discord_id, linked_at, failures
        FROM hatch_account_queue WHERE next_check_at <= ?
        ORDER BY next_check_at ASC, last_checked_at ASC LIMIT ?
      `).bind(nowSeconds(), MAX_ACCOUNTS_PER_CYCLE)
    ]));
    const accountCount = Number(countResult.results?.[0]?.count || 0);
    const desiredBudget = Math.max(1, Math.min(MAX_ACCOUNTS_PER_CYCLE, accountCount || 1));
    adaptive.requestsPerMinute = Math.max(1, Math.min(desiredBudget,
      Math.floor(Number(adaptive.requestsPerMinute || INITIAL_RATE)) || 1));
    if (Number(adaptive.cooldownUntil || 0) > nowSeconds()) {
      const counts = await finishCycle(db, call, adaptive);
      return { status: "cooldown", source, accountsTotal: accountCount,
        currentRequestsPerMinute: adaptive.requestsPerMinute,
        cooldownUntil: adaptive.cooldownUntil, roster, ...counts };
    }
    const budget = Math.min(desiredBudget, adaptive.requestsPerMinute);
    const intervalMs = Math.max(1000, Math.floor(60000 / budget));
    let lastScanStart = 0;
    let checked = 0;
    let saved = 0;
    let notificationsQueued = 0;
    let ignoredMismatched = 0;
    let ignoredUnidentified = 0;
    let rateLimited = false;
    const failedAccounts = [];
    for (const account of (dueResult.results || []).slice(0, budget)) {
      // Worst case for one scan: read IDs, attempt batch, record failure.
      // Also reserve one request for final state/stats and one for the lock.
      if (d1Requests + 5 > SOFT_D1_BUDGET) {
        stoppedByBudget = true;
        break;
      }
      const pause = lastScanStart ? Math.max(0, lastScanStart + intervalMs - Date.now()) : 0;
      if (Date.now() + pause + 3000 >= deadline) {
        stoppedByBudget = true;
        break;
      }
      if (pause) await sleep(pause);
      lastScanStart = Date.now();
      try {
        const result = await scanAccount(db, call, account, accountCount, desiredBudget,
          Math.min(12000, deadline - Date.now()));
        checked++;
        saved += result.saved;
        notificationsQueued += result.notificationsQueued;
        ignoredMismatched += result.ignoredMismatched;
        ignoredUnidentified += result.ignoredUnidentified;
      } catch (error) {
        const failedAt = nowSeconds();
        const failures = Number(account.failures || 0) + 1;
        let nextCheck = failedAt + Math.min(1800, 60 * (2 ** Math.min(failures - 1, 4)));
        if (error.rateLimited) {
          const cooldown = Math.max(60, Number(error.retryAfter || 60));
          adaptive.requestsPerMinute = Math.max(1, Math.floor(budget / 2));
          adaptive.total429 = Number(adaptive.total429 || 0) + 1;
          adaptive.last429At = failedAt;
          adaptive.cooldownUntil = failedAt + cooldown;
          nextCheck = adaptive.cooldownUntil;
          rateLimited = true;
        }
        await call(() => db.prepare(`UPDATE hatch_account_queue
          SET next_check_at = ?, failures = ?, last_error = ?, updated_at = ? WHERE user_id = ?
        `).bind(nextCheck, failures, errorMessage(error), failedAt, String(account.user_id)).run());
        failedAccounts.push({ username: account.username, userId: String(account.user_id), error: errorMessage(error) });
        if (rateLimited) break;
      }
    }
    if (!rateLimited && checked > 0) {
      adaptive.requestsPerMinute = Math.min(desiredBudget, adaptive.requestsPerMinute + RATE_INCREASE);
      adaptive.cooldownUntil = 0;
    }
    const counts = await finishCycle(db, call, adaptive);
    const result = {
      status: rateLimited ? "rate_limited" : "running", source,
      clan: roster?.clan || null, clanMembersFound: roster?.clanMembersFound || 0,
      linkedAccountsFound: roster?.linkedAccountsFound || 0,
      accountsTotal: accountCount, accountsCheckedThisRun: checked,
      desiredRequestsPerMinute: desiredBudget, currentRequestsPerMinute: adaptive.requestsPerMinute,
      requestIntervalMs: intervalMs, newHatchesSaved: saved, notificationsQueued,
      ignoredMismatchedHatches: ignoredMismatched, ignoredUnidentifiedHatches: ignoredUnidentified,
      failedAccounts, rosterRefreshed, stoppedByBudget,
      cooldownUntil: adaptive.cooldownUntil || 0, totalRateLimits: adaptive.total429 || 0,
      d1RequestsIncludingUnlock: d1Requests + 1,
      ...counts, completedAt: new Date().toISOString()
    };
    console.log("Hatch collector:", JSON.stringify(result));
    return result;
  } finally {
    if (locked) {
      try {
        d1Requests++;
        await db.prepare("DELETE FROM hatch_tracker_lock WHERE id = 1 AND owner = ?").bind(owner).run();
      } catch (error) {
        console.error(`Hatch collector lock release failed: ${errorMessage(error)}. The lock has an expiry.`);
      }
    }
  }
}

return { runHatchCollector };
})();

const DISCORD_API = "https://discord.com/api/v10";

const HATCH_COMMANDS = [
  {
    name: "setup",
    description: "Configure the hatch notification channel for this server",
    default_member_permissions: "8",
    options: [{
      type: 7,
      name: "channel",
      description: "Channel where hatch notifications should be sent",
      required: true,
      channel_types: [0, 5]
    }]
  },
  {
    name: "link",
    description: "Subscribe one or more Roblox accounts in this server",
    options: [{
      type: 3,
      name: "accounts",
      description: "Roblox username(s), comma-separated (e.g. Main, Alt1, Alt2)",
      required: true,
      max_length: 500
    }]
  },
  {
    name: "unlink",
    description: "Unsubscribe a Roblox account from this server",
    options: [{
      type: 3,
      name: "username",
      description: "Roblox username to unsubscribe",
      required: true
    }]
  },
  {
    name: "my-accounts",
    description: "Show your Roblox subscriptions in this server"
  },
  {
    name: "allow-alts",
    description: "Allow a Discord user to subscribe multiple Roblox accounts in this server",
    default_member_permissions: "8",
    options: [{
      type: 6,
      name: "user",
      description: "Discord user who can subscribe multiple accounts",
      required: true
    }]
  },
  {
    name: "disallow-alts",
    description: "Disable multiple Roblox accounts for a Discord user in this server",
    default_member_permissions: "8",
    options: [{
      type: 6,
      name: "user",
      description: "Discord user to restrict to one account",
      required: true
    }]
  },
  {
    name: "hatches",
    description: "Show the 3 most recent hatches of a Roblox player or Discord user",
    options: [
      {
        type: 3,
        name: "name",
        description: "Roblox username",
        required: false
      },
      {
        type: 6,
        name: "user",
        description: "Discord user with subscriptions in this server",
        required: false
      }
    ]
  },
  {
    name: "test-hatch",
    description: "Send a sample hatch notification (administrators only)",
    default_member_permissions: "8"
  },
  {
    name: "toggle-ping",
    description: "Toggle whether hatch notifications ping you in this server"
  },
  {
    name: "rarest-pull",
    description: "Show the rarest recorded pulls for a selected Roblox account",
    options: [
      {
        type: 6,
        name: "user",
        description: "Discord user who owns the Roblox account",
        required: true
      },
      {
        type: 3,
        name: "account",
        description: "Roblox account linked to the selected Discord user",
        required: true,
        autocomplete: true
      },
      {
        type: 4,
        name: "amount",
        description: "Number of rarest pulls to show (1–20)",
        required: true,
        min_value: 1,
        max_value: 20
      }
    ]
  },
  {
    name: "hatch-leaderboard",
    description: "Rank players by their rarest recorded hatch"
  },
  {
    name: "hatch-stats",
    description: "Show hatch statistics for a Roblox account linked to a Discord user",
    options: [
      {
        type: 6,
        name: "user",
        description: "Discord user who owns the Roblox account",
        required: true
      },
      {
        type: 3,
        name: "account",
        description: "Roblox account linked to the selected Discord user",
        required: true,
        autocomplete: true
      }
    ]
  }
];

const ALL_COMMANDS = [
  ...HATCH_COMMANDS,
  CW_COMMAND,
  ...CW_STATS_COMMANDS,
  PLAYER_STATS_COMMAND
];

function hexToBytes(hex, expectedLength) {
  if (
    typeof hex !== "string" ||
    hex.length !== expectedLength * 2 ||
    !/^[0-9a-f]+$/i.test(hex)
  ) {
    throw new Error("Invalid hexadecimal value.");
  }

  const bytes = new Uint8Array(expectedLength);

  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }

  return bytes;
}

async function verifyDiscord(request, body, publicKey) {
  const signature = request.headers.get("X-Signature-Ed25519");
  const timestamp = request.headers.get("X-Signature-Timestamp");

  if (!signature || !timestamp || !publicKey) {
    return false;
  }

  try {
    const key = await crypto.subtle.importKey(
      "raw",
      hexToBytes(publicKey, 32),
      { name: "Ed25519" },
      false,
      ["verify"]
    );

    return await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      hexToBytes(signature, 64),
      new TextEncoder().encode(timestamp + body)
    );
  } catch {
    return false;
  }
}

async function registerAllCommands(request, env) {
  if (
    !env.ADMIN_TOKEN ||
    request.headers.get("Authorization") !== `Bearer ${env.ADMIN_TOKEN}`
  ) {
    return Response.json({
      ok: false,
      error: "Unauthorized"
    }, { status: 401 });
  }

  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_APPLICATION_ID) {
    return Response.json({
      ok: false,
      error: "Missing Discord bot token or application ID."
    }, { status: 500 });
  }

  try {
    const response = await fetch(
      `${DISCORD_API}/applications/${env.DISCORD_APPLICATION_ID}/commands`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(ALL_COMMANDS),
        signal: AbortSignal.timeout(20000)
      }
    );

    const body = await response.text();
    let result;

    try {
      result = JSON.parse(body);
    } catch {
      result = body.slice(0, 1000);
    }

    if (!response.ok) {
      return Response.json({
        ok: false,
        error: "Discord command registration failed.",
        discord_status: response.status,
        details: result
      }, { status: 502 });
    }

    return Response.json({
      ok: true,
      message: "Hatch Tracker, CW and player stats commands registered.",
      count: ALL_COMMANDS.length,
      commands: result
    });
  } catch (error) {
    console.error("Combined registration failed:", error.message);

    return Response.json({
      ok: false,
      error: "Command registration request failed."
    }, { status: 502 });
  }
}

async function routeDiscord(request, env, ctx) {
  let body;
  let interaction;

  try {
    body = await request.clone().text();
    interaction = JSON.parse(body);
  } catch {
    return hatchTracker.fetch(request, env, ctx);
  }

  const command = interaction?.data?.name;

  const isCWCommand =
    interaction?.type === 2 &&
    (command === "cw" || CW_STATS_COMMAND_NAMES.has(command));
  const isPlayerCommand = isPlayerStatsInteraction(interaction);
  const isHatchDetails = isHatchDetailsInteraction(interaction);
  const isCWDetails = isCWDetailsInteraction(interaction);

  if (!isCWCommand && !isPlayerCommand && !isHatchDetails && !isCWDetails) {
    return hatchTracker.fetch(request, env, ctx);
  }

  if (!(await verifyDiscord(request, body, env.DISCORD_PUBLIC_KEY))) {
    return new Response("Invalid request signature.", {
      status: 401
    });
  }

  if (isCWDetails) {
    return handleCWDetailsInteraction(interaction, env);
  }

  if (isHatchDetails) {
    return handleHatchDetailsInteraction(interaction, env, ctx);
  }

  if (isPlayerCommand) {
    return handlePlayerStatsInteraction(interaction, env, ctx);
  }

  if (command === "cw") {
    return handleCWCommand(interaction, env, ctx);
  }

  return handleCWStatsCommand(interaction, env, ctx, { detailsButtons: true });
}

async function runCWCycle(env) {
  try {
    await runCWCollector(env);
  } catch (error) {
    console.error("CW collector cycle failed:", error.message);
  }

  try {
    await runCWReports(env);
  } catch (error) {
    console.error("CW report cycle failed:", error.message);
  }
}

async function runHatchCycle(env, source = "scheduled") {
  try {
    await runHatchCollector(env, source);
  } catch (error) {
    console.error(`Hatch collector cycle failed: ${String(error?.message ?? error)}`);
  }
}

// Keep the collectors in separate invocations. Until the second cron is
// configured, reserve every fifth minute of the original cron for CW.
function scheduledMinute(event) {
  const value = Number(event.scheduledTime);
  const ms = Number.isFinite(value) && value > 0
    ? (value < 1e12 ? value * 1000 : value)
    : Date.now();
  return new Date(ms).getUTCMinutes();
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (
      url.pathname === "/discord/register" &&
      request.method === "POST"
    ) {
      return registerAllCommands(request, env);
    }

    if (
      url.pathname === "/discord/interactions" &&
      request.method === "POST"
    ) {
      return routeDiscord(request, env, ctx);
    }

    // Route manual synchronization through the optimized collector too.
    if (url.pathname === "/sync" && request.method === "POST") {
      if (!env.ADMIN_TOKEN || request.headers.get("Authorization") !== `Bearer ${env.ADMIN_TOKEN}`) {
        return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      }
      ctx.waitUntil(runHatchCycle(env, "manual"));
      return Response.json({
        ok: true,
        status: "started",
        message: "A queue cycle has been started in the background."
      });
    }

    return hatchTracker.fetch(request, env, ctx);
  },

  async scheduled(event, env, ctx) {
    const separateCrons = String(env.SEPARATE_TRACKER_CRONS ?? "").toLowerCase() === "true";
    if (event.cron === "*/5 * * * *") {
      // Ignore the new trigger until both schedules are explicitly enabled.
      if (separateCrons) ctx.waitUntil(runCWCycle(env));
      return;
    }
    if (event.cron !== "* * * * *") {
      console.warn(`Unrecognized tracker cron: ${String(event.cron)}`);
      return;
    }
    if (!separateCrons && scheduledMinute(event) % 5 === 0) {
      ctx.waitUntil(runCWCycle(env));
      return;
    }
    ctx.waitUntil(runHatchCycle(env));
  }
};
