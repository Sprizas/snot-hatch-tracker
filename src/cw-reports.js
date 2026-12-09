
const DISCORD_API = "https://discord.com/api/v10";
const COLLECTION_INTERVAL = 300;
const REPORT_INTERVAL = 3600;

function unixNow() {
  return Math.floor(Date.now() / 1000);
}

function formatNumber(value) {
  if (
    value === null ||
    value === undefined ||
    !Number.isFinite(Number(value))
  ) {
    return "Unavailable";
  }

  return Number(value).toLocaleString("en-US");
}

function formatGain(value) {
  if (value === null || value === undefined) {
    return "Unavailable";
  }

  const number = Number(value);

  if (!Number.isFinite(number)) {
    return "Unavailable";
  }

  return `${number >= 0 ? "+" : ""}${formatNumber(number)}`;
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

  const result = Number(current) - Number(previous);

  return Number.isFinite(result) ? result : null;
}

function safeName(value) {
  return String(value || "Unknown")
    .replace(/[\r\n\t]/g, " ")
    .slice(0, 100)
    .replace(/[\\`*_~|<>\[\]]/g, "\\$&");
}

function readPayload(snapshot) {
  try {
    return JSON.parse(snapshot?.payload_json || "{}");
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

async function getClanSnapshot(env, clanId, cutoff) {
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

export async function buildCWHourlyReport(
  env,
  clanId,
  reportHour
) {
  const state = await env.DB.prepare(`
    SELECT *
    FROM cw_collection_state
    WHERE clan_id = ?
    LIMIT 1
  `).bind(clanId).first();

  if (!state?.last_success_at) {
    return null;
  }

  const reportBoundary =
    reportHour * REPORT_INTERVAL;

  const endTime = Number(state.last_success_at);

  if (endTime < reportBoundary) {
    return null;
  }

  if (
    unixNow() - endTime >
    COLLECTION_INTERVAL * 2
  ) {
    return null;
  }

  const currentBucket = Math.floor(
    endTime / COLLECTION_INTERVAL
  ) * COLLECTION_INTERVAL;

  const startTime =
    currentBucket - REPORT_INTERVAL;

  const startCutoff =
    startTime + COLLECTION_INTERVAL - 1;

  const [currentClan, previousClan] =
    await Promise.all([
      getClanSnapshot(env, clanId, endTime),
      getClanSnapshot(env, clanId, startCutoff)
    ]);

  if (!currentClan) {
    return null;
  }

  const currentPayload =
    readPayload(currentClan);

  const currentMemberIds =
    readMemberIds(currentClan);

  const previousMemberIds = new Set(
    readMemberIds(previousClan)
  );

  const [currentMembers, previousMembers] =
    await Promise.all([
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
        startCutoff
      )
    ]);

  const members = currentMemberIds.map(userId => {
    const current = currentMembers.get(userId);
    const previous = previousMembers.get(userId);

    const existedPreviously =
      previousMemberIds.has(userId);

    const points = current?.points ?? null;

    const gain = existedPreviously
      ? calculateGain(points, previous?.points)
      : null;

    return {
      user_id: userId,
      username: current?.username || userId,
      display_name:
        current?.display_name ||
        current?.username ||
        userId,
      points,
      gain,
      newly_joined:
        Boolean(previousClan) &&
        !existedPreviously
    };
  });

  members.sort((a, b) => {
    if (a.gain === null && b.gain !== null) {
      return 1;
    }

    if (a.gain !== null && b.gain === null) {
      return -1;
    }

    if (
      a.gain !== null &&
      b.gain !== null &&
      a.gain !== b.gain
    ) {
      return b.gain - a.gain;
    }

    return (
      Number(b.points ?? 0) -
      Number(a.points ?? 0)
    );
  });

  const clanGain = calculateGain(
    currentClan.clan_points,
    previousClan?.clan_points
  );

  return {
    clan_id: clanId,
    clan_name:
      currentPayload.name || clanId,
    clan_tag:
      currentPayload.tag || "",
    report_hour: reportHour,
    start_time: startTime,
    end_time: endTime,
    clan_points: currentClan.clan_points,
    clan_gain: clanGain,
    global_rank: currentClan.global_rank,
    season_rank: currentClan.season_rank,
    member_count: currentClan.member_count,
    history_available: Boolean(previousClan),
    members
  };
}

function buildDescription(report) {
  const header = [
    `**Clan points:** ${formatNumber(report.clan_points)}`,
    `**Hourly gain:** ${formatGain(report.clan_gain)}`,
    `**Season rank:** ${formatNumber(report.season_rank)}`,
    `**Global rank:** ${formatNumber(report.global_rank)}`,
    `**Members:** ${formatNumber(report.member_count)}`,
    "",
    "**Hourly Member Leaderboard**",
    ""
  ].join("\n");

  const lines = [];
  let rankedCount = 0;

  for (const member of report.members) {
    const name = safeName(member.display_name);

    let line;

    if (member.gain === null) {
      const reason = member.newly_joined
        ? "New member"
        : "Insufficient history";

      line = `• ${name} — ${reason}`;
    } else {
      rankedCount++;

      line =
        `**${rankedCount}.** ${name} — ` +
        `${formatGain(member.gain)}`;
    }

    lines.push(line);
  }

  if (!lines.length) {
    lines.push("No member data available.");
  }

  const footer = [
    "",
    `**Period:** <t:${report.start_time}:t> – <t:${report.end_time}:t>`,
    `**Updated:** <t:${report.end_time}:R>`,
    "",
    report.history_available
      ? "Gains are based on recorded five-minute snapshots."
      : "Collecting history. Hourly gains are not available yet."
  ].join("\n");

  let description = header + "\n";
  let included = 0;

  for (const line of lines) {
    if (
      description.length +
      line.length +
      footer.length +
      100 > 4096
    ) {
      break;
    }

    description += line + "\n";
    included++;
  }

  if (included < lines.length) {
    description +=
      `\n${lines.length - included} additional members not displayed.\n`;
  }

  return description + footer;
}

function createNonce(guildId, reportHour) {
  const guildPart = BigInt(guildId).toString(36);
  const hourPart = Number(reportHour).toString(36);

  return `cw${guildPart}-${hourPart}`;
}

async function sendReport(env, settings, report) {
  if (!env.DISCORD_BOT_TOKEN) {
    throw new Error("Missing DISCORD_BOT_TOKEN");
  }

  const name = safeName(
    report.clan_tag ||
    report.clan_name ||
    settings.clan_name
  );

  const response = await fetch(
    `${DISCORD_API}/channels/` +
    `${settings.report_channel_id}/messages`,
    {
      method: "POST",
      headers: {
        Authorization:
          `Bot ${env.DISCORD_BOT_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        nonce: createNonce(
          settings.guild_id,
          report.report_hour
        ),
        enforce_nonce: true,

        allowed_mentions: {
          parse: []
        },

        embeds: [
          {
            title:
              `${name} — Hourly Clan Wars Report`,

            description:
              buildDescription(report),

            color: 3447003,

            timestamp: new Date(
              report.end_time * 1000
            ).toISOString(),

            footer: {
              text: "Clan Wars Tracker"
            }
          }
        ]
      }),
      signal: AbortSignal.timeout(15000)
    }
  );

  if (!response.ok) {
    const body = await response.text();

    throw new Error(
      `Discord HTTP ${response.status}: ` +
      body.slice(0, 300)
    );
  }

  return response.json();
}

async function getCurrentSettings(env, guildId) {
  return env.DB.prepare(`
    SELECT *
    FROM cw_guild_settings
    WHERE guild_id = ?
    LIMIT 1
  `).bind(guildId).first();
}

async function markReportSent(
  env,
  settings,
  reportHour
) {
  await env.DB.prepare(`
    UPDATE cw_guild_settings

    SET last_report_hour = ?

    WHERE guild_id = ?
      AND clan_id = ?
      AND report_channel_id = ?
      AND reporting_enabled = 1
      AND (
        last_report_hour IS NULL
        OR last_report_hour < ?
      )
  `).bind(
    reportHour,
    settings.guild_id,
    settings.clan_id,
    settings.report_channel_id,
    reportHour
  ).run();
}

export async function runCWReports(env) {
  if (!env.DB) {
    throw new Error("Missing D1 database binding: DB");
  }

  const reportHour = Math.floor(
    unixNow() / REPORT_INTERVAL
  );

  const enabledServers = await env.DB.prepare(`
    SELECT *
    FROM cw_guild_settings

    WHERE reporting_enabled = 1
      AND (
        last_report_hour IS NULL
        OR last_report_hour < ?
      )

    ORDER BY clan_id, guild_id
  `).bind(reportHour).all();

  const reportCache = new Map();

  const results = [];

  for (const server of enabledServers.results) {
    const guildId = String(server.guild_id);
    const clanId = String(server.clan_id);

    try {
      if (!reportCache.has(clanId)) {
        const report = await buildCWHourlyReport(
          env,
          clanId,
          reportHour
        );

        reportCache.set(clanId, report);
      }

      const report = reportCache.get(clanId);

      if (!report) {
        results.push({
          guild_id: guildId,
          clan_id: clanId,
          status: "waiting_for_collection"
        });

        continue;
      }

      const settings = await getCurrentSettings(
        env,
        guildId
      );

      if (
        !settings ||
        Number(settings.reporting_enabled) !== 1 ||
        String(settings.clan_id) !== clanId ||
        Number(settings.last_report_hour ?? 0) >=
          reportHour
      ) {
        continue;
      }

      const message = await sendReport(
        env,
        settings,
        report
      );

      await markReportSent(
        env,
        settings,
        reportHour
      );

      results.push({
        guild_id: guildId,
        clan_id: clanId,
        status: "sent",
        message_id: message.id
      });

      console.log(
        `CW report sent to server ${guildId}`
      );

    } catch (error) {
      console.error(
        `CW report failed for ${guildId}:`,
        error
      );

      results.push({
        guild_id: guildId,
        clan_id: clanId,
        status: "error",
        error: String(error?.message ?? error)
      });
    }
  }

  return {
    status: "complete",
    report_hour: reportHour,
    eligible_servers: enabledServers.results.length,
    sent: results.filter(
      result => result.status === "sent"
    ).length,
    results
  };
}
