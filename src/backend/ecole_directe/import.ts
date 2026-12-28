import { EDsyncImported } from "./sync.js";
import { sanitizeEdImport } from "./privacy.js";

const MAX_IMPORT_BYTES = 4_000_000;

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
  const payloads = sanitizeEdImport(body?.payloads);
  if (!payloads || typeof payloads !== "object" || Array.isArray(payloads)) {
    throw new Error("Données ÉcoleDirecte invalides.");
  }
  const bytes = new TextEncoder().encode(JSON.stringify(payloads)).byteLength;
  if (bytes > MAX_IMPORT_BYTES) throw new Error("Import ÉcoleDirecte trop volumineux.");

  const feeds = usableFeed(payloads);
  if (!Object.values(feeds).some(Boolean)) throw new Error("Aucune donnée ÉcoleDirecte exploitable.");
  const sync = await EDsyncImported(env, payloads, ctx?.waitUntil ? (promise) => ctx.waitUntil(promise) : null);
  return { ok: true, imported: feeds, sync };
}
