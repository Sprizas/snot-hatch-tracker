import hatchTracker from "./index.js";
import { UI_COLORS, uiEscape, uiText, uiTextBlocks, uiDivider, uiButton, uiRow, uiContainer, uiMessage, uiCard, uiReply } from "./discord-ui.js";
import { isHatchDetailsInteraction, handleHatchDetailsInteraction, hatchNotificationPreferenceKey } from "./dispatcher.js";
import {
  runCWCollector,
  readCWWarState,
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
  COMBINED_STATS_COMMAND,
  isPlayerStatsInteraction,
  handlePlayerStatsInteraction,
  isSmartNameInteraction,
  handleSmartNameAutocomplete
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
        description: "Your subscribed Roblox account; search by Roblox or Discord name",
        required: true,
        autocomplete: true,
        max_length: 100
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
          description: "Roblox or Discord username; select an account",
          required: false,
          autocomplete: true,
          max_length: 100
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
      description: "Show rarest recorded pulls for one or all Roblox accounts linked to a Discord user",
      options: [
        {type: 4, name: "amount", description: "Number of rarest pulls to show (1–20)", required: true, min_value: 1, max_value: 20},
        {type: 3, name: "name", description: "Roblox or Discord username; choose one or All accounts", required: false, autocomplete: true, max_length: 100},
        {type: 6, name: "user", description: "Optional Discord user for account selection", required: false},
        {type: 3, name: "account", description: "Legacy account selector; requires user", required: false, autocomplete: true}
      ]
    },
    {
      name: "rare-leaderboard",
      description: "Rank players by their rarest recorded hatch"
    },
    {
      name: "hatch-stats",
      description: "Show recorded hatch statistics for one or all accounts linked to a Discord user",
      options: [
        {type: 3, name: "name", description: "Roblox or Discord username; choose one or All accounts", required: false, autocomplete: true, max_length: 100},
        {type: 6, name: "user", description: "Optional Discord user for account selection", required: false},
        {type: 3, name: "account", description: "Legacy account selector; requires user", required: false, autocomplete: true}
      ]
    }
  ];

// Public help and status commands. Status is a read-only snapshot of recorded
// tracking activity, not an external health probe or a guarantee of uptime.
const UTILITY_COMMANDS = [
  { name: "help", description: "Browse the bot's commands by category", dm_permission: false },
  { name: "botstatus", description: "Check recorded tracking and notification activity", dm_permission: false },
  { name: "settings", description: "Manage your hatch notifications and server settings", dm_permission: false }
];
// Reviewed descriptions are centralized here so /help and the main Discord
// registration cannot disagree about what the commands actually do.
const COMMAND_GUIDE = Object.freeze({
  "help": ["Browse commands, setup requirements and usage notes", "Browse all commands by category and see their requirements."],
  "botstatus": ["Show recent tracking activity, notification queue and clan status", "Check recent account checks, failures, queued notifications and this server’s clan tracking. Refresh to update; not a live uptime or API probe."],
  "settings": ["Manage your server-specific hatch preferences and administrator settings", "Privately manage Secret/Exclusive notifications and pings for your linked accounts here. Administrators also get server channel and report controls."],
  "link": ["Subscribe a Roblox username to future hatch notifications in this server", "Subscribe Roblox usernames to future hatch notifications in this server. Requires `/setup`; multiple accounts need alt permission. Separate usernames with commas."],
  "unlink": ["Remove one of your subscribed Roblox accounts from this server", "Search and select one of your own subscribed accounts using username. Other servers and recorded hatch history are unaffected."],
  "my-accounts": ["Privately list your subscribed accounts and alt permission in this server", "Privately list your Roblox subscriptions in this server and whether you can link additional accounts."],
  "toggle-ping": ["Turn your hatch notification pings on or off in this server", "Toggle your own Discord mentions here. This does not turn off hatch messages or tracking; use `/settings` for notification filters."],
  "hatches": ["Show up to 3 recorded hatches by Roblox or Discord username", "View up to 3 latest recorded hatches with Details buttons. Select a Discord user first, then choose a linked account in name; or search name directly by Roblox or Discord username. Not a complete game history."],
  "rarest-pull": ["Show up to 20 rarest recorded pulls from one or all linked Roblox accounts", "Set an amount (1–20), optionally select a Discord user, then choose one linked account or All accounts in name. You can also search name directly. Results follow tracker rarity rules, 5 per page; combined results identify the hatching account."],
  "rare-leaderboard": ["Rank recorded Roblox accounts by their best hatch using tracker rarity rules", "Browse the bot-wide leaderboard, one best recorded hatch per Roblox account, 10 players per page. Not a global in-game leaderboard."],
  "hatch-stats": ["Show recorded hatch stats for one or all linked Roblox accounts", "Select a Discord user first, then choose one linked account or All accounts in name. Or search name directly by Roblox or Discord username. Shows recorded rarity counts, best recorded hatch and up to 5 recent hatches; not lifetime game totals."],
  "rank": ["Show a member’s points rank during an active war in the configured clan server", "Show a member’s position by recorded Clan War points in the configured clan."],
  "hourly": ["Show a clan member’s recorded Clan War points gained over the last hour", "Show a member’s recorded points gain over the last hour of the active war, when enough history exists."],
  "stats": ["Show a clan member’s current war points, rank and hourly/daily gains", "Show recorded current-war points, clan rank, hourly and daily gains for a member."],
  "hourlyrank": ["Rank configured clan members by recorded hourly Clan War points gains", "Rank members of the configured clan by recorded points gained over the last hour of the active war."],
  "rubies": ["Show a clan member’s recorded Ruby contributions, rank and net gains", "Show a clan member’s recorded Ruby contribution total, rank, hourly, daily and today’s net changes. Not their personal Ruby balance."],
  "rubiesrank": ["Rank configured clan members by recorded Ruby contribution totals", "Rank all members of the configured clan by their recorded Ruby contribution totals, not personal balances."],
  "rubiesstats": ["Show configured clan Ruby total, global/season ranks, member count and gains", "Show the configured clan’s recorded Ruby total, global and season ranks, member count, hourly, daily and today’s net changes."],
  "rubiesdonations": ["Rank clan members by net Ruby contribution increases since Vilnius midnight", "Rank clan members by today’s net changes in contribution totals. These are not verified individual donation transactions."],
  "daily": ["Show a clan member’s net Ruby contribution change since Vilnius midnight", "Show today’s net change in a member’s recorded clan Ruby contributions, not a transaction history."],
  "playerstats": ["View public player stats, ranks, masteries and personal Rubies", "Select a Discord user first, then choose a linked account in name. Or enter an exact Roblox username or search a Discord username directly in name. Includes public personal Rubies, game statistics, rankings and masteries. No clan setup required."],
  "combinedstats": ["Combine public player statistics for up to 20 linked Roblox accounts", "Sum RAP, eggs, personal Rubies, hatch counts and other additive public profile statistics across up to 20 linked accounts. Defaults to your accounts; choose a Discord user to view theirs. Private or unavailable profiles are excluded. Secrets use recorded bot history, not lifetime totals; uniques are summed, not distinct pet types. No clan setup required."],
  "setup": ["Set the hatch notification channel for this Discord server", "Set the hatch notification channel for this server. Required before members subscribe with `/link`; does not configure a clan."],
  "allow-alts": ["Allow a Discord user to link multiple Roblox accounts in this server", "Grant a member permission to subscribe multiple Roblox accounts in this server."],
  "disallow-alts": ["Remove permission to link more accounts; existing subscriptions remain", "Revoke a member’s alt-linking permission here. Existing subscriptions remain active."],
  "test-hatch": ["Send a labeled sample hatch notification without saving a fake hatch", "Send a labeled test notification in the configured hatch channel, using existing ping preference when linked. Does not add to hatch history."],
  "cw": ["Link a clan in its Discord server and manage automatic Clan War reports", "Manage clan configuration and automatic reports in the clan’s Discord server."],
  "cw setup": ["Link your clan to its Discord server and set the report channel", "Run this in your clan’s Discord server to link its Pets Universe clan using its ID or URL and choose the report channel. Enables clan data collection; reports require `/cw start`."],
  "cw start": ["Enable automatic hourly reports during active Clan Wars", "Enable hourly reports. They run only during active wars when valid history is available, and pause automatically between wars."],
  "cw end": ["Disable automatic hourly reports without stopping tracking or deleting history", "Disable automatic reports here. Clan War points still collect during active wars and Ruby tracking continues; history is preserved."],
  "cw status": ["Privately view clan setup, war schedule, report settings and collection status", "Privately view the configured clan, report channel, report setting, war schedule and latest recorded collection status."]
});
const OPTION_GUIDE = Object.freeze({
  "link accounts": "Roblox usernames separated by commas; multiple accounts require alt permission",
  "unlink username": "Search your own subscribed Roblox accounts by Roblox or Discord name",
  "allow-alts user": "Discord member to grant alt-linking permission in this server",
  "disallow-alts user": "Discord member to revoke alt-linking permission from",
  "hatches name": "Roblox or Discord username; select an account",
  "hatches user": "Optional Discord user; use name to select a linked account",
  "rarest-pull name": "Roblox or Discord username; choose one linked account or All accounts",
  "rarest-pull user": "Optional Discord user; use name or account to select a linked account",
  "rarest-pull account": "Alternative account picker; select user first",
  "rarest-pull amount": "Number of recorded ranked pulls to show (1–20)",
  "hatch-stats name": "Roblox or Discord username; choose one linked account or All accounts",
  "hatch-stats user": "Optional Discord user; use name or account to select a linked account",
  "hatch-stats account": "Alternative account picker; select user first",
  "playerstats name": "Roblox or Discord username; choose an account or enter an exact Roblox name",
  "playerstats user": "Optional linked Discord user; use name to select an alt",
  "combinedstats user": "Discord user with linked Roblox accounts; leave blank to view your own",
  "cw setup clan": "Pets Universe clan ID or website URL for this clan’s Discord server",
  "cw setup channel": "Channel for automatic hourly Clan War reports",
  "rank user": "Discord user with an account in the configured clan",
  "rank name": "Roblox or Discord username; select a member of the configured clan",
  "hourly user": "Discord user with an account in the configured clan",
  "hourly name": "Roblox or Discord username; select a member of the configured clan",
  "stats user": "Discord user with an account in the configured clan",
  "stats name": "Roblox or Discord username; select a member of the configured clan",
  "rubies user": "Discord user with an account in the configured clan",
  "rubies name": "Roblox or Discord username; select a member of the configured clan",
  "daily user": "Discord user with an account in the configured clan",
  "daily name": "Roblox or Discord username; select a member of the configured clan"
});
function reviewedCommand(command, path = command.name) {
  const description = COMMAND_GUIDE[path]?.[0] || OPTION_GUIDE[path] || command.description;
  let options = Array.isArray(command.options)
    ? command.options.map(option => reviewedCommand(option, `${path} ${option.name}`))
    : null;
  // Put the optional Discord user before the account name so Discord can
  // scope name autocomplete to that user. Keep required options first.
  if (options && options.some(o => o.name === "user" && o.type === 6 && !o.required) &&
      options.some(o => o.name === "name" && o.type === 3 && !o.required)) {
    const priority = o => o.required ? 0 : o.name === "user" ? 1 : o.name === "name" ? 2 : 3;
    options.sort((a, b) => priority(a) - priority(b));
  }
  return { ...command, description, ...(options ? { options } : {}) };
}
function helpDescription(path, fallback) {
  return COMMAND_GUIDE[path]?.[1] || fallback;
}
const HELP_REQUIREMENTS = Object.freeze({
  home: "**Setup requirements**\nHatch notifications: an administrator runs `/setup`, then players use `/link`.\n**Clan Wars and Rubies:** your clan must be linked to its own Discord server by an administrator using `/cw setup`. Use these commands in the clan’s configured Discord server. Linking your Roblox account alone is not enough.\n`/playerstats` and `/combinedstats` show public personal game stats without clan setup.\n**Account search:** select `user` first, then choose a linked Roblox account in `name`. Or skip `user` and search `name` directly by Roblox or Discord username. Use @ before a Discord username to distinguish it from a Roblox name. Suggestions depend on linked accounts and Discord member search availability.",
  hatch: "**No clan setup required.** Subscriptions need `/setup` first. History commands use records saved by this bot, not every hatch in the game. Only Secret and Exclusive notifications are supported.\nFor `/hatches`, `/rarest-pull` and `/hatch-stats`, select `user` first, then choose an account in `name`. Or search `name` directly. The latter two also support All accounts and retain the alternative account picker. `/rarest-pull` requires amount first.",
  cw: "**Clan setup required.** An administrator must link your clan to its Discord server using `/cw setup`. Use these commands in that configured clan Discord server. `/link` alone does not configure a clan. Points commands work during active wars once valid collection data is available. For individual commands, select `user` first, then choose their eligible clan account in `name`, or search `name` directly by Roblox or Discord username.",
  rubies: "**Clan setup required.** An administrator must link your clan to its Discord server using `/cw setup`. Use these commands in that configured clan Discord server. `/link` alone is not enough. These commands use clan Ruby totals and member contributions, not personal balances. They work between wars. For individual commands, select `user` first, then choose their eligible clan account in `name`, or search `name` directly by Roblox or Discord username. Gains require historical data; today starts at 00:00 Europe/Vilnius. Use `/playerstats` for personal Rubies.",
  players: "**No clan setup required.** For `/playerstats`, select `user` first, then choose a linked account in `name`. Or skip `user` and search a Roblox or Discord username in `name`. Exact unlinked Roblox usernames also work. Private profiles cannot be viewed. Use `/combinedstats` to sum public statistics across their linked accounts instead.",
  admin: "**Administrators only.** `/setup` configures hatch notifications. Run `/cw setup` in the clan’s Discord server to link its Pets Universe clan for Clan Wars and Rubies. Personal preferences are available to everyone through `/settings`."
});
const HELP_PAGES = {
  home: { label: "Overview", color: UI_COLORS.hatching, commands: ["help", "botstatus", "settings"] },
  hatch: { label: "Hatching", color: UI_COLORS.hatching, commands: ["link", "unlink", "my-accounts", "toggle-ping", "hatches", "rarest-pull", "rare-leaderboard", "hatch-stats"] },
  cw: { label: "Clan Wars", color: UI_COLORS.clanWars, commands: ["rank", "hourly", "stats", "hourlyrank"] },
  rubies: { label: "Rubies", color: UI_COLORS.rubies, commands: ["rubies", "rubiesrank", "rubiesstats", "rubiesdonations", "daily"] },
  players: { label: "Players", color: UI_COLORS.hatching, commands: ["playerstats", "combinedstats"] },
  admin: { label: "Administration", color: UI_COLORS.clanWars, commands: ["setup", "allow-alts", "disallow-alts", "test-hatch", "cw"] }
};
const HELP_ORDER = Object.keys(HELP_PAGES);
const STATUS_BUTTON = "trackerstatus:refresh";
const HELP_PREFIX = "trackerhelp:";
function utilityButtonId(interaction) { return String(interaction.data?.custom_id || ""); }
function isUtilityInteraction(interaction) {
  return (interaction?.type === 2 && UTILITY_COMMANDS.some(c => c.name === interaction.data?.name)) ||
    (interaction?.type === 3 && (utilityButtonId(interaction).startsWith(HELP_PREFIX) || utilityButtonId(interaction) === STATUS_BUTTON || utilityButtonId(interaction).startsWith(SETTINGS_PREFIX)));
}
function utilityHelp(page = "home") {
  const category = Object.hasOwn(HELP_PAGES, page) ? HELP_PAGES[page] : HELP_PAGES.home;
  const selected = Object.hasOwn(HELP_PAGES, page) ? page : "home";
  const lines = category.commands.flatMap(name => {
    const cmd = ALL_COMMANDS.find(c => c.name === name);
    if (!cmd) return [];
    if (name === "cw") return (cmd.options || []).map(sub => `**/cw ${sub.name}** — ${helpDescription(`cw ${sub.name}`, sub.description)}`);
    return [`**/${cmd.name}** — ${helpDescription(cmd.name, cmd.description)}`];
  });
  const buttons = HELP_ORDER.map(key => uiButton(HELP_PAGES[key].label, HELP_PREFIX + key, {style: key === selected ? 1 : 2, disabled: key === selected}));
  const parts = [uiText(`## 📖 SNOT Tracker — ${category.label}`)];
  if (selected === "home") parts.push(uiText(`**${ALL_COMMANDS.length} commands**\nSelect a category below to explore the bot.`));
  parts.push(...uiTextBlocks(HELP_REQUIREMENTS[selected]), uiDivider(), ...uiTextBlocks(lines.join("\n\n")));
  if (selected === "hatch") {
    parts.push(uiDivider(), uiText("-# Rarity ranking: qualifying Exclusives from selected egg sources with base odds below 0.4% rank first. Playtime Gifts Exclusives are ranked as 1 in 140,000,000 (ranking only). Displayed odds are unchanged."));
  }
  parts.push(uiDivider(), uiRow(...buttons.slice(0, 3)), uiRow(...buttons.slice(3)));
  return uiMessage([uiContainer(category.color, parts)]);
}
const STATUS_NOTIFY_FROM = 1796860800; // Same one-time cutoff as dispatcher.js.
const STATUS_CW_MAX_AGE = 600;
function statusTimestamp(value, now) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= now ? n : null;
}
function statusRelative(value, now) {
  const t = statusTimestamp(value, now);
  return t === null ? "Not recorded" : `<t:${t}:R>`;
}
function statusCount(value) { return Math.max(0, Number(value) || 0).toLocaleString("en-US"); }
function statusJson(row) {
  try { const v = JSON.parse(row?.value || "{}"); return v && typeof v === "object" ? v : {}; }
  catch { return {}; }
}
function statusErrorPayload() {
  return uiCard({color: UI_COLORS.error, title: "⚠️ Tracker status unavailable", body: "Could not read the recorded tracking state. Check Cloudflare logs if this continues.", rows: [uiRow(uiButton("Refresh", STATUS_BUTTON))]});
}
async function utilityStatus(env, guildId) {
  if (!env.DB) return statusErrorPayload();
  const now = Math.floor(Date.now() / 1000);
  // Only aggregated account metrics are public. Delivery counts and CW
  // configuration are scoped to this server; no usernames or error secrets.
  const [accountsResult, rateResult, deliveriesResult, sentResult, settingsResult] = await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) AS total, MAX(last_checked_at) AS latest_check,
      SUM(CASE WHEN failures > 0 THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN next_check_at <= ? THEN 1 ELSE 0 END) AS due
      FROM hatch_account_queue`).bind(now),
    env.DB.prepare("SELECT key, value, updated_at FROM hatch_tracker_state WHERE key IN ('adaptive_rate', 'roblox_lookup_cooldown')"),
    env.DB.prepare(`SELECT COUNT(*) AS pending,
      SUM(CASE WHEN d.attempts > 0 THEN 1 ELSE 0 END) AS retrying,
      MIN(d.created_at) AS oldest_pending
      FROM hatch_notification_deliveries d JOIN hatches h ON h.id = d.hatch_id
      WHERE d.guild_id = ? AND d.status = 'pending' AND h.hatched_at >= ?`).bind(guildId, STATUS_NOTIFY_FROM),
    env.DB.prepare(`SELECT MAX(sent_at) AS latest_sent FROM hatch_notification_deliveries
      WHERE guild_id = ? AND status = 'sent'`).bind(guildId),
    env.DB.prepare(`SELECT s.clan_id, s.reporting_enabled, s.last_report_hour,
      c.last_points_collection_at, c.last_rubies_collection_at, c.last_error
      FROM cw_guild_settings s LEFT JOIN cw_collection_state c ON c.clan_id = s.clan_id
      WHERE s.guild_id = ? LIMIT 1`).bind(guildId)
  ]);
  const accounts = accountsResult.results?.[0] || {};
  const rateRows = rateResult.results || [];
  const rate = statusJson(rateRows.find(r => r.key === "adaptive_rate"));
  const robloxRow = rateRows.find(r => r.key === "roblox_lookup_cooldown");
  const robloxCooldown = Number(robloxRow?.value || 0);
  const delivery = deliveriesResult.results?.[0] || {};
  const sent = sentResult.results?.[0] || {};
  const settings = settingsResult.results?.[0];
  const war = settings ? await readCWWarState(env, now) : null;
  const lastCheck = statusTimestamp(accounts.latest_check, now);
  const total = Number(accounts.total || 0), failed = Number(accounts.failed || 0);
  const pending = Number(delivery.pending || 0), retrying = Number(delivery.retrying || 0);
  const oldest = statusTimestamp(delivery.oldest_pending, now);
  const cooldown = Number(rate.cooldownUntil || 0);
  const hatchRecent = lastCheck !== null && now - lastCheck <= 300;
  const hatchLabel = cooldown > now ? "Rate limited" : !total ? "No accounts queued" : !hatchRecent ? "No recent successful check" : failed ? "Recent checks; some accounts failing" : "Recent successful checks";
  const queueDelayed = retrying > 0 || (oldest !== null && now - oldest > 300);
  const lastSent = statusTimestamp(sent.latest_sent, now);
  const dispatcherLabel = queueDelayed ? "Delivery backlog / retries" : pending ? "Pending deliveries" : lastSent !== null ? "Queue clear; last delivery recorded" : "Queue clear; delivery not verified";
  let rubyLabel = "Not configured here", cwLabel = "Not configured here", reportLabel = "Not configured here";
  let warning = !hatchRecent || failed > 0 || cooldown > now || queueDelayed || robloxCooldown > now * 1000;
  if (settings) {
    const rubyAt = statusTimestamp(settings.last_rubies_collection_at, now);
    const pointsAt = statusTimestamp(settings.last_points_collection_at, now);
    const rubyFresh = rubyAt !== null && now - rubyAt <= STATUS_CW_MAX_AGE && !settings.last_error;
    rubyLabel = rubyFresh ? "Recent collection" : settings.last_error ? "Collection error" : "No recent collection";
    warning ||= !rubyFresh;
    if (war?.active) {
      const pointsFresh = pointsAt !== null && now - pointsAt <= STATUS_CW_MAX_AGE && pointsAt >= Number(war.start_at) && pointsAt < Number(war.end_at) && !settings.last_error;
      cwLabel = pointsFresh ? "Active — recent collection" : "Active — waiting for valid points";
      warning ||= !pointsFresh;
    } else if (war?.phase === "unknown" || !war) { cwLabel = "Schedule unavailable"; warning = true; }
    else cwLabel = "Inactive — tracking paused";
    reportLabel = Number(settings.reporting_enabled) !== 1 ? "Disabled" : war?.active ? "Enabled during active war" : "Enabled — paused";
  }
  const parts = [uiText(`## ${warning ? "⚠️" : "🟢"} SNOT Tracker — Status`),
    uiText(`**Hatch Collector:** ${hatchLabel}\nLast successful account check: ${statusRelative(lastCheck, now)}\nTracked accounts (all servers): **${statusCount(total)}**\nDue: ${statusCount(accounts.due)} · Failing: ${statusCount(failed)}${cooldown > now ? `\nHatch API retry: <t:${Math.floor(cooldown)}:R>` : ""}\nRoblox lookup cooldown: ${robloxCooldown > now * 1000 ? `<t:${Math.ceil(robloxCooldown / 1000)}:R>` : "None recorded"}`),
    uiDivider(),
    uiText(`**Notifications — this server**\n${dispatcherLabel}\nPending: **${statusCount(pending)}** · Retrying: ${statusCount(retrying)}\nLast sent: ${statusRelative(lastSent, now)}`),
    uiDivider(),
    uiText(`**Rubies:** ${rubyLabel}${settings ? `\nLast collection: ${statusRelative(settings.last_rubies_collection_at, now)}` : ""}\n**Clan Wars:** ${cwLabel}${settings ? `\nLast points collection: ${statusRelative(settings.last_points_collection_at, now)}` : ""}\n**Hourly reports:** ${reportLabel}${settings && Number(settings.last_report_hour) > 0 ? `\nLast reported hour: ${statusRelative(Number(settings.last_report_hour) * 3600, now)}` : ""}`),
    uiDivider(), uiText(`-# Checked <t:${now}:R>. Recorded activity only; idle dispatcher uptime and live API availability are not verified.`), uiRow(uiButton("Refresh", STATUS_BUTTON))];
  return uiMessage([uiContainer(warning ? UI_COLORS.error : UI_COLORS.success, parts)]);
}
async function updateUtilityStatus(interaction, env) {
  let payload;
  try { payload = await utilityStatus(env, String(interaction.guild_id)); }
  catch (error) { console.error("Bot status lookup failed:", String(error?.message || error)); payload = statusErrorPayload(); }
  const app = interaction.application_id || env.DISCORD_APPLICATION_ID;
  const res = await fetch(`${DISCORD_API}/webhooks/${app}/${interaction.token}/messages/@original`, {method: "PATCH", headers: {"Content-Type":"application/json"}, body: JSON.stringify(payload), signal: AbortSignal.timeout(15000)});
  if (!res.ok) throw new Error(`Bot status response failed: HTTP ${res.status}`);
}
function handleUtilityInteraction(interaction, env, ctx) {
  if ((interaction.type === 2 && interaction.data?.name === "settings") || (interaction.type === 3 && utilityButtonId(interaction).startsWith(SETTINGS_PREFIX))) return handleSettingsInteraction(interaction, env, ctx);
  const invalid = () => uiReply({color: UI_COLORS.error, title: "Command unavailable", body: "Use this command inside a Discord server."}, {ephemeral: true});
  if (!/^[1-9]\d{0,19}$/.test(String(interaction.guild_id || ""))) return invalid();
  const button = interaction.type === 3;
  if (button && String(interaction.message?.author?.id || "") !== String(interaction.application_id || env.DISCORD_APPLICATION_ID || "")) return invalid();
  const id = utilityButtonId(interaction);
  if ((!button && interaction.data?.name === "help") || (button && id.startsWith(HELP_PREFIX))) {
    const page = button ? id.slice(HELP_PREFIX.length) : "home";
    if (!Object.hasOwn(HELP_PAGES, page)) return uiReply({color: UI_COLORS.error, title: "Help unavailable", body: "Run /help to reopen the menu."}, {ephemeral: true});
    return Response.json({type: button ? 7 : 4, data: utilityHelp(page)});
  }
  ctx.waitUntil(updateUtilityStatus(interaction, env).catch(error => console.error("Bot status update failed:", String(error?.message || error))));
  return Response.json({type: button ? 6 : 5});
}

// Private, requester-bound settings panels. Preferences reuse the state keys
// consumed by the dispatcher and /toggle-ping; no new schema or tracking jobs.
const SETTINGS_PREFIX = "trackersettings:";
const SETTINGS_RARITIES = ["secret", "exclusive"];
function settingsSnowflake(value) { return /^[1-9]\d{0,19}$/.test(String(value ?? "")); }
function settingsOwner(interaction) { return String(interaction.member?.user?.id || interaction.user?.id || ""); }
function settingsAdmin(interaction) {
  try { return (BigInt(interaction.member?.permissions || "0") & 8n) === 8n; }
  catch { return false; }
}
function settingsId(guild, owner, action) { return `${SETTINGS_PREFIX}${guild}:${owner}:${action}`; }
function settingsPreferenceKey(guild, owner, field) {
  if (field === "ping") return `toggle_ping:${guild}:${owner}`;
  if (SETTINGS_RARITIES.includes(field)) return hatchNotificationPreferenceKey(guild, owner, field);
  throw new Error("Unknown notification preference");
}
function settingsEnabled(field, row) {
  if (!row || row.value == null) return true;
  try { const value = JSON.parse(row.value); return field === "ping" ? Boolean(value) : value !== false; }
  catch { return true; }
}
function settingsChannel(value) { return settingsSnowflake(value) ? `<#${value}>` : "Not configured"; }
function settingsNav(guild, owner, admin, page) {
  const buttons = [uiButton("Personal", settingsId(guild, owner, "personal"), {style:page === "personal" ? 1 : 2, disabled:page === "personal"})];
  if (admin) buttons.push(uiButton("Administration", settingsId(guild, owner, "admin"), {style:page === "admin" ? 1 : 2, disabled:page === "admin"}));
  buttons.push(uiButton("Refresh", settingsId(guild, owner, `refresh-${page}`)));
  return uiRow(...buttons);
}
function settingsSelect(guild, owner, action, placeholder, current) {
  const menu = {type:8, custom_id:settingsId(guild, owner, action), placeholder, channel_types:[0,5], min_values:1, max_values:1};
  if (settingsSnowflake(current)) menu.default_values = [{id:String(current), type:"channel"}];
  return {type:1, components:[menu]};
}
async function settingsPanel(interaction, env, page, notice = "") {
  const guild = String(interaction.guild_id), owner = settingsOwner(interaction), admin = settingsAdmin(interaction);
  if (page === "admin" && !admin) throw new Error("Administrator permission required");
  const parts = [uiText(page === "admin" ? "## ⚙️ Server Settings" : "## ⚙️ Personal Settings")];
  if (notice) parts.push(uiText(`-# ${notice}`));
  parts.push(uiDivider());
  if (page === "personal") {
    const fields = ["secret", "exclusive", "ping"];
    const keys = fields.map(field => settingsPreferenceKey(guild, owner, field));
    const [prefs, linked] = await env.DB.batch([
      env.DB.prepare("SELECT key, value FROM hatch_tracker_state WHERE key IN (?, ?, ?)").bind(...keys),
      env.DB.prepare("SELECT username FROM hatch_guild_subscriptions WHERE guild_id = ? AND discord_id = ? ORDER BY linked_at ASC LIMIT 26").bind(guild, owner)
    ]);
    const labels = {secret:"Secret notifications", exclusive:"Exclusive notifications", ping:"Discord pings"};
    parts.push(uiText("**Hatch notifications — this server**"));
    for (let i=0;i<fields.length;i++) {
      const field = fields[i], enabled = settingsEnabled(field, prefs.results?.find(row=>row.key===keys[i]));
      parts.push(uiRow(uiButton(`${labels[field]}: ${enabled ? "ON" : "OFF"}`, settingsId(guild, owner, `set-${field}-${enabled ? 0 : 1}`), {style:enabled ? 3 : 4})));
    }
    const names = linked.results || [];
    parts.push(uiDivider(), uiText("**Linked accounts**"), ...uiTextBlocks(names.length ? names.slice(0,25).map(row=>`• ${uiEscape(String(row.username || "Unknown").slice(0,40))}`).join("\n") + (names.length>25 ? "\n-# Use /my-accounts for the complete list." : "") : "No accounts linked in this server. Use `/link` to add one."));
    parts.push(uiText("-# Changes apply only to your notifications here. Hatch history and tracking are unaffected. Pings are separate from notification visibility."));
  } else {
    const [hatch, cw] = await env.DB.batch([
      env.DB.prepare("SELECT channel_id FROM hatch_guild_settings WHERE guild_id = ? LIMIT 1").bind(guild),
      env.DB.prepare("SELECT clan_id, clan_name, report_channel_id, reporting_enabled FROM cw_guild_settings WHERE guild_id = ? LIMIT 1").bind(guild)
    ]);
    const h = hatch.results?.[0], c = cw.results?.[0];
    parts.push(uiText(`**Hatching**\nNotification channel: ${settingsChannel(h?.channel_id)}`), settingsSelect(guild, owner, "hatch-channel", "Choose hatch notification channel", h?.channel_id), uiDivider());
    if (c) {
      const enabled = Number(c.reporting_enabled) === 1;
      parts.push(uiText(`**Clan Wars & Rubies**\nClan: **${uiEscape(String(c.clan_name || c.clan_id || "Unknown").slice(0,100))}**\nReport channel: ${settingsChannel(c.report_channel_id)}\nHourly reports: **${enabled ? "Enabled" : "Disabled"}**`), settingsSelect(guild, owner, "cw-channel", "Choose Clan War report channel", c.report_channel_id), uiRow(uiButton(enabled ? "Disable hourly reports" : "Enable hourly reports", settingsId(guild, owner, `reports-${enabled ? 0 : 1}`), {style:enabled ? 4 : 3})), uiText("-# Reports automatically pause between wars. Clan and Rubies tracking are unchanged."));
    } else parts.push(uiText("**Clan Wars & Rubies**\nNo clan configured. Use `/cw setup` to connect a clan and report channel."));
    parts.push(uiDivider(), uiText("**Other administration**\n`/cw setup` — change tracked clan\n`/cw status` — detailed tracking status\n`/allow-alts` and `/disallow-alts` — manage alt permissions"));
  }
  parts.push(uiDivider(), settingsNav(guild, owner, admin, page));
  return uiMessage([uiContainer(page === "admin" ? UI_COLORS.clanWars : UI_COLORS.hatching, parts)], {ephemeral:true});
}
async function settingsValidateChannel(interaction, env) {
  const values = interaction.data?.values;
  if (!Array.isArray(values) || values.length !== 1 || !settingsSnowflake(values[0]) || !env.DISCORD_BOT_TOKEN) throw new Error("Choose a valid notification channel.");
  const id = String(values[0]);
  const response = await fetch(`${DISCORD_API}/channels/${id}`, {headers:{Authorization:`Bot ${env.DISCORD_BOT_TOKEN}`}, signal:AbortSignal.timeout(10000)});
  if (!response.ok) throw new Error("Cannot access that channel. Check bot permissions.");
  const channel = await response.json();
  if (String(channel.id) !== id || String(channel.guild_id) !== String(interaction.guild_id) || ![0,5].includes(Number(channel.type))) throw new Error("Choose a text or announcement channel in this server.");
  return id;
}
async function settingsApply(interaction, env, action) {
  const guild = String(interaction.guild_id), owner = settingsOwner(interaction), now = Math.floor(Date.now()/1000);
  const personal = /^set-(secret|exclusive|ping)-([01])$/.exec(action);
  if (personal) {
    const [,field,value] = personal;
    await env.DB.prepare(`INSERT INTO hatch_tracker_state (key,value,updated_at) VALUES (?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`).bind(settingsPreferenceKey(guild,owner,field),JSON.stringify(value === "1"),now).run();
    return "Preference saved.";
  }
  if (!["hatch-channel","cw-channel","reports-0","reports-1"].includes(action)) return "";
  if (!settingsAdmin(interaction)) throw new Error("Administrator permission required");
  if (action === "hatch-channel") {
    const channel = await settingsValidateChannel(interaction,env);
    await env.DB.prepare(`INSERT INTO hatch_guild_settings (guild_id,channel_id,configured_by,configured_at) VALUES (?,?,?,?)
      ON CONFLICT(guild_id) DO UPDATE SET channel_id=excluded.channel_id,configured_by=excluded.configured_by,configured_at=excluded.configured_at`).bind(guild,channel,owner,now).run();
    return "Hatch notification channel saved.";
  }
  const cw = await env.DB.prepare("SELECT clan_id FROM cw_guild_settings WHERE guild_id = ? LIMIT 1").bind(guild).first();
  if (!cw) throw new Error("Run /cw setup first.");
  let result;
  if (action === "cw-channel") {
    const channel = await settingsValidateChannel(interaction,env);
    result = await env.DB.prepare("UPDATE cw_guild_settings SET report_channel_id=?,configured_by=?,configured_at=? WHERE guild_id=? AND clan_id=?").bind(channel,owner,now,guild,cw.clan_id).run();
  } else if (action === "reports-1") {
    // Same full-hour baseline as /cw start. Never replay previous hours.
    result = await env.DB.prepare(`UPDATE cw_guild_settings SET last_report_hour=CASE WHEN reporting_enabled=0 THEN ? ELSE last_report_hour END, reporting_enabled=1 WHERE guild_id=? AND clan_id=?`).bind(Math.floor(now/3600),guild,cw.clan_id).run();
  } else {
    result = await env.DB.prepare("UPDATE cw_guild_settings SET reporting_enabled=0 WHERE guild_id=? AND clan_id=?").bind(guild,cw.clan_id).run();
  }
  if (!result.meta?.changes) throw new Error("Configuration changed; reopen /settings and try again.");
  return "Server setting saved.";
}
function settingsPage(action) { return ["admin","refresh-admin","hatch-channel","cw-channel","reports-0","reports-1"].includes(action) ? "admin" : "personal"; }
async function settingsUpdate(interaction, env, action) {
  const page = settingsPage(action);
  let payload;
  try {
    const notice = await settingsApply(interaction,env,action);
    payload = await settingsPanel(interaction,env,page,notice);
  } catch (error) {
    console.error("Settings update failed:",String(error?.message || error));
    payload = uiCard({color:UI_COLORS.error,title:"Settings unavailable",body:"Could not complete the request. Reopen `/settings` to check the saved preferences and try again."}, {ephemeral:true});
  }
  // Ephemerality was established on initial defer; editing must preserve it.
  const app = interaction.application_id || env.DISCORD_APPLICATION_ID;
  const response = await fetch(`${DISCORD_API}/webhooks/${app}/${interaction.token}/messages/@original`, {method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload),signal:AbortSignal.timeout(15000)});
  if (!response.ok) throw new Error(`Settings response failed: HTTP ${response.status}`);
}
function handleSettingsInteraction(interaction, env, ctx) {
  const guild = String(interaction.guild_id || ""), owner = settingsOwner(interaction), app = String(interaction.application_id || env.DISCORD_APPLICATION_ID || "");
  const reject = () => uiReply({color:UI_COLORS.error,title:"Settings unavailable",body:"Open your own `/settings` panel in a server. Administrator controls require administrator permission."},{ephemeral:true});
  if (!env.DB || !settingsSnowflake(guild) || !settingsSnowflake(owner) || !settingsSnowflake(app)) return reject();
  let action = "personal";
  const button = interaction.type === 3;
  if (button) {
    const match = /^trackersettings:([1-9]\d{0,19}):([1-9]\d{0,19}):(personal|admin|refresh-personal|refresh-admin|set-(?:secret|exclusive|ping)-[01]|hatch-channel|cw-channel|reports-[01])$/.exec(utilityButtonId(interaction));
    if (!match || match[1] !== guild || match[2] !== owner || String(interaction.message?.author?.id || "") !== app) return reject();
    action = match[3];
    if (settingsPage(action) === "admin" && !settingsAdmin(interaction)) return reject();
    const expectedType = ["hatch-channel","cw-channel"].includes(action) ? 8 : 2;
    if (Number(interaction.data?.component_type) !== expectedType) return reject();
  }
  ctx.waitUntil(settingsUpdate(interaction,env,action).catch(error=>console.error("Settings response failed:",String(error?.message || error))));
  return Response.json(button ? {type:6} : {type:5,data:{flags:64}});
}

const ALL_COMMANDS = [
  ...HATCH_COMMANDS,
  CW_COMMAND,
  ...CW_STATS_COMMANDS,
  PLAYER_STATS_COMMAND,
  COMBINED_STATS_COMMAND,
  ...UTILITY_COMMANDS
].map(command => reviewedCommand(command));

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
  const isSmartName = isSmartNameInteraction(interaction);
  const isHatchDetails = isHatchDetailsInteraction(interaction);
  const isCWDetails = isCWDetailsInteraction(interaction);
  const isUtility = isUtilityInteraction(interaction);

  if (!isCWCommand && !isPlayerCommand && !isHatchDetails && !isCWDetails && !isUtility && !isSmartName) {
    return hatchTracker.fetch(request, env, ctx);
  }

  if (!(await verifyDiscord(request, body, env.DISCORD_PUBLIC_KEY))) {
    return new Response("Invalid request signature.", {
      status: 401
    });
  }

  if (isSmartName) {
    return handleSmartNameAutocomplete(interaction, env);
  }

  if (isUtility) {
    return handleUtilityInteraction(interaction, env, ctx);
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
