
const API_URL = "https://petsuniverse.org/api/public.php";
const COLLECTION_INTERVAL = 300;

function unixNow() {
  return Math.floor(Date.now() / 1000);
}

function numberValue(value, field, optional = false) {
  if (
    value === null ||
    value === undefined ||
    value === ""
  ) {
    if (optional) return null;
    throw new Error(`Missing API field: ${field}`);
  }

  const number = Number(value);

  if (!Number.isSafeInteger(number) || number < 0) {
    throw new Error(`Invalid API field: ${field}`);
  }

  return number;
}

async function fetchClan(clanId) {
  const url = new URL(API_URL);

  url.searchParams.set("r", "clan");
  url.searchParams.set("id", clanId);

  const response = await fetch(url.toString(), {
    headers: {
      Accept: "application/json",
      "Cache-Control": "no-cache"
    },
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    throw new Error(`Pets Universe HTTP ${response.status}`);
  }

  const payload = await response.json();
  const data = payload?.data ?? payload;
  const clan = data?.clan ?? payload?.clan;

  if (
    payload?.ok === false ||
    data?.ok === false ||
    !clan ||
    !Array.isArray(clan.members)
  ) {
    throw new Error("Unexpected clan API response");
  }

  if (clan.id && String(clan.id) !== String(clanId)) {
    throw new Error("API returned the wrong clan");
  }

  return clan;
}

function normalizeClan(clan) {
  const members = clan.members.map(member => {
    if (
      member.u === null ||
      member.u === undefined ||
      String(member.u).trim() === ""
    ) {
      throw new Error("Member is missing user ID");
    }

    return {
      user_id: String(member.u),
      username: String(member.n ?? ""),
      display_name: String(member.d ?? member.n ?? ""),
      points: numberValue(member.p, "member.p"),
      rubies: numberValue(member.c, "member.c"),
      payload_json: JSON.stringify({
        rank: numberValue(member.r, "member.r", true),
        joined_at: numberValue(member.j, "member.j", true)
      })
    };
  });

  const memberIds = members.map(member => member.user_id);

  if (new Set(memberIds).size !== memberIds.length) {
    throw new Error("Duplicate clan members in API response");
  }

  memberIds.sort();

  const memberCount =
    numberValue(clan.mc, "clan.mc", true) ??
    members.length;

  if (memberCount !== members.length) {
    throw new Error("Incomplete clan member list");
  }

  return {
    clan_points: numberValue(clan.points, "clan.points"),
    rubies: numberValue(clan.rubies, "clan.rubies"),
    global_rank: numberValue(
      clan.rank_global,
      "clan.rank_global",
      true
    ),
    season_rank: numberValue(
      clan.rank_season,
      "clan.rank_season",
      true
    ),
    member_count: memberCount,
    payload_json: JSON.stringify({
      name: String(clan.name ?? ""),
      tag: String(clan.tag ?? ""),
      member_ids: memberIds
    }),
    members
  };
}

function clanChanged(previous, current) {
  if (!previous) return true;

  return (
    previous.clan_points !== current.clan_points ||
    previous.rubies !== current.rubies ||
    previous.global_rank !== current.global_rank ||
    previous.season_rank !== current.season_rank ||
    previous.member_count !== current.member_count ||
    previous.payload_json !== current.payload_json
  );
}

function memberChanged(previous, current) {
  if (!previous) return true;

  return (
    previous.username !== current.username ||
    previous.display_name !== current.display_name ||
    previous.points !== current.points ||
    previous.rubies !== current.rubies ||
    previous.payload_json !== current.payload_json
  );
}

async function collectClan(env, clanId) {
  const db = env.DB;

  const rawClan = await fetchClan(clanId);
  const clan = normalizeClan(rawClan);
  const capturedAt = unixNow();

  const previousClan = await db.prepare(`
    SELECT *
    FROM cw_clan_snapshots
    WHERE clan_id = ?
    ORDER BY captured_at DESC
    LIMIT 1
  `).bind(clanId).first();

  let previousMemberIds = new Set();

  if (previousClan?.payload_json) {
    try {
      const payload = JSON.parse(previousClan.payload_json);

      previousMemberIds = new Set(
        payload.member_ids ?? []
      );
    } catch {
      previousMemberIds = new Set();
    }
  }

  const memberIds = clan.members.map(
    member => member.user_id
  );

  const previousMembersResult = await db.prepare(`
    SELECT snapshot.*
    FROM json_each(?) AS member
    JOIN cw_member_snapshots AS snapshot
      ON snapshot.id = (
        SELECT id
        FROM cw_member_snapshots
        WHERE clan_id = ?
          AND user_id = CAST(member.value AS TEXT)
        ORDER BY captured_at DESC
        LIMIT 1
      )
  `).bind(
    JSON.stringify(memberIds),
    clanId
  ).all();

  const previousMembers = new Map(
    previousMembersResult.results.map(member => [
      String(member.user_id),
      member
    ])
  );

  const statements = [];

  let clanSaved = false;
  let membersSaved = 0;

  if (clanChanged(previousClan, clan)) {
    statements.push(
      db.prepare(`
        INSERT INTO cw_clan_snapshots (
          clan_id,
          captured_at,
          clan_points,
          rubies,
          global_rank,
          season_rank,
          member_count,
          payload_json
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        clanId,
        capturedAt,
        clan.clan_points,
        clan.rubies,
        clan.global_rank,
        clan.season_rank,
        clan.member_count,
        clan.payload_json
      )
    );

    clanSaved = true;
  }

  for (const member of clan.members) {
    const previous = previousMembers.get(
      member.user_id
    );

    const newlyJoined = !previousMemberIds.has(
      member.user_id
    );

    if (
      !newlyJoined &&
      !memberChanged(previous, member)
    ) {
      continue;
    }

    statements.push(
      db.prepare(`
        INSERT INTO cw_member_snapshots (
          clan_id,
          user_id,
          username,
          display_name,
          captured_at,
          points,
          rubies,
          payload_json
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        clanId,
        member.user_id,
        member.username,
        member.display_name,
        capturedAt,
        member.points,
        member.rubies,
        member.payload_json
      )
    );

    membersSaved++;
  }

  statements.push(
    db.prepare(`
      INSERT INTO cw_collection_state (
        clan_id,
        last_points_collection_at,
        last_rubies_collection_at,
        last_success_at,
        last_error
      )
      VALUES (?, ?, ?, ?, NULL)

      ON CONFLICT(clan_id) DO UPDATE SET
        last_points_collection_at =
          excluded.last_points_collection_at,
        last_rubies_collection_at =
          excluded.last_rubies_collection_at,
        last_success_at =
          excluded.last_success_at,
        last_error = NULL
    `).bind(
      clanId,
      capturedAt,
      capturedAt,
      capturedAt
    )
  );

  await db.batch(statements);

  return {
    clan_id: clanId,
    status: "success",
    captured_at: capturedAt,
    clan_points: clan.clan_points,
    rubies: clan.rubies,
    member_count: clan.member_count,
    clan_snapshot_saved: clanSaved,
    member_snapshots_saved: membersSaved,
    unchanged_members:
      clan.member_count - membersSaved
  };
}

async function saveCollectionError(env, clanId, error) {
  const message = String(
    error?.message ?? error
  ).slice(0, 1000);

  await env.DB.prepare(`
    INSERT INTO cw_collection_state (
      clan_id,
      last_error
    )
    VALUES (?, ?)

    ON CONFLICT(clan_id) DO UPDATE SET
      last_error = excluded.last_error
  `).bind(
    clanId,
    message
  ).run();
}

export async function runCWCollector(env) {
  if (!env.DB) {
    throw new Error("Missing D1 database binding: DB");
  }

  const currentBucket = Math.floor(
    unixNow() / COLLECTION_INTERVAL
  );

  const configuredClans = await env.DB.prepare(`
    SELECT DISTINCT
      settings.clan_id,
      state.last_points_collection_at,
      state.last_rubies_collection_at
    FROM cw_guild_settings AS settings
    LEFT JOIN cw_collection_state AS state
      ON state.clan_id = settings.clan_id
    WHERE settings.clan_id IS NOT NULL
      AND settings.clan_id != ''
  `).all();

  const results = [];

  for (const entry of configuredClans.results) {
    const clanId = String(entry.clan_id);

    const pointsBucket = Math.floor(
      Number(entry.last_points_collection_at ?? 0) /
      COLLECTION_INTERVAL
    );

    const rubiesBucket = Math.floor(
      Number(entry.last_rubies_collection_at ?? 0) /
      COLLECTION_INTERVAL
    );

    if (
      pointsBucket >= currentBucket &&
      rubiesBucket >= currentBucket
    ) {
      continue;
    }

    try {
      const result = await collectClan(env, clanId);

      results.push(result);

      console.log(
        "CW collection:",
        JSON.stringify(result)
      );
    } catch (error) {
      try {
        await saveCollectionError(
          env,
          clanId,
          error
        );
      } catch (databaseError) {
        console.error(
          "Failed to save CW collection error:",
          databaseError
        );
      }

      results.push({
        clan_id: clanId,
        status: "error",
        error: String(error?.message ?? error)
      });

      console.error(
        `CW collection failed for ${clanId}:`,
        error
      );
    }
  }

  return {
    status: "complete",
    configured_clans: configuredClans.results.length,
    processed_clans: results.length,
    results
  };
}
