
const CLAN_ID = "c1iikx0cgf14";
const API_BASE = "https://petsuniverse.org/api/public.php";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/pet-image") {
      return getPetImage(url);
    }

    if (url.pathname === "/api/avatar") {
      return getAvatarImage(url);
    }

    // Live Pets Universe trading values
    if (url.pathname === "/api/values") {
      return getValues();
    }

    if (url.pathname === "/health") {
      const members = await env.DB
        .prepare("SELECT COUNT(*) AS count FROM members")
        .first();

      const hatches = await env.DB
        .prepare("SELECT COUNT(*) AS count FROM hatches")
        .first();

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
            FROM members
            ORDER BY username
          `).all(),

          env.DB.prepare(`
            SELECT
              id, user_id, username, display_name,
              pet, pretty, rarity, serial, source,
              chance, hatched_at, raw_json
            FROM hatches
            ORDER BY hatched_at DESC
            LIMIT 10000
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
        return json({
          ok: false,
          error: "Enter a valid player username."
        }, 400);
      }

      try {
        const hatchUrl = new URL(API_BASE);
        hatchUrl.searchParams.set("r", "hatches");
        hatchUrl.searchParams.set("limit", "60");
        hatchUrl.searchParams.set("kind", "pets");
        hatchUrl.searchParams.set("q", username);

        const response = await fetch(hatchUrl);

        if (!response.ok) {
          throw new Error(`Pets Universe returned HTTP ${response.status}`);
        }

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
        return json({
          ok: false,
          error: error.message
        }, 502);
      }
    }

    if (url.pathname === "/sync" && request.method === "POST") {
      if (
        !env.ADMIN_TOKEN ||
        request.headers.get("Authorization") !==
          `Bearer ${env.ADMIN_TOKEN}`
      ) {
        return json({ ok: false, error: "Unauthorized" }, 401);
      }

      try {
        return json({
          ok: true,
          ...(await collect(env))
        });
      } catch (error) {
        return json({ ok: false, error: error.message }, 500);
      }
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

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

// Fetch the actual Pets Universe values list
async function getValues() {
  try {
    const valuesUrl = new URL(API_BASE);
    valuesUrl.searchParams.set("r", "values");

    const response = await fetch(valuesUrl, {
      headers: {
        "Accept": "application/json"
      }
    });

    if (!response.ok) {
      throw new Error(
        `Pets Universe values API returned HTTP ${response.status}`
      );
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
    return json({
      ok: false,
      error: error.message
    }, 502);
  }
}

// Roblox pet thumbnail proxy
async function getPetImage(url) {
  const assetId = url.searchParams.get("assetId");

  if (!assetId || !/^\d+$/.test(assetId)) {
    return json({ ok: false, error: "Invalid asset ID." }, 400);
  }

  try {
    const thumbnailUrl = new URL(
      "https://thumbnails.roblox.com/v1/assets"
    );

    thumbnailUrl.searchParams.set("assetIds", assetId);
    thumbnailUrl.searchParams.set("returnPolicy", "PlaceHolder");
    thumbnailUrl.searchParams.set("size", "150x150");
    thumbnailUrl.searchParams.set("format", "Png");
    thumbnailUrl.searchParams.set("isCircular", "false");

    const thumbnailResponse = await fetch(thumbnailUrl);

    if (!thumbnailResponse.ok) {
      throw new Error(
        `Roblox thumbnail API returned HTTP ${thumbnailResponse.status}`
      );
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
    return json({
      ok: false,
      error: error.message
    }, 502);
  }
}

// Roblox user avatar thumbnail proxy
async function getAvatarImage(url) {
  const userId = url.searchParams.get("userId");

  if (!userId || !/^\d+$/.test(userId)) {
    return json({ ok: false, error: "Invalid Roblox user ID." }, 400);
  }

  try {
    const thumbnailUrl = new URL(
      "https://thumbnails.roblox.com/v1/users/avatar"
    );

    thumbnailUrl.searchParams.set("userIds", userId);
    thumbnailUrl.searchParams.set("size", "150x150");
    thumbnailUrl.searchParams.set("format", "Png");
    thumbnailUrl.searchParams.set("isCircular", "false");

    const thumbnailResponse = await fetch(thumbnailUrl);

    if (!thumbnailResponse.ok) {
      throw new Error(
        `Roblox avatar API returned HTTP ${thumbnailResponse.status}`
      );
    }

    const thumbnailData = await thumbnailResponse.json();
    const thumbnail = thumbnailData.data?.[0];

    if (!thumbnail?.imageUrl || thumbnail.state !== "Completed") {
      return json({
        ok: false,
        error: "Roblox avatar is not ready.",
        state: thumbnail?.state || "Unknown"
      }, 404);
    }

    return fetchRobloxImage(thumbnail.imageUrl);
  } catch (error) {
    return json({
      ok: false,
      error: error.message
    }, 502);
  }
}

// Safely fetch an image from Roblox CDN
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
    throw new Error(
      `Roblox image returned HTTP ${imageResponse.status}`
    );
  }

  return new Response(imageResponse.body, {
    status: 200,
    headers: {
      "Content-Type":
        imageResponse.headers.get("Content-Type") || "image/png",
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

  return {
    ...h,
    raw
  };
}

async function collect(env) {
  const clanResponse = await fetch(
    `${API_BASE}?r=clan&id=${CLAN_ID}`
  );

  if (!clanResponse.ok) {
    throw new Error("Clan API request failed");
  }

  const clanData = await clanResponse.json();

  if (!clanData.ok || !Array.isArray(clanData.clan.members)) {
    throw new Error("Unexpected clan API response");
  }

  let savedHatches = 0;
  const failedMembers = [];

  for (const member of clanData.clan.members) {
    const username = member.n;
    const userId = String(member.u);

    if (!username || !userId) continue;

    await env.DB.prepare(`
      INSERT INTO members (user_id, username, display_name)
      VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        username = excluded.username,
        display_name = excluded.display_name
    `).bind(
      userId,
      username,
      member.d || username
    ).run();

    try {
      const hatchUrl = new URL(API_BASE);
      hatchUrl.searchParams.set("r", "hatches");
      hatchUrl.searchParams.set("limit", "60");
      hatchUrl.searchParams.set("kind", "pets");
      hatchUrl.searchParams.set("q", username);

      const response = await fetch(hatchUrl);

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const data = await response.json();

      if (!data.ok || !Array.isArray(data.list)) {
        throw new Error("Unexpected hatch API response");
      }

      const statements = data.list
        .filter(h => h.id && Number.isFinite(Number(h.at)))
        .map(h => env.DB.prepare(`
          INSERT OR IGNORE INTO hatches (
            id, user_id, username, display_name,
            pet, pretty, rarity, serial, source,
            chance, hatched_at, raw_json
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(
          String(h.id),
          String(h.uid ?? member.u),
          h.name || username,
          h.display || member.d || username,
          h.pet ?? null,
          h.pretty ?? null,
          h.rarity ?? null,
          h.serial == null ? null : Number(h.serial),
          h.source ?? null,
          h.chance == null ? null : String(h.chance),
          Number(h.at),
          JSON.stringify(h)
        ));

      for (let i = 0; i < statements.length; i += 50) {
        const results = await env.DB.batch(
          statements.slice(i, i + 50)
        );

        savedHatches += results.reduce(
          (sum, result) => sum + (result.meta?.changes || 0),
          0
        );
      }
    } catch (error) {
      failedMembers.push({
        username,
        error: error.message
      });
    }
  }

  return {
    clan: clanData.clan.name,
    membersFound: clanData.clan.members.length,
    newHatchesSaved: savedHatches,
    failedMembers,
    completedAt: new Date().toISOString()
  };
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
