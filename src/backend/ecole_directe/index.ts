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
    await db.prepare("UPDATE ed_homeworks SET done = ?, is_new = 1, last_changed = CURRENT_TIMESTAMP WHERE id_devoir = ?")
      .bind(body.done ? 1 : 0, id).run();
    await db.prepare("DELETE FROM ed_homework_sync_queue WHERE id_devoir = ? AND done = ?")
      .bind(id, body.done ? 1 : 0).run();
    const pending = await db.prepare("SELECT done FROM ed_homework_sync_queue WHERE id_devoir = ?").bind(id).first();
    if (pending) {
      await db.prepare("UPDATE ed_homeworks SET done = ? WHERE id_devoir = ?")
        .bind(Number(pending.done) === 1 ? 1 : 0, id).run();
    }
    return { ok: true, done: body.done, pending: !!pending };
  }
  if (subpath === "homeworks/queue-done" && method === "POST") {
    const id = String(body?.id ?? "");
    if (!/^[1-9]\d{0,14}$/.test(id) || ![true, false].includes(body?.done)) return { error: "Devoir invalide." };
    const db = env.SCHOOL_DATA;
    if (!db) return { error: "Données ÉcoleDirecte indisponibles." };
    await ensureMirrorTables(db);
    const done = body.done ? 1 : 0;
    await db.prepare(`INSERT INTO ed_homework_sync_queue (id_devoir, done, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(id_devoir) DO UPDATE SET done = excluded.done, updated_at = excluded.updated_at`)
      .bind(id, done, new Date().toISOString()).run();
    await db.prepare("UPDATE ed_homeworks SET done = ?, is_new = 1, last_changed = CURRENT_TIMESTAMP WHERE id_devoir = ?")
      .bind(done, id).run();
    return { ok: true, queued: true, done: body.done };
  }

  if (subpath === "homeworks/pending" && method === "GET") {
    const db = env.SCHOOL_DATA;
    if (!db) return { error: "Données ÉcoleDirecte indisponibles." };
    await ensureMirrorTables(db);
    const { results = [] } = await db.prepare(
      "SELECT id_devoir, done, updated_at FROM ed_homework_sync_queue ORDER BY updated_at, id_devoir LIMIT 500"
    ).all();
    return { ok: true, homeworks: results.map((row: any) => ({
      id: String(row.id_devoir), done: Number(row.done) === 1, updated_at: row.updated_at,
    })) };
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
