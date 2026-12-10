// Shared Discord Components V2 presentation helpers.
// This module has no network calls, database access or runtime dependencies.
export const UI_COLORS = Object.freeze({
  hatching: 0x9B59B6,
  clanWars: 0x3498DB,
  rubies: 0xE74C3C,
  success: 0x2ECC71,
  error: 0xF1C40F
});
export const COMPONENTS_V2 = 1 << 15;
export const EPHEMERAL = 1 << 6;

// Keep untrusted labels separate from authored Markdown.
export function uiEscape(value) {
  return String(value ?? "").replace(/[\r\n\u0000-\u001f]/g, " ")
    .replace(/[\\`*_~|<>\[\]#]/g, "\\$&");
}

export function uiText(content) {
  const value = String(content ?? "");
  if (!value.trim() || value.length > 2000) throw new RangeError("Text display must contain 1–2000 characters");
  return { type: 10, content: value };
}

// Preserve every line of a leaderboard rather than truncating to fit an embed.
// Split at newlines whenever possible; use a code-point-safe split otherwise.
export function uiTextBlocks(content) {
  let rest = String(content ?? "");
  const blocks = [];
  while (rest.length > 2000) {
    let end = rest.lastIndexOf("\n", 2000);
    if (end <= 0) {
      end = 2000;
      if (/[\uD800-\uDBFF]/.test(rest.charAt(end - 1))) end--;
    } else {
      // Do not lose the newline; it belongs to the preceding chunk if it fits.
      if (end < 2000) end++;
    }
    const chunk = rest.slice(0, end);
    if (chunk.trim()) blocks.push(uiText(chunk));
    rest = rest.slice(end);
  }
  if (rest.trim()) blocks.push(uiText(rest));
  return blocks;
}

export function uiDivider({ divider = true, spacing = 1 } = {}) {
  if (![1, 2].includes(spacing)) throw new RangeError("Invalid divider spacing");
  return { type: 14, divider: Boolean(divider), spacing };
}

function mediaUrl(value) {
  const url = String(value ?? "");
  if (/^attachment:\/\/[A-Za-z0-9._-]+$/.test(url)) return url;
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new Error("Media URL must use HTTPS");
  return url;
}

export function uiThumbnail(content, url, description = "") {
  const components = uiTextBlocks(content);
  if (!components.length || components.length > 3) throw new RangeError("Thumbnail section needs 1–3 text displays");
  const accessory = { type: 11, media: { url: mediaUrl(url) } };
  if (description) accessory.description = String(description).slice(0, 1024);
  return { type: 9, components, accessory };
}

export function uiGallery(url, description = "") {
  const item = { media: { url: mediaUrl(url) } };
  if (description) item.description = String(description).slice(0, 1024);
  return { type: 12, items: [item] };
}

export function uiButton(label, customId, { style = 2, disabled = false } = {}) {
  const name = String(label ?? ""), id = String(customId ?? "");
  if (!name.trim() || name.length > 80 || !id || id.length > 100 || ![1, 2, 3, 4].includes(style)) {
    throw new RangeError("Invalid button label, custom ID or style");
  }
  return { type: 2, style, label: name, custom_id: id, disabled: Boolean(disabled) };
}

export function uiRow(...buttons) {
  if (!buttons.length || buttons.length > 5 || buttons.some(button => button?.type !== 2)) {
    throw new RangeError("Action row needs 1–5 buttons");
  }
  return { type: 1, components: buttons };
}

export function uiContainer(color, components) {
  if (!Number.isInteger(color) || color < 0 || color > 0xFFFFFF) throw new RangeError("Invalid accent color");
  if (!Array.isArray(components) || !components.length || components.some(c => ![1, 9, 10, 12, 13, 14].includes(c?.type))) {
    throw new Error("Invalid container components");
  }
  return { type: 17, accent_color: color, components };
}

// A message is limited to 40 total components, including nested components.
function countComponents(components, ids = new Set()) {
  let count = 0;
  for (const component of components) {
    if (!component || !Number.isInteger(component.type)) throw new Error("Invalid component");
    count++;
    if (component.custom_id !== undefined) {
      if (ids.has(component.custom_id)) throw new Error("Duplicate component custom ID");
      ids.add(component.custom_id);
    }
    if (Array.isArray(component.components)) count += countComponents(component.components, ids);
    if (component.accessory) count += countComponents([component.accessory], ids);
  }
  return count;
}

export function uiMessage(components, { ephemeral = false, mentionUsers = [], attachments, nonce, enforceNonce } = {}) {
  if (!Array.isArray(components) || !components.length || countComponents(components) > 40) throw new RangeError("Message needs 1–40 total components");
  const users = [...new Set(mentionUsers.map(String))];
  if (users.length > 100 || users.some(id => !/^[1-9]\d{0,19}$/.test(id))) throw new Error("Invalid allowed mention users");
  const result = {
    flags: COMPONENTS_V2 | (ephemeral ? EPHEMERAL : 0),
    components,
    allowed_mentions: { parse: [], ...(users.length ? { users } : {}) }
  };
  if (attachments !== undefined) result.attachments = attachments;
  if (nonce !== undefined) result.nonce = nonce;
  if (enforceNonce !== undefined) result.enforce_nonce = Boolean(enforceNonce);
  return result;
}

// Use a single shared style for command results, reports, and notifications.
// Body strings are trusted, caller-formatted Markdown. Escape external names first.
export function uiCard({ color = UI_COLORS.hatching, title = "", body = "", footer = "", thumbnail, image, rows = [] } = {}, options = {}) {
  const heading = title ? `## ${String(title)}` : "";
  const content = [heading, String(body ?? "")].filter(s => s.trim()).join("\n\n");
  const parts = [];
  if (thumbnail && content && uiTextBlocks(content).length <= 3) parts.push(uiThumbnail(content, thumbnail));
  else {
    parts.push(...uiTextBlocks(content));
    if (thumbnail) parts.push(uiGallery(thumbnail));
  }
  if (image && image !== thumbnail) parts.push(uiGallery(image));
  if (footer) {
    if (parts.length) parts.push(uiDivider());
    parts.push(...uiTextBlocks(`-# ${String(footer)}`));
  }
  if (rows.length) parts.push(...rows);
  if (!parts.length) parts.push(uiText("No data available."));
  return uiMessage([uiContainer(color, parts)], options);
}

// Only for immediate interaction responses (not deferrals or autocomplete).
export function uiReply(card, options = {}) {
  return Response.json({ type: 4, data: uiCard(card, options) });
}
