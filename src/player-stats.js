import { Resvg, initWasm } from "@resvg/resvg-wasm";
import wasmModule from "@resvg/resvg-wasm/index_bg.wasm";
import regularFont from "@expo-google-fonts/inter/400Regular/Inter_400Regular.ttf";
import boldFont from "@expo-google-fonts/inter/700Bold/Inter_700Bold.ttf";


// Card renderer: isolated scope preserves the original implementation.
const { buildPlayerCardSvg, loadPlayerAvatarDataUri, renderPlayerCardPng, buildCombinedCardSvg, renderCombinedCardPng, multisRows } = (() => {
// Pets Universe player cards: SVG design, avatar loading and PNG rendering.
// No D1 access.




const W = 900;
const C = {bg:'#17131d', panel:'#201b2a', tile:'#2b2039', muted:'#ada8b5', accent:'#d2adf6', light:'#faf9fd', line:'#42354e', active:'#2b2b2d'};
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
function n(v) { return (typeof v==='number'||typeof v==='string') && String(v).trim()!=='' && Number.isFinite(Number(v)) ? Number(v):null; }
function full(v) { const a=n(v); return a===null?'—':a.toLocaleString('en-US',{maximumFractionDigits:2}); }
function compact(v) { const a=n(v); if(a===null)return '—'; for(const [d,u] of [[1e33,'Dc'],[1e30,'No'],[1e27,'Oc'],[1e24,'Sp'],[1e21,'Sx'],[1e18,'Qn'],[1e15,'Qd'],[1e12,'T'],[1e9,'B'],[1e6,'M'],[1e3,'K']]) if(Math.abs(a)>=d)return `${(a/d).toLocaleString('en-US',{maximumFractionDigits:2})}${u}`; return full(a); }
function duration(v) { const a=n(v); return a===null||a<0?'—':`${Math.floor(a/86400)}d ${Math.floor(a%86400/3600)}h`; }
function percent(v) { const a=n(v); return a===null?'—':`${a>=0?'+':''}${full(a*100)}%`; }
function mult(v) { return n(v)===null?'—':`${full(v)}x`; }
function rank(v) { return n(v)>0?`#${full(v)}`:'—'; }
function trim(v,max=30) { const s=Array.from(String(v??'')).map(c=>/[\u0000-\u001f]/.test(c)?' ':c); return s.length>max?s.slice(0,max-1).join('')+'…':s.join(''); }
function rect(x,y,w,h,fill,rx=22) { return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${fill}"/>`; }
function text(x,y,value,size=34,fill=C.light,weight=500,anchor='start') { return `<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${esc(value)}</text>`; }
// Small original vector icons work without an emoji font in server renderers.
const icons={
  coin:'<circle cx="20" cy="20" r="18" fill="#efb936" stroke="#ffe49b" stroke-width="2"/><circle cx="20" cy="20" r="13" fill="none" stroke="#fff0ad"/><path d="M10 15L20 9 30 15ZM11 29H29M14 17V26M20 17V26M26 17V26" stroke="#fff3b7" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  ruby:'<path d="M5 8H35L39 18 20 37 1 18Z" fill="#dd536c"/><path d="M5 8L12 18 20 8 28 18 35 8M1 18H39M12 18L20 37 28 18" fill="none" stroke="#ff9eae" stroke-width="1.7"/>',
  gem:'<path d="M20 2L36 12 33 31 20 38 6 29 4 12Z" fill="#9764d8"/><path d="M20 2L20 38M4 12L20 18 36 12M6 29L20 18 33 31" fill="none" stroke="#d5b9ff" stroke-width="2"/>',
  luck:'<g fill="#89bf52"><path d="M20 18C-2 17 3 0 15 5L20 15C24 -2 39 5 35 15L23 20C40 22 38 38 27 35L20 25C14 41 0 33 5 23Z"/><path d="M20 21L17 39" stroke="#a4cd69" stroke-width="3"/></g>',
  egg:'<path d="M20 2C29 2 37 18 35 28C33 41 7 41 5 28C3 18 11 2 20 2Z" fill="#f2a25f"/><path d="M12 16Q8 23 10 29" fill="none" stroke="#ffe2ad" stroke-width="3" stroke-linecap="round"/>',
  clock:'<circle cx="20" cy="22" r="16" fill="#e2e8ef" stroke="#a1b1c2" stroke-width="2"/><path d="M20 12V22L27 25M16 2H24M20 2V6" stroke="#7c8998" stroke-width="2.5" fill="none" stroke-linecap="round"/>',
  break:'<path d="M20 0L23 12 36 3 30 16 40 20 28 24 35 38 22 30 18 40 14 28 1 36 8 23 0 18 12 14 4 2 17 12Z" fill="#ff9d42"/><path d="M19 8L23 16 32 13 27 22 31 29 22 26 17 33 15 24 7 20 16 16Z" fill="#ffdf79"/>',
  rebirth:'<rect x="2" y="2" width="36" height="36" rx="8" fill="#6999ae"/><path d="M8 15H27L22 10M32 25H13L18 30" stroke="#eff9ff" stroke-width="3" fill="none" stroke-linecap="round" stroke-linejoin="round"/>',
  rank:'<path d="M8 4H32V16C32 26 8 26 8 16ZM20 25V34M10 36H30M8 8H3V15L8 20M32 8H37V15L32 20" fill="none" stroke="#f3c65e" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>',
  more:'<circle cx="7" cy="20" r="4" fill="#c39ee7"/><circle cx="20" cy="20" r="4" fill="#c39ee7"/><circle cx="33" cy="20" r="4" fill="#c39ee7"/>'
};
function icon(key,x,y){return `<g transform="translate(${x} ${y})">${icons[key]||icons.more}</g>`;}
// Keep each page short enough to remain readable in Discord's mobile media viewer.
const GRID_TOP = 374;
const GRID_STEP = 132;
const PAGE_LABELS = {overview:'Overview', ranks:'Global rankings', masteries:'Masteries', multis:'Multis', more:'More statistics'};
function tile(x,y,w,h,label,value,hero=false,key=null) {
  const v=trim(value,25);
  const labelText=trim(label,hero?22:27);
  const available=w-(key?80:44);
  const labelSize=Math.min(hero?31:32, Math.floor(available / Math.max(1,labelText.length*0.56)));
  const valueSize=Math.min(hero?49:46, Math.floor((w-44) / Math.max(1,v.length*0.62)));
  return rect(x,y,w,h,hero?C.tile:C.panel,19)
    +(key?icon(key,x+22,y+13):'')
    +text(x+(key?76:22),y+46,labelText,labelSize,C.muted,400)
    +text(x+22,y+h-23,v,valueSize,hero?C.accent:C.light,700);
}
function avatar(p,uri){
  const x=30,y=26,d=116;
  let a=rect(x,y,d,d,'#30243e',d/2);
  if(typeof uri==='string'&&/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(uri)&&uri.length<2_000_000){
    a+=`<image xlink:href="${esc(uri)}" x="${x}" y="${y}" width="${d}" height="${d}" clip-path="url(#avatar)" preserveAspectRatio="xMidYMid slice"/>`;
  }else{
    a+='<g stroke="#bf8cf0" stroke-width="6" stroke-linecap="round" fill="none"><circle cx="88" cy="69" r="14"/><path d="M63 113C63 84 113 84 113 113"/></g>';
  }
  return a;
}
function shell(p,clan,page,height,content,avatarUri){
  const tag=clan?.tag?`[${clan.tag}]`:p.clan?`[${p.clan}]`:'';
  const name=trim(p.display||p.name||'Player',23);
  const clanText=trim(`${clan?.name||''} ${tag}`.trim()||p.title||'Pets Universe',38);
  const s=p.stats;
  const hero=[['Total value',compact(s.TotalRAP)],['Uniques hatched',full(s.UniqueHatched)],['Eggs opened',compact(s.TotalEggs)]];
  const nameSize=Math.min(54,Math.floor(686/Math.max(1,name.length*0.60)));
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W}" height="${height}" viewBox="0 0 ${W} ${height}">
  <defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#100e16"/><stop offset=".15" stop-color="${C.bg}"/><stop offset="1" stop-color="${C.bg}"/></linearGradient><clipPath id="avatar"><circle cx="88" cy="84" r="58"/></clipPath></defs>
  <rect width="900" height="${height}" rx="28" fill="url(#bg)"/>
  <g font-family="Inter, DejaVu Sans, sans-serif">${avatar(p,avatarUri)}
  ${text(168,72,name,nameSize,C.light,700)}
  ${text(168,111,'@'+trim(p.name||'Unknown',29),30,C.muted,400)}
  ${text(168,147,clanText,28,C.accent,450)}
  ${hero.map(([l,v],i)=>tile(30+i*289,174,269,132,l,v,true)).join('')}
  ${text(30,353,PAGE_LABELS[page],32,C.accent,650)}
  ${content}<path d="M30 ${height-56}H875" stroke="${C.line}" stroke-width="2"/>
  ${text(30,height-20,'Pets Universe • Player Statistics',26,C.muted,400)}</g></svg>`;
}
const MASTERIES=['Hatching','Playtime','Fruits','Fishing','Crafting','Flowers','Potions','Breakables'];
const RANKS=[['Coins','CoinsInfo','coin'],['Rubies','RubiesInfo','ruby'],['Eggs','EggsInfo','egg'],['Secrets','SecretsInfo','rank'],['Time played','TimeInfo','clock'],['Moon rebirths','MoonRebirthsInfo','rebirth'],['Honey flowers','HoneyFlowersTotalInfo','rank'],['Honey bank raid','HoneyBankRaidTotalInfo','rank'],['Honey fishing','HoneyFishTotalInfo','rank'],['Thanksgiving treats','TgTreatsR2Info','rank'],['Event breakables','TgBreakablesR2Info','break']];
function grid(rows){return rows.map(([l,v,k],i)=>tile(30+(i%2)*434,GRID_TOP+Math.floor(i/2)*GRID_STEP,412,120,l,v,false,k)).join('');}
// Share the same labels and formatting between the image and text fallback.
function multisRows(s) {
  return [
    ['Luck',mult(s.LuckMultiplier),'luck'],
    ['Secret luck',mult(s.SecretLuckMultiplier),'luck'],
    ['Hatch speed',full(s.HatchSpeed),'egg'],
    ['Coins',mult(s.CoinsMultiplier),'coin'],
    ['Gems',mult(s.GemsMultiplier),'gem'],
    ['Rubies',mult(s.RubiesMultiplier),'ruby'],
    ['Item luck',percent(s.ItemLuckBonus),'luck'],
    ['Pet damage',mult(s.PetDamageMultiplier),'break']
  ];
}
function buildPlayerCardSvg(data,page='overview',avatarDataUri=''){
  const p=data?.player;if(!data?.ok||!p||p.private||!p.stats||typeof p.stats!=='object')throw new Error('Public player profile required');const s=p.stats;let a='',height=GRID_TOP+4*GRID_STEP+66;
  if(page==='overview'){
    a=grid([['Coins',compact(s.TotalCoins),'coin'],['Rubies',compact(s.TotalRubies),'ruby'],['Gems',compact(s.TotalGems),'gem'],['VIP chests opened',full(s.VIPChestOpened),'more'],['Eggs opened',compact(s.TotalEggs),'egg'],['Time played',duration(s.TotalTime),'clock'],['Breakables',compact(s.TotalBreakables),'break'],['Rebirths',full(s.Rebirths),'rebirth']]);
  }else if(page==='masteries'){
    const ms=s._ms||{};const keys=[...new Set([...MASTERIES,...Object.keys(ms)])].filter(k=>n(ms[k])!==null).slice(0,20);
    if(!keys.length){a=text(30,GRID_TOP+40,'No public mastery data available.',32,C.muted);height=GRID_TOP+140;}
    else{a=keys.map((k,i)=>{const level=Math.max(0,Math.floor(n(ms[k])));const y=GRID_TOP+i*70;return text(30,y+29,trim(k),31,C.light,500)+text(875,y+29,level>=150?'MAX':`${level} / 150`,29,C.accent,600,'end')+rect(30,y+43,845,10,C.line,6)+(level>0?rect(30,y+43,Math.min(1,level/150)*845,10,'#b67ce8',6):'');}).join('');height=GRID_TOP+keys.length*70+66;}
  }else if(page==='ranks'){
    const rows=RANKS.filter(([,k])=>p.ranks?.[k]!=null).map(([l,k,ic])=>[l,rank(p.ranks[k]),ic]);if(!rows.length)rows.push(['Rankings','Unavailable','rank']);a=grid(rows);height=GRID_TOP+Math.ceil(rows.length/2)*GRID_STEP+66;
  }else if(page==='multis'){
    a=grid(multisRows(s));
  }else if(page==='more'){
    const rows=[['Fishing catches',compact(s.ItemsFished),'more'],['Fruits destroyed',compact(s.FruitsDestroyed),'break'],['Special upgrades',full(s.SpecialUpgradesOwned),'more'],['Playtime gifts',full(s.PlaytimeGiftsClaimed),'clock'],['Chests destroyed',full(s.ChestsDestroyed),'break'],['Upgrades bought',full(s.UpgradesBought),'more'],['Bosses defeated',full(s.BossesDefeated),'break'],['Mythics hatched',full(s.MythicsHatched),'egg'],['Exotics hatched',full(s.ExoticsHatched),'egg'],['Exclusives hatched',full(s.ExclusiveHatched),'egg']];a=grid(rows);height=GRID_TOP+Math.ceil(rows.length/2)*GRID_STEP+66;
  }else throw new Error('Unknown graphical profile page');
  return shell(p,data.clan,page,height,a,avatarDataUri);
}

const PAGES = new Set(["overview", "ranks", "masteries", "multis", "more"]);
const MAX_AVATAR_BYTES = 250000;
let initialization;

async function initializeRenderer() {
  if (!initialization) {
    initialization = initWasm(wasmModule).catch(error => {
      initialization = undefined;
      throw error;
    });
  }
  await initialization;
}

function trustedRobloxCdn(url) {
  return url.protocol === "https:" && !url.username && !url.password && !url.port &&
    (url.hostname === "rbxcdn.com" || url.hostname.endsWith(".rbxcdn.com"));
}

async function getThumbnailImage(imageUrl) {
  let url = new URL(imageUrl);
  for (let hop = 0; hop < 3; hop++) {
    if (!trustedRobloxCdn(url)) throw new Error("Unexpected thumbnail CDN host");
    const response = await fetch(url, {
      signal: AbortSignal.timeout(3500), redirect: "manual",
      headers: {Accept: "image/png,image/jpeg;q=0.9"}
    });
    if ([301,302,303,307,308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new Error("Thumbnail redirect missing location");
      url = new URL(location,url);
      continue;
    }
    if (!response.ok) throw new Error(`Thumbnail image HTTP ${response.status}`);
    if (Number(response.headers.get("content-length")) > MAX_AVATAR_BYTES) throw new Error("Thumbnail too large");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!bytes.length || bytes.length > MAX_AVATAR_BYTES) throw new Error("Invalid thumbnail size");
    // Check actual image bytes rather than relying on the CDN Content-Type header.
    const png = bytes.length >= 8 && [137,80,78,71,13,10,26,10].every((v,i)=>bytes[i]===v);
    const jpeg = bytes.length >= 3 && bytes[0]===255 && bytes[1]===216 && bytes[2]===255;
    if (!png && !jpeg) throw new Error("Thumbnail is not a PNG or JPEG");
    let binary = "";
    for (let i=0;i<bytes.length;i+=8192) binary += String.fromCharCode(...bytes.subarray(i,i+8192));
    return `data:image/${png?"png":"jpeg"};base64,${btoa(binary)}`;
  }
  throw new Error("Too many thumbnail redirects");
}

async function loadPlayerAvatarDataUri(userId) {
  const id = String(userId ?? "");
  if (!/^\d{1,20}$/.test(id)) return "";
  // Prefer a headshot inside the circular profile tile. Fall back to the full avatar.
  for (const kind of ["avatar-headshot", "avatar"]) {
    try {
      const url = new URL(`https://thumbnails.roblox.com/v1/users/${kind}`);
      url.search = new URLSearchParams({userIds:id,size:"150x150",format:"Png",isCircular:"false"}).toString();
      const response = await fetch(url, {signal:AbortSignal.timeout(3500),headers:{Accept:"application/json"}});
      if (!response.ok) throw new Error(`Thumbnail API HTTP ${response.status}`);
      const result = await response.json();
      const thumbnail = result.data?.find(entry=>String(entry.targetId)===id);
      if (thumbnail?.state !== "Completed" || !thumbnail.imageUrl) throw new Error(`Thumbnail state: ${thumbnail?.state || "missing"}`);
      const uri = await getThumbnailImage(thumbnail.imageUrl);
      console.log(`Player avatar loaded (${kind})`);
      return uri;
    } catch (error) {
      console.warn(`Player avatar ${kind} unavailable: ${String(error?.message || error).slice(0,200)}`);
    }
  }
  return "";
}

function buildCombinedCardSvg(model) {
  const height = 190 + Math.ceil(model.metrics.length / 2) * 132 + 118;
  const heading = trim(model.name || 'Discord user', 28);
  const size = Math.min(50, Math.floor(840 / Math.max(1, heading.length * 0.6)));
  const tiles = model.metrics.map((m,i) => tile(30+(i%2)*434, 190+Math.floor(i/2)*132, i === model.metrics.length - 1 && model.metrics.length % 2 === 1 ? 846 : 412,120,
    m.label, m.value === null ? '—' : compact(m.value), i<2,m.icon)).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="${height}" viewBox="0 0 900 ${height}">
  <rect width="900" height="${height}" rx="28" fill="${C.bg}"/>
  <g font-family="Inter, DejaVu Sans, sans-serif">
  ${text(30,65,heading,size,C.light,700)}
  ${text(30,111,'Combined account statistics',34,C.accent,600)}
  ${text(30,155,`${model.included} / ${model.total} linked public profiles included`,28,C.muted,400)}
  ${tiles}<path d="M30 ${height-105}H875" stroke="${C.line}" stroke-width="2"/>
  ${text(30,height-72,'Uniques are summed counts, not distinct pet types.',24,C.muted,400)}
  ${text(30,height-40,'Recorded secrets = bot history only.',24,C.muted,400)}
  ${text(30,height-10,'— = unavailable / missing data',22,C.muted,400)}</g></svg>`;
}
async function renderCombinedCardPng(model) { return renderSvgPng(buildCombinedCardSvg(model)); }
async function renderPlayerCardPng(data, page = "overview", avatarDataUri = "") {
  if (!PAGES.has(page)) throw new Error("Unknown player card page");
  return renderSvgPng(buildPlayerCardSvg(data, page, avatarDataUri));
}
async function renderSvgPng(svg) {
  await initializeRenderer();
  const renderer = new Resvg(svg, {
    fitTo: { mode: "width", value: 720 },
    font: {
      fontBuffers: [new Uint8Array(regularFont), new Uint8Array(boldFont)],
      defaultFontFamily: "Inter",
      sansSerifFamily: "Inter"
    }
  });
  let image;
  try {
    image = renderer.render();
    return new Uint8Array(image.asPng());
  } finally {
    image?.free();
    renderer.free();
  }
}
  return { buildPlayerCardSvg, loadPlayerAvatarDataUri, renderPlayerCardPng, buildCombinedCardSvg, renderCombinedCardPng, multisRows };
})();

export { buildPlayerCardSvg, loadPlayerAvatarDataUri, renderPlayerCardPng, buildCombinedCardSvg };

// Player statistics interactions.
const API = "https://petsuniverse.org/api/public.php";
const DISCORD = "https://discord.com/api/v10";
const V2 = 1 << 15;
const PURPLE = 0x9B59B6;
const YELLOW = 0xF1C40F;
const PREFIX = "playerstats:";
const PAGES = ["overview", "ranks", "masteries", "multis", "more"];
const LABELS = {overview: "Overview", ranks: "Ranks", masteries: "Masteries", multis: "Multis", more: "More"};
const MASTERIES = ["Hatching", "Playtime", "Fruits", "Fishing", "Crafting", "Flowers", "Potions", "Breakables"];
const RANKS = [["Coins","CoinsInfo"],["Rubies","RubiesInfo"],["Eggs","EggsInfo"],["Secrets","SecretsInfo"],["Time played","TimeInfo"],["Moon rebirths","MoonRebirthsInfo"],["Honey flowers","HoneyFlowersTotalInfo"],["Honey bank raid","HoneyBankRaidTotalInfo"],["Honey fishing","HoneyFishTotalInfo"],["Thanksgiving treats","TgTreatsR2Info"],["Event breakables","TgBreakablesR2Info"]];

export const PLAYER_STATS_COMMAND = {
  name: "playerstats",
  description: "View a public Pets Universe player profile",
  dm_permission: false,
  options: [
    {type: 3, name: "name", description: "Roblox or Discord username; select a linked account", required: false, max_length: 100, autocomplete: true},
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
    row([...PAGES.slice(3).map(pageButton), button("Refresh", id("refresh", page), 2)])];
}
function parseButton(interaction) {
  const parts = String(interaction.data?.custom_id || "").split(":");
  if (parts.length !== 5 || parts[0] !== "playerstats") return null;
  const [, owner, uid, action, page] = parts;
  if (!validId(owner) || !validId(uid) || !["page", "refresh"].includes(action) || !PAGES.includes(page)) return null;
  return {owner, uid, page};
}
export function isPlayerStatsInteraction(interaction) {
  return (interaction?.type === 2 && [PLAYER_STATS_COMMAND.name, COMBINED_STATS_COMMAND.name].includes(interaction.data?.name)) ||
    (interaction?.type === 3 && [PREFIX, COMBINED_PREFIX].some(prefix => String(interaction.data?.custom_id || "").startsWith(prefix)));
}

async function getApi(params, signal = AbortSignal.timeout(10000)) {
  const url = new URL(API);
  url.search = new URLSearchParams(params).toString();
  const response = await fetch(url, {headers: {Accept: "application/json"}, signal, cache: "no-store"});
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
// Shared smart account lookup. No persistent cache, new tables or game API
// requests while typing. The Discord search is limited to the invoking guild.
const SMART_CLAN_COMMANDS = new Set(["rank", "hourly", "stats", "rubies", "daily"]);
const SMART_ALL_COMMANDS = new Set(["rarest-pull", "hatch-stats"]);
const SMART_NAME_COMMANDS = new Set(["playerstats", "hatches", "rarest-pull", "hatch-stats", "unlink", ...SMART_CLAN_COMMANDS]);
const SMART_NAME_PATTERN = /^[A-Za-z0-9_]{2,40}$/;
const SMART_ALL_PREFIX = "~all:";
const smartLower = value => String(value ?? "").trim().toLowerCase();
function smartOption(interaction, name) { return interaction.data?.options?.find(o => o.name === name); }
function smartSearchText(value) { return String(value ?? "").trim().replace(/^@/, "").slice(0, 100); }
function smartRows(result) { return (result?.results || []).filter(r => validId(r.user_id) && String(r.username || "").trim()); }
function smartOwner(interaction) { return String(smartOption(interaction,"user")?.value || ""); }
function smartMemberLabel(member) { return String(member?.user?.username || member?.nick || member?.user?.global_name || "Discord user"); }
function smartMemberNames(member) { return [member?.user?.username, member?.nick, member?.user?.global_name].map(smartLower).filter(Boolean); }
async function smartDiscordMembers(interaction, env, query, exact = false) {
  const guild = String(interaction.guild_id || "");
  if (!env.DISCORD_BOT_TOKEN || !validId(guild) || query.length < 2) return [];
  try {
    const url = new URL(`${DISCORD}/guilds/${guild}/members/search`);
    url.searchParams.set("query",query); url.searchParams.set("limit","25");
    const response = await fetch(url,{headers:{Authorization:`Bot ${env.DISCORD_BOT_TOKEN}`},signal:AbortSignal.timeout(exact ? 1500 : 900)});
    if (!response.ok) return [];
    const body = await response.json();
    if (!Array.isArray(body)) return [];
    return body.filter(m=>validId(m?.user?.id) && !m.user.bot && (!exact || smartMemberNames(m).includes(smartLower(query))));
  } catch { return []; }
}
async function smartScopeRows(interaction,env,query,discordIds,exact = false) {
  if (!env.DB) return [];
  const command = String(interaction.data?.name || "");
  const guild = String(interaction.guild_id || "");
  const owner = smartOwner(interaction);
  const q = smartLower(query);
  const ids = JSON.stringify(discordIds.filter(validId));
  const filter = exact ? "LOWER(username) = ?" : "INSTR(LOWER(username), ?) > 0";
  if (command === "unlink") {
    if (!validId(guild) || !validId(userId(interaction))) return [];
    const result = await env.DB.prepare(`SELECT user_id, username, discord_id FROM hatch_guild_subscriptions
      WHERE guild_id = ? AND discord_id = ? AND (${filter} OR discord_id IN (SELECT value FROM json_each(?)))
      ORDER BY username COLLATE NOCASE LIMIT 100`).bind(guild,userId(interaction),q,ids).all();
    return smartRows(result);
  }
  if (SMART_CLAN_COMMANDS.has(command)) {
    if (!validId(guild)) return [];
    const result = await env.DB.prepare(`WITH current_clan AS (
        SELECT s.clan_id, s.payload_json, c.last_success_at AS captured_at FROM cw_guild_settings g
        JOIN cw_collection_state c ON c.clan_id=g.clan_id
        JOIN cw_clan_snapshots s ON s.id=(SELECT id FROM cw_clan_snapshots
          WHERE clan_id=g.clan_id AND captured_at<=c.last_success_at ORDER BY captured_at DESC,id DESC LIMIT 1)
        WHERE g.guild_id=? LIMIT 1
      ), eligible AS (
        SELECT m.user_id,m.username,m.display_name,l.discord_id FROM current_clan c
        JOIN json_each(c.payload_json,'$.member_ids') j
        JOIN cw_member_snapshots m ON m.id=(SELECT id FROM cw_member_snapshots WHERE clan_id=c.clan_id
          AND user_id=CAST(j.value AS TEXT) AND captured_at<=c.captured_at ORDER BY captured_at DESC,id DESC LIMIT 1)
        LEFT JOIN discord_links l ON l.user_id=m.user_id
      ) SELECT * FROM eligible WHERE (?='' OR discord_id=?) AND
        (${filter} OR ${exact ? "LOWER(display_name) = ?" : "INSTR(LOWER(display_name), ?) > 0"} OR discord_id IN (SELECT value FROM json_each(?)))
        ORDER BY username COLLATE NOCASE LIMIT 100`).bind(guild,owner,owner,q,q,ids).all();
    return smartRows(result);
  }
  const result = await env.DB.prepare(`SELECT user_id,username,discord_id FROM discord_links
    WHERE (?='' OR discord_id=?) AND (${filter} OR discord_id IN (SELECT value FROM json_each(?)))
    ORDER BY username COLLATE NOCASE LIMIT 100`).bind(owner,owner,q,ids).all();
  return smartRows(result);
}
function smartDistinct(rows) {
  return [...new Map(rows.map(r=>[String(r.user_id),r])).values()];
}
function smartChoiceLabel(value) { return Array.from(String(value).replace(/[\u0000-\u001f]/g," ")).slice(0,100).join(""); }
export function isSmartNameInteraction(interaction) {
  return interaction?.type === 4 && SMART_NAME_COMMANDS.has(interaction.data?.name) &&
    ["name","username"].includes(interaction.data?.options?.find(o=>o.focused)?.name);
}
export async function smartAccountChoices(interaction,env) {
  const command = String(interaction.data?.name || "");
  const focused = interaction.data?.options?.find(o=>o.focused);
  const raw = String(focused?.value || "").trim();
  const query = smartSearchText(raw), q = smartLower(query);
  const owner = smartOwner(interaction);
  if (!SMART_NAME_COMMANDS.has(command) || !focused || !["name","username"].includes(focused.name)) return [];
  if (!query && !owner && command!=="unlink") return [];
  // Avoid suggesting other users' accounts for destructive commands.
  const members = owner || !query ? [] : await smartDiscordMembers(interaction,env,query);
  const matchingOwners = new Map(members.map(m=>[String(m.user.id),smartMemberLabel(m)]));
  if (owner && validId(owner)) matchingOwners.set(owner,"");
  const rows = smartDistinct(await smartScopeRows(interaction,env,query,[...matchingOwners.keys()]));
  rows.sort((a,b)=>{
    const score=r=>smartLower(r.username)===q?0:matchingOwners.has(String(r.discord_id))?1:smartLower(r.username).startsWith(q)?2:3;
    return score(a)-score(b)||String(a.username).localeCompare(String(b.username));
  });
  const choices=[], seen=new Set();
  const add=(name,value)=>{ if(choices.length<25 && value.length<=100 && !seen.has(value.toLowerCase())){ seen.add(value.toLowerCase()); choices.push({name:smartChoiceLabel(name),value}); } };
  // All accounts is offered only for the two commands which support aggregation.
  if (SMART_ALL_COMMANDS.has(command)) {
    for (const [id,label] of matchingOwners) {
      if (rows.some(r=>String(r.discord_id)===id)) add(label?`All accounts — @${label}`:"All accounts",SMART_ALL_PREFIX+id);
      if (choices.length>=5) break;
    }
  }
  for(const r of rows){
    const username=String(r.username), label=matchingOwners.get(String(r.discord_id));
    if (SMART_NAME_PATTERN.test(username)) add(label?`${username} — @${label}`:username,username);
  }
  // An unlinked exact Roblox name can still be submitted normally. No game API
  // call is made for every partial string; the command verifies it on execution.
  if (!owner && ["playerstats","hatches"].includes(command) && SMART_NAME_PATTERN.test(raw)) {
    if(choices.length===25 && !seen.has(raw.toLowerCase())) choices.pop();
    if (!seen.has(raw.toLowerCase())) add(`Search Roblox: ${raw}`,`~roblox:${raw}`);
  }
  return choices.slice(0,25);
}
export async function handleSmartNameAutocomplete(interaction,env) {
  try {
    // Autocomplete cannot be deferred. Return safely before Discord's deadline.
    let timer;
    try {
      const choices = await Promise.race([smartAccountChoices(interaction,env),new Promise(resolve=>{timer=setTimeout(()=>resolve([]),2200);})]);
      return Response.json({type:8,data:{choices}});
    } finally {clearTimeout(timer);}
  } catch(error) {
    console.error("Smart account autocomplete failed:",String(error?.message||error));
    return Response.json({type:8,data:{choices:[]}});
  }
}
// Resolve exact names at command time, independently of autocomplete. A raw
// ambiguous Discord name must never silently select an alt. Exact Roblox names
// win over Discord name collisions; @name explicitly requests Discord search.
export async function resolveSmartAccountName(interaction,env,value) {
  const raw=String(value||"").trim(),query=smartSearchText(raw),owner=smartOwner(interaction);
  const command=String(interaction.data?.name||"");
  if(!raw) throw new PublicError("Enter a Roblox or Discord username and choose an account.");
  if(!owner && ["playerstats","hatches"].includes(command) && raw.startsWith("~roblox:")) {
    const username=raw.slice(8);
    if(!SMART_NAME_PATTERN.test(username)) throw new PublicError("Enter an exact Roblox username.");
    return {username};
  }
  if(SMART_ALL_COMMANDS.has(command)&&raw.startsWith(SMART_ALL_PREFIX)) {
    const id=raw.slice(SMART_ALL_PREFIX.length);
    if(!validId(id)||(owner&&owner!==id)) throw new PublicError("Select All accounts for the intended Discord user.");
    const rows=smartDistinct(await smartScopeRows(interaction,env,"",[id],true));
    if(!rows.some(r=>String(r.discord_id)===id)) throw new PublicError("That Discord user has no linked accounts.");
    return {all:true,discordId:id,username:"~all"};
  }
  if(!raw.startsWith("@")){
    const direct=smartDistinct(await smartScopeRows(interaction,env,raw,[],true));
    const exact=direct.filter(r=>smartLower(r.username)===smartLower(raw));
    const matches=exact.length?exact:direct;
    if(matches.length===1)return {username:String(matches[0].username),userId:String(matches[0].user_id),discordId:String(matches[0].discord_id||"")};
    if(matches.length>1)throw new PublicError("Multiple Roblox accounts match. Enter the exact Roblox username or select a suggestion.");
  }
  if(!owner){
    const members=await smartDiscordMembers(interaction,env,query,true);
    const ids=members.map(m=>String(m.user.id));
    if(ids.length){
      const linked=smartDistinct((await smartScopeRows(interaction,env,query,ids,true)).filter(r=>ids.includes(String(r.discord_id))));
      if(linked.length===1)return {username:String(linked[0].username),userId:String(linked[0].user_id),discordId:String(linked[0].discord_id||"")};
      if(linked.length>1)throw new PublicError("This Discord name has multiple eligible Roblox accounts. Choose one from the suggestions.");
    }
  }
  // Preserve direct lookup of unlinked players. Other commands enforce their
  // own existing account and clan eligibility rules at execution.
  if(SMART_NAME_PATTERN.test(raw))return {username:raw};
  if(SMART_CLAN_COMMANDS.has(command)&&!raw.startsWith("@"))return {username:raw};
  throw new PublicError("No eligible linked account found. Enter an exact Roblox username or select a suggestion.");
}

async function resolveTarget(interaction, env) {
  const options = interaction.data?.options || [];
  const name = String(options.find(o => o.name === "name")?.value || "").trim();
  const selected = String(options.find(o => o.name === "user")?.value || "");
  const target = selected || (!name ? userId(interaction) : "");
  if (!target && !name) throw new PublicError("Unable to identify your Discord account.");
  if (!target) {
    let resolved;
    try { resolved = await resolveSmartAccountName(interaction,env,name); }
    catch (error) {
      if(error instanceof PublicError) throw error;
      if(!SMART_NAME_PATTERN.test(name)) throw new PublicError("Account search unavailable. Use an exact Roblox username.");
      return lookupName(name);
    }
    return resolved.userId || lookupName(resolved.username);
  }
  if (!validId(target) || !env.DB) throw new PublicError("Linked account lookup is unavailable. Use the name option instead.");
  // Read only. Use existing global link records, as the other stats commands do.
  const result = await env.DB.prepare("SELECT user_id, username FROM discord_links WHERE discord_id = ? ORDER BY linked_at ASC, user_id ASC").bind(target).all();
  const links = [...new Map((result.results || []).filter(r => validId(r.user_id)).map(r => [String(r.user_id), r])).values()];
  if (!links.length) {
    throw new PublicError(target === userId(interaction)
      ? "You haven't linked a Roblox account yet. Use /link to link your account or specify a Roblox username using the name option."
      : "That Discord user has no linked Roblox account. Use the name option instead.");
  }
  if (name) {
    const match = links.find(r => String(r.username).toLowerCase() === name.toLowerCase());
    if (!match) throw new PublicError("That username is not linked to the selected Discord user.");
    return String(match.user_id);
  }
  return String(links[0].user_id);
}
async function getProfile(uid, signal) {
  const data = await getApi({r: "player", id: uid}, signal);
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
  if (page === "multis") return multisRows(s).map(([label, value]) => [label, value === "—" ? "Unavailable" : value]);
  if (page === "more") return [["Fishing catches",fmt(s.ItemsFished)],["Fruits destroyed",fmt(s.FruitsDestroyed)],["Special upgrades",fmt(s.SpecialUpgradesOwned)],["Playtime gifts",fmt(s.PlaytimeGiftsClaimed)],["Chests destroyed",fmt(s.ChestsDestroyed)],["Upgrades bought",fmt(s.UpgradesBought)],["Bosses defeated",fmt(s.BossesDefeated)],["Mythics hatched",fmt(s.MythicsHatched)],["Exotics hatched",fmt(s.ExoticsHatched)],["Exclusives hatched",fmt(s.ExclusiveHatched)]];
  return [["Total value (RAP)",fmt(s.TotalRAP)],["Uniques hatched",fmt(s.UniqueHatched)],["Eggs opened",fmt(s.TotalEggs)],["Coins",fmt(s.TotalCoins)],["Rubies",fmt(s.TotalRubies)],["Gems",fmt(s.TotalGems)],["VIP chests opened",fmt(s.VIPChestOpened)],["Time played",duration(s.TotalTime)],["Breakables",fmt(s.TotalBreakables)],["Rebirths",fmt(s.Rebirths)]];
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
  if (interaction?.data?.name === COMBINED_STATS_COMMAND.name || String(interaction?.data?.custom_id || "").startsWith(COMBINED_PREFIX)) return handleCombinedStatsInteraction(interaction, env, ctx);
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

// Combined public game statistics for linked Roblox accounts. No scheduled
// polling, database mutations or fabricated lifetime Secret hatch counts.
export const COMBINED_STATS_COMMAND = {
  name: "combinedstats",
  description: "Combine public game statistics across a Discord user's linked Roblox accounts",
  dm_permission: false,
  options: [{type: 6, name: "user", description: "Linked Discord user (defaults to you)", required: false}]
};
const COMBINED_PREFIX = "combinedstats:";
const COMBINED_MAX_ACCOUNTS = 20;
const COMBINED_ACCOUNT_PAGE_SIZE = 5;
const COMBINED_METRICS = [
  ["Total RAP", "TotalRAP", "gem"],
  ["Eggs opened", "TotalEggs", "egg"],
  ["Uniques hatched", "UniqueHatched", "egg"],
  ["Recorded secrets", null, "rank"],
  ["Exotics hatched", "ExoticsHatched", "egg"],
  ["Mythics hatched", "MythicsHatched", "egg"],
  ["Exclusives hatched", "ExclusiveHatched", "egg"],
  ["Personal Rubies", "TotalRubies", "ruby"],
  ["Fishing catches", "ItemsFished", "more"],
  ["Breakables", "TotalBreakables", "break"],
  ["VIP chests opened", "VIPChestOpened", "more"]
];
function combinedValue(value) {
  const n = num(value);
  return n !== null && n >= 0 ? n : null;
}
function sumCombined(entries, key) {
  if (!entries.length) return null;
  const vals = entries.map(e => combinedValue(e.profile.player.stats[key]));
  if (vals.some(v => v === null)) return null;
  const sum = vals.reduce((a,b) => a+b, 0);
  return Number.isFinite(sum) ? sum : null;
}
async function loadCombinedModel(env, target, name) {
  if (!env.DB) throw new PublicError("Linked account lookup is unavailable.");
  const result = await env.DB.prepare("SELECT user_id, username FROM discord_links WHERE discord_id = ? ORDER BY linked_at ASC").bind(target).all();
  const links = [...new Map((result.results || []).filter(r => validId(r.user_id)).map(r => [String(r.user_id), r])).values()];
  if (!links.length) throw new PublicError("That Discord user has no linked Roblox accounts. Use /link first.");
  if (links.length > COMBINED_MAX_ACCOUNTS) throw new PublicError(`This user has more than ${COMBINED_MAX_ACCOUNTS} linked accounts. Combined requests are limited to ${COMBINED_MAX_ACCOUNTS} accounts to protect the player API; use /playerstats for individual profiles.`);
  // Limit concurrency and total time; stop starting new requests after a 429.
  const entries = links.map(link => ({link, profile: null}));
  const deadline = AbortSignal.timeout(18000);
  let cursor = 0, rateLimited = false;
  async function worker() {
    while (cursor < entries.length && !deadline.aborted && !rateLimited) {
      const entry = entries[cursor++];
      try { entry.profile = await getProfile(String(entry.link.user_id), deadline); }
      catch (error) {
        if (/rate limiting/i.test(String(error?.message))) rateLimited = true;
      }
    }
  }
  await Promise.all(Array.from({length: Math.min(3, entries.length)}, worker));
  const included = entries.filter(e => e.profile);
  if (!included.length) throw new PublicError(rateLimited ? "Pets Universe is rate limiting requests. Try again shortly." : "None of the linked public profiles could be retrieved. Private or unavailable profiles are excluded.");
  // Only count recorded secrets for included public profiles. This is not a
  // lifetime stat; the public profile fields do not establish that total.
  let recordedSecrets = null;
  try {
    const ids = included.map(e => String(e.link.user_id));
    const counts = await env.DB.prepare(`SELECT COUNT(*) AS count FROM hatches
      WHERE user_id IN (SELECT value FROM json_each(?)) AND LOWER(TRIM(rarity)) = 'secret'`).bind(JSON.stringify(ids)).first();
    recordedSecrets = combinedValue(counts?.count);
  } catch (error) { console.warn("Combined recorded secrets unavailable:", String(error?.message || error)); }
  const metrics = COMBINED_METRICS.map(([label,key,icon])=>({label,icon,value:key ? sumCombined(included,key) : recordedSecrets}));
  return {name, entries, included:included.length, total:entries.length, metrics, rateLimited};
}
function combinedNav(owner,target,page,index,total) {
  const id = (p,i) => `${COMBINED_PREFIX}${owner}:${target}:${p}:${i}`;
  const nav = [row([button("Overview",id("overview",0),page === "overview" ? 1 : 2,page === "overview"),button("Accounts",id("accounts",0),page === "accounts" ? 1 : 2,page === "accounts"),button("Refresh",id(page,index),2)])];
  if (page === "accounts" && total > COMBINED_ACCOUNT_PAGE_SIZE) {
    const pages = Math.ceil(total/COMBINED_ACCOUNT_PAGE_SIZE);
    // Use distinct custom IDs even when disabled at a boundary.
    nav.push(row([button("Previous",id("accounts",Math.max(0,index-1)),2,index===0),button("Next",id("accounts",Math.min(pages-1,index+1)),2,index>=pages-1)]));
  }
  return nav;
}
// Disabled pagination IDs must not collide with the active Accounts or Refresh
// button IDs. An action suffix keeps every component uniquely identifiable.
function uniqueCombinedNav(owner,target,page,index,total) {
  return combinedNav(owner,target,page,index,total).map((r,ri)=>({...r,components:r.components.map((b,bi)=>({...b,custom_id:`${b.custom_id}:${ri}${bi}`}))}));
}
function combinedText(model) {
  return model.metrics.map(m=>`**${m.label}:** ${fmt(m.value)}`).join("\n");
}
function combinedNote(model) {
  return `-# ${model.included}/${model.total} linked public profiles included. ${model.included < model.total ? "Excluded profiles are private, unavailable or not fetched; totals are partial. " : ""}${model.rateLimited ? "API rate limit reached. " : ""}Uniques are summed account counts, not distinct pet types. Recorded secrets use bot history, not lifetime totals. A missing metric is unavailable.`;
}
async function showCombinedProfile(interaction, env, state) {
  const owner = userId(interaction);
  const target = state?.target || String(interaction.data?.options?.find(o=>o.name === "user")?.value || owner);
  let page = state?.page || "overview", index = state?.index || 0;
  const resolved = interaction.data?.resolved?.users?.[target];
  const own = interaction.member?.user || interaction.user;
  const name = resolved?.global_name || resolved?.username || (target === owner ? own?.global_name || own?.username : null) || `Linked accounts`;
  // Use the target mention only as a label; never ping it.
  if (!validId(target)) { await editOriginal(interaction,env,errorMessage("Invalid Discord user.")); return; }
  let model;
  try { model = await loadCombinedModel(env,target,name); }
  catch (error) {
    if (!(error instanceof PublicError)) console.error("Combined stats failed:",String(error?.message || error));
    await editOriginal(interaction,env,errorMessage(error instanceof PublicError ? error.message : "Unable to retrieve combined statistics. Try again shortly.", uniqueCombinedNav(owner,target,page,0,0)));
    return;
  }
  index = Math.max(0, Math.min(index, Math.ceil(model.total/COMBINED_ACCOUNT_PAGE_SIZE)-1));
  const nav = uniqueCombinedNav(owner,target,page,index,model.total);
  const header = text(`## Combined Stats — <@${target}>`);
  const divider = {type:14,divider:true,spacing:1};
  if (page === "accounts") {
    const start = index*COMBINED_ACCOUNT_PAGE_SIZE;
    const entries = model.entries.slice(start,start+COMBINED_ACCOUNT_PAGE_SIZE).map((entry,i)=>{
      const s = entry.profile?.player?.stats;
      const label = clean(entry.profile?.player?.name || entry.link.username || "Linked account",40);
      if (!s) return text(`**${start+i+1}. ${label}**\n-# Public profile unavailable — excluded`);
      return text(`**${start+i+1}. ${label}**\nRAP: ${fmt(s.TotalRAP)} · Eggs: ${fmt(s.TotalEggs)}\nUniques: ${fmt(s.UniqueHatched)} · Exotics: ${fmt(s.ExoticsHatched)}\nMythics: ${fmt(s.MythicsHatched)} · Exclusives: ${fmt(s.ExclusiveHatched)}\nVIP chests opened: ${fmt(combinedValue(s.VIPChestOpened))}`);
    });
    await editOriginal(interaction,env,message([container([header,text(`Accounts ${start+1}–${Math.min(start+COMBINED_ACCOUNT_PAGE_SIZE,model.total)} of ${model.total}`),divider,...entries,divider,text(combinedNote(model)),...nav]) ]));
    return;
  }
  try {
    const png = await renderCombinedCardPng(model);
    if (!(png instanceof Uint8Array) || !png.length || png.length > 8_000_000) throw new Error("Invalid combined image");
    const description = model.metrics.map(m=>`${m.label}: ${fmt(m.value)}`).join("; ").slice(0,1024);
    const payload = message([container([header,{type:12,items:[{media:{url:"attachment://player-card.png"},description}]},text(combinedNote(model)),...nav])],[{id:0,filename:"player-card.png",description}]);
    await editOriginal(interaction,env,payload,png);
  } catch (error) {
    console.error("Combined card image failed:",String(error?.message || error));
    await editOriginal(interaction,env,message([container([header,divider,text(combinedText(model)),text(combinedNote(model)),...nav])]));
  }
}
function handleCombinedStatsInteraction(interaction, env, ctx) {
  const owner = userId(interaction);
  if (!interaction.guild_id || !validId(owner)) return Response.json({type:4,data:{...errorMessage("Use this command inside a Discord server."),flags:V2|64}});
  let state = null;
  if (interaction.type === 3) {
    const match = /^combinedstats:([1-9]\d{0,19}):([1-9]\d{0,19}):(overview|accounts):([0-3]):[01][0-2]$/.exec(String(interaction.data?.custom_id || ""));
    const app = String(interaction.application_id || env.DISCORD_APPLICATION_ID || "");
    if (!match || match[1] !== owner || !app || String(interaction.message?.author?.id || "") !== app) return Response.json({type:6});
    state = {target:match[2],page:match[3],index:Number(match[4])};
  }
  ctx.waitUntil(showCombinedProfile(interaction,env,state).catch(e=>console.error("Combined stats response failed:",String(e?.message || e))));
  return Response.json({type:interaction.type === 3 ? 6 : 5});
}
