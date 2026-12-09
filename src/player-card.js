// Pets Universe player cards: SVG design, avatar loading and PNG rendering.
// No D1 access.
import { Resvg, initWasm } from "@resvg/resvg-wasm";
import wasmModule from "@resvg/resvg-wasm/index_bg.wasm";
import regularFont from "@expo-google-fonts/inter/400Regular/Inter_400Regular.ttf";
import boldFont from "@expo-google-fonts/inter/700Bold/Inter_700Bold.ttf";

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
function tile(x,y,w,h,label,value,hero=false,key=null) {
  const v=trim(value,25); const labelText=trim(label,hero?22:27);const size=hero?(labelText.length>14?28:32):(labelText.length>20?27:34);
  return rect(x,y,w,h,hero?C.tile:C.panel)+ (key?icon(key,x+24,y+27):'') +text(x+(key?76:22),y+60,labelText,size,C.muted,400)+text(x+22,y+143,v,v.length>17?32:v.length>13?39:hero?55:48,hero?C.accent:C.light,700);
}
function avatar(p,uri){const x=30,y=77,d=127;let a=rect(x,y,d,d,'#30243e',d/2);if(typeof uri==='string'&&/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(uri)&&uri.length<2_000_000){a+=`<image xlink:href="${esc(uri)}" x="${x}" y="${y}" width="${d}" height="${d}" clip-path="url(#avatar)" preserveAspectRatio="xMidYMid slice"/>`;}else{a+='<g stroke="#bf8cf0" stroke-width="7" stroke-linecap="round" fill="none"><circle cx="93.5" cy="124" r="15"/><path d="M66 174C66 142 121 142 121 174"/></g>';}return a;}
const TABS=[['overview','Overview',30,235],['ranks','Ranks',282,163],['masteries','Masteries',462,245],['more','More',724,146]];
function tabs(page){return TABS.map(([k,label,x,w])=>(page===k?rect(x,495,w,74,C.active,37):'')+text(x+w/2,545,label,33,page===k?C.light:C.muted,page===k?650:500,'middle')).join('');}
function shell(p,clan,page,height,content,avatarUri){const tag=clan?.tag?`[${clan.tag}]`:p.clan?`[${p.clan}]`:'';const name=trim(p.display||p.name||'Player',23);const clanText=trim(`${clan?.name||''} ${tag}`.trim()||p.title||'Pets Universe',38);const s=p.stats;const hero=[['Total value',compact(s.TotalRAP)],['Uniques hatched',full(s.UniqueHatched)],['Eggs opened',compact(s.TotalEggs)]];return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W}" height="${height}" viewBox="0 0 ${W} ${height}"><defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#100e16"/><stop offset=".15" stop-color="${C.bg}"/><stop offset="1" stop-color="${C.bg}"/></linearGradient><clipPath id="avatar"><circle cx="93.5" cy="140.5" r="63.5"/></clipPath></defs><rect width="900" height="${height}" rx="32" fill="url(#bg)"/><g font-family="Inter, DejaVu Sans, sans-serif">${avatar(p,avatarUri)}${text(178,98,name,name.length>17?49:60,C.light,700)}${text(178,171,'@'+trim(p.name||'Unknown',29),36,C.muted,400)}${text(178,232,clanText,33,C.accent,450)}${hero.map(([l,v],i)=>tile(30+i*289,278,269,180,l,v,true)).join('')}${tabs(page)}${content}<path d="M30 ${height-112}H875" stroke="${C.line}" stroke-width="2"/>${text(30,height-19,'Pets Universe • Player Statistics',34,C.muted,400)}</g></svg>`;}
const MASTERIES=['Hatching','Playtime','Fruits','Fishing','Crafting','Flowers','Potions','Breakables'];
const RANKS=[['Coins','CoinsInfo','coin'],['Rubies','RubiesInfo','ruby'],['Eggs','EggsInfo','egg'],['Secrets','SecretsInfo','rank'],['Time played','TimeInfo','clock'],['Moon rebirths','MoonRebirthsInfo','rebirth'],['Honey flowers','HoneyFlowersTotalInfo','rank'],['Honey bank raid','HoneyBankRaidTotalInfo','rank'],['Honey fishing','HoneyFishTotalInfo','rank'],['Thanksgiving treats','TgTreatsR2Info','rank'],['Event breakables','TgBreakablesR2Info','break']];
function grid(rows){return rows.map(([l,v,k],i)=>tile(30+(i%2)*434,606+Math.floor(i/2)*196,412,176,l,v,false,k)).join('');}
export function buildPlayerCardSvg(data,page='overview',avatarDataUri=''){
  const p=data?.player;if(!data?.ok||!p||p.private||!p.stats||typeof p.stats!=='object')throw new Error('Public player profile required');const s=p.stats;let a='',height=1536;
  if(page==='overview'){
    a=grid([['Coins',compact(s.TotalCoins),'coin'],['Rubies',compact(s.TotalRubies),'ruby'],['Gems',compact(s.TotalGems),'gem'],['Item luck',percent(s.ItemLuckBonus),'luck'],['Eggs opened',compact(s.TotalEggs),'egg'],['Time played',duration(s.TotalTime),'clock'],['Breakables',compact(s.TotalBreakables),'break'],['Rebirths',full(s.Rebirths),'rebirth']]);
  }else if(page==='masteries'){
    const ms=s._ms||{};const keys=[...new Set([...MASTERIES,...Object.keys(ms)])].filter(k=>n(ms[k])!==null).slice(0,20);
    if(!keys.length){a=text(30,660,'No public mastery data available.',32,C.muted);height=800;}
    else{a=keys.map((k,i)=>{const level=Math.max(0,Math.floor(n(ms[k])));const y=606+i*105;return text(30,y+33,trim(k),34,C.light,500)+text(875,y+33,level>=150?'MAX':`${level} / 150`,29,C.accent,600,'end')+rect(30,y+52,845,12,C.line,6)+(level>0?rect(30,y+52,Math.min(1,level/150)*845,12,'#b67ce8',6):'');}).join('');height=606+keys.length*105+138;}
  }else if(page==='ranks'){
    const rows=RANKS.filter(([,k])=>p.ranks?.[k]!=null).map(([l,k,ic])=>[l,rank(p.ranks[k]),ic]);if(!rows.length)rows.push(['Rankings','Unavailable','rank']);a=grid(rows);height=606+Math.ceil(rows.length/2)*196+146;
  }else if(page==='more'){
    const rows=[['Fishing catches',compact(s.ItemsFished),'more'],['Fishing luck',mult(s.FishingLuck),'luck'],['Fruits destroyed',compact(s.FruitsDestroyed),'break'],['VIP chests opened',full(s.VIPChestOpened),'more'],['Special upgrades',full(s.SpecialUpgradesOwned),'more'],['Playtime gifts',full(s.PlaytimeGiftsClaimed),'clock'],['Chests destroyed',full(s.ChestsDestroyed),'break'],['Upgrades bought',full(s.UpgradesBought),'more'],['Bosses defeated',full(s.BossesDefeated),'break'],['Mythics hatched',full(s.MythicsHatched),'egg'],['Exotics hatched',full(s.ExoticsHatched),'egg'],['Exclusives hatched',full(s.ExclusiveHatched),'egg']];a=grid(rows);height=606+Math.ceil(rows.length/2)*196+146;
  }else throw new Error('Unknown graphical profile page');
  return shell(p,data.clan,page,height,a,avatarDataUri);
}

const PAGES = new Set(["overview", "ranks", "masteries", "more"]);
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

export async function loadPlayerAvatarDataUri(userId) {
  const id = String(userId ?? "");
  if (!/^\d{1,20}$/.test(id)) return "";
  try {
    const url = new URL("https://thumbnails.roblox.com/v1/users/avatar");
    url.search = new URLSearchParams({
      userIds: id, size: "150x150", format: "Png", isCircular: "false"
    }).toString();
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) return "";
    const result = await response.json();
    const avatar = result.data?.[0];
    if (avatar?.state !== "Completed" || !avatar.imageUrl) return "";
    const imageUrl = new URL(avatar.imageUrl);
    if (imageUrl.protocol !== "https:" || imageUrl.hostname !== "tr.rbxcdn.com") return "";
    const image = await fetch(imageUrl, {
      signal: AbortSignal.timeout(5000), redirect: "error"
    });
    if (!image.ok || !/^image\/png(?:;|$)/i.test(image.headers.get("content-type") || "")) return "";
    if (Number(image.headers.get("content-length")) > MAX_AVATAR_BYTES) return "";
    const bytes = new Uint8Array(await image.arrayBuffer());
    if (!bytes.length || bytes.length > MAX_AVATAR_BYTES) return "";
    let binary = "";
    for (let i = 0; i < bytes.length; i += 8192) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
    return "data:image/png;base64," + btoa(binary);
  } catch {
    return "";
  }
}

export async function renderPlayerCardPng(data, page = "overview", avatarDataUri = "") {
  if (!PAGES.has(page)) throw new Error("Unknown player card page");
  const svg = buildPlayerCardSvg(data, page, avatarDataUri);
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
