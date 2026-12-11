import { isSmartNameInteraction, handleSmartNameAutocomplete, resolveSmartAccountName } from "./player-stats.js";
import { UI_COLORS, uiEscape, uiTextBlocks, uiThumbnail, uiDivider, uiButton, uiRow, uiContainer, uiMessage, uiCard } from "./discord-ui.js";

const CLAN_ID = "c1iikx0cgf14";
const API_BASE = "https://petsuniverse.org/api/public.php";
const SNOT_GUILD_ID = "1562813113085071500";
const SNOT_CHANNEL_ID = "1578048177167273987";
const PUBLIC_BASE_URL = "https://snot-hatch-tracker.sprizas15.workers.dev";

const QUEUE_MIN_REQUESTS_PER_MINUTE = 1;
const QUEUE_MAX_REQUESTS_PER_MINUTE = 60;
const QUEUE_START_REQUESTS_PER_MINUTE = 5;
const QUEUE_RATE_INCREASE = 5;
const ROSTER_REFRESH_SECONDS = 300;
const LOCK_SECONDS = 180;

const ROBLOX_LOOKUP_INTERVAL_MS = 2000;
const ROBLOX_LOOKUP_SUCCESS_CACHE_SECONDS = 6 * 60 * 60;
const ROBLOX_LOOKUP_MISS_CACHE_SECONDS = 5 * 60;
const ROBLOX_LOOKUP_DEFAULT_COOLDOWN_SECONDS = 60;

// /link with several comma-separated usernames.
const LINK_MAX_ACCOUNTS_PER_COMMAND = 10;
const LINK_TIME_BUDGET_MS = 24000;
const LINK_SLOT_RETRY_ATTEMPTS = 4;

class RobloxLookupError extends Error {
  constructor(message, status = 503, retryAfterSeconds = null) {
    super(message);
    this.name = "RobloxLookupError";
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/discord/interactions" && request.method === "POST") {
      return handleDiscordInteraction(request, env, ctx);
    }

    if (url.pathname === "/discord/register" && request.method === "POST") {
      return registerDiscordCommands(request, env);
    }

    if (url.pathname === "/api/pet-image") return getPetImage(url);
    if (url.pathname === "/api/avatar") return getAvatarImage(url);
    if (url.pathname === "/api/values") return getValues();

    if (url.pathname === "/health") {
      const [members, hatches, deliveries] = await Promise.all([
        env.DB.prepare("SELECT COUNT(*) AS count FROM members").first(),
        env.DB.prepare("SELECT COUNT(*) AS count FROM hatches").first(),
        env.DB.prepare("SELECT COUNT(*) AS count FROM hatch_notification_deliveries WHERE status = 'pending'").first()
      ]);

      return json({
        ok: true,
        service: "snot-hatch-tracker",
        members: Number(members?.count || 0),
        hatches: Number(hatches?.count || 0),
        pendingDeliveries: Number(deliveries?.count || 0)
      });
    }

    if (url.pathname === "/api/data") {
      try {
        const [members, hatches] = await Promise.all([
          env.DB.prepare(`
            SELECT user_id, username, display_name
            FROM members ORDER BY username
          `).all(),
          env.DB.prepare(`
            SELECT id, user_id, username, display_name,
              pet, pretty, rarity, serial, source,
              chance, hatched_at, raw_json
            FROM hatches ORDER BY hatched_at DESC LIMIT 10000
          `).all()
        ]);

        return json({
          ok: true,
          members: members.results || [],
          hatches: (hatches.results || []).map(parseHatch)
        });
      } catch (error) {
        return json({ ok: false, error: error.message }, 500);
      }
    }

    if (url.pathname === "/api/player") {
      const username = (url.searchParams.get("username") || "").trim();

      if (!username || username.length > 40) {
        return json({ ok: false, error: "Enter a valid player username." }, 400);
      }

      try {
        const account = await resolveRobloxAccount(env, username);

        if (!account) {
          return json({
            ok: false,
            error: "Could not find that Roblox account."
          }, 404);
        }

        const linked = await env.DB.prepare(`
          SELECT user_id, username, linked_at
          FROM discord_links
          WHERE user_id = ?
          LIMIT 1
        `).bind(account.user_id).first();

        if (!linked) {
          return json({
            ok: true,
            linked: false,
            message: "account not linked to hatch tracker",
            username: account.username
          });
        }

        const result = await env.DB.prepare(`
          SELECT id, user_id, username, display_name,
            pet, pretty, rarity, serial, source,
            chance, hatched_at, raw_json
          FROM hatches
          WHERE user_id = ?
          ORDER BY hatched_at DESC
          LIMIT 10000
        `).bind(account.user_id).all();

        return json({
          ok: true,
          linked: true,
          player: {
            user_id: account.user_id,
            username: linked.username,
            display_name: account.display_name,
            linked_at: Number(linked.linked_at)
          },
          count: (result.results || []).length,
          hatches: (result.results || []).map(parseHatch)
        });
      } catch (error) {
        return json({
          ok: false,
          error: error.message
        }, Number(error.status) || 500);
      }
    }

    if (url.pathname === "/sync" && request.method === "POST") {
      if (!env.ADMIN_TOKEN || request.headers.get("Authorization") !== `Bearer ${env.ADMIN_TOKEN}`) {
        return json({ ok: false, error: "Unauthorized" }, 401);
      }

      ctx.waitUntil(
        runQueueCycle(env, "manual").catch(error =>
          console.error("Manual queue cycle failed:", error.message)
        )
      );

      return json({
        ok: true,
        status: "started",
        message: "A queue cycle has been started in the background."
      });
    }

    if (env.ASSETS) return env.ASSETS.fetch(request);

    return json({
      ok: true,
      service: "snot-hatch-tracker",
      message: "Scheduled collection is active."
    });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runQueueCycle(env, "scheduled"));
  }
};

async function verifyDiscordRequest(request, body, publicKey) {
  const signature = request.headers.get("X-Signature-Ed25519");
  const timestamp = request.headers.get("X-Signature-Timestamp");

  if (!signature || !timestamp || !publicKey) return false;

  try {
    const key = await crypto.subtle.importKey(
      "raw",
      hexToBytes(publicKey),
      { name: "Ed25519" },
      false,
      ["verify"]
    );

    return await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      hexToBytes(signature),
      new TextEncoder().encode(timestamp + body)
    );
  } catch {
    return false;
  }
}

function hexToBytes(hex) {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) {
    throw new Error("Invalid hexadecimal value.");
  }

  const bytes = new Uint8Array(hex.length / 2);

  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }

  return bytes;
}

async function handleDiscordInteraction(request, env, ctx) {
  const body = await request.text();

  const valid = await verifyDiscordRequest(
    request,
    body,
    env.DISCORD_PUBLIC_KEY
  );

  if (!valid) return new Response("Invalid request signature.", { status: 401 });

  let interaction;

  try {
    interaction = JSON.parse(body);
  } catch {
    return new Response("Invalid JSON.", { status: 400 });
  }

  if (interaction.type === 1) return json({ type: 1 });

  // Discord autocomplete interactions.
  if (interaction.type === 4) {
    if (isSmartNameInteraction(interaction)) return handleSmartNameAutocomplete(interaction, env);
    const command = interaction.data?.name;

    if (command === "rarest-pull" || command === "hatch-stats") {
      return handleRarestPullAutocomplete(interaction, env);
    }

    return json({
      type: 8,
      data: { choices: [] }
    });
  }

  if (interaction.type === 3 && String(interaction.data?.custom_id || "").startsWith("testhatch:")) {
    return handleTestHatchDetails(interaction, env);
  }
  if (interaction.type === 3 && String(interaction.data?.custom_id || "").startsWith("recenthatch:")) {
    return handleRecentHatchDetails(interaction, env, ctx);
  }
  if (interaction.type === 3 && String(interaction.data?.custom_id || "").startsWith("hatchpage:")) {
    return handleHatchPage(interaction, env, ctx);
  }
  if (interaction.type !== 2) {
    return discordReply("Unsupported interaction.", true);
  }

  const command = interaction.data?.name;

  if (command === "setup") return handleSetupCommand(interaction, env);
  if (command === "link") return handleLinkCommand(interaction, env, ctx);
  if (command === "unlink") return handleUnlinkCommand(interaction, env);
  if (command === "my-accounts") return handleMyAccountsCommand(interaction, env);
  if (command === "allow-alts") return handleAltPermissionCommand(interaction, env, true);
  if (command === "disallow-alts") return handleAltPermissionCommand(interaction, env, false);
  if (command === "test-hatch") return handleTestHatchCommand(interaction, env, ctx);
  if (command === "hatches") return handleHatchesCommand(interaction, env);
  if (command === "toggle-ping") return handleTogglePingCommand(interaction, env);
  if (command === "rarest-pull") return handleRarestPullCommand(interaction, env);
  if (command === "rare-leaderboard" || command === "hatch-leaderboard") return handleRareLeaderboardCommand(interaction, env);
  if (command === "hatch-stats") return handleHatchStatsCommand(interaction, env);

  return discordReply("Unknown command.");
}

function getGuildId(interaction) {
  return String(interaction.guild_id || "");
}

function getDiscordUserId(interaction) {
  return String(
    interaction.member?.user?.id ||
    interaction.user?.id ||
    ""
  );
}

function isDiscordAdministrator(interaction) {
  try {
    const permissions = BigInt(interaction.member?.permissions || "0");
    return (permissions & 8n) === 8n;
  } catch {
    return false;
  }
}

async function getGuildSettings(env, guildId) {
  if (!guildId) return null;

  return env.DB.prepare(`
    SELECT guild_id, channel_id, configured_by, configured_at
    FROM hatch_guild_settings
    WHERE guild_id = ?
    LIMIT 1
  `).bind(guildId).first();
}

function getPingPreferenceKey(guildId, discordId) {
  return `toggle_ping:${guildId}:${discordId}`;
}

async function getPingPreference(env, guildId, discordId) {
  if (!guildId || !discordId) return true;

  return Boolean(
    await getState(
      env,
      getPingPreferenceKey(guildId, discordId),
      true
    )
  );
}

async function handleTogglePingCommand(interaction, env) {
  const guildId = getGuildId(interaction);
  const discordId = getDiscordUserId(interaction);

  if (!guildId || !discordId) {
    return discordReply(
      "This command must be used inside a Discord server.",
      true
    );
  }

  try {
    const currentPreference = await getPingPreference(
      env,
      guildId,
      discordId
    );

    const nextPreference = !currentPreference;

    await setState(
      env,
      getPingPreferenceKey(guildId, discordId),
      nextPreference
    );

    if (nextPreference) {
      return discordReply(
        "Hatch notifications will now **ping you** in this server.",
        true
      );
    }

    return discordReply(
      "Hatch notifications will still be sent in this server, but **you will no longer be pinged**. Your subscriptions remain active.",
      true
    );
  } catch (error) {
    console.error("Toggle ping command failed:", error.message);

    return discordReply(
      `Couldn't update your ping preference: ${error.message}`,
      true
    );
  }
}

async function handleSetupCommand(interaction, env) {
  if (!isDiscordAdministrator(interaction)) {
    return discordReply("Only server administrators can configure the tracker.", true);
  }

  const guildId = getGuildId(interaction);
  const actorId = getDiscordUserId(interaction);
  const channelId = String(
    interaction.data?.options?.find(option => option.name === "channel")?.value || ""
  );

  if (!guildId || !actorId) {
    return discordReply("This command must be used inside a Discord server.", true);
  }

  if (!channelId) {
    return discordReply("Select a notification channel.", true);
  }

  if (!env.DISCORD_BOT_TOKEN) {
    return discordReply("The bot token is not configured.", true);
  }

  try {
    const response = await fetch(
      `https://discord.com/api/v10/channels/${channelId}`,
      {
        headers: {
          Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`
        }
      }
    );

    if (!response.ok) {
      return discordReply(
        "I couldn't access that channel. Make sure the bot can view it.",
        true
      );
    }

    const channel = await response.json();

    if (String(channel.guild_id || "") !== guildId) {
      return discordReply("Choose a channel belonging to this server.", true);
    }

    if (![0, 5].includes(Number(channel.type))) {
      return discordReply("Choose a standard text channel or announcement channel.", true);
    }

    const now = Math.floor(Date.now() / 1000);

    await env.DB.prepare(`
      INSERT INTO hatch_guild_settings (
        guild_id, channel_id, configured_by, configured_at
      )
      VALUES (?, ?, ?, ?)
      ON CONFLICT(guild_id) DO UPDATE SET
        channel_id = excluded.channel_id,
        configured_by = excluded.configured_by,
        configured_at = excluded.configured_at
    `).bind(guildId, channelId, actorId, now).run();

    return discordReply(
      `Tracker configured successfully. Hatch notifications will be sent to <#${channelId}>.\n\nMembers can now use **/link** to subscribe their Roblox accounts in this server.`,
      true
    );
  } catch (error) {
    console.error("Setup command failed:", error.message);
    return discordReply(`Couldn't configure the tracker: ${error.message}`, true);
  }
}

async function handleTestHatchCommand(interaction, env, ctx) {
  if (!isDiscordAdministrator(interaction)) {
    return discordReply("Only server administrators can use this command.", true);
  }

  const guildId = getGuildId(interaction);
  const discordId = getDiscordUserId(interaction);

  if (!guildId || !discordId) {
    return discordReply("This command must be used inside a Discord server.", true);
  }

  const settings = await getGuildSettings(env, guildId);

  if (!settings) {
    return discordReply("This server hasn't been configured yet. An administrator must run **/setup** first.", true);
  }

  ctx.waitUntil((async () => {
    try {
      const linked = await env.DB.prepare(`
        SELECT user_id, username
        FROM hatch_guild_subscriptions
        WHERE guild_id = ? AND discord_id = ?
        ORDER BY linked_at ASC
        LIMIT 1
      `).bind(guildId, discordId).first();

      const now = Math.floor(Date.now() / 1000);

      const testHatch = {
        id: `test-${crypto.randomUUID()}`,
        user_id: linked ? String(linked.user_id) : "test-player",
        username: linked?.username || "TestPlayer",
        display_name: linked?.username || "Test Player",
        pet: "Gravy Gobbler",
        pretty: "Gravy Gobbler",
        rarity: "Exclusive",
        serial: 85,
        source: "Harvest Egg",
        chance: 5e-7,
        hatched_at: now,
        raw: {
          luck: 890.29999429453,
          sluck: 1.5,
          opened: 25837487,
          opened_label: "Total Eggs Opened",
          icon: 129570554740446,
          dust: null,
          aura: false,
          pretty: "Gravy Gobbler"
        }
      };

      const valueItems = await fetchValueItems();

      await sendHatchNotification(
        env,
        testHatch,
        linked ? discordId : null,
        valueItems,
        String(settings.channel_id),
        guildId
      );

      const pingEnabled = linked
        ? await getPingPreference(env, guildId, discordId)
        : false;

      let confirmation;

      if (!linked) {
        confirmation = "Test hatch sent successfully! No ping was included because you haven't linked an account in this server.";
      } else if (pingEnabled) {
        confirmation = "Test hatch sent successfully! Your Discord account was pinged.";
      } else {
        confirmation = "Test hatch sent successfully! Your ping preference is OFF in this server.";
      }

      await editOriginalInteractionResponse(
        interaction,
        env,
        confirmation
      );
    } catch (error) {
      console.error("Test hatch failed:", error.message);

      await editOriginalInteractionResponse(
        interaction,
        env,
        `Test hatch failed: ${error.message}`
      );
    }
  })());

  return json({
    type: 5,
    data: { flags: 64 }
  });
}

async function editOriginalInteractionResponse(interaction, env, content) {
  if (!interaction.token || !env.DISCORD_APPLICATION_ID) return;

  const response = await fetch(
    `https://discord.com/api/v10/webhooks/${env.DISCORD_APPLICATION_ID}/${interaction.token}/messages/@original`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(hatchReplyPayload(content, true))
    }
  );

  if (!response.ok) {
    console.error(
      "Could not update interaction response:",
      response.status,
      (await response.text()).slice(0, 300)
    );
  }
}

/*
 * Roblox username lookup protection.
 *
 * Cache keys are stored in hatch_tracker_state:
 *   roblox_username_cache:<normalized username>
 *
 * Shared rate-limit state:
 *   roblox_lookup_next_at
 *   roblox_lookup_cooldown
 */

function formatRetryMessage(seconds) {
  const rounded = Math.max(1, Math.ceil(Number(seconds) || 1));
  return `Roblox is temporarily rate-limiting account lookups. Please try again in ${rounded} second${rounded === 1 ? "" : "s"}.`;
}

async function getRobloxLookupCache(env, normalizedUsername) {
  const cached = await getState(
    env,
    `roblox_username_cache:${normalizedUsername}`,
    null
  );

  if (!cached || !Number.isFinite(Number(cached.expiresAt))) {
    return { found: false, account: null };
  }

  if (Number(cached.expiresAt) <= Math.floor(Date.now() / 1000)) {
    return { found: false, account: null };
  }

  return {
    found: true,
    account: cached.account || null
  };
}

async function setRobloxLookupCache(env, normalizedUsername, account) {
  const now = Math.floor(Date.now() / 1000);
  const ttl = account
    ? ROBLOX_LOOKUP_SUCCESS_CACHE_SECONDS
    : ROBLOX_LOOKUP_MISS_CACHE_SECONDS;

  await setState(
    env,
    `roblox_username_cache:${normalizedUsername}`,
    {
      expiresAt: now + ttl,
      account
    }
  );
}

async function getRobloxCooldownRemaining(env) {
  const cooldownUntil = Number(
    await getState(env, "roblox_lookup_cooldown", 0)
  );

  const now = Date.now();

  if (!Number.isFinite(cooldownUntil) || cooldownUntil <= now) {
    return 0;
  }

  return Math.max(1, Math.ceil((cooldownUntil - now) / 1000));
}

async function acquireRobloxLookupSlot(env) {
  const now = Date.now();
  const nextAt = now + ROBLOX_LOOKUP_INTERVAL_MS;

  const result = await env.DB.prepare(`
    INSERT INTO hatch_tracker_state (key, value, updated_at)
    VALUES ('roblox_lookup_next_at', ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at
    WHERE CAST(hatch_tracker_state.value AS INTEGER) <= ?
    RETURNING value
  `).bind(
    String(nextAt),
    Math.floor(now / 1000),
    now
  ).first();

  if (result) return;

  const existing = await env.DB.prepare(`
    SELECT value
    FROM hatch_tracker_state
    WHERE key = 'roblox_lookup_next_at'
    LIMIT 1
  `).first();

  const retryMs = Math.max(
    1,
    Number(existing?.value || now + ROBLOX_LOOKUP_INTERVAL_MS) - now
  );

  const retrySeconds = Math.max(1, Math.ceil(retryMs / 1000));

  throw new RobloxLookupError(
    formatRetryMessage(retrySeconds),
    429,
    retrySeconds
  );
}

async function setRobloxLookupCooldown(env, retryAfterSeconds) {
  const now = Date.now();
  const cooldownUntil = now + (
    Math.max(
      ROBLOX_LOOKUP_DEFAULT_COOLDOWN_SECONDS,
      Number(retryAfterSeconds) || ROBLOX_LOOKUP_DEFAULT_COOLDOWN_SECONDS
    ) * 1000
  );

  await env.DB.prepare(`
    INSERT INTO hatch_tracker_state (key, value, updated_at)
    VALUES ('roblox_lookup_cooldown', ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value = CAST(
        MAX(
          CAST(hatch_tracker_state.value AS INTEGER),
          CAST(excluded.value AS INTEGER)
        ) AS TEXT
      ),
      updated_at = excluded.updated_at
  `).bind(
    String(cooldownUntil),
    Math.floor(now / 1000)
  ).run();
}

async function resolveRobloxAccount(env, username) {
  const cleanUsername = String(username || "").trim();

  if (!cleanUsername || cleanUsername.length > 40) {
    throw new Error("Please enter a valid Roblox username.");
  }

  const normalizedUsername = cleanUsername.toLowerCase();

  const cached = await getRobloxLookupCache(
    env,
    normalizedUsername
  );

  if (cached.found) {
    return cached.account;
  }

  const cooldownRemaining = await getRobloxCooldownRemaining(env);

  if (cooldownRemaining > 0) {
    throw new RobloxLookupError(
      formatRetryMessage(cooldownRemaining),
      429,
      cooldownRemaining
    );
  }

  await acquireRobloxLookupSlot(env);

  const response = await fetch(
    "https://users.roblox.com/v1/usernames/users",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        usernames: [cleanUsername],
        excludeBannedUsers: false
      })
    }
  );

  if (response.status === 429) {
    const retryAfter = getRetryAfterSeconds(response);

    await setRobloxLookupCooldown(env, retryAfter);

    const effectiveRetry = Math.max(
      ROBLOX_LOOKUP_DEFAULT_COOLDOWN_SECONDS,
      retryAfter
    );

    throw new RobloxLookupError(
      formatRetryMessage(effectiveRetry),
      429,
      effectiveRetry
    );
  }

  if (!response.ok) {
    throw new RobloxLookupError(
      `Roblox account lookup failed (HTTP ${response.status}). Please try again later.`,
      response.status >= 400 && response.status < 500 ? response.status : 502
    );
  }

  let result;

  try {
    result = await response.json();
  } catch {
    throw new RobloxLookupError(
      "Roblox returned an invalid account lookup response. Please try again later.",
      502
    );
  }

  const account = result.data?.[0];

  if (
    !account ||
    String(account.requestedUsername || "").toLowerCase() !== normalizedUsername
  ) {
    await setRobloxLookupCache(env, normalizedUsername, null);
    return null;
  }

  const resolvedAccount = {
    user_id: String(account.id),
    username: String(account.name || cleanUsername),
    display_name: String(account.displayName || account.name || cleanUsername)
  };

  await setRobloxLookupCache(
    env,
    normalizedUsername,
    resolvedAccount
  );

  return resolvedAccount;
}

/*
 * /link — one or more comma-separated Roblox usernames.
 *
 * The interaction is deferred (type 5) and the work runs in
 * ctx.waitUntil, so a long list can't exceed Discord's 3 second window.
 * Every username gets its own result line; one failure never stops the rest.
 */

function parseLinkUsernames(input) {
  const seen = new Set();
  const names = [];
  let duplicates = 0;

  for (const part of String(input || "").split(",")) {
    const name = part.trim();

    if (!name) continue;

    const key = name.toLowerCase();

    if (seen.has(key)) {
      duplicates++;
      continue;
    }

    seen.add(key);
    names.push(name);
  }

  return { names, duplicates };
}

// resolveRobloxAccount() throws a short 429 when another lookup used the
// shared 2-second slot a moment ago. That is not a real Roblox rate limit
// (those carry a cooldown of 60+ seconds), so wait and retry a few times.
async function resolveRobloxAccountForLink(env, username, deadline) {
  const slotWaitCeiling = Math.ceil(ROBLOX_LOOKUP_INTERVAL_MS / 1000) + 1;

  for (let attempt = 0; ; attempt++) {
    try {
      return await resolveRobloxAccount(env, username);
    } catch (error) {
      const waitSeconds = Number(error.retryAfterSeconds);

      const isSlotContention =
        error instanceof RobloxLookupError &&
        error.status === 429 &&
        Number.isFinite(waitSeconds) &&
        waitSeconds > 0 &&
        waitSeconds <= slotWaitCeiling &&
        attempt < LINK_SLOT_RETRY_ATTEMPTS &&
        Date.now() + waitSeconds * 1000 < deadline;

      if (!isSlotContention) throw error;

      await sleep(waitSeconds * 1000 + 250);
    }
  }
}

async function linkOneAccount(env, state, name) {
  if (!/^[A-Za-z0-9_]{1,40}$/.test(name)) {
    return {
      status: "failed",
      label: `\`${name.replace(/`/g, "'").slice(0, 40)}\``,
      message: "Not a valid Roblox username (letters, numbers and underscores only)."
    };
  }

  const lowerName = name.toLowerCase();

  if (state.knownNames.has(lowerName)) {
    return {
      status: "skipped",
      message: "Already subscribed in this server."
    };
  }

  if (!state.canLinkMultiple && state.count > 0) {
    return {
      status: "failed",
      message: "Only one Roblox account is allowed in this server. Ask a server administrator to enable alt linking for you."
    };
  }

  if (Date.now() > state.deadline) {
    return {
      status: "failed",
      message: "Not processed before the time limit. Run **/link** again with this username."
    };
  }

  const account = await resolveRobloxAccountForLink(
    env,
    name,
    state.deadline
  );

  if (!account) {
    return {
      status: "failed",
      message: "No exact Roblox username match found. Check the spelling."
    };
  }

  if (state.knownUserIds.has(account.user_id)) {
    state.knownNames.add(lowerName);

    return {
      status: "skipped",
      message: `Already subscribed in this server (as **${account.username}**).`
    };
  }

  const claimed = await env.DB.prepare(`
    SELECT discord_id
    FROM discord_links
    WHERE user_id = ?
    LIMIT 1
  `).bind(account.user_id).first();

  if (claimed && String(claimed.discord_id) !== state.discordId) {
    return {
      status: "failed",
      message: `The Roblox account **${account.username}** is already owned by another Discord account.`
    };
  }

  // Re-check the one-account limit right before writing, so two commands
  // sent at the same moment can't both slip past it.
  if (!state.canLinkMultiple) {
    const current = await env.DB.prepare(`
      SELECT COUNT(*) AS count
      FROM hatch_guild_subscriptions
      WHERE guild_id = ? AND discord_id = ?
    `).bind(state.guildId, state.discordId).first();

    if (Number(current?.count || 0) > 0) {
      return {
        status: "failed",
        message: "Only one Roblox account is allowed in this server. Ask a server administrator to enable alt linking for you."
      };
    }
  }

  const now = Math.floor(Date.now() / 1000);

  if (!claimed) {
    await env.DB.prepare(`
      INSERT INTO discord_links (
        discord_id, user_id, username, linked_at
      )
      VALUES (?, ?, ?, ?)
    `).bind(state.discordId, account.user_id, account.username, now).run();
  }

  await env.DB.prepare(`
    INSERT INTO hatch_guild_subscriptions (
      guild_id, discord_id, user_id, username, linked_at
    )
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id) DO NOTHING
  `).bind(
    state.guildId,
    state.discordId,
    account.user_id,
    account.username,
    now
  ).run();

  const subscription = await env.DB.prepare(`
    SELECT discord_id
    FROM hatch_guild_subscriptions
    WHERE guild_id = ? AND user_id = ?
    LIMIT 1
  `).bind(state.guildId, account.user_id).first();

  if (!subscription || String(subscription.discord_id) !== state.discordId) {
    return {
      status: "failed",
      message: "That Roblox account is already subscribed by another Discord user in this server."
    };
  }

  state.count++;
  state.knownUserIds.add(account.user_id);
  state.knownNames.add(lowerName);
  state.knownNames.add(String(account.username).toLowerCase());

  return {
    status: "linked",
    label: `**${account.username}**`,
    message: "Subscribed."
  };
}

async function processLinkRequest(env, guildId, discordId, requestedNames, duplicates) {
  const settings = await getGuildSettings(env, guildId);

  if (!settings) {
    return "This server hasn't been configured yet. Ask an administrator to run **/setup** first.";
  }

  const [existingLinks, permission] = await Promise.all([
    env.DB.prepare(`
      SELECT user_id, username
      FROM hatch_guild_subscriptions
      WHERE guild_id = ? AND discord_id = ?
      ORDER BY linked_at ASC
    `).bind(guildId, discordId).all(),

    env.DB.prepare(`
      SELECT discord_id
      FROM discord_guild_alt_permissions
      WHERE guild_id = ? AND discord_id = ?
    `).bind(guildId, discordId).first()
  ]);

  const linked = existingLinks.results || [];

  const state = {
    guildId,
    discordId,
    canLinkMultiple: Boolean(permission),
    count: linked.length,
    knownUserIds: new Set(linked.map(account => String(account.user_id))),
    knownNames: new Set(
      linked.map(account => String(account.username).toLowerCase())
    ),
    deadline: Date.now() + LINK_TIME_BUDGET_MS
  };

  const toProcess = requestedNames.slice(0, LINK_MAX_ACCOUNTS_PER_COMMAND);
  const overflow = requestedNames.slice(LINK_MAX_ACCOUNTS_PER_COMMAND);

  const lines = [];
  let succeeded = 0;

  for (const name of toProcess) {
    let outcome;

    try {
      outcome = await linkOneAccount(env, state, name);
    } catch (error) {
      console.error("Link failed for one account:", error.message);

      outcome = {
        status: "failed",
        message: error instanceof RobloxLookupError
          ? error.message
          : `Something went wrong (${String(error.message || "unknown error").slice(0, 150)}).`
      };
    }

    const label = outcome.label || `**${name}**`;

    if (outcome.status === "linked") {
      succeeded++;
      lines.push(`✅ ${label} — ${outcome.message}`);
    } else if (outcome.status === "skipped") {
      lines.push(`⏭️ ${label} — ${outcome.message}`);
    } else {
      lines.push(`❌ ${label} — ${outcome.message}`);
    }
  }

  for (const name of overflow) {
    const label = /^[A-Za-z0-9_]{1,40}$/.test(name)
      ? `**${name}**`
      : `\`${name.replace(/`/g, "'").slice(0, 40)}\``;

    lines.push(
      `❌ ${label} — Not processed: at most ${LINK_MAX_ACCOUNTS_PER_COMMAND} usernames per command.`
    );
  }

  const totalRequested = requestedNames.length;

  const countRow = await env.DB.prepare(`
    SELECT COUNT(*) AS count
    FROM hatch_guild_subscriptions
    WHERE guild_id = ? AND discord_id = ?
  `).bind(guildId, discordId).first();

  let content =
    `**Link results** — ${succeeded} of ${totalRequested} newly subscribed in this server\n\n` +
    lines.join("\n");

  if (duplicates > 0) {
    content += `\n\n${duplicates} duplicate entr${duplicates === 1 ? "y was" : "ies were"} ignored.`;
  }

  content += `\n\nYour accounts subscribed here: ${Number(countRow?.count || 0)}.`;

  if (succeeded > 0) {
    content += "\nYou'll receive notifications in this server for new hatches after linking.";
  }

  if (content.length > 1900) {
    content = `${content.slice(0, 1897)}...`;
  }

  return content;
}

async function handleLinkCommand(interaction, env, ctx) {
  const options = interaction.data?.options || [];

  // "accounts" is the current option name. "username" is still read so
  // /link keeps working until Discord has refreshed the command definition.
  const rawInput = String(
    (
      options.find(option => option.name === "accounts") ||
      options.find(option => option.name === "username")
    )?.value || ""
  );

  const guildId = getGuildId(interaction);
  const discordId = getDiscordUserId(interaction);

  if (!guildId || !discordId) {
    return discordReply("You must use this command inside a Discord server.", true);
  }

  if (rawInput.length > 1000) {
    return discordReply(
      `That list is too long. Enter up to ${LINK_MAX_ACCOUNTS_PER_COMMAND} usernames separated by commas.`,
      true
    );
  }

  const { names, duplicates } = parseLinkUsernames(rawInput);

  if (!names.length) {
    return discordReply(
      "Please enter at least one Roblox username. Separate multiple usernames with commas.",
      true
    );
  }

  ctx.waitUntil((async () => {
    let content;

    try {
      content = await processLinkRequest(
        env,
        guildId,
        discordId,
        names,
        duplicates
      );
    } catch (error) {
      console.error("Link command failed:", error.message);
      content = `Something went wrong while linking your accounts: ${error.message}`;
    }

    await editOriginalInteractionResponse(interaction, env, content);
  })());

  return json({
    type: 5,
    data: { flags: 64 }
  });
}

async function handleUnlinkCommand(interaction, env) {
  let username = String(
    interaction.data?.options?.find(option => option.name === "username")?.value || ""
  ).trim();

  const guildId = getGuildId(interaction);
  const discordId = getDiscordUserId(interaction);

  if (!guildId || !discordId) {
    return discordReply("You must use this command inside a Discord server.", true);
  }

  if (!username) {
    return discordReply("Enter the Roblox username you want to unlink.", true);
  }

  try {
    // Smart suggestions are scoped to this caller; the DELETE below still checks ownership.
    username = (await resolveSmartAccountName(interaction, env, username)).username;
    const account = await env.DB.prepare(`
      SELECT user_id, username
      FROM hatch_guild_subscriptions
      WHERE guild_id = ?
        AND discord_id = ?
        AND username = ? COLLATE NOCASE
      LIMIT 1
    `).bind(guildId, discordId, username).first();

    if (!account) {
      return discordReply(
        `I couldn't find **${username}** subscribed in this server.`,
        true
      );
    }

    await env.DB.prepare(`
      DELETE FROM hatch_guild_subscriptions
      WHERE guild_id = ? AND discord_id = ? AND user_id = ?
    `).bind(guildId, discordId, account.user_id).run();

    const remaining = await env.DB.prepare(`
      SELECT COUNT(*) AS count
      FROM hatch_guild_subscriptions
      WHERE user_id = ?
    `).bind(account.user_id).first();

    if (Number(remaining?.count || 0) === 0) {
      await env.DB.prepare(`
        DELETE FROM discord_links
        WHERE discord_id = ? AND user_id = ?
      `).bind(discordId, account.user_id).run();
    }

    const currentAccounts = await env.DB.prepare(`
      SELECT username
      FROM hatch_guild_subscriptions
      WHERE guild_id = ? AND discord_id = ?
      ORDER BY linked_at ASC
    `).bind(guildId, discordId).all();

    const names = (currentAccounts.results || []).map(row => row.username);

    return discordReply(
      names.length
        ? `Unsubscribed **${account.username}** from this server. Still subscribed here: ${names.join(", ")}.`
        : `Unsubscribed **${account.username}** from this server. You have no accounts subscribed here.\nYour subscriptions in other servers are unaffected.`,
      true
    );
  } catch (error) {
    console.error("Unlink command failed:", error.message);
    return discordReply(`Something went wrong while unlinking your account: ${error.message}`, true);
  }
}

async function handleMyAccountsCommand(interaction, env) {
  const guildId = getGuildId(interaction);
  const discordId = getDiscordUserId(interaction);

  if (!guildId || !discordId) {
    return discordReply("You must use this command inside a Discord server.", true);
  }

  try {
    const [links, permission] = await Promise.all([
      env.DB.prepare(`
        SELECT username
        FROM hatch_guild_subscriptions
        WHERE guild_id = ? AND discord_id = ?
        ORDER BY linked_at ASC
      `).bind(guildId, discordId).all(),

      env.DB.prepare(`
        SELECT discord_id
        FROM discord_guild_alt_permissions
        WHERE guild_id = ? AND discord_id = ?
      `).bind(guildId, discordId).first()
    ]);

    const accounts = links.results || [];

    const list = accounts.length
      ? accounts.map((account, index) =>
          `${index + 1}. **${hatchLabel(account.username)}**`
        ).join("\n")
      : "No Roblox accounts subscribed in this server.";

    return json({type: 4, data: uiCard({
      title: "My accounts",
      body: `**${accounts.length} subscribed account${accounts.length === 1 ? "" : "s"}** · Alt linking: **${permission ? "Enabled" : "Not enabled"}**\n\n${list}`,
      footer: "Use /link accounts or /unlink username. Changes apply only to this server."
    }, {ephemeral: true})});
  } catch (error) {
    console.error("My accounts command failed:", error.message);
    return discordReply(`Couldn't load your accounts: ${error.message}`, true);
  }
}

async function handleAltPermissionCommand(interaction, env, enable) {
  if (!isDiscordAdministrator(interaction)) {
    return discordReply("Only server administrators can use this command.", true);
  }

  const guildId = getGuildId(interaction);
  const targetId = String(
    interaction.data?.options?.find(option => option.name === "user")?.value || ""
  );

  const actorId = getDiscordUserId(interaction);

  if (!guildId || !actorId) {
    return discordReply("This command must be used inside a Discord server.", true);
  }

  if (!targetId) {
    return discordReply("Select a Discord user.", true);
  }

  try {
    const settings = await getGuildSettings(env, guildId);

    if (!settings) {
      return discordReply("An administrator must run **/setup** before using tracker commands.", true);
    }

    if (enable) {
      await env.DB.prepare(`
        INSERT INTO discord_guild_alt_permissions (
          guild_id, discord_id, granted_by, granted_at
        )
        VALUES (?, ?, ?, ?)
        ON CONFLICT(guild_id, discord_id) DO UPDATE SET
          granted_by = excluded.granted_by,
          granted_at = excluded.granted_at
      `).bind(
        guildId,
        targetId,
        actorId,
        Math.floor(Date.now() / 1000)
      ).run();

      return discordReply(
        `Alt linking enabled for <@${targetId}> in this server. They can now subscribe multiple Roblox accounts here.`
      );
    }

    await env.DB.prepare(`
      DELETE FROM discord_guild_alt_permissions
      WHERE guild_id = ? AND discord_id = ?
    `).bind(guildId, targetId).run();

    return discordReply(
      `Alt linking disabled for <@${targetId}> in this server. Their existing subscriptions remain active.`
    );
  } catch (error) {
    console.error("Alt permission command failed:", error.message);
    return discordReply(`Couldn't update alt permissions: ${error.message}`, true);
  }
}

async function resolveRecordedHatchAccount(env, username) {
  const result = await env.DB.prepare(`
    SELECT DISTINCT user_id, username COLLATE NOCASE AS username
    FROM discord_links
    WHERE username = ? COLLATE NOCASE
    LIMIT 2
  `).bind(username).all();
  const rows = result.results || [];
  if (rows.length === 1 && /^[1-9]\d{0,19}$/.test(String(rows[0].user_id))) {
    return {user_id: String(rows[0].user_id), username: String(rows[0].username)};
  }
  return resolveRobloxAccount(env, username);
}

async function handleHatchesCommand(interaction, env) {
  const options = interaction.data?.options || [];

  const username = String(
    options.find(option => option.name === "name")?.value || ""
  ).trim();

  const discordId = String(
    options.find(option => option.name === "user")?.value || ""
  ).trim();

  const guildId = getGuildId(interaction);

  if ((!username && !discordId) || (username && discordId)) {
    return discordReply("Choose either a Roblox username or a Discord user.");
  }

  try {
    let hatches;
    let title;

    if (discordId) {
      if (!guildId) {
        return discordReply("This command must be used inside a Discord server.");
      }

      const result = await env.DB.prepare(`
        SELECT h.id, h.pet, h.pretty, h.source, h.rarity, h.serial,
          h.chance, h.hatched_at, h.raw_json, h.username,
          s.username AS linked_username
        FROM hatches h
        INNER JOIN hatch_guild_subscriptions s
          ON s.user_id = h.user_id
        WHERE s.guild_id = ? AND s.discord_id = ?
        ORDER BY h.hatched_at DESC
        LIMIT 3
      `).bind(guildId, discordId).all();

      hatches = result.results || [];

      if (!hatches.length) {
        const linked = await env.DB.prepare(`
          SELECT username
          FROM hatch_guild_subscriptions
          WHERE guild_id = ? AND discord_id = ?
          ORDER BY linked_at ASC
        `).bind(guildId, discordId).all();

        if (!linked.results?.length) {
          return discordReply("That Discord user has no subscribed Roblox accounts in this server.");
        }

        return discordReply("No recorded hatches found for that user's subscribed accounts in this server.");
      }

      title = "Latest Hatches — Subscribed accounts";
    } else {
      const resolved = await resolveSmartAccountName(interaction, env, username);
      // Exact linked IDs avoid unnecessary Roblox API calls. Unlinked names still use the existing resolver.
      const account = resolved.userId
        ? {user_id: resolved.userId, username: resolved.username}
        : await resolveRecordedHatchAccount(env, resolved.username);

      if (!account) {
        return discordReply(`Couldn't find the Roblox account **${username}**.`);
      }

      const result = await env.DB.prepare(`
        SELECT id, pet, pretty, source, rarity, serial,
          chance, hatched_at, raw_json, username
        FROM hatches
        WHERE user_id = ?
        ORDER BY hatches.hatched_at DESC
        LIMIT 3
      `).bind(account.user_id).all();

      hatches = result.results || [];
      title = `Latest Hatches — ${account.username}`;

      if (!hatches.length) {
        return discordReply(`No recorded hatches found for **${account.username}**.`);
      }
    }

    const header = uiContainer(UI_COLORS.hatching, uiTextBlocks(`## ${hatchLabel(title)}\n-# ${hatches.length} most recent recorded hatch${hatches.length === 1 ? "" : "es"}`));
    const cards = hatches.map((hatch, index) => recentHatchCard(hatch, index));
    return json({type: 4, data: uiMessage([header, ...cards])});
  } catch (error) {
    console.error("Hatches command failed:", error.message);
    return discordReply(`Couldn't retrieve hatches: ${error.message}`);
  }
}

/*
 * Rarest pull autocomplete.
 *
 * The user selects a Discord member first.
 * The account autocomplete then lists that member's globally linked
 * Roblox accounts from discord_links.
 */
const ALL_HATCH_ACCOUNTS = "~all";
function isAllHatchAccounts(value) {
  const name = String(value || "").trim().toLowerCase();
  return name === ALL_HATCH_ACCOUNTS || name === "all accounts";
}

// All account choices must come from the selected Discord user's link records.
// A set of user IDs prevents duplicate link rows from double-counting a hatch.
async function selectHatchAccounts(env, targetDiscordId, selectedUsername) {
  const combined = isAllHatchAccounts(selectedUsername);
  const result = await env.DB.prepare(`
    SELECT user_id, username FROM discord_links
    WHERE discord_id = ? ORDER BY username COLLATE NOCASE ASC, user_id ASC
  `).bind(targetDiscordId).all();
  const eligible = (result.results || []).filter(account =>
    /^[1-9]\d{0,19}$/.test(String(account.user_id ?? "")) &&
    (combined || String(account.username || "").toLowerCase() === selectedUsername.toLowerCase())
  );
  const byId = new Map();
  for (const account of eligible) {
    const id = String(account.user_id);
    if (!byId.has(id)) byId.set(id, String(account.username || id));
  }
  if (!byId.size) return null;
  // Preserve the single-account behavior; the special choice selects all IDs.
  if (!combined && byId.size !== 1) throw new Error("This username matches multiple linked accounts. Relink the intended account or choose All accounts.");
  const title = combined ? `All accounts (${byId.size})` : [...byId.values()][0];
  return {combined, byId, ids: JSON.stringify([...byId.keys()]), title,
    choice: combined ? ALL_HATCH_ACCOUNTS : title};
}
async function resolveHatchSelectionOptions(interaction, env) {
  const options = interaction.data?.options || [];
  const value = key => String(options.find(o => o.name === key)?.value || "").trim();
  const user = value("user"), account = value("account"), name = value("name");
  if (!name) {
    if (!user || !account) throw new Error("Enter a Roblox or Discord username in name, or select a Discord user and linked account.");
    return {targetDiscordId: user, selectedUsername: account};
  }
  if (account) throw new Error("Use name or account, not both.");
  const resolved = await resolveSmartAccountName(interaction, env, name);
  const targetDiscordId = resolved.discordId || user;
  if (!/^[1-9]\d{0,19}$/.test(String(targetDiscordId || ""))) {
    throw new Error("No linked Roblox account matches that name. Choose a linked account from the suggestions.");
  }
  if (user && targetDiscordId !== user) throw new Error("That account is not linked to the selected Discord user.");
  return {targetDiscordId, selectedUsername: resolved.username};
}
function hatchAccountName(selection, hatch) {
  return selection.byId.get(String(hatch.user_id)) || hatch.username || "Unknown account";
}
async function handleRarestPullAutocomplete(interaction, env) {
  try {
    const options = interaction.data?.options || [];

    const focusedOption = options.find(option => option.focused);

    if (!focusedOption || focusedOption.name !== "account") {
      return json({
        type: 8,
        data: { choices: [] }
      });
    }

    const targetDiscordId = String(
      options.find(option => option.name === "user")?.value || ""
    );

    if (!targetDiscordId) {
      return json({
        type: 8,
        data: { choices: [] }
      });
    }

    const search = String(focusedOption.value || "")
      .trim()
      .toLowerCase();

    const result = await env.DB.prepare(`
      SELECT username
      FROM discord_links
      WHERE discord_id = ?
      ORDER BY username COLLATE NOCASE ASC
    `).bind(targetDiscordId).all();

    const accounts = [...new Map((result.results || [])
      .filter(account => /^[A-Za-z0-9_]{1,40}$/.test(String(account.username || "")))
      .map(account => [String(account.username).toLowerCase(), String(account.username)])).values()];
    const showAll = accounts.length > 0 && ("all accounts".includes(search) || search === ALL_HATCH_ACCOUNTS);
    const choices = [
      ...(showAll ? [{name: "All accounts", value: ALL_HATCH_ACCOUNTS}] : []),
      ...accounts.filter(username => username.toLowerCase().includes(search))
        .slice(0, showAll ? 24 : 25).map(username => ({name: username, value: username}))
    ];

    return json({
      type: 8,
      data: { choices }
    });
  } catch (error) {
    console.error("Rarest pull autocomplete failed:", error.message);

    return json({
      type: 8,
      data: { choices: [] }
    });
  }
}

const ROBUX_EXCLUSIVE_SOURCES = new Set([
  "Pixel Egg",
  "Untradeable Pixel Egg",
  "Cursed Egg",
  "Untradeable Cursed Egg",
  "Party Egg 2",
  "Gummy Egg",
  "Party Egg",
  "Galaxy Egg"
]);

// chance is stored as percentage-points (formatChance divides it by 100).
// This is the ranking-only threshold for 1 in 140,000,000.
const PLAYTIME_EXCLUSIVE_RANKING_CHANCE = 100 / 140000000;

function isQualifyingRobuxExclusive(hatch) {
  const chance = Number(hatch.chance);
  return (
    String(hatch.rarity || "").toLowerCase() === "exclusive" &&
    ROBUX_EXCLUSIVE_SOURCES.has(String(hatch.source || "").trim()) &&
    Number.isFinite(chance) &&
    chance > 0 &&
    chance < 0.4
  );
}

function isPlaytimeGiftsExclusive(hatch) {
  return (
    String(hatch.rarity || "").toLowerCase() === "exclusive" &&
    String(hatch.source || "").trim() === "Playtime Gifts"
  );
}

function getRankingChance(hatch) {
  const chance = Number(hatch.chance);
  if (!Number.isFinite(chance) || chance <= 0) return Infinity;

  // Playtime Gifts Exclusives rank as 1/140M for comparisons only.
  // The actual stored/displayed chance is never changed.
  if (isPlaytimeGiftsExclusive(hatch)) {
    return PLAYTIME_EXCLUSIVE_RANKING_CHANCE;
  }

  return chance;
}

function compareHatchesByRarity(a, b) {
  const aRobuxExclusive = isQualifyingRobuxExclusive(a);
  const bRobuxExclusive = isQualifyingRobuxExclusive(b);

  if (aRobuxExclusive !== bRobuxExclusive) {
    return aRobuxExclusive ? -1 : 1;
  }

  const aChance = getRankingChance(a);
  const bChance = getRankingChance(b);

  if (aChance !== bChance) return aChance - bChance;

  // At exactly 1/140M, Playtime Gifts Exclusives rank ahead of Secrets.
  const aPlaytime = isPlaytimeGiftsExclusive(a);
  const bPlaytime = isPlaytimeGiftsExclusive(b);
  if (aPlaytime !== bPlaytime) return aPlaytime ? -1 : 1;

  if (aPlaytime && bPlaytime) {
    const actualDifference = Number(a.chance) - Number(b.chance);
    if (actualDifference !== 0) return actualDifference;
  }

  return Number(b.hatched_at || 0) - Number(a.hatched_at || 0);
}

function sortHatchesByRarity(hatches) {
  return [...hatches].sort(compareHatchesByRarity);
}

async function handleRarestPullCommand(interaction, env, requestedPage = 0) {
  const amount = Number(interaction.data?.options?.find(option => option.name === "amount")?.value);
  if (!Number.isInteger(amount) || amount < 1 || amount > 20) {
    return discordReply("Choose an amount between 1 and 20.");
  }
  try {
    const {targetDiscordId, selectedUsername} = await resolveHatchSelectionOptions(interaction, env);
    const selection = await selectHatchAccounts(env, targetDiscordId, selectedUsername);
    if (!selection) {
      return discordReply(isAllHatchAccounts(selectedUsername)
        ? "That Discord user has no linked Roblox accounts."
        : "That Roblox account is not linked to the selected Discord user.");
    }

    // No LIMIT on purpose: every stored hatch is ranked, and `amount`
    // only controls how many results are displayed below.
    const result = await env.DB.prepare(`
      SELECT
        h.pet,
        h.pretty,
        h.source,
        h.rarity,
        h.serial,
        h.hatched_at,
        h.raw_json,
        h.username,
        h.chance,
        h.user_id
      FROM hatches h
      WHERE h.user_id IN (SELECT value FROM json_each(?))
        AND h.chance IS NOT NULL
        AND CAST(h.chance AS REAL) > 0
    `).bind(selection.ids).all();

    const hatches = sortHatchesByRarity(result.results || []).slice(0, amount);

    if (!hatches.length) {
      return discordReply(
        `No recorded hatches with a valid hatch probability were found for **${hatchLabel(selection.title)}**.`
      );
    }

    const page = hatchPage(hatches, requestedPage, 5);
    const fields = page.items.map((hatch, index) => {
      const pet = hatch.pretty || hatch.pet || "Unknown pet";
      const egg = hatch.source || "Unknown egg";
      const chance = formatChance(hatch.chance) || "Unknown";

      const raw = hatchRaw(hatch);
      const timestamp = Number(hatch.hatched_at);
      const time = Number.isSafeInteger(timestamp) && timestamp > 0
        ? `<t:${timestamp}:R>`
        : "Unknown time";

      const rarity = hatch.rarity || "Unknown";
      const serial = hatch.serial == null
        ? "Unknown"
        : `#${hatch.serial}`;

      // The variant is already present in the displayed pet name. Keep only
      // independent mutation attributes here; never repeat the full name.
      const extras = [];
      if (raw.aura === true) extras.push("Aura");
      if (raw.dust != null && raw.dust !== false && raw.dust !== "") extras.push(`Dust: ${String(raw.dust)}`);
      const value = `**${chance}** · ${hatchLabel(rarity)} · ${hatchLabel(serial)}\n` +
        `-# ${selection.combined ? hatchLabel(hatchAccountName(selection, hatch)) + " · " : ""}${hatchLabel(egg)} · ${time}${extras.length ? ` · ${hatchLabel(extras.join(", "), 200)}` : ""}`;

      return {name: `#${page.start + index + 1} — ${pet}`, value, inline: false};
    });

    return hatchFieldsReply({
          title: `Rarest Pulls — ${selection.title}`,
          description:
            `${selection.combined ? `<@${targetDiscordId}> · ` : ""}Showing ${page.start + 1}–${page.start + page.items.length} of ${hatches.length} requested pulls · tracker rarity rules`,
          fields,
          footer: {
            text: `Page ${page.number + 1}/${page.totalPages} · SNOT Hatch Tracker`
          }
        }, hatchPaginationRow(page, n => `hatchpage:p:${targetDiscordId}:${selection.choice}:${amount}:${n}`));
  } catch (error) {
    console.error("Rarest pull command failed:", error.message);

    return discordReply(
      `Couldn't retrieve rarest pulls: ${error.message}`
    );
  }
}

async function handleRareLeaderboardCommand(interaction, env, requestedPage = 0) {
  try {
    // No LIMIT on purpose: every stored hatch is considered.
    const result = await env.DB.prepare(`
      SELECT
        user_id,
        username,
        display_name,
        pet,
        pretty,
        source,
        rarity,
        serial,
        chance,
        hatched_at
      FROM hatches
      WHERE chance IS NOT NULL
        AND CAST(chance AS REAL) > 0
    `).all();

    const hatches = result.results || [];
    if (!hatches.length) {
      return discordReply("There are no recorded hatches with valid base odds yet.");
    }

    // Keep each player's single best recorded hatch, using the same
    // ranking function as /rarest-pull and /hatch-stats.
    const bestByPlayer = new Map();

    for (const hatch of hatches) {
      const userId = String(hatch.user_id || "");
      if (!userId) continue;

      const currentBest = bestByPlayer.get(userId);
      if (!currentBest || compareHatchesByRarity(hatch, currentBest) < 0) {
        bestByPlayer.set(userId, hatch);
      }
    }

    const rankedPlayers = [...bestByPlayer.values()]
      .sort(compareHatchesByRarity);

    if (!rankedPlayers.length) {
      return discordReply("There are no players with valid recorded hatch odds yet.");
    }

    const page = hatchPage(rankedPlayers, requestedPage, 10);
    const fields = page.items.map((hatch, index) => {
      const player = hatch.username || hatch.display_name || "Unknown player";
      const pet = hatch.pretty || hatch.pet || "Unknown pet";
      const chance = formatChance(hatch.chance) || "Unknown";
      const time = Number(hatch.hatched_at)
        ? `<t:${Number(hatch.hatched_at)}:R>`
        : "Unknown";

      return {
        name: `#${page.start + index + 1} — ${player}`,
        value: `**${hatchLabel(pet)}** · ${chance}\n-# ${hatchLabel(hatch.rarity || "Unknown")} · ${hatchLabel(hatch.source || "Unknown")} · ${time}`,
        inline: false
      };
    });

    return hatchFieldsReply({
          title: "Rare Leaderboard",
          description:
            `Players ${page.start + 1}–${page.start + page.items.length} of ${rankedPlayers.length} · tracker rarity rules`,
          fields,
          footer: {
            text: `Page ${page.number + 1}/${page.totalPages} · ${rankedPlayers.length} players ranked`
          }
        }, hatchPaginationRow(page, n => `hatchpage:l:${n}`));
  } catch (error) {
    console.error("Rare leaderboard command failed:", error.message);
    return discordReply(`Couldn't load the rare leaderboard: ${error.message}`);
  }
}

async function handleHatchStatsCommand(interaction, env) {
  try {
    const {targetDiscordId, selectedUsername} = await resolveHatchSelectionOptions(interaction, env);
    const selection = await selectHatchAccounts(env, targetDiscordId, selectedUsername);
    if (!selection) {
      return discordReply(isAllHatchAccounts(selectedUsername)
        ? "That Discord user has no linked Roblox accounts."
        : "That Roblox account is not linked to the selected Discord user.");
    }

    // Counts and the rarest hatch use every stored record (no LIMIT).
    // Only the "Recent Hatches" list is intentionally capped at 5.
    const [counts, allHatches, recentResult] = await Promise.all([
      env.DB.prepare(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN LOWER(TRIM(rarity)) = 'secret' THEN 1 ELSE 0 END) AS secrets,
          SUM(CASE WHEN LOWER(TRIM(rarity)) = 'exclusive' THEN 1 ELSE 0 END) AS exclusives,
          SUM(CASE WHEN LOWER(TRIM(rarity)) = 'exotic' THEN 1 ELSE 0 END) AS exotics,
          SUM(CASE WHEN LOWER(TRIM(rarity)) = 'mythic' THEN 1 ELSE 0 END) AS mythics
        FROM hatches
        WHERE user_id IN (SELECT value FROM json_each(?))
      `).bind(selection.ids).first(),

      env.DB.prepare(`
        SELECT
          user_id,
          username,
          display_name,
          pet,
          pretty,
          source,
          rarity,
          serial,
          chance,
          hatched_at
        FROM hatches
        WHERE user_id IN (SELECT value FROM json_each(?))
          AND chance IS NOT NULL
          AND CAST(chance AS REAL) > 0
      `).bind(selection.ids).all(),

      env.DB.prepare(`
        SELECT user_id, username, pet, pretty, source, rarity, chance, hatched_at
        FROM hatches
        WHERE user_id IN (SELECT value FROM json_each(?))
        ORDER BY hatched_at DESC
        LIMIT 5
      `).bind(selection.ids).all()
    ]);

    const total = Number(counts?.total || 0);
    const secrets = Number(counts?.secrets || 0);
    const exclusives = Number(counts?.exclusives || 0);
    const exotics = Number(counts?.exotics || 0);
    const mythics = Number(counts?.mythics || 0);
    const other = Math.max(0, total - secrets - exclusives - exotics - mythics);
    const breakdown = [
      `**Secret:** ${secrets.toLocaleString("en-US")} · **Exclusive:** ${exclusives.toLocaleString("en-US")}`,
      `**Exotic:** ${exotics.toLocaleString("en-US")} · **Mythic:** ${mythics.toLocaleString("en-US")}`,
      ...(other ? [`**Other / unclassified:** ${other.toLocaleString("en-US")}`] : [])
    ].join("\n");
    const allValidHatches = allHatches.results || [];
    const rarest = sortHatchesByRarity(allValidHatches)[0] || null;
    const recent = recentResult.results || [];

    if (total === 0) {
      return discordReply(`No recorded hatches found for **${hatchLabel(selection.title)}**.`);
    }

    const rarestPet = rarest
      ? `${rarest.pretty || rarest.pet || "Unknown pet"} (${rarest.source || "Unknown egg"})`
      : "No hatch with valid base odds recorded";

    const bestOdds = rarest
      ? (formatChance(rarest.chance) || "Unknown")
      : "Unknown";

    const recentLines = recent.length ? recent.map((hatch, index) => {
      const at = Number(hatch.hatched_at);
      return `**${index + 1}. ${hatchLabel(hatch.pretty || hatch.pet || "Unknown pet")}** · ${selection.combined ? hatchLabel(hatchAccountName(selection, hatch)) + " · " : ""}${hatchLabel(hatch.source || "Unknown egg")} · ${at > 0 ? `<t:${at}:R>` : "Unknown time"}`;
    }).join("\n") : "No recent hatches.";
    const parts = [
      ...uiTextBlocks(`## Hatch Stats — ${hatchLabel(selection.title)}${selection.combined ? `\n-# <@${targetDiscordId}> · Combined recorded history` : ""}\n# ${total.toLocaleString("en-US")} recorded hatches\n${breakdown}`),
      uiDivider(),
      ...uiTextBlocks(`### Rarest recorded hatch\n**${hatchLabel(rarestPet, 350)}**\n${bestOdds}${selection.combined && rarest ? `\n-# Account: ${hatchLabel(hatchAccountName(selection, rarest))}` : ""}`),
      uiDivider(),
      ...uiTextBlocks(`### Recent hatches\n${recentLines}`),
      ...uiTextBlocks("-# Based on recorded hatch history, not lifetime game totals.")
    ];
    return json({type: 4, data: uiMessage([uiContainer(UI_COLORS.hatching, parts)])});
  } catch (error) {
    console.error("Hatch stats command failed:", error.message);
    return discordReply(`Couldn't load hatch stats: ${error.message}`);
  }
}


function hatchLabel(value, max = 180) {
  return uiEscape(Array.from(String(value ?? "")).slice(0, max).join(""));
}
function hatchRaw(hatch) {
  try { const raw = JSON.parse(hatch.raw_json || "{}"); return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}; }
  catch { return {}; }
}
function recentHatchId(action, index, id) {
  const value = String(id ?? "");
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return null;
  const customId = `recenthatch:${action}:${index}:${value}`;
  return customId.length <= 100 ? customId : null;
}
function recentHatchExtra(hatch) {
  const raw = hatchRaw(hatch);
  const fields = [];
  const field = (name, value) => {
    if (value != null && String(value).trim()) fields.push(`**${hatchLabel(name, 70)}:** ${hatchLabel(value, 200)}`);
  };
  field("Egg", hatch.source || "Unknown");
  field("Serial", hatch.serial == null ? null : `#${hatch.serial}`);
  field("Luck", raw.luck == null ? "Unknown" : formatMultiplier(raw.luck) || "Unknown");
  field("Secret luck", raw.sluck == null ? null : formatMultiplier(raw.sluck));
  field("Variant / Mutation", getHatchMutations(raw, hatch));
  const opened = Number(raw.opened);
  if (Number.isFinite(opened) && opened > 0) field(raw.opened_label || "Eggs opened", opened.toLocaleString("en-US"));
  const at = Number(hatch.hatched_at);
  if (Number.isSafeInteger(at) && at > 0) fields.push(`**Hatched:** <t:${at}:f>`);
  return fields.join("\n") || "No further details available.";
}
function recentHatchCard(hatch, index, expanded = false) {
  const raw = hatchRaw(hatch);
  const pet = hatchLabel(hatch.pretty || hatch.pet || "Unknown pet");
  const username = hatchLabel(hatch.username || hatch.linked_username || "Unknown");
  const at = Number(hatch.hatched_at);
  const time = Number.isSafeInteger(at) && at > 0 ? `<t:${at}:R>` : "Unknown time";
  const odds = formatChance(hatch.chance ?? raw.chance) || "Unknown odds";
  const summary = `### #${index + 1} — ${pet}\n**${odds}** · ${hatchLabel(hatch.rarity || "Unknown")}\n-# ${username} · ${time}`;
  const asset = String(raw.icon ?? "");
  const parts = /^\d{1,20}$/.test(asset) ? [uiThumbnail(summary, `${PUBLIC_BASE_URL}/api/pet-image?assetId=${asset}`, String(hatch.pretty || hatch.pet || "Pet").slice(0, 180))] : uiTextBlocks(summary);
  const id = recentHatchId(expanded ? "hide" : "show", index, hatch.id);
  if (expanded || !id) parts.push(uiDivider(), ...uiTextBlocks(recentHatchExtra(hatch)));
  if (id) parts.push(uiRow(uiButton(expanded ? "Hide details" : "Details", id)));
  return uiContainer(UI_COLORS.hatching, parts);
}
// Discord returns generated numeric IDs and media metadata; strip these when
// rebuilding a message. Accept only the component shapes this command emits.
function cleanRecentComponent(component) {
  switch (component?.type) {
    case 17: return uiContainer(UI_COLORS.hatching, component.components.map(cleanRecentComponent));
    case 10: return uiTextBlocks(component.content)[0];
    case 9: return uiThumbnail(component.components.map(c => c.content).join("\n"), component.accessory.media.url, component.accessory.description || "");
    case 14: return uiDivider({divider: component.divider !== false, spacing: component.spacing === 2 ? 2 : 1});
    case 1: return uiRow(...component.components.map(cleanRecentComponent));
    case 2: return uiButton(component.label, component.custom_id, {style: component.style, disabled: component.disabled});
    default: throw new Error("Unexpected recent hatch component");
  }
}
async function handleRecentHatchDetails(interaction, env, ctx) {
  const id = String(interaction.data?.custom_id || "");
  const match = /^recenthatch:(show|hide):([0-2]):([^\u0000-\u001f\u007f]+)$/.exec(id);
  const app = String(interaction.application_id || env.DISCORD_APPLICATION_ID || "");
  const original = interaction.message?.components;
  if (!match || id.length > 100 || !interaction.guild_id || !app || String(interaction.message?.author?.id || "") !== app || !Array.isArray(original) || original.length < 2 || original.length > 4) {
    return discordReply("These hatch details are unavailable.", true);
  }
  const [, action, position, hatchId] = match;
  const index = Number(position);
  let cards;
  try {
    cards = original.map(cleanRecentComponent);
    if (cards.some(c => c.type !== 17)) throw new Error("Invalid hatch layout");
    const parts = cards[index + 1]?.components;
    const button = parts?.at(-1)?.components?.[0];
    if (button?.custom_id !== id || ![9,10].includes(parts[0]?.type)) throw new Error("Invalid hatch button");
    if (action === "hide") {
      cards[index + 1] = uiContainer(UI_COLORS.hatching, [parts[0], uiRow(uiButton("Details", recentHatchId("show", index, hatchId)))]);
      return json({type: 7, data: uiMessage(cards)});
    }
  } catch (error) {
    return discordReply("These hatch details are unavailable.", true);
  }
  if (!env.DB) return discordReply("Hatch details are temporarily unavailable.", true);
  ctx.waitUntil((async () => {
    try {
      const hatch = await env.DB.prepare(`SELECT id, username, pet, pretty, rarity, serial, source, chance, hatched_at, raw_json FROM hatches WHERE id = ? LIMIT 1`).bind(hatchId).first();
      if (!hatch) throw new Error("Recorded hatch not found");
      cards[index + 1] = recentHatchCard(hatch, index, true);
      const result = await fetch(`https://discord.com/api/v10/webhooks/${app}/${interaction.token}/messages/@original`, {
        method: "PATCH", headers: {"Content-Type": "application/json"}, body: JSON.stringify(uiMessage(cards)), signal: AbortSignal.timeout(15000)
      });
      if (!result.ok) throw new Error(`Discord rejected details: HTTP ${result.status}`);
    } catch (error) {
      console.error("Recent hatch details failed:", String(error?.message || error));
      try {
        const result = await fetch(`https://discord.com/api/v10/webhooks/${app}/${interaction.token}`, {
          method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(hatchReplyPayload("Hatch details could not be loaded. Try again later.", true)), signal: AbortSignal.timeout(10000)
        });
        if (!result.ok) console.error("Hatch details error message rejected:", result.status);
      } catch (failure) { console.error("Hatch details error message failed:", String(failure?.message || failure)); }
    }
  })());
  return json({type: 6});
}

function hatchReplyPayload(content, ephemeral = false) {
  const body = String(content ?? "No data available.");
  const cleanStart = body.replace(/^\*\*/, "");
  let color = UI_COLORS.error;
  let title = "Hatch Tracker";
  if (/^(Tracker configured successfully|Test hatch sent successfully|Unsubscribed |Alt linking (enabled|disabled)|Hatch notifications will )/.test(cleanStart)) {
    color = UI_COLORS.success;
    title = "Success";
  } else if (cleanStart.startsWith("Link results")) {
    const count = /— (\d+) of (\d+) newly subscribed/.exec(body);
    color = count && Number(count[1]) > 0 && count[1] === count[2] ? UI_COLORS.success : UI_COLORS.error;
    title = "Account subscriptions";
  } else if (cleanStart.startsWith("Your Roblox subscriptions")) {
    color = UI_COLORS.hatching;
    title = "My accounts";
  }
  return uiCard({color, title, body}, {ephemeral});
}

function discordReply(content, ephemeral = false) {
  return json({type: 4, data: hatchReplyPayload(content, ephemeral)});
}

// Page buttons keep only query parameters, not copies of hatch records.
// A click re-runs the original ranking and account authorization checks.
function hatchPage(items, requestedPage, size) {
  const totalPages = Math.max(1, Math.ceil(items.length / size));
  const page = Number.isSafeInteger(requestedPage) ? Math.min(totalPages - 1, Math.max(0, requestedPage)) : 0;
  const start = page * size;
  return {number: page, totalPages, start, items: items.slice(start, start + size)};
}
function hatchPaginationRow(page, makeId) {
  if (page.totalPages <= 1) return null;
  const previous = makeId(Math.max(0, page.number - 1));
  const next = makeId(Math.min(page.totalPages - 1, page.number + 1));
  if ([previous, next].some(id => id.length > 100 || !parseHatchPageId(id))) return null;
  return uiRow(
    uiButton("Previous", previous, {disabled: page.number === 0}),
    uiButton("Next", next, {disabled: page.number >= page.totalPages - 1})
  );
}
function parseHatchPageId(id) {
  if (typeof id !== "string" || id.length > 100) return null;
  let m = /^hatchpage:l:(\d{1,8})$/.exec(id);
  if (m) return {kind: "leaderboard", page: Number(m[1])};
  m = /^hatchpage:p:([1-9]\d{0,19}):(~all|[A-Za-z0-9_]{1,40}):(\d{1,2}):(\d{1,8})$/.exec(id);
  if (!m || Number(m[3]) < 1 || Number(m[3]) > 20) return null;
  return {kind: "pulls", user: m[1], username: m[2], amount: Number(m[3]), page: Number(m[4])};
}
async function handleHatchPage(interaction, env, ctx) {
  const id = String(interaction.data?.custom_id || "");
  const state = parseHatchPageId(id);
  const app = String(interaction.application_id || env.DISCORD_APPLICATION_ID || "");
  const original = interaction.message?.components;
  const actualButton = Array.isArray(original) && original.some(container => container.type === 17 &&
    container.components?.some(row => row.type === 1 && row.components?.some(button => button.type === 2 && button.custom_id === id && !button.disabled)));
  if (!state || !env.DB || !interaction.guild_id || !app || String(interaction.message?.author?.id || "") !== app || !actualButton) {
    return discordReply("These ranking pages are unavailable.", true);
  }
  ctx.waitUntil((async () => {
    try {
      const result = state.kind === "leaderboard"
        ? await handleRareLeaderboardCommand(interaction, env, state.page)
        : await handleRarestPullCommand({...interaction, data: {options: [
          {name: "user", value: state.user}, {name: "account", value: state.username}, {name: "amount", value: state.amount}
        ]}}, env, state.page);
      const payload = (await result.json()).data;
      if (!payload || payload.components?.[0]?.accent_color !== UI_COLORS.hatching) throw new Error("Ranking data unavailable");
      const response = await fetch(`https://discord.com/api/v10/webhooks/${app}/${interaction.token}/messages/@original`, {
        method: "PATCH", headers: {"Content-Type": "application/json"}, body: JSON.stringify(payload), signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) throw new Error(`Discord rejected ranking page: HTTP ${response.status}`);
    } catch (error) {
      console.error("Ranking page update failed:", String(error?.message || error));
      try {
        const response = await fetch(`https://discord.com/api/v10/webhooks/${app}/${interaction.token}`, {
          method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(hatchReplyPayload("Could not load this ranking page. Please try again.", true)), signal: AbortSignal.timeout(10000)
        });
        if (!response.ok) console.error("Ranking page error response rejected:", response.status);
      } catch (failure) { console.error("Ranking page error response failed:", String(failure?.message || failure)); }
    }
  })());
  return json({type: 6});
}

function hatchFieldsReply(embed, pagination = null) {
  const parts = uiTextBlocks(`## ${uiEscape(embed.title)}${embed.description ? `\n-# ${embed.description}` : ""}`);
  if (embed.fields?.length) {
    parts.push(uiDivider());
    // Pack the entries into text blocks so even 20 pulls fit within 40 components.
    const entries = embed.fields.map(field => `**${uiEscape(field.name)}**\n${field.value}`);
    const batches = [];
    let batch = "";
    for (const entry of entries) {
      if (batch && batch.length + entry.length + 2 > 2000) {
        batches.push(...uiTextBlocks(batch));
        batch = "";
      }
      batch += (batch ? "\n\n" : "") + entry;
    }
    if (batch) batches.push(...uiTextBlocks(batch));
    parts.push(...batches);
  }
  if (embed.footer?.text) parts.push(uiDivider(), ...uiTextBlocks(`-# ${uiEscape(embed.footer.text)}`));
  if (pagination) parts.push(pagination);
  return json({type: 4, data: uiMessage([uiContainer(UI_COLORS.hatching, parts)])});
}

async function registerDiscordCommands(request, env) {
  if (!env.ADMIN_TOKEN || request.headers.get("Authorization") !== `Bearer ${env.ADMIN_TOKEN}`) {
    return json({ ok: false, error: "Unauthorized" }, 401);
  }

  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_APPLICATION_ID) {
    return json({ ok: false, error: "Missing Discord bot token or application ID." }, 500);
  }

  const commands = [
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

  try {
    const response = await fetch(
      `https://discord.com/api/v10/applications/${env.DISCORD_APPLICATION_ID}/commands`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(commands)
      }
    );

    const result = await response.json();

    if (!response.ok) {
      return json({
        ok: false,
        error: "Discord command registration failed.",
        details: result
      }, 502);
    }

    return json({
      ok: true,
      message: "Discord commands registered.",
      commands: result
    });
  } catch (error) {
    return json({ ok: false, error: error.message }, 500);
  }
}

async function getValues() {
  try {
    const valuesUrl = new URL(API_BASE);
    valuesUrl.searchParams.set("r", "values");

    const response = await fetch(valuesUrl, {
      headers: { Accept: "application/json" }
    });

    if (!response.ok) {
      throw new Error(`Pets Universe values API returned HTTP ${response.status}`);
    }

    const result = await response.json();

    if (!result.ok || !Array.isArray(result.items)) {
      throw new Error("Unexpected Pets Universe values response.");
    }

    return json({
      ok: true,
      slot: result.slot ?? null,
      updated: result.updated ?? null,
      market_at: result.market_at ?? null,
      count: result.items.length,
      items: result.items
    }, 200, 300);
  } catch (error) {
    return json({ ok: false, error: error.message }, 502);
  }
}

async function getPetImage(url) {
  const assetId = url.searchParams.get("assetId");

  if (!assetId || !/^\d+$/.test(assetId)) {
    return json({ ok: false, error: "Invalid asset ID." }, 400);
  }

  try {
    const thumbnailUrl = new URL("https://thumbnails.roblox.com/v1/assets");

    thumbnailUrl.searchParams.set("assetIds", assetId);
    thumbnailUrl.searchParams.set("returnPolicy", "PlaceHolder");
    thumbnailUrl.searchParams.set("size", "150x150");
    thumbnailUrl.searchParams.set("format", "Png");
    thumbnailUrl.searchParams.set("isCircular", "false");

    const thumbnailResponse = await fetch(thumbnailUrl);

    if (!thumbnailResponse.ok) {
      throw new Error(`Roblox thumbnail API returned HTTP ${thumbnailResponse.status}`);
    }

    const thumbnailData = await thumbnailResponse.json();
    const thumbnail = thumbnailData.data?.[0];

    if (!thumbnail?.imageUrl || thumbnail.state !== "Completed") {
      return json({
        ok: false,
        error: "Roblox thumbnail is not ready.",
        state: thumbnail?.state || "Unknown"
      }, 404);
    }

    return fetchRobloxImage(thumbnail.imageUrl);
  } catch (error) {
    return json({ ok: false, error: error.message }, 502);
  }
}

async function getAvatarImage(url) {
  const userId = url.searchParams.get("userId");

  if (!userId || !/^\d+$/.test(userId)) {
    return json({ ok: false, error: "Invalid Roblox user ID." }, 400);
  }

  try {
    const thumbnailUrl = new URL("https://thumbnails.roblox.com/v1/users/avatar");

    thumbnailUrl.searchParams.set("userIds", userId);
    thumbnailUrl.searchParams.set("size", "150x150");
    thumbnailUrl.searchParams.set("format", "Png");
    thumbnailUrl.searchParams.set("isCircular", "false");

    const thumbnailResponse = await fetch(thumbnailUrl);

    if (!thumbnailResponse.ok) {
      throw new Error(`Roblox thumbnail API returned HTTP ${thumbnailResponse.status}`);
    }

    const thumbnailData = await thumbnailResponse.json();
    const thumbnail = thumbnailData.data?.[0];

    if (!thumbnail?.imageUrl || thumbnail.state !== "Completed") {
      return json({
        ok: false,
        error: "Roblox thumbnail is not ready.",
        state: thumbnail?.state || "Unknown"
      }, 404);
    }

    return fetchRobloxImage(thumbnail.imageUrl);
  } catch (error) {
    return json({ ok: false, error: error.message }, 502);
  }
}

async function fetchRobloxImage(imageUrl) {
  const parsedUrl = new URL(imageUrl);

  if (
    parsedUrl.protocol !== "https:" ||
    parsedUrl.hostname !== "tr.rbxcdn.com"
  ) {
    throw new Error("Unexpected Roblox image host.");
  }

  const imageResponse = await fetch(parsedUrl);

  if (!imageResponse.ok) {
    throw new Error(`Roblox image returned HTTP ${imageResponse.status}`);
  }

  return new Response(imageResponse.body, {
    status: 200,
    headers: {
      "Content-Type": imageResponse.headers.get("Content-Type") || "image/png",
      "Cache-Control": "public, max-age=86400",
      "Access-Control-Allow-Origin": "*"
    }
  });
}

function parseHatch(hatch) {
  let raw = {};

  try {
    raw = typeof hatch.raw_json === "string"
      ? JSON.parse(hatch.raw_json || "{}")
      : (hatch.raw_json || {});
  } catch {}

  return { ...hatch, raw };
}

async function fetchValueItems() {
  try {
    const valuesUrl = new URL(API_BASE);
    valuesUrl.searchParams.set("r", "values");

    const response = await fetch(valuesUrl, {
      headers: { Accept: "application/json" }
    });

    if (!response.ok) {
      throw new Error(`Values API returned HTTP ${response.status}`);
    }

    const result = await response.json();

    if (!result.ok || !Array.isArray(result.items)) {
      throw new Error("Unexpected values API response.");
    }

    return result.items;
  } catch (error) {
    console.error("Could not fetch pet values:", error.message);
    return [];
  }
}

function findPetValue(items, hatch) {
  const raw = hatch.raw || {};
  const exactName = String(
    raw.pretty || hatch.pretty || hatch.pet || ""
  ).trim();

  if (!exactName) return null;

  return items.find(item =>
    item.k === `P:${exactName}` ||
    (item.name === exactName && item.cat === "Unique")
  ) || null;
}

function formatMultiplier(value) {
  const number = Number(value);

  if (!Number.isFinite(number)) return null;

  return `${Math.ceil(number).toLocaleString("en-US")}x`;
}

function formatChance(value) {
  const chance = Number(value) / 100;

  if (!Number.isFinite(chance) || chance <= 0) return null;

  const denominator = 1 / chance;

  if (denominator >= 1) {
    return `1 in ${Math.round(denominator).toLocaleString("en-US")}`;
  }

  return `${(chance * 100).toLocaleString("en-US", {
    maximumFractionDigits: 6
  })}%`;
}

function formatValue(value) {
  const number = Number(value);

  if (!Number.isFinite(number)) return null;

  return Math.ceil(number).toLocaleString("en-US");
}

function getHatchMutations(raw, hatch) {
  const mutations = [];

  if (raw.aura === true) mutations.push("Aura");

  if (
    raw.dust !== null &&
    raw.dust !== undefined &&
    raw.dust !== false &&
    raw.dust !== ""
  ) {
    mutations.push(`Dust: ${String(raw.dust)}`);
  }

  const petName = String(hatch.pet || "").trim();
  const prettyName = String(raw.pretty || hatch.pretty || "").trim();

  if (prettyName && petName && prettyName !== petName) {
    mutations.push(prettyName);
  }

  return mutations.length ? mutations.join(", ") : null;
}

// /test-hatch uses fixed sample statistics. The custom ID carries only the
// sample's timestamp, original ping target, recorded username and sample RAP.
// This avoids inserting fake hatches or delivery jobs into the database.
function sampleHatchPayload(state, notify = false) {
  const {expanded, at, discordId, username, rap} = state;
  const ping = /^[1-9]\d{0,19}$/.test(discordId);
  const player = ping ? `<@${discordId}>` : uiEscape(username);
  const heading = `## 🎉 New Exclusive Hatch!\n-# TEST NOTIFICATION\n**Gravy Gobbler**\n**Player:** ${player}\n**Odds:** ${formatChance(5e-7)}`;
  const parts = [uiThumbnail(heading, `${PUBLIC_BASE_URL}/api/pet-image?assetId=129570554740446`, "Gravy Gobbler")];
  const id = `testhatch:${expanded ? "hide" : "show"}:${at}:${discordId}:${username}:${rap}`;
  const hasButton = id.length <= 100 && /^[A-Za-z0-9_]{1,40}$/.test(username);
  if (expanded || !hasButton) {
    const details = [
      `**Roblox:** ${uiEscape(username)}`, "**Rarity:** Exclusive", "**Serial:** #85",
      "**Egg:** Harvest Egg", "**Luck:** 891x", "**Secret Luck:** 2x",
      ...(rap !== "na" ? [`**Trading Value (RAP):** ${uiEscape(rap)}`] : []),
      "**Total Eggs Opened:** 25,837,487", `**Hatched:** <t:${at}:F> (<t:${at}:R>)`
    ];
    parts.push(uiDivider(), ...uiTextBlocks(details.join("\n")));
  }
  if (hasButton) parts.push(uiRow(uiButton(expanded ? "Hide details" : "Details", id)));
  return uiMessage([uiContainer(UI_COLORS.hatching, parts)], {mentionUsers: notify && ping ? [discordId] : []});
}

function handleTestHatchDetails(interaction, env) {
  const id = String(interaction.data?.custom_id || "");
  const match = /^testhatch:(show|hide):(\d{1,12}):(0|[1-9]\d{0,19}):([A-Za-z0-9_]{1,40}):(na|-?[0-9,]{1,30})$/.exec(id);
  const app = String(interaction.application_id || env.DISCORD_APPLICATION_ID || "");
  if (!match || id.length > 100 || !interaction.guild_id || !app || String(interaction.message?.author?.id || "") !== app) {
    return discordReply("These test hatch details are unavailable.", true);
  }
  const [, action, at, discordId, username, rap] = match;
  return json({type: 7, data: sampleHatchPayload({expanded: action === "show", at, discordId, username, rap})});
}

async function sendHatchNotification(env, hatch, discordId, valueItems, channelId, guildId) {
  if (!env.DISCORD_BOT_TOKEN) throw new Error("DISCORD_BOT_TOKEN is not configured.");
  if (!channelId) throw new Error("Notification channel is not configured.");
  const ping = Boolean(discordId && guildId && await getPingPreference(env, guildId, discordId));
  const valueItem = findPetValue(valueItems, hatch);
  const formattedRap = valueItem?.rap != null ? formatValue(valueItem.rap) : null;
  const rap = formattedRap && /^-?[0-9,]{1,30}$/.test(formattedRap) ? formattedRap : "na";
  const payload = sampleHatchPayload({
    expanded: false, at: String(hatch.hatched_at), discordId: ping ? String(discordId) : "0",
    username: String(hatch.username || "TestPlayer"), rap
  }, true);
  const response = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
    method: "POST",
    headers: {Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json"},
    body: JSON.stringify(payload)
  });
  if (!response.ok) throw new Error(`Discord notification failed (${response.status}): ${(await response.text()).slice(0, 500)}`);
  return true;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function getState(env, key, fallback = null) {
  const row = await env.DB.prepare(
    "SELECT value FROM hatch_tracker_state WHERE key = ?"
  ).bind(key).first();

  if (!row) return fallback;

  try {
    return JSON.parse(row.value);
  } catch {
    return fallback;
  }
}

async function setState(env, key, value) {
  await env.DB.prepare(`
    INSERT INTO hatch_tracker_state (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at
  `).bind(
    key,
    JSON.stringify(value),
    Math.floor(Date.now() / 1000)
  ).run();
}

async function acquireQueueLock(env) {
  const owner = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);

  const result = await env.DB.prepare(`
    INSERT INTO hatch_tracker_lock (id, owner, expires_at)
    VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      owner = excluded.owner,
      expires_at = excluded.expires_at
    WHERE hatch_tracker_lock.expires_at < ?
  `).bind(owner, now + LOCK_SECONDS, now).run();

  return (result.meta?.changes || 0) > 0 ? owner : null;
}

async function releaseQueueLock(env, owner) {
  await env.DB.prepare(
    "DELETE FROM hatch_tracker_lock WHERE id = 1 AND owner = ?"
  ).bind(owner).run();
}

async function refreshQueueRoster(env) {
  const now = Math.floor(Date.now() / 1000);
  const response = await fetch(`${API_BASE}?r=clan&id=${CLAN_ID}`);

  if (!response.ok) {
    throw new Error(`Clan API request failed (HTTP ${response.status})`);
  }

  const data = await response.json();

  if (!data.ok || !Array.isArray(data.clan?.members)) {
    throw new Error("Unexpected clan API response");
  }

  const linksResult = await env.DB.prepare(
    "SELECT user_id, discord_id, username, linked_at FROM discord_links"
  ).all();

  const links = linksResult.results || [];
  const accounts = new Map();

  for (const member of data.clan.members) {
    if (member.u == null || !member.n) continue;

    const userId = String(member.u);

    accounts.set(userId, {
      userId,
      username: String(member.n),
      displayName: String(member.d || member.n),
      isClanMember: 1,
      discordId: null,
      linkedAt: null
    });
  }

  for (const link of links) {
    const userId = String(link.user_id || "");

    if (!userId) continue;

    const current = accounts.get(userId);

    if (current) {
      current.username = String(link.username || current.username);
      current.discordId = String(link.discord_id);
      current.linkedAt = Number(link.linked_at) || 0;
    } else {
      accounts.set(userId, {
        userId,
        username: String(link.username),
        displayName: String(link.username),
        isClanMember: 0,
        discordId: String(link.discord_id),
        linkedAt: Number(link.linked_at) || 0
      });
    }
  }

  await env.DB.prepare(
    "UPDATE hatch_account_queue SET is_clan_member = 0"
  ).run();

  for (const account of accounts.values()) {
    await env.DB.prepare(`
      INSERT INTO hatch_account_queue (
        user_id, username, display_name, is_clan_member, discord_id,
        linked_at, last_checked_at, next_check_at, failures, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, 0, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        username = excluded.username,
        display_name = excluded.display_name,
        is_clan_member = excluded.is_clan_member,
        discord_id = excluded.discord_id,
        linked_at = excluded.linked_at,
        updated_at = excluded.updated_at
    `).bind(
      account.userId,
      account.username,
      account.displayName,
      account.isClanMember,
      account.discordId,
      account.linkedAt,
      now,
      now
    ).run();

    if (account.isClanMember) {
      await env.DB.prepare(`
        INSERT INTO members (user_id, username, display_name)
        VALUES (?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          username = excluded.username,
          display_name = excluded.display_name
      `).bind(
        account.userId,
        account.username,
        account.displayName
      ).run();
    }
  }

  await env.DB.prepare(`
    DELETE FROM hatch_account_queue
    WHERE is_clan_member = 0 AND discord_id IS NULL
  `).run();

  const roster = {
    at: now,
    clan: String(data.clan.name || "Unknown"),
    clanMembersFound: data.clan.members.length,
    accountsFound: accounts.size,
    linkedAccountsFound: links.length
  };

  await setState(env, "roster_refresh", roster);

  return roster;
}

function getRetryAfterSeconds(response) {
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

async function queueHatchDeliveries(env, hatchId, userId, payload, now) {
  const subscriptions = await env.DB.prepare(`
    SELECT guild_id, discord_id, linked_at
    FROM hatch_guild_subscriptions
    WHERE user_id = ?
  `).bind(userId).all();

  let queued = 0;

  for (const subscription of subscriptions.results || []) {
    if (Number(payload.hatched_at) <= Number(subscription.linked_at || 0)) {
      continue;
    }

    const settings = await getGuildSettings(
      env,
      String(subscription.guild_id)
    );

    if (!settings) continue;

    const result = await env.DB.prepare(`
      INSERT OR IGNORE INTO hatch_notification_deliveries (
        hatch_id, guild_id, discord_id, payload_json,
        status, attempts, next_attempt_at, created_at
      )
      VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)
    `).bind(
      hatchId,
      String(subscription.guild_id),
      String(subscription.discord_id),
      JSON.stringify(payload),
      now,
      now
    ).run();

    if (result.meta?.changes) queued++;
  }

  return queued;
}

/*
 * Automatic collector request.
 *
 * limit=60 is a Pets Universe API request parameter for this collector only.
 * It is unrelated to the limits used by the Discord commands above.
 * No offset/cursor parameter is sent because none is confirmed for this API.
 */
async function scanQueuedAccount(env, account) {
  const hatchUrl = new URL(API_BASE);

  hatchUrl.searchParams.set("r", "hatches");
  hatchUrl.searchParams.set("limit", "60");
  hatchUrl.searchParams.set("kind", "pets");
  hatchUrl.searchParams.set("q", account.username);

  const response = await fetch(hatchUrl);

  if (response.status === 429) {
    const error = new Error("HTTP 429");
    error.rateLimited = true;
    error.retryAfter = getRetryAfterSeconds(response);
    throw error;
  }

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  const data = await response.json();

  if (!data.ok || !Array.isArray(data.list)) {
    throw new Error("Unexpected hatch API response");
  }

  let saved = 0;
  let notificationsQueued = 0;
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

    const now = Math.floor(Date.now() / 1000);

    const payload = {
      id: String(hatch.id),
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

    const insert = await env.DB.prepare(`
      INSERT OR IGNORE INTO hatches (
        id, user_id, username, display_name, pet, pretty, rarity, serial,
        source, chance, hatched_at, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      String(hatch.id),
      String(account.user_id),
      hatch.name || account.username,
      hatch.display || account.display_name || account.username,
      hatch.pet ?? null,
      hatch.pretty ?? null,
      hatch.rarity ?? null,
      hatch.serial == null ? null : Number(hatch.serial),
      hatch.source ?? null,
      hatch.chance == null ? null : String(hatch.chance),
      Number(hatch.at),
      JSON.stringify(hatch)
    ).run();

    if (!(insert.meta?.changes || 0)) continue;

    saved++;

    notificationsQueued += await queueHatchDeliveries(
      env,
      String(hatch.id),
      String(account.user_id),
      payload,
      now
    );
  }

  return {
    saved,
    notificationsQueued,
    ignoredMismatched,
    ignoredUnidentified
  };
}

async function runQueueCycle(env, source = "scheduled") {
  const owner = await acquireQueueLock(env);

  if (!owner) {
    return {
      status: "busy",
      message: "Another queue cycle is already running.",
      source
    };
  }

  try {
    const now = Math.floor(Date.now() / 1000);
    let roster = await getState(env, "roster_refresh", null);
    let rosterRefreshed = false;

    if (!roster || now - Number(roster.at || 0) >= ROSTER_REFRESH_SECONDS) {
      roster = await refreshQueueRoster(env);
      rosterRefreshed = true;
    }

    const countRow = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM hatch_account_queue"
    ).first();

    const accountCount = Number(countRow?.count || 0);

    const desiredBudget = Math.max(
      QUEUE_MIN_REQUESTS_PER_MINUTE,
      Math.min(QUEUE_MAX_REQUESTS_PER_MINUTE, accountCount || 1)
    );

    let adaptive = await getState(env, "adaptive_rate", null);

    if (!adaptive) {
      adaptive = {
        requestsPerMinute: Math.min(
          QUEUE_START_REQUESTS_PER_MINUTE,
          desiredBudget
        ),
        cooldownUntil: 0,
        total429: 0,
        last429At: 0
      };
    }

    adaptive.requestsPerMinute = Math.max(
      1,
      Math.min(
        desiredBudget,
        Number(adaptive.requestsPerMinute || 1)
      )
    );

    if (Number(adaptive.cooldownUntil || 0) > now) {
      await setState(env, "adaptive_rate", adaptive);

      const pending = await env.DB.prepare(`
        SELECT COUNT(*) AS count
        FROM hatch_notification_deliveries
        WHERE status = 'pending'
      `).first();

      return {
        status: "cooldown",
        source,
        accountsTotal: accountCount,
        currentRequestsPerMinute: adaptive.requestsPerMinute,
        cooldownUntil: adaptive.cooldownUntil,
        pendingNotifications: Number(pending?.count || 0),
        roster
      };
    }

    const budget = Math.max(
      1,
      Math.min(desiredBudget, adaptive.requestsPerMinute)
    );

    const intervalMs = Math.max(1000, Math.floor(60000 / budget));

    let checked = 0;
    let saved = 0;
    let notificationsQueued = 0;
    let ignoredMismatched = 0;
    let ignoredUnidentified = 0;
    let rateLimited = false;

    const failedAccounts = [];

    for (let i = 0; i < budget; i++) {
      const account = await env.DB.prepare(`
        SELECT user_id, username, display_name, discord_id, linked_at
        FROM hatch_account_queue
        WHERE next_check_at <= ?
        ORDER BY next_check_at ASC, last_checked_at ASC
        LIMIT 1
      `).bind(Math.floor(Date.now() / 1000)).first();

      if (!account) break;

      if (i > 0) await sleep(intervalMs);

      try {
        const result = await scanQueuedAccount(env, account);
        const checkedAt = Math.floor(Date.now() / 1000);

        const nextCheck = checkedAt + Math.max(
          1,
          Math.floor((accountCount * 60) / Math.max(1, desiredBudget))
        );

        await env.DB.prepare(`
          UPDATE hatch_account_queue
          SET last_checked_at = ?, next_check_at = ?, failures = 0,
              last_error = NULL, updated_at = ?
          WHERE user_id = ?
        `).bind(
          checkedAt,
          nextCheck,
          checkedAt,
          String(account.user_id)
        ).run();

        checked++;
        saved += result.saved;
        notificationsQueued += result.notificationsQueued;
        ignoredMismatched += result.ignoredMismatched;
        ignoredUnidentified += result.ignoredUnidentified;
      } catch (error) {
        const failedAt = Math.floor(Date.now() / 1000);

        const previous = await env.DB.prepare(`
          SELECT failures
          FROM hatch_account_queue
          WHERE user_id = ?
        `).bind(String(account.user_id)).first();

        const failures = Number(previous?.failures || 0) + 1;

        if (error.rateLimited) {
          const cooldown = Math.max(60, Number(error.retryAfter || 60));

          adaptive.requestsPerMinute = Math.max(
            1,
            Math.floor(budget / 2)
          );

          adaptive.total429 = Number(adaptive.total429 || 0) + 1;
          adaptive.last429At = failedAt;
          adaptive.cooldownUntil = failedAt + cooldown;

          await env.DB.prepare(`
            UPDATE hatch_account_queue
            SET next_check_at = ?, failures = ?, last_error = 'HTTP 429',
                updated_at = ?
            WHERE user_id = ?
          `).bind(
            adaptive.cooldownUntil,
            failures,
            failedAt,
            String(account.user_id)
          ).run();

          failedAccounts.push({
            username: account.username,
            userId: String(account.user_id),
            error: "HTTP 429",
            retryAfterSeconds: cooldown
          });

          rateLimited = true;
          break;
        }

        const retryDelay = Math.min(
          1800,
          60 * (2 ** Math.min(failures - 1, 4))
        );

        await env.DB.prepare(`
          UPDATE hatch_account_queue
          SET next_check_at = ?, failures = ?, last_error = ?, updated_at = ?
          WHERE user_id = ?
        `).bind(
          failedAt + retryDelay,
          failures,
          String(error.message || "Unknown error").slice(0, 1000),
          failedAt,
          String(account.user_id)
        ).run();

        failedAccounts.push({
          username: account.username,
          userId: String(account.user_id),
          error: String(error.message || "Unknown error")
        });
      }
    }

    if (!rateLimited && checked > 0) {
      adaptive.requestsPerMinute = Math.min(
        desiredBudget,
        Number(
          adaptive.requestsPerMinute ||
          QUEUE_START_REQUESTS_PER_MINUTE
        ) + QUEUE_RATE_INCREASE
      );

      adaptive.cooldownUntil = 0;
    }

    await setState(env, "adaptive_rate", adaptive);

    const stats = await env.DB.prepare(`
      SELECT COUNT(*) AS total,
        SUM(CASE WHEN next_check_at <= ? THEN 1 ELSE 0 END) AS due
      FROM hatch_account_queue
    `).bind(Math.floor(Date.now() / 1000)).first();

    const pending = await env.DB.prepare(`
      SELECT COUNT(*) AS count
      FROM hatch_notification_deliveries
      WHERE status = 'pending'
    `).first();

    return {
      status: rateLimited ? "rate_limited" : "running",
      source,
      clan: roster?.clan || null,
      clanMembersFound: roster?.clanMembersFound || 0,
      accountsTotal: accountCount,
      linkedAccountsFound: roster?.linkedAccountsFound || 0,
      accountsCheckedThisRun: checked,
      desiredRequestsPerMinute: desiredBudget,
      currentRequestsPerMinute: adaptive.requestsPerMinute,
      requestIntervalMs: intervalMs,
      newHatchesSaved: saved,
      notificationsQueued,
      pendingNotifications: Number(pending?.count || 0),
      ignoredMismatchedHatches: ignoredMismatched,
      ignoredUnidentifiedHatches: ignoredUnidentified,
      failedAccounts,
      accountsDue: Number(stats?.due || 0),
      rosterRefreshed,
      cooldownUntil: adaptive.cooldownUntil || 0,
      totalRateLimits: adaptive.total429 || 0,
      completedAt: new Date().toISOString()
    };
  } finally {
    await releaseQueueLock(env, owner);
  }
}

function json(data, status = 200, maxAge = 0) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": maxAge
        ? `public, max-age=${maxAge}`
        : "no-store"
    }
  });
}
