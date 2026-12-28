
function decodeHomework(raw: string) {
  const bytes = Uint8Array.from(atob(raw), c => c.charCodeAt(0));
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes); }
  catch { return new TextDecoder("windows-1252").decode(bytes); }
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
    .replace(/&#39;/g, "'");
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
      if (!devoir || typeof devoir !== "object" || devoir.contenu) continue;
      const brut = devoir?.aFaire?.contenu
        ?? devoir?.aFaire?.contenuDeSeance?.contenu
        ?? devoir?.contenuDeSeance?.contenu
        ?? null;
      if (!brut || typeof brut !== "string") continue;
      try {
        devoir.contenu = stripHtml(decodeHomework(brut));
      } catch { /* pas du base64 — on laisse vide */ }
    }
  }
  return json;
}
