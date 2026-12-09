
import { getCWGuildSettings } from "./cw-settings.js";

const DISCORD_API = "https://discord.com/api/v10";
const TIME_ZONE = "Europe/Vilnius";

const MEMBER_OPTIONS = [
  {
    name: "user",
    description: "Select a linked Discord user",
    type: 6,
    required: false
  },
  {
    name: "name",
    description: "Roblox username or display name",
    type: 3,
    required: false,
    max_length: 100
  }
];

export const CW_STATS_COMMANDS = [
  {
    name: "rank",
    description: "Check a clan member's position",
    options: MEMBER_OPTIONS
  },
  {
    name: "hourly",
    description: "Check a clan member's hourly gain",
    options: MEMBER_OPTIONS
  },
  {
    name: "stats",
    description: "Check a clan member's full CW stats",
    options: MEMBER_OPTIONS
  },
  {
    name: "hourlyrank",
    description: "Show the hourly Clan Points leaderboard"
  },
  {
    name: "rubies",
    description: "Check a member's Rubies balance and gains",
    options: MEMBER_OPTIONS
  },
  {
    name: "rubiesrank",
    description: "Show the clan's Rubies leaderboard"
  },
  {
    name: "rubiesstats",
    description: "Show the clan's Rubies statistics"
  },
  {
    name: "rubiesdonations",
    description: "Show today's Rubies increase leaderboard"
  },
  {
    name: "daily",
    description: "Check a member's Rubies increase today",
    options: MEMBER_OPTIONS
  }
].map(command => ({
  ...command,
  dm_permission: false
}));

export const CW_STATS_COMMAND_NAMES = new Set(
  CW_STATS_COMMANDS.map(command => command.name)
);

const dateFormatter = new Intl.DateTimeFormat(
  "en-GB",
  {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }
);

function unixNow() {
  return Math.floor(Date.now() / 1000);
}

function localDate(timestamp) {
  return dateFormatter.format(
    new Date(timestamp * 1000)
  );
}

function localMidnight(timestamp) {
  const targetDate = localDate(timestamp);

  let low = timestamp - 129600;
  let high = timestamp;

  while (low < high) {
    const middle = Math.floor(
      (low + high) / 2
    );

    if (localDate(middle) === targetDate) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }

  return low;
}

function formatNumber(value) {
  if (
    value === null ||
    value === undefined ||
    !Number.isFinite(Number(value))
  ) {
    return "Collecting data";
  }

  return Number(value).toLocaleString("en-US");
}

function formatRank(value) {
  return value == null
    ? "Unknown"
    : `#${formatNumber(value)}`;
}

function formatGain(value) {
  if (
    value === null ||
    value === undefined ||
    !Number.isFinite(Number(value))
  ) {
    return "Collecting data";
  }

  const number = Number(value);

  return (
    (number >= 0 ? "+" : "") +
    formatNumber(number)
  );
}

function calculateGain(current, previous) {
  if (
    current === null ||
    current === undefined ||
    previous === null ||
    previous === undefined
  ) {
    return null;
  }

  const difference =
    Number(current) - Number(previous);

  return Number.isFinite(difference)
    ? difference
    : null;
}

function safeName(value) {
  return String(value || "Unknown")
    .replace(/[\r\n\t]/g, " ")
    .slice(0, 100)
    .replace(/[\\`*_~|<>\[\]]/g, "\\$&");
}

function normalizeName(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase();
}

function displayName(member) {
  return safeName(
    member.display_name ||
    member.username ||
    member.user_id
  );
}

function readPayload(snapshot) {
  try {
    return JSON.parse(
      snapshot?.payload_json || "{}"
    );
  } catch {
    return {};
  }
}

function readMemberIds(snapshot) {
  const payload = readPayload(snapshot);

  if (!Array.isArray(payload.member_ids)) {
    return [];
  }

  return [...new Set(
    payload.member_ids.map(String)
  )];
}

async function getClanSnapshot(
  env,
  clanId,
  cutoff
) {
  return env.DB.prepare(`
    SELECT *
    FROM cw_clan_snapshots
    WHERE clan_id = ?
      AND captured_at <= ?
    ORDER BY captured_at DESC, id DESC
    LIMIT 1
  `).bind(
    clanId,
    cutoff
  ).first();
}

async function getMemberSnapshots(
  env,
  clanId,
  memberIds,
  cutoff
) {
  if (!memberIds.length) {
    return new Map();
  }

  const result = await env.DB.prepare(`
    SELECT snapshot.*
    FROM json_each(?) AS member

    JOIN cw_member_snapshots AS snapshot
      ON snapshot.id = (
        SELECT id
        FROM cw_member_snapshots
        WHERE clan_id = ?
          AND user_id = CAST(member.value AS TEXT)
          AND captured_at <= ?
        ORDER BY captured_at DESC, id DESC
        LIMIT 1
      )
  `).bind(
    JSON.stringify(memberIds),
    clanId,
    cutoff
  ).all();

  return new Map(
    result.results.map(snapshot => [
      String(snapshot.user_id),
      snapshot
    ])
  );
}

function sortByValue(members, field) {
  return [...members]
    .filter(member =>
      member[field] != null &&
      Number.isFinite(Number(member[field]))
    )
    .sort((a, b) => {
      const difference =
        Number(b[field]) - Number(a[field]);

      if (difference !== 0) {
        return difference;
      }

      return String(a.username).localeCompare(
        String(b.username)
      );
    });
}

function assignRanks(members, field, rankField) {
  const sorted = sortByValue(members, field);

  sorted.forEach((member, index) => {
    member[rankField] = index + 1;
  });
}

async function loadClanData(env, settings) {
  const clanId = String(settings.clan_id);

  const state = await env.DB.prepare(`
    SELECT *
    FROM cw_collection_state
    WHERE clan_id = ?
    LIMIT 1
  `).bind(clanId).first();

  if (!state?.last_success_at) {
    return null;
  }

  const endTime = Number(
    state.last_success_at
  );

  const hourlyCutoff = endTime - 3600;
  const dailyCutoff = endTime - 86400;
  const todayCutoff = localMidnight(
    unixNow()
  );

  const [
    currentClan,
    hourlyClan,
    dailyClan,
    todayClan
  ] = await Promise.all([
    getClanSnapshot(env, clanId, endTime),
    getClanSnapshot(env, clanId, hourlyCutoff),
    getClanSnapshot(env, clanId, dailyCutoff),
    getClanSnapshot(env, clanId, todayCutoff)
  ]);

  if (!currentClan) {
    return null;
  }

  const currentMemberIds =
    readMemberIds(currentClan);

  const hourlyMemberIds = new Set(
    readMemberIds(hourlyClan)
  );

  const dailyMemberIds = new Set(
    readMemberIds(dailyClan)
  );

  const todayMemberIds = new Set(
    readMemberIds(todayClan)
  );

  const [
    currentMembers,
    hourlyMembers,
    dailyMembers,
    todayMembers
  ] = await Promise.all([
    getMemberSnapshots(
      env,
      clanId,
      currentMemberIds,
      endTime
    ),
    getMemberSnapshots(
      env,
      clanId,
      currentMemberIds,
      hourlyCutoff
    ),
    getMemberSnapshots(
      env,
      clanId,
      currentMemberIds,
      dailyCutoff
    ),
    getMemberSnapshots(
      env,
      clanId,
      currentMemberIds,
      todayCutoff
    )
  ]);

  const todayAvailable =
    Boolean(todayClan) &&
    endTime >= todayCutoff;

  const members = [];

  for (const userId of currentMemberIds) {
    const current =
      currentMembers.get(userId);

    if (!current) {
      continue;
    }

    const hourly = hourlyMemberIds.has(userId)
      ? hourlyMembers.get(userId)
      : null;

    const daily = dailyMemberIds.has(userId)
      ? dailyMembers.get(userId)
      : null;

    const today =
      todayAvailable &&
      todayMemberIds.has(userId)
        ? todayMembers.get(userId)
        : null;

    members.push({
      user_id: userId,
      username: current.username,
      display_name: current.display_name,
      points: current.points,
      rubies: current.rubies,

      hourly_points: calculateGain(
        current.points,
        hourly?.points
      ),

      daily_points: calculateGain(
        current.points,
        daily?.points
      ),

      hourly_rubies: calculateGain(
        current.rubies,
        hourly?.rubies
      ),

      daily_rubies: calculateGain(
        current.rubies,
        daily?.rubies
      ),

      today_rubies: calculateGain(
        current.rubies,
        today?.rubies
      ),

      points_rank: null,
      rubies_rank: null
    });
  }

  assignRanks(
    members,
    "points",
    "points_rank"
  );

  assignRanks(
    members,
    "rubies",
    "rubies_rank"
  );

  const payload = readPayload(currentClan);

  return {
    clan_id: clanId,

    clan_name:
      payload.name ||
      settings.clan_name ||
      clanId,

    clan_tag: payload.tag || "",

    points: currentClan.clan_points,
    rubies: currentClan.rubies,

    global_rank: currentClan.global_rank,
    season_rank: currentClan.season_rank,
    member_count: currentClan.member_count,

    hourly_points: calculateGain(
      currentClan.clan_points,
      hourlyClan?.clan_points
    ),

    daily_points: calculateGain(
      currentClan.clan_points,
      dailyClan?.clan_points
    ),

    hourly_rubies: calculateGain(
      currentClan.rubies,
      hourlyClan?.rubies
    ),

    daily_rubies: calculateGain(
      currentClan.rubies,
      dailyClan?.rubies
    ),

    today_rubies: todayAvailable
      ? calculateGain(
          currentClan.rubies,
          todayClan?.rubies
        )
      : null,

    today_available: todayAvailable,

    updated_at: endTime,
    stale: unixNow() - endTime > 600,
    members
  };
}

function findMember(members, name) {
  const search = normalizeName(name);

  if (!search) {
    return null;
  }

  const usernames = members.filter(
    member =>
      normalizeName(member.username) === search
  );

  if (usernames.length === 1) {
    return usernames[0];
  }

  const matches = members.filter(
    member =>
      normalizeName(member.display_name) === search
  );

  if (matches.length > 1) {
    throw new Error(
      "Multiple members match that name. " +
      "Use their exact Roblox username."
    );
  }

  return matches[0] || null;
}

async function resolveMember(
  env,
  interaction,
  members
) {
  const options =
    interaction.data?.options || [];

  const selectedUserId = options.find(
    option => option.name === "user"
  )?.value;

  const manualName = options.find(
    option => option.name === "name"
  )?.value;

  if (selectedUserId) {
    const result = await env.DB.prepare(`
      SELECT user_id, username
      FROM discord_links
      WHERE discord_id = ?
      ORDER BY linked_at ASC
    `).bind(
      String(selectedUserId)
    ).all();

    const linkedIds = new Set(
      result.results.map(
        account => String(account.user_id)
      )
    );

    const matches = members.filter(
      member => linkedIds.has(
        String(member.user_id)
      )
    );

    if (matches.length) {
      if (manualName) {
        const selected = findMember(
          matches,
          manualName
        );

        if (!selected) {
          throw new Error(
            "That Roblox account is not a " +
            "linked clan member for this user."
          );
        }

        return selected;
      }

      if (matches.length === 1) {
        return matches[0];
      }

      throw new Error(
        "This user has multiple linked clan " +
        "accounts. Select one using the name option."
      );
    }

    if (!manualName) {
      throw new Error(
        "No linked Roblox account for this user " +
        "was found in this clan. Use /link or " +
        "enter a Roblox username manually."
      );
    }
  }

  if (!manualName) {
    throw new Error(
      "Select a Discord user or enter " +
      "a Roblox username."
    );
  }

  const member = findMember(
    members,
    manualName
  );

  if (!member) {
    throw new Error(
      `Could not find ${safeName(manualName)} ` +
      "in this server's clan."
    );
  }

  return member;
}

function updatedFooter(data) {
  let footer =
    `\n\n*Updated <t:${data.updated_at}:R>*`;

  if (data.stale) {
    footer +=
      "\n⚠️ Collection is delayed. " +
      "These are the last recorded values.";
  }

  return footer;
}

function leaderboard(
  heading,
  members,
  field,
  formatter,
  footer = ""
) {
  const sorted = sortByValue(
    members,
    field
  );

  if (!sorted.length) {
    return (
      heading +
      "\n\nData is still being collected." +
      footer
    );
  }

  let message = heading + "\n\n";
  let included = 0;

  for (const member of sorted.slice(0, 20)) {
    const line =
      `**${included + 1}.** ` +
      `${displayName(member)} — ` +
      `${formatter(member[field])}\n`;

    if (
      message.length +
      line.length +
      footer.length +
      100 > 2000
    ) {
      break;
    }

    message += line;
    included++;
  }

  if (included < sorted.length) {
    message +=
      `\nShowing ${included} of ` +
      `${sorted.length} members.\n`;
  }

  return message + footer;
}

async function processStatsCommand(
  interaction,
  env
) {
  const command = interaction.data.name;

  const guildId = String(
    interaction.guild_id
  );

  const settings = await getCWGuildSettings(
    env,
    guildId
  );

  if (!settings) {
    return (
      "Clan Wars is not configured in this server. " +
      "Ask an administrator to run `/cw setup`."
    );
  }

  const data = await loadClanData(
    env,
    settings
  );

  if (!data) {
    return (
      "Clan data is still being collected. " +
      "Try again after the first successful " +
      "collection."
    );
  }

  const clan = safeName(
    data.clan_tag ||
    data.clan_name
  );

  const footer = updatedFooter(data);

  if (command === "hourlyrank") {
    return leaderboard(
      `📈 **${clan} Hourly Points Leaderboard**`,
      data.members,
      "hourly_points",
      formatGain,
      footer
    );
  }

  if (command === "rubiesrank") {
    return leaderboard(
      `💎 **${clan} Rubies Leaderboard**`,
      data.members,
      "rubies",
      formatNumber,
      footer
    );
  }

  if (command === "rubiesstats") {
    return [
      `💎 **${clan} Rubies Statistics**`,
      "",
      `💰 Clan Rubies: ${formatNumber(data.rubies)}`,
      `🌍 Global Rank: ${formatRank(data.global_rank)}`,
      `🏆 Season Rank: ${formatRank(data.season_rank)}`,
      `👥 Members: ${formatNumber(data.member_count)}`,
      `📈 Hourly increase: ${formatGain(data.hourly_rubies)}`,
      `📅 Daily increase: ${formatGain(data.daily_rubies)}`,
      `🌅 Today's increase: ${formatGain(data.today_rubies)}`,
      footer
    ].join("\n");
  }

  if (command === "rubiesdonations") {
    if (!data.today_available) {
      return (
        "Today's Rubies leaderboard requires " +
        "history from midnight Europe/Vilnius." +
        footer
      );
    }

    return leaderboard(
      `📅 **${clan} Today's Rubies Increase**\n` +
      "Since 00:00 Europe/Vilnius",
      data.members,
      "today_rubies",
      formatGain,
      "\n*Based on balance changes, " +
      "not verified donations.*" +
      footer
    );
  }

  const member = await resolveMember(
    env,
    interaction,
    data.members
  );

  const name = displayName(member);

  switch (command) {
    case "rank":
      return (
        `🏆 **${name}** is ranked ` +
        `${formatRank(member.points_rank)} ` +
        `in ${clan}.` +
        footer
      );

    case "hourly":
      return (
        `📈 **${name} — Hourly CW Gain**\n\n` +
        `⭐ Points: ${formatGain(member.hourly_points)}` +
        footer
      );

    case "stats":
      return [
        `📊 **${clan} Member Stats: ${name}**`,
        "",
        `🏆 Rank: ${formatRank(member.points_rank)}`,
        `⭐ Points: ${formatNumber(member.points)}`,
        `📈 Hourly gain: ${formatGain(member.hourly_points)}`,
        `📅 Daily gain: ${formatGain(member.daily_points)}`,
        footer
      ].join("\n");

    case "rubies":
      return [
        `💎 **${name} — Rubies Stats**`,
        "",
        `🏆 Rubies Rank: ${formatRank(member.rubies_rank)}`,
        `💰 Balance: ${formatNumber(member.rubies)}`,
        `📈 Hourly increase: ${formatGain(member.hourly_rubies)}`,
        `📅 Daily increase: ${formatGain(member.daily_rubies)}`,
        `🌅 Today's increase: ${formatGain(member.today_rubies)}`,
        footer
      ].join("\n");

    case "daily":
      return [
        `📅 **${name} — Today's Rubies Increase**`,
        "",
        `💎 ${formatGain(member.today_rubies)} Rubies`,
        "Since 00:00 Europe/Vilnius",
        "",
        "*Based on balance changes, not verified donations.*",
        footer
      ].join("\n");

    default:
      return "Unknown Clan Wars command.";
  }
}

async function editOriginal(
  interaction,
  env,
  content
) {
  const applicationId =
    interaction.application_id ||
    env.DISCORD_APPLICATION_ID;

  const url =
    `${DISCORD_API}/webhooks/` +
    `${applicationId}/${interaction.token}` +
    "/messages/@original";

  const response = await fetch(url, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      content: String(content).slice(0, 2000),
      allowed_mentions: {
        parse: []
      }
    }),
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    throw new Error(
      `Discord response failed: HTTP ${response.status}`
    );
  }
}

async function executeCommand(
  interaction,
  env
) {
  let content;

  try {
    content = await processStatsCommand(
      interaction,
      env
    );
  } catch (error) {
    console.error(
      "CW statistics command failed:",
      error.message
    );

    content =
      "⚠️ " +
      String(error.message || "Command failed.");
  }

  try {
    await editOriginal(
      interaction,
      env,
      content
    );
  } catch (error) {
    console.error(
      "CW statistics response failed:",
      error.message
    );
  }
}

export function handleCWStatsCommand(
  interaction,
  env,
  ctx
) {
  if (!interaction.guild_id) {
    return Response.json({
      type: 4,
      data: {
        content:
          "Use this command inside a Discord server.",
        flags: 64
      }
    });
  }

  if (!env.DB) {
    return Response.json({
      type: 4,
      data: {
        content: "Database binding is missing.",
        flags: 64
      }
    });
  }

  ctx.waitUntil(
    executeCommand(interaction, env)
  );

  return Response.json({
    type: 5
  });
}
