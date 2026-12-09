import { loadPlayerAvatarDataUri, renderPlayerCardPng } from "./player-card.js";

const API = "https://petsuniverse.org/api/public.php";
const DISCORD = "https://discord.com/api/v10";
const V2 = 1 << 15;
const PURPLE = 0x9B59B6;
const YELLOW = 0xF1C40F;
const PREFIX = "playerstats:";
const PAGES = ["overview", "ranks", "masteries", "more"];
const LABELS = {overview: "Overview", ranks: "Ranks", masteries: "Masteries", more: "More"};
const MASTERIES = ["Hatching", "Playtime", "Fruits", "Fishing", "Crafting", "Flowers", "Potions", "Breakables"];
const RANKS = [["Coins","CoinsInfo"],["Rubies","RubiesInfo"],["Eggs","EggsInfo"],["Secrets","SecretsInfo"],["Time played","TimeInfo"],["Moon rebirths","MoonRebirthsInfo"],["Honey flowers","HoneyFlowersTotalInfo"],["Honey bank raid","HoneyBankRaidTotalInfo"],["Honey fishing","HoneyFishTotalInfo"],["Thanksgiving treats","TgTreatsR2Info"],["Event breakables","TgBreakablesR2Info"]];

export const PLAYER_STATS_COMMAND = {
  name: "playerstats",
  description: "View a public Pets Universe player profile",
  dm_permission: false,
  options: [
    {type: 3, name: "name", description: "Roblox username", required: false, max_length: 40},
    {type: 6, name: "user", description: "Discord user with a linked Roblox account", required: false}
  ]
};

class PublicError extends Error {}
const userId = interaction => String(interaction.member?.user?.id || interaction.user?.id || "");
const validId = id => /^[1-9]\d{0,19}$/.test(String(id));
const text = content => ({type: 10, content});
function clean(value, max = 120) {
  return String(value ?? "").replace(/[\r\n\t\u0000-\u001f]/g, " ").slice(0, max).replace(/[\\`*_~|<>\[\]]/g, "\\$&");
}
function num(value) {
  return (typeof value === "number" || typeof value === "string") && String(value).trim() && Number.isFinite(Number(value)) ? Number(value) : null;
}
function fmt(value) { const n = num(value); return n === null ? "Unavailable" : n.toLocaleString("en-US", {maximumFractionDigits: 2}); }
function duration(value) { const n = num(value); return n === null || n < 0 ? "Unavailable" : `${Math.floor(n/86400)}d ${Math.floor(n%86400/3600)}h`; }
function row(components) { return {type: 1, components}; }
function button(label, id, style = 2, disabled = false) { return {type: 2, style, label, custom_id: id, disabled}; }
function container(components, color = PURPLE) { return {type: 17, accent_color: color, components}; }
function message(components, attachments = []) { return {flags: V2, components, attachments, allowed_mentions: {parse: []}}; }
function errorMessage(reason, navigation = []) {
  return message([container([text("## ⚠️ Player profile unavailable\n" + clean(reason, 1200)), ...navigation], YELLOW)]);
}
function navigation(owner, uid, page) {
  const id = (action, p) => `${PREFIX}${owner}:${uid}:${action}:${p}`;
  const pageButton = p => button(LABELS[p], id("page", p), p === page ? 1 : 2, p === page);
  return [row(PAGES.slice(0, 3).map(pageButton)),
    row([pageButton("more"), button("Refresh", id("refresh", page), 2)])];
}
function parseButton(interaction) {
  const parts = String(interaction.data?.custom_id || "").split(":");
  if (parts.length !== 5 || parts[0] !== "playerstats") return null;
  const [, owner, uid, action, page] = parts;
  if (!validId(owner) || !validId(uid) || !["page", "refresh"].includes(action) || !PAGES.includes(page)) return null;
  return {owner, uid, page};
}
export function isPlayerStatsInteraction(interaction) {
  return (interaction?.type === 2 && interaction.data?.name === PLAYER_STATS_COMMAND.name) ||
    (interaction?.type === 3 && String(interaction.data?.custom_id || "").startsWith(PREFIX));
}

async function getApi(params) {
  const url = new URL(API);
  url.search = new URLSearchParams(params).toString();
  const response = await fetch(url, {headers: {Accept: "application/json"}, signal: AbortSignal.timeout(10000), cache: "no-store"});
  if (response.status === 429) throw new PublicError("Pets Universe is rate limiting requests. Try again shortly.");
  if (response.status === 404 && params.r === "player") throw new PublicError("Player not found or their statistics are private.");
  if (!response.ok) throw new PublicError("Pets Universe is temporarily unavailable. Try again shortly.");
  const data = await response.json();
  if (data?.off) throw new PublicError("Player statistics are temporarily disabled by Pets Universe.");
  return data;
}
async function lookupName(name) {
  if (!/^[A-Za-z0-9_]{2,40}$/.test(name)) throw new PublicError("Enter an exact Roblox username.");
  const data = await getApi({r: "players", q: name});
  if (!data?.ok || !Array.isArray(data.list)) throw new PublicError("Player search is temporarily unavailable.");
  const match = data.list.find(p => String(p.name || "").toLowerCase() === name.toLowerCase());
  if (!match || !validId(match.uid)) throw new PublicError("Player not found or their statistics are private.");
  return String(match.uid);
}
async function resolveTarget(interaction, env) {
  const options = interaction.data?.options || [];
  const name = String(options.find(o => o.name === "name")?.value || "").trim();
  const selected = String(options.find(o => o.name === "user")?.value || "");
  if (!selected) {
    if (!name) throw new PublicError("Enter a Roblox username or select a linked Discord user.");
    return lookupName(name);
  }
  if (!validId(selected) || !env.DB) throw new PublicError("Linked account lookup is unavailable. Use the name option instead.");
  // Read only. Use existing global link records, as the other stats commands do.
  const result = await env.DB.prepare("SELECT user_id, username FROM discord_links WHERE discord_id = ? ORDER BY linked_at ASC").bind(selected).all();
  const links = [...new Map((result.results || []).filter(r => validId(r.user_id)).map(r => [String(r.user_id), r])).values()];
  if (!links.length) throw new PublicError("That Discord user has no linked account. Use the name option instead.");
  if (name) {
    const match = links.find(r => String(r.username).toLowerCase() === name.toLowerCase());
    if (!match) throw new PublicError("That username is not linked to the selected Discord user.");
    return String(match.user_id);
  }
  if (links.length > 1) throw new PublicError("That user has multiple linked Roblox accounts. Add the name option to select one.");
  return String(links[0].user_id);
}
async function getProfile(uid) {
  const data = await getApi({r: "player", id: uid});
  if (data?.player?.private) throw new PublicError("This player has enabled private statistics.");
  if (!data?.ok || !data.player || String(data.player.uid) !== uid || !data.player.stats || typeof data.player.stats !== "object" || Array.isArray(data.player.stats)) {
    throw new PublicError("Player not found or their statistics are unavailable.");
  }
  return data;
}
function fallbackLines(data, page) {
  const p = data.player, s = p.stats;
  if (page === "ranks") return RANKS.map(([label, key]) => [label, num(p.ranks?.[key]) > 0 ? "#" + fmt(p.ranks[key]) : "Unranked / unavailable"]);
  if (page === "masteries") return MASTERIES.map(key => [key, num(s._ms?.[key]) === null ? "Unavailable" : num(s._ms[key]) >= 150 ? "MAX" : fmt(s._ms[key]) + " / 150"]);
  if (page === "more") return [["Fishing catches",fmt(s.ItemsFished)],["Fishing luck",fmt(s.FishingLuck)],["Fruits destroyed",fmt(s.FruitsDestroyed)],["VIP chests opened",fmt(s.VIPChestOpened)],["Special upgrades",fmt(s.SpecialUpgradesOwned)],["Playtime gifts",fmt(s.PlaytimeGiftsClaimed)],["Chests destroyed",fmt(s.ChestsDestroyed)],["Upgrades bought",fmt(s.UpgradesBought)],["Bosses defeated",fmt(s.BossesDefeated)],["Mythics hatched",fmt(s.MythicsHatched)],["Exotics hatched",fmt(s.ExoticsHatched)],["Exclusives hatched",fmt(s.ExclusiveHatched)]];
  return [["Total value (RAP)",fmt(s.TotalRAP)],["Uniques hatched",fmt(s.UniqueHatched)],["Eggs opened",fmt(s.TotalEggs)],["Coins",fmt(s.TotalCoins)],["Rubies",fmt(s.TotalRubies)],["Gems",fmt(s.TotalGems)],["Item luck",num(s.ItemLuckBonus) === null ? "Unavailable" : fmt(num(s.ItemLuckBonus)*100)+"%"],["Time played",duration(s.TotalTime)],["Breakables",fmt(s.TotalBreakables)],["Rebirths",fmt(s.Rebirths)]];
}
function profileDescription(data, page) {
  return `${data.player.display || data.player.name}: ${LABELS[page]}. ` + fallbackLines(data, page).map(([l,v]) => `${l}: ${v}`).join("; ");
}
function fallback(data, owner, uid, page) {
  const p = data.player;
  const title = `## ${clean(p.display || p.name)} — ${LABELS[page]}\n@${clean(p.name)}${data.clan?.tag ? ` • [${clean(data.clan.tag)}]` : ""}`;
  const values = fallbackLines(data, page).map(([l,v]) => `**${l}:** ${clean(v)}`).join("\n");
  return message([container([text(title), {type:14,divider:true,spacing:1}, text(values), ...navigation(owner,uid,page), text("-# Image unavailable • Showing text statistics instead")])]);
}
async function editOriginal(interaction, env, payload, png = null) {
  const app = interaction.application_id || env.DISCORD_APPLICATION_ID;
  const url = `${DISCORD}/webhooks/${app}/${interaction.token}/messages/@original`;
  let body, headers;
  if (png) {
    body = new FormData();
    body.append("payload_json", JSON.stringify(payload));
    body.append("files[0]", new Blob([png], {type: "image/png"}), "player-card.png");
  } else {
    body = JSON.stringify(payload);
    headers = {"Content-Type":"application/json"};
  }
  const response = await fetch(url, {method:"PATCH", body, headers, signal:AbortSignal.timeout(15000)});
  if (!response.ok) {
    console.error("Player stats response rejected:", response.status, (await response.text()).slice(0,400));
    throw new Error(`Discord rejected response (${response.status})`);
  }
}
async function showProfile(interaction, env, buttonState = null) {
  const owner = userId(interaction);
  let uid = buttonState?.uid, page = buttonState?.page || "overview", data;
  try {
    if (!uid) uid = await resolveTarget(interaction,env);
    // Recheck the public profile every time, including on every page switch.
    data = await getProfile(uid);
  } catch (error) {
    if (!(error instanceof PublicError)) console.error("Player stats lookup failed:", String(error?.message || error));
    // Clear the previous image if the profile is no longer public or accessible.
    const reason = error instanceof PublicError ? error.message : "Unable to retrieve player statistics. Try again shortly.";
    await editOriginal(interaction,env,errorMessage(reason, uid ? navigation(owner,uid,page) : []));
    return;
  }
  try {
    const avatar = await loadPlayerAvatarDataUri(uid);
    const png = await renderPlayerCardPng(data,page,avatar);
    if (!(png instanceof Uint8Array) || !png.length || png.length > 8_000_000) throw new Error("Invalid rendered image");
    const description = profileDescription(data,page).slice(0,1024);
    const payload = message([container([
      {type:12,items:[{media:{url:"attachment://player-card.png"},description}]},
      ...navigation(owner,uid,page)
    ])], [{id:0,filename:"player-card.png",description}]);
    await editOriginal(interaction,env,payload,png);
  } catch (error) {
    console.error("Player card image failed:", String(error?.message || error));
    await editOriginal(interaction,env,fallback(data,owner,uid,page));
  }
}
export function handlePlayerStatsInteraction(interaction, env, ctx) {
  // The merged entry point must verify Discord's signature before calling this.
  if (interaction.type === 3) {
    const state = parseButton(interaction);
    // Acknowledge other users silently; never change someone else's card.
    if (!state || userId(interaction) !== state.owner) return Response.json({type:6});
    ctx.waitUntil(showProfile(interaction,env,state).catch(e=>console.error("Player page update failed:",String(e?.message||e))));
    return Response.json({type:6});
  }
  if (!interaction.guild_id || !validId(userId(interaction))) return Response.json({type:4,data:errorMessage("Use this command inside a Discord server.")});
  ctx.waitUntil(showProfile(interaction,env).catch(e=>console.error("Player stats command failed:",String(e?.message||e))));
  return Response.json({type:5});
}
