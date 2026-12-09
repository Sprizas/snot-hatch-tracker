import { Resvg, initWasm } from "@resvg/resvg-wasm";
import wasmModule from "@resvg/resvg-wasm/index_bg.wasm";
import regularFont from "@expo-google-fonts/inter/400Regular/Inter_400Regular.ttf";
import boldFont from "@expo-google-fonts/inter/700Bold/Inter_700Bold.ttf";
import { buildPlayerCardSvg } from "./player-card.js";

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
