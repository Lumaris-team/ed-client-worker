import { logError, errMsg } from "../../log.js";
import { EDimportPayloads } from "./import.js";
import { EDhomeworksFromMirrors, EDgradesFromMirrors, EDgradesEnvelopeFromMirrors } from "./mirrors.js";
import { EDaverages } from "./grades.js";
import { timetableSnapshotFromD1 } from "./timetable.js";
import { EDsubjectsFromMirrors } from "./subjects.js";
import { ensureMirrorTables } from "./sync.js";

/** Internal data API. ÉcoleDirecte is contacted only by the user's device. */
export async function EDfunction(env: any, subpath: string, method: string, headers: Headers, body: any, ctx: any = null) {
  if (subpath === "import" && method === "POST") return EDimportPayloads(env, body, ctx);
  if (subpath === "homeworks/done" && method === "POST") {
    const id = String(body?.id ?? "");
    if (!/^[1-9]\d{0,14}$/.test(id) || ![true, false].includes(body?.done)) return { error: "Devoir invalide." };
    const db = env.SCHOOL_DATA;
    if (!db) return { error: "Données ÉcoleDirecte indisponibles." };
    await ensureMirrorTables(db);
    const result = await db.prepare("UPDATE ed_homeworks SET done = ?, is_new = 1, last_changed = CURRENT_TIMESTAMP WHERE id_devoir = ?")
      .bind(body.done ? 1 : 0, id).run();
    if (!Number(result?.meta?.changes || 0)) return { error: "Devoir absent du miroir ÉcoleDirecte." };
    return { ok: true, done: body.done };
  }

  if (method !== "GET") return { error: "Méthode non prise en charge." };
  const filter = headers.get("filter") === "true";

  if (subpath === "grades") {
    const grades = await EDgradesFromMirrors(env);
    if (!grades) return { ok: false, error: "Aucune note synchronisée depuis un appareil." };
    return filter ? { ...grades, _mirror: true } : EDgradesEnvelopeFromMirrors(grades);
  }
  if (subpath === "averages") {
    const grades = await EDgradesFromMirrors(env);
    return grades ? EDaverages(grades) : { ok: false, error: "Aucune note synchronisée depuis un appareil." };
  }
  if (subpath === "new-grades") {
    const db = env.SCHOOL_DATA;
    if (!db) return {};
    await ensureMirrorTables(db);
    const { results = [] } = await db.prepare(
      "SELECT periode, matiere, titre, note, note_sur, coefficient, non_significatif, date, date_saisie, classe_moyenne, classe_min, classe_max FROM ed_marks WHERE source = 'ed' AND is_new = 1 ORDER BY date_saisie, date"
    ).all();
    const out: any = {};
    for (const row of results as any[]) {
      const period = String(row.periode || "");
      const subject = String(row.matiere || "");
      if (!period || !subject) continue;
      ((out[period] ||= {})[subject] ||= []).push({
        note: row.note, noteSur: row.note_sur, coefficient: row.coefficient,
        significatif: Number(row.non_significatif) === 1, title: row.titre,
        date: row.date, dateSaisie: row.date_saisie, max: row.classe_max,
        min: row.classe_min, moyenne: row.classe_moyenne,
      });
    }
    return out;
  }
  if (subpath === "homeworks") {
    const homeworks = await EDhomeworksFromMirrors(env);
    if (!homeworks) return { ok: false, error: "Aucun devoir synchronisé depuis un appareil." };
    return filter ? { code: 200, data: homeworks.data, _mirror: true, _synced_at: homeworks._synced_at } : homeworks;
  }
  if (subpath === "timetable") {
    const timetable = await timetableSnapshotFromD1(env);
    return timetable ? { ...timetable, _mirror: true } : { ok: false, error: "Aucun emploi du temps synchronisé depuis un appareil." };
  }
  if (subpath === "subjects") return EDsubjectsFromMirrors(env);
  return { error: "Fonctionnalité ÉcoleDirecte inconnue." };
}
