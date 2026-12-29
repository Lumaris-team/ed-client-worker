import { EDsyncImported } from "./sync.js";
import { sanitizeEdImport } from "./privacy.js";

const MAX_IMPORT_BYTES = 4_000_000;

function parseEmbeddedJSON(value: any) {
  let current = value;
  for (let depth = 0; depth < 2 && typeof current === "string"; depth++) {
    const text = current.trim();
    if (!text || !["{", "[", "\""].some((prefix) => text.startsWith(prefix))) break;
    try { current = JSON.parse(text); }
    catch { break; }
  }
  return current;
}

function normalizeFeedData(value: any) {
  const parsed = parseEmbeddedJSON(value);
  if (!parsed || typeof parsed !== "object") return value;
  const feed = { ...parsed };
  if (typeof feed.data === "string") {
    const data = parseEmbeddedJSON(feed.data);
    if (data && typeof data === "object") feed.data = sanitizeEdImport(data);
  }
  return feed;
}

/** ED sometimes encodes its `data` object as JSON text instead of JSON. */
export function normalizeEdImportPayloads(value: any) {
  const payloads = sanitizeEdImport(value);
  if (!payloads || typeof payloads !== "object" || Array.isArray(payloads)) return payloads;
  for (const key of ["timetable", "homeworks"]) {
    if (payloads[key] !== undefined) payloads[key] = normalizeFeedData(payloads[key]);
  }
  if (payloads.grades && typeof payloads.grades === "object" && payloads.grades.notes !== undefined) {
    payloads.grades.notes = normalizeFeedData(payloads.grades.notes);
  }
  return payloads;
}

function usableFeed(payloads: any) {
  const notes = payloads?.grades?.notes;
  return {
    grades: Number(notes?.code ?? 200) === 200 && Array.isArray(notes?.data?.notes),
    homeworks: Number(payloads?.homeworks?.code ?? 200) === 200 && !!payloads?.homeworks?.data && typeof payloads.homeworks.data === "object",
    timetable: Number(payloads?.timetable?.code ?? 200) === 200 && !!(Array.isArray(payloads?.timetable?.data) || Array.isArray(payloads?.timetable?.data?.cours)),
  };
}

/** POST /import body: { payloads: { grades?, homeworks?, timetable? } }. */
export async function EDimportPayloads(env: any, body: any, ctx: any = null) {
  const payloads = normalizeEdImportPayloads(body?.payloads);
  if (!payloads || typeof payloads !== "object" || Array.isArray(payloads)) {
    throw new Error("Données ÉcoleDirecte invalides.");
  }
  const bytes = new TextEncoder().encode(JSON.stringify(payloads)).byteLength;
  if (bytes > MAX_IMPORT_BYTES) throw new Error("Import ÉcoleDirecte trop volumineux.");

  const feeds = usableFeed(payloads);
  if (!Object.values(feeds).some(Boolean)) throw new Error("Aucune donnée ÉcoleDirecte exploitable.");
  // Push token of the importing device: it is skipped by the push relay.
  const originToken = /^[0-9a-f]{32,200}$/i.test(String(body?.origin_token || "")) ? String(body.origin_token) : "";
  const sync = await EDsyncImported(env, payloads, ctx?.waitUntil ? (promise) => ctx.waitUntil(promise) : null, originToken);
  return { ok: true, imported: feeds, sync };
}
