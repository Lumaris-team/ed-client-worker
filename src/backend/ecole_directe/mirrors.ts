import { ensureMirrorTables } from "./sync.js";

const GRADE_PERIODS = ["trimestre1", "trimestre2", "trimestre3", "semestre1", "semestre2", "examen_blanc", "annee"];

// ---------- Lectures D1 de secours ----------
//
// Les appareils contactent directement ÉcoleDirecte puis importent les
// flux utiles. Le worker ne lit que les miroirs school_data.
//
// Ces fonctions reconstruisent les mêmes formes que les endpoints live
// (format:true = la forme allégée consommée par les clients) à partir des
// tables ed_homeworks / ed_marks / ed_timetable.

// ed_homeworks.raw = JSON du devoir complet (assaini) ; on le
// re-groupe par date comme {code:200, data:{date:[devoirs]}} du live.
export async function EDhomeworksFromMirrors(env) {
  const db = env.SCHOOL_DATA;
  if (!db) return null;
  await ensureMirrorTables(db);

  const { results } = await db.prepare(
    "SELECT id_devoir, date, title, subject, done, raw, last_seen FROM ed_homeworks " +
    "WHERE deleted = 0 AND raw IS NOT NULL AND raw != '' ORDER BY date"
  ).all();
  if (!results?.length) return null;

  const data: Record<string, any[]> = {};
  for (const row of results as any[]) {
    let devoir: any = null;
    try { devoir = JSON.parse(row.raw); } catch { continue; }
    if (!devoir || typeof devoir !== "object") continue;
    // Expose the normalized columns alongside the sanitized ED record. The
    // raw payload may only contain subject IDs, so clients otherwise lose
    // the readable title and subject that the mirror already resolved.
    const title = String(row.title || "").trim();
    const subject = String(row.subject || "").trim();
    if (title) devoir.title = title;
    if (subject) devoir.matiereEnseignee = subject;
    const done = Number(row.done) === 1;
    // Le flag « fait » vit dans la colonne done (basculé via EDhomeworksDone)
    // — on le réinjecte dans le devoir brut pour les clients qui le lisent.
    devoir.fait = done;
    if (devoir.aFaire && typeof devoir.aFaire === "object") devoir.aFaire.fait = done;
    const key = row.date || "sans-date";
    (data[key] ||= []).push(devoir);
  }
  if (!Object.keys(data).length) return null;

  const json = { code: 200, data, _mirror: true };
  const syncedAt = results.map((row: any) => String(row.last_seen || "")).filter(Boolean).sort().at(-1) || null;
  return {
    ok: true,
    _mirror: true,
    _synced_at: syncedAt,
    // Forme allégée (filter:true) : les clients lisent `data` directement.
    code: 200,
    data,
    // Forme complète : enveloppe identique aux champs utiles du live.
    homeworks: { status: 200, json },
    originalLogin: null,
  };
}
// ed_marks (source='ed') → même forme que formatEDGrades() :
// {trimestre1:{matiere:[note…]}, …}. La clé « trimestre » (objet periode
// brut) n'est pas stockée en miroir — les clients itèrent les trimestres.
export async function EDgradesFromMirrors(env) {
  const db = env.SCHOOL_DATA;
  if (!db) return null;
  await ensureMirrorTables(db);

  const { results } = await db.prepare(
    "SELECT periode, matiere, titre, note, note_sur, coefficient, " +
    "non_significatif, date, date_saisie, commentaire, classe_moyenne, classe_min, classe_max " +
    "FROM ed_marks WHERE source = 'ed' ORDER BY date_saisie, date"
  ).all();
  if (!results?.length) return null;

  // Clés créées à la demande : seule la série réellement stockée apparaît
  // (trimestre1-3 ou semestre1-2), ce qui laisse le schéma déductible.
  const out: any = {};
  for (const r of results as any[]) {
    const periode = String(r.periode || "");
    if (!GRADE_PERIODS.includes(periode)) continue;
    const matiere = String(r.matiere || "");
    if (!matiere || matiere in Object.prototype) continue;
    ((out[periode] ||= {})[matiere] ||= []).push({
      note: r.note,
      noteSur: r.note_sur,
      coefficient: r.coefficient,
      significatif: Number(r.non_significatif) === 1,
      max: r.classe_max,
      min: r.classe_min,
      moyenne: r.classe_moyenne,
      titre: r.titre,
      date: r.date,
      dateSaisie: r.date_saisie,
      commentaire: r.commentaire || undefined,
    });
  }
  // Toutes les périodes vides → pas de données exploitables.
  if (!Object.values(out).some((m) => m && Object.keys(m).length)) return null;
  return out;
}

// Enveloppe non-filter pour grades : les appelants live reçoivent un gros
// objet de debug — les consommateurs réels utilisent filter:true, donc on
// renvoie la forme reconstruite sous `grades` + un ok franc.
export function EDgradesEnvelopeFromMirrors(filtered: any) {
  return {
    ok: true,
    _mirror: true,
    grades: filtered,
    originalLogin: null,
  };
}
