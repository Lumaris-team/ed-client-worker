
function decodeHomework(raw: string) {
  const text = String(raw ?? "").trim();
  if (!text) return "";
  if (/^\s*</.test(text)) return text;
  if (/\s/.test(text) && !(/[\r\n]/.test(text) && /^[A-Za-z0-9+/_=\-\s]+$/.test(text))) return text;
  const normalized = text.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  // ED base64-encodes the detailed assignment body. Short but useful bodies
  // such as "Hello!" are still valid base64, so don't require a long string.
  if (normalized.length < 8 || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) || normalized.length % 4 === 1) return text;
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  const bytes = Uint8Array.from(atob(padded), c => c.charCodeAt(0));
  let decoded;
  try { decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes); }
  catch { decoded = new TextDecoder("windows-1252").decode(bytes); }
  // A plain one-word assignment can happen to use only base64 characters.
  // Reject binary-looking decodes instead of replacing that teacher text.
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/.test(decoded)) return text;
  return decoded;
}

function stripHtml(html) {
  if (!html) return null;
  let text = String(html)
    .replace(/<\s*br\s*\/?\s*>/gi, "\u0000")
    .replace(/<\/p\s*>/gi, "\u0000")
    .replace(/<\/div\s*>/gi, "\u0000")
    .replace(/<[^>]*>/g, "");
  text = text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(x[\da-f]+|\d+);/gi, (_, code) => {
      const hex = String(code).toLowerCase().startsWith("x");
      const point = Number.parseInt(hex ? code.slice(1) : code, hex ? 16 : 10);
      try { return Number.isFinite(point) && point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : ""; }
      catch { return ""; }
    });
  const parts = text
    .split("\u0000")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  let result = parts[0];
  for (let i = 1; i < parts.length; i++) {
    const prev = result.trimEnd();
    result += /[.!?]$/.test(prev) ? " " : ". ";
    result += parts[i];
  }
  return result.replace(/\s+/g, " ").trim();
}

// Raw cahierdetexte.awp payload ({code, data:{date:[devoirs]}}) → same shape
// the sync pipeline consumes. When the client fetched the yearly list
// itself (iOS/extension — ED blocks worker egress), the per-date detail
// calls never ran, so `contenu` is empty: decode it from the base64
// aFaire.contenu embedded in each devoir, like the detail-fetch path does.
export function enrichHomeworkPayload(json) {
  const data = json?.data;
  if (!data || typeof data !== "object") return json;
  for (const list of Object.values<any>(data)) {
    if (!Array.isArray(list)) continue;
    for (const devoir of list) {
      if (!devoir || typeof devoir !== "object") continue;
      const current = typeof devoir.contenu === "string" ? devoir.contenu.trim() : "";
      const nested = devoir?.aFaire?.contenu
        ?? devoir?.aFaire?.contenuDeSeance?.contenu
        ?? devoir?.contenuDeSeance?.contenu;
      // The assignment detail is authoritative when both the list summary
      // and the embedded body exist; keep a plain top-level body otherwise.
      const brut = typeof nested === "string" && nested.trim() ? nested : current;
      if (!brut || typeof brut !== "string") continue;
      if (brut === current && !/^[A-Za-z0-9+/=_-]+$/.test(current)) continue;
      try {
        const content = stripHtml(decodeHomework(brut));
        if (content) devoir.contenu = content;
      } catch { /* conserve le texte déjà présent, ignore un encodage invalide */ }
    }
  }
  return json;
}
