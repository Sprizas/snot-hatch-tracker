import hatchTracker from "./index.js";
import { runHatchCollector } from "./hatch-collector.js";
import { runCWCollector } from "./cw-collector.js";
import { CW_COMMAND, handleCWCommand } from "./cw-settings.js";
import { runCWReports } from "./cw-reports.js";
import {
  CW_STATS_COMMANDS,
  CW_STATS_COMMAND_NAMES,
  handleCWStatsCommand
} from "./cw-commands.js";
import {
  PLAYER_STATS_COMMAND,
  isPlayerStatsInteraction,
  handlePlayerStatsInteraction
} from "./player-stats.js";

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

  if (!isCWCommand && !isPlayerCommand) {
    return hatchTracker.fetch(request, env, ctx);
  }

  if (!(await verifyDiscord(request, body, env.DISCORD_PUBLIC_KEY))) {
    return new Response("Invalid request signature.", {
      status: 401
    });
  }

  if (isPlayerCommand) {
    return handlePlayerStatsInteraction(interaction, env, ctx);
  }

  if (command === "cw") {
    return handleCWCommand(interaction, env, ctx);
  }

  return handleCWStatsCommand(interaction, env, ctx);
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
