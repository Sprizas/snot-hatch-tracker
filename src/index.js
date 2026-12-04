
const CLAN_ID = "c1iikx0cgf14";
const API_BASE = "https://petsuniverse.org/api/public.php";
const DISCORD_CHANNEL_ID = "1578048177167273987";
const PUBLIC_BASE_URL = "https://snot-hatch-tracker.sprizas15.workers.dev";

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
      const members = await env.DB.prepare("SELECT COUNT(*) AS count FROM members").first();
      const hatches = await env.DB.prepare("SELECT COUNT(*) AS count FROM hatches").first();

      return json({
        ok: true,
        service: "snot-hatch-tracker",
        members: members.count,
        hatches: hatches.count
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
        const hatchUrl = new URL(API_BASE);
        hatchUrl.searchParams.set("r", "hatches");
        hatchUrl.searchParams.set("limit", "60");
        hatchUrl.searchParams.set("kind", "pets");
        hatchUrl.searchParams.set("q", username);

        const response = await fetch(hatchUrl);
        if (!response.ok) throw new Error(`Pets Universe returned HTTP ${response.status}`);

        const result = await response.json();
        if (!result.ok || !Array.isArray(result.list)) {
          throw new Error("Unexpected hatch API response.");
        }

        return json({
          ok: true,
          username,
          count: result.list.length,
          limit: 60,
          hatches: result.list
            .filter(h => h.id && Number.isFinite(Number(h.at)))
            .map(h => parseHatch({
              id: String(h.id),
              user_id: String(h.uid || ""),
              username: h.name || username,
              display_name: h.display || username,
              pet: h.pet ?? null,
              pretty: h.pretty ?? null,
              rarity: h.rarity ?? null,
              serial: h.serial ?? null,
              source: h.source ?? null,
              chance: h.chance ?? null,
              hatched_at: Number(h.at),
              raw_json: JSON.stringify(h)
            }))
        });
      } catch (error) {
        return json({ ok: false, error: error.message }, 502);
      }
    }

    if (url.pathname === "/sync" && request.method === "POST") {
      if (!env.ADMIN_TOKEN || request.headers.get("Authorization") !== `Bearer ${env.ADMIN_TOKEN}`) {
        return json({ ok: false, error: "Unauthorized" }, 401);
      }

      try {
        return json({ ok: true, ...(await collect(env)) });
      } catch (error) {
        return json({ ok: false, error: error.message }, 500);
      }
    }

    if (env.ASSETS) return env.ASSETS.fetch(request);

    return json({
      ok: true,
      service: "snot-hatch-tracker",
      message: "Scheduled collection is active."
    });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(collect(env));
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

  const valid = await verifyDiscordRequest(request, body, env.DISCORD_PUBLIC_KEY);
  if (!valid) return new Response("Invalid request signature.", { status: 401 });

  let interaction;
  try {
    interaction = JSON.parse(body);
  } catch {
    return new Response("Invalid JSON.", { status: 400 });
  }

  if (interaction.type === 1) return json({ type: 1 });

  if (interaction.type !== 2) {
    return json({
      type: 4,
      data: { content: "Unsupported interaction." }
    });
  }

  const command = interaction.data?.name;

  if (command === "link") return handleLinkCommand(interaction, env);
  if (command === "unlink") return handleUnlinkCommand(interaction, env);
  if (command === "my-accounts") return handleMyAccountsCommand(interaction, env);
  if (command === "allow-alts") return handleAltPermissionCommand(interaction, env, true);
  if (command === "disallow-alts") return handleAltPermissionCommand(interaction, env, false);
  if (command === "test-hatch") return handleTestHatchCommand(interaction, env, ctx);

  return json({
    type: 4,
    data: { content: "Unknown command." }
  });
}

function isDiscordAdministrator(interaction) {
  try {
    const permissions = BigInt(interaction.member?.permissions || "0");
    return (permissions & 8n) === 8n;
  } catch {
    return false;
  }
}

async function handleTestHatchCommand(interaction, env, ctx) {
  if (!isDiscordAdministrator(interaction)) {
    return discordReply("Only server administrators can use this command.", true);
  }

  const discordId = String(interaction.member?.user?.id || interaction.user?.id || "");

  if (!discordId) {
    return discordReply("Couldn't identify your Discord account.", true);
  }

  ctx.waitUntil((async () => {
    try {
      const linked = await env.DB.prepare(`
        SELECT user_id, username
        FROM discord_links
        WHERE discord_id = ?
        LIMIT 1
      `).bind(discordId).first();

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
        valueItems
      );

      await editOriginalInteractionResponse(
        interaction,
        env,
        linked
          ? "Test hatch sent successfully! Your linked Discord account was pinged."
          : "Test hatch sent successfully! No ping was included because your Discord account isn't linked with /link."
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
      body: JSON.stringify({ content })
    }
  );

  if (!response.ok) {
    console.error(
      "Could not update test command response:",
      response.status,
      (await response.text()).slice(0, 300)
    );
  }
}

async function resolveRobloxAccount(username) {
  const response = await fetch("https://users.roblox.com/v1/usernames/users", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ usernames: [username], excludeBannedUsers: false })
  });
  if (!response.ok) throw new Error(`Roblox account lookup failed (HTTP ${response.status}).`);
  const result = await response.json();
  const account = result.data?.[0];
  if (!account || String(account.requestedUsername || "").toLowerCase() !== username.toLowerCase()) return null;
  return {
    user_id: String(account.id),
    username: String(account.name || username),
    display_name: String(account.displayName || account.name || username)
  };
}

async function handleLinkCommand(interaction, env) {
  const username = String(interaction.data?.options?.find(option => option.name === "username")?.value || "").trim();
  const discordId = String(interaction.member?.user?.id || interaction.user?.id || "");
  if (!discordId) return discordReply("Couldn't identify your Discord account.");
  if (!username || username.length > 40) return discordReply("Please enter a valid Roblox username.");

  try {
    const [existingLinks, permission] = await Promise.all([
      env.DB.prepare(`SELECT user_id, username FROM discord_links WHERE discord_id = ? ORDER BY linked_at ASC`).bind(discordId).all(),
      env.DB.prepare(`SELECT discord_id FROM discord_alt_permissions WHERE discord_id = ?`).bind(discordId).first()
    ]);
    const linked = existingLinks.results || [];

    if (linked.some(account => account.username.toLowerCase() === username.toLowerCase())) {
      return discordReply(`**${username}** is already linked to your Discord account.`);
    }
    if (linked.length > 0 && !permission) {
      return discordReply("Your Discord account is only allowed to link one Roblox account. Ask a server administrator to enable alt linking for you.");
    }

    const account = await resolveRobloxAccount(username);
    if (!account) return discordReply(`I couldn't find an exact Roblox username match for **${username}**. Check the spelling and try again.`);

    const claimed = await env.DB.prepare(`SELECT discord_id FROM discord_links WHERE user_id = ? LIMIT 1`).bind(account.user_id).first();
    if (claimed && String(claimed.discord_id) !== discordId) {
      return discordReply(`The Roblox account **${account.username}** is already linked to another Discord account.`);
    }

    await env.DB.prepare(`
      INSERT INTO discord_links (discord_id, user_id, username, linked_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        discord_id = excluded.discord_id,
        username = excluded.username,
        linked_at = excluded.linked_at
    `).bind(discordId, account.user_id, account.username, Math.floor(Date.now() / 1000)).run();

    return discordReply(`Successfully linked **${account.username}** to your Discord account!\nYour linked accounts: ${linked.length + 1}.`);
  } catch (error) {
    return discordReply(`Something went wrong while linking your account: ${error.message}`);
  }
}

async function handleUnlinkCommand(interaction, env) {
  const username = String(interaction.data?.options?.find(option => option.name === "username")?.value || "").trim();
  const discordId = String(interaction.member?.user?.id || interaction.user?.id || "");
  if (!discordId) return discordReply("Couldn't identify your Discord account.");
  if (!username) return discordReply("Enter the Roblox username you want to unlink.");

  try {
    const result = await env.DB.prepare(`
      DELETE FROM discord_links WHERE discord_id = ? AND username = ? COLLATE NOCASE
    `).bind(discordId, username).run();
    if (!(result.meta?.changes || 0)) return discordReply(`I couldn't find **${username}** linked to your Discord account.`);

    const remaining = await env.DB.prepare(`
      SELECT username FROM discord_links WHERE discord_id = ? ORDER BY linked_at ASC
    `).bind(discordId).all();
    const names = (remaining.results || []).map(account => account.username);
    return discordReply(names.length
      ? `Unlinked **${username}**. Still linked: ${names.join(", ")}.`
      : `Unlinked **${username}**. You have no Roblox accounts linked now.`);
  } catch (error) {
    return discordReply(`Something went wrong while unlinking your account: ${error.message}`);
  }
}

async function handleMyAccountsCommand(interaction, env) {
  const discordId = String(interaction.member?.user?.id || interaction.user?.id || "");
  if (!discordId) return discordReply("Couldn't identify your Discord account.");
  try {
    const [links, permission] = await Promise.all([
      env.DB.prepare(`SELECT username FROM discord_links WHERE discord_id = ? ORDER BY linked_at ASC`).bind(discordId).all(),
      env.DB.prepare(`SELECT discord_id FROM discord_alt_permissions WHERE discord_id = ?`).bind(discordId).first()
    ]);
    const accounts = links.results || [];
    const list = accounts.length ? accounts.map((account, index) => `${index + 1}. **${account.username}**`).join("\n") : "No Roblox accounts linked.";
    return discordReply(`**Your linked Roblox accounts**\n${list}\n\nAlt linking: ${permission ? "Enabled" : "Not enabled"}\nUse **/link username** to add an account and **/unlink username** to remove one.`, true);
  } catch (error) {
    return discordReply(`Couldn't load your linked accounts: ${error.message}`, true);
  }
}

async function handleAltPermissionCommand(interaction, env, enable) {
  if (!isDiscordAdministrator(interaction)) return discordReply("Only server administrators can use this command.", true);
  const targetId = String(interaction.data?.options?.find(option => option.name === "user")?.value || "");
  const actorId = String(interaction.member?.user?.id || interaction.user?.id || "");
  if (!targetId) return discordReply("Select a Discord user.", true);

  try {
    if (enable) {
      await env.DB.prepare(`
        INSERT INTO discord_alt_permissions (discord_id, granted_by, granted_at)
        VALUES (?, ?, ?)
        ON CONFLICT(discord_id) DO UPDATE SET
          granted_by = excluded.granted_by, granted_at = excluded.granted_at
      `).bind(targetId, actorId, Math.floor(Date.now() / 1000)).run();
      return discordReply(`Alt linking enabled for <@${targetId}>. They can now link multiple Roblox accounts.`);
    }

    await env.DB.prepare(`DELETE FROM discord_alt_permissions WHERE discord_id = ?`).bind(targetId).run();
    return discordReply(`Alt linking disabled for <@${targetId}>. Their already-linked accounts remain linked; they just cannot add more.`);
  } catch (error) {
    return discordReply(`Couldn't update alt permissions: ${error.message}`, true);
  }
}

function discordReply(content, ephemeral = false) {
  return json({
    type: 4,
    data: {
      content,
      ...(ephemeral ? { flags: 64 } : {})
    }
  });
}

async function registerDiscordCommands(request, env) {
  if (!env.ADMIN_TOKEN || request.headers.get("Authorization") !== `Bearer ${env.ADMIN_TOKEN}`) {
    return json({ ok: false, error: "Unauthorized" }, 401);
  }

  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_APPLICATION_ID) {
    return json({ ok: false, error: "Missing Discord bot token or application ID." }, 500);
  }

  try {
    const response = await fetch(
      `https://discord.com/api/v10/applications/${env.DISCORD_APPLICATION_ID}/commands`,
      {
        method: "PUT",
        headers: {
          "Authorization": `Bot ${env.DISCORD_BOT_TOKEN}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify([
          {
            name: "link",
            description: "Link a Roblox account to your Discord account",
            options: [{ type: 3, name: "username", description: "Roblox username to link", required: true }]
          },
          {
            name: "unlink",
            description: "Unlink one Roblox account",
            options: [{ type: 3, name: "username", description: "Roblox username to unlink", required: true }]
          },
          { name: "my-accounts", description: "Show your linked Roblox accounts" },
          {
            name: "allow-alts",
            description: "Allow a Discord user to link multiple Roblox accounts",
            default_member_permissions: "8",
            options: [{ type: 6, name: "user", description: "Discord user who can link alts", required: true }]
          },
          {
            name: "disallow-alts",
            description: "Disable multiple Roblox accounts for a Discord user",
            default_member_permissions: "8",
            options: [{ type: 6, name: "user", description: "Discord user to restrict to one account", required: true }]
          },
          {
            name: "test-hatch",
            description: "Send a sample hatch notification (administrators only)",
            default_member_permissions: "8"
          }
        ])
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
      message: "Discord /link, /unlink, /my-accounts, /allow-alts, /disallow-alts and /test-hatch commands registered.",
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
      headers: { "Accept": "application/json" }
    });

    if (!response.ok) throw new Error(`Pets Universe values API returned HTTP ${response.status}`);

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

  if (parsedUrl.protocol !== "https:" || parsedUrl.hostname !== "tr.rbxcdn.com") {
    throw new Error("Unexpected Roblox image host.");
  }

  const imageResponse = await fetch(parsedUrl);
  if (!imageResponse.ok) throw new Error(`Roblox image returned HTTP ${imageResponse.status}`);

  return new Response(imageResponse.body, {
    status: 200,
    headers: {
      "Content-Type": imageResponse.headers.get("Content-Type") || "image/png",
      "Cache-Control": "public, max-age=86400",
      "Access-Control-Allow-Origin": "*"
    }
  });
}

function parseHatch(h) {
  let raw = {};
  try {
    raw = typeof h.raw_json === "string"
      ? JSON.parse(h.raw_json || "{}")
      : (h.raw_json || {});
  } catch {}
  return { ...h, raw };
}

async function fetchValueItems() {
  try {
    const valuesUrl = new URL(API_BASE);
    valuesUrl.searchParams.set("r", "values");

    const response = await fetch(valuesUrl, {
      headers: { "Accept": "application/json" }
    });

    if (!response.ok) throw new Error(`Values API returned HTTP ${response.status}`);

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
  const exactName = String(raw.pretty || hatch.pretty || hatch.pet || "").trim();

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
  const chance = Number(value);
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

  if (raw.dust !== null && raw.dust !== undefined && raw.dust !== false && raw.dust !== "") {
    mutations.push(`Dust: ${String(raw.dust)}`);
  }

  const petName = String(hatch.pet || "").trim();
  const prettyName = String(raw.pretty || hatch.pretty || "").trim();

  if (prettyName && petName && prettyName !== petName) {
    mutations.push(prettyName);
  }

  return mutations.length ? mutations.join(", ") : null;
}

async function sendHatchNotification(env, hatch, discordId, valueItems) {
  if (!env.DISCORD_BOT_TOKEN) {
    throw new Error("DISCORD_BOT_TOKEN is not configured.");
  }

  const raw = hatch.raw || {};
  const valueItem = findPetValue(valueItems, hatch);

  const fields = [];

  if (hatch.rarity) {
    fields.push({ name: "Rarity", value: String(hatch.rarity), inline: true });
  }

  if (hatch.serial !== null && hatch.serial !== undefined) {
    fields.push({ name: "Serial", value: `#${hatch.serial}`, inline: true });
  }

  if (hatch.source) {
    fields.push({ name: "Egg", value: String(hatch.source), inline: true });
  }

  const luck = formatMultiplier(raw.luck);
  if (luck) fields.push({ name: "Luck", value: luck, inline: true });

  const secretLuck = formatMultiplier(raw.sluck);
  if (secretLuck) fields.push({ name: "Secret Luck", value: secretLuck, inline: true });

  const chance = formatChance(raw.chance ?? hatch.chance);
  if (chance) fields.push({ name: "Hatch Chance", value: chance, inline: true });

  if (valueItem) {
    const rap = formatValue(valueItem.rap);

    if (rap) fields.push({ name: "Trading Value (RAP)", value: rap, inline: true });
  }

  const mutations = getHatchMutations(raw, hatch);
  if (mutations) {
    fields.push({ name: "Variant / Mutation", value: mutations, inline: false });
  }

  const eggsOpened = Number(raw.opened);
  if (Number.isFinite(eggsOpened) && eggsOpened > 0) {
    fields.push({
      name: raw.opened_label || "Eggs Opened",
      value: eggsOpened.toLocaleString("en-US"),
      inline: true
    });
  }

  const assetId = raw.icon;
  const imageUrl = assetId && /^\d+$/.test(String(assetId))
    ? `${PUBLIC_BASE_URL}/api/pet-image?assetId=${encodeURIComponent(assetId)}`
    : null;

  const playerName = hatch.display_name || hatch.username || "Unknown player";
  const mention = discordId ? `<@${discordId}>` : `**${playerName}**`;

  const embed = {
    title: `New Hatch: ${hatch.pretty || hatch.pet || "Unknown Pet"}`,
    description: `**Player:** ${mention}\n**Roblox:** ${hatch.username || "Unknown"}`,
    color: 0xF1C40F,
    fields,
    timestamp: new Date(Number(hatch.hatched_at) * 1000).toISOString(),
    footer: { text: "SNOT Hatch Tracker" }
  };

  if (imageUrl) embed.image = { url: imageUrl };

  const response = await fetch(
    `https://discord.com/api/v10/channels/${DISCORD_CHANNEL_ID}/messages`,
    {
      method: "POST",
      headers: {
        "Authorization": `Bot ${env.DISCORD_BOT_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        content: discordId ? `<@${discordId}>` : `New hatch by ${playerName}!`,
        embeds: [embed],
        allowed_mentions: discordId
          ? { parse: [], users: [discordId] }
          : { parse: [] }
      })
    }
  );

  if (!response.ok) {
    const details = await response.text();
    throw new Error(`Discord notification failed (${response.status}): ${details.slice(0, 500)}`);
  }

  return true;
}

async function collect(env) {
  const clanResponse = await fetch(`${API_BASE}?r=clan&id=${CLAN_ID}`);
  if (!clanResponse.ok) throw new Error("Clan API request failed");
  const clanData = await clanResponse.json();
  if (!clanData.ok || !Array.isArray(clanData.clan.members)) throw new Error("Unexpected clan API response");

  const [valueItems, linksResult] = await Promise.all([
    fetchValueItems(),
    env.DB.prepare(`SELECT user_id, discord_id, username, linked_at FROM discord_links`).all()
  ]);

  const discordLinks = new Map((linksResult.results || []).map(link => [
    String(link.user_id),
    {
      discordId: String(link.discord_id),
      linkedAt: Number(link.linked_at) || 0
    }
  ]));

  const accounts = new Map();

  for (const member of clanData.clan.members) {
    if (member.u == null || !member.n) continue;
    const userId = String(member.u);
    accounts.set(userId, {
      userId,
      username: String(member.n),
      displayName: String(member.d || member.n),
      isClanMember: true
    });
  }

  for (const link of linksResult.results || []) {
    const userId = String(link.user_id || "");
    if (!userId) continue;
    const current = accounts.get(userId);
    if (current) {
      current.username = String(link.username || current.username);
    } else {
      accounts.set(userId, {
        userId,
        username: String(link.username),
        displayName: String(link.username),
        isClanMember: false
      });
    }
  }

  let savedHatches = 0;
  let notificationsSent = 0;
  let ignoredMismatchedHatches = 0;
  let ignoredUnidentifiedHatches = 0;
  const notificationErrors = [];
  const failedAccounts = [];
  const accountsChecked = accounts.size;

  for (const account of accounts.values()) {
    const { userId, username, displayName, isClanMember } = account;

    if (isClanMember) {
      await env.DB.prepare(`
        INSERT INTO members (user_id, username, display_name)
        VALUES (?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          username = excluded.username, display_name = excluded.display_name
      `).bind(userId, username, displayName).run();
    }

    try {
      const hatchUrl = new URL(API_BASE);
      hatchUrl.searchParams.set("r", "hatches");
      hatchUrl.searchParams.set("limit", "60");
      hatchUrl.searchParams.set("kind", "pets");
      hatchUrl.searchParams.set("q", username);

      const response = await fetch(hatchUrl);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (!data.ok || !Array.isArray(data.list)) throw new Error("Unexpected hatch API response");

      const verifiedHatches = [];
      for (const hatch of data.list) {
        if (!hatch.id || !Number.isFinite(Number(hatch.at))) continue;
        if (hatch.uid == null || String(hatch.uid).trim() === "") {
          ignoredUnidentifiedHatches++;
          continue;
        }
        if (String(hatch.uid) !== userId) {
          ignoredMismatchedHatches++;
          continue;
        }
        verifiedHatches.push(hatch);
      }

      const statements = verifiedHatches.map(h => env.DB.prepare(`
        INSERT OR IGNORE INTO hatches (
          id, user_id, username, display_name, pet, pretty, rarity, serial,
          source, chance, hatched_at, raw_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        String(h.id), userId, h.name || username, h.display || displayName,
        h.pet ?? null, h.pretty ?? null, h.rarity ?? null,
        h.serial == null ? null : Number(h.serial), h.source ?? null,
        h.chance == null ? null : String(h.chance), Number(h.at), JSON.stringify(h)
      ));

      for (let i = 0; i < statements.length; i += 50) {
        const batchHatches = verifiedHatches.slice(i, i + 50);
        const results = await env.DB.batch(statements.slice(i, i + 50));
        for (let j = 0; j < results.length; j++) {
          if (!(results[j].meta?.changes || 0)) continue;
          savedHatches++;

          const sourceHatch = batchHatches[j];
          const hatch = parseHatch({
            id: String(sourceHatch.id),
            user_id: userId,
            username: sourceHatch.name || username,
            display_name: sourceHatch.display || displayName,
            pet: sourceHatch.pet ?? null,
            pretty: sourceHatch.pretty ?? null,
            rarity: sourceHatch.rarity ?? null,
            serial: sourceHatch.serial ?? null,
            source: sourceHatch.source ?? null,
            chance: sourceHatch.chance ?? null,
            hatched_at: Number(sourceHatch.at),
            raw_json: JSON.stringify(sourceHatch)
          });

          const linkInfo = discordLinks.get(userId);
          if (!linkInfo) continue;

          // Only notify about hatches that happened after this Roblox account was linked.
          // Older hatches are still saved for tracking, but are never announced.
          if (Number(hatch.hatched_at) <= linkInfo.linkedAt) continue;

          try {
            await sendHatchNotification(env, hatch, linkInfo.discordId, valueItems);
            notificationsSent++;
          } catch (error) {
            notificationErrors.push({ username: hatch.username, pet: hatch.pretty || hatch.pet, error: error.message });
            console.error("Hatch notification error:", error.message);
          }
        }
      }
    } catch (error) {
      failedAccounts.push({ username, userId, error: error.message });
    }
  }

  return {
    clan: clanData.clan.name,
    clanMembersFound: clanData.clan.members.length,
    accountsChecked,
    linkedAccountsChecked: (linksResult.results || []).length,
    newHatchesSaved: savedHatches,
    notificationsSent,
    ignoredMismatchedHatches,
    ignoredUnidentifiedHatches,
    notificationErrors,
    failedAccounts,
    completedAt: new Date().toISOString()
  };
}

function json(data, status = 200, maxAge = 0) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": maxAge ? `public, max-age=${maxAge}` : "no-store"
    }
  });
}
