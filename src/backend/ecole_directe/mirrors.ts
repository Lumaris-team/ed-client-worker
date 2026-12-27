import { ensureMirrorTables } from "./sync.js";
import { EDaverages, EDnewgrades } from "./grades.js";

// ---------- Lectures D1 de secours ----------
//
// ED bloque l'egress des workers : une fois la session « chaude » (token
// importé depuis l'appareil), les endpoints live (cahierdetexte.awp,
// notes.awp…) répondent encore en erreur depuis nos serveurs. Les clients
// (iOS, web, widgets) ont alors besoin des dernières données réelles —
// elles vivent dans les miroirs school_data remplis par EDsyncImported à
// chaque import session/full et par le cron.
//
// Ces fonctions reconstruisent les mêmes formes que les endpoints live
// (format:true = la forme allégée consommée par les clients) à partir des
// tables homeworks / ed_marks / ed_timetable.

// homeworks.raw = JSON du devoir complet (assaini professeurs) ; on le
// re-groupe par date comme {code:200, data:{date:[devoirs]}} du live.
export async function EDhomeworksFromMirrors(env) {
  const db = env.SCHOOL_DATA;
  if (!db) return null;
  await ensureMirrorTables(db);

  const { results } = await db.prepare(
    "SELECT id_devoir, date, title, subject, done, raw FROM homeworks " +
    "WHERE deleted = 0 AND raw IS NOT NULL AND raw != '' ORDER BY date"
  ).all();
  if (!results?.length) return null;

  const data: Record<string, any[]> = {};
  for (const row of results as any[]) {
    let devoir: any = null;
    try { devoir = JSON.parse(row.raw); } catch { continue; }
    if (!devoir || typeof devoir !== "object") continue;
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
  return {
    ok: true,
    _mirror: true,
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

// ---------- Wrappers utilisés par EDfunction ----------

// Succès homeworks : filter:true → {code:200, data:{…}} ; filter:false →
// enveloppe {ok:true, homeworks:{json:{code:200,data}}}.
function homeworksLiveFailed(res: any, filter: boolean): boolean {
  if (!res || typeof res !== "object") return true;
  if (filter === true) return res.code !== 200 || !res.data;
  if (res.ok === false) return true;
  if (res.session?.invalid || res.session?.expired || res.session?.forbidden) return true;
  return res?.homeworks?.json?.code !== 200 || !res?.homeworks?.json?.data;
}

// Renvoie la réponse live si elle est exploitable, sinon le miroir D1,
// sinon l'erreur d'origine (ou un marqueur si tout a échoué).
export async function EDhomeworksMaybeMirror(env, informations, filter, liveFn) {
  let res: any = null;
  try { res = await liveFn(); } catch { res = null; }
  if (!homeworksLiveFailed(res, filter)) return res;
  const mirror = await EDhomeworksFromMirrors(env).catch(() => null);
  if (mirror) {
    // filter:true → seule la forme {code,data} allégée ; sinon l'enveloppe.
    return filter === true ? { code: 200, data: mirror.data, _mirror: true } : mirror;
  }
  return res ?? { ok: false, error: "homeworks indisponible (live + miroir vides)" };
}

const GRADE_PERIODS = ["trimestre1", "trimestre2", "trimestre3", "semestre1", "semestre2", "examen_blanc", "annee"];

function gradesFeedValid(feed: any): boolean {
  return !!feed && typeof feed === "object" &&
    GRADE_PERIODS.some((p) => feed[p] && typeof feed[p] === "object");
}

// Succès grades filter:true → formatEDGrades() {trimestre1:{…}, …} avec au
// moins une période non vide. filter:false → enveloppe {ok:true, …}.
function gradesLiveFailed(res: any, filter: boolean, threw: boolean): boolean {
  if (threw || !res || typeof res !== "object") return true;
  if (filter === true) return !gradesFeedValid(res);
  return res.ok === false;
}

// filter:true → forme notes reconstruite ; filter:false → enveloppe.
// Échec total → {ok:false, error} pour que le client voie une vraie erreur.
export async function EDgradesMaybeMirror(env, informations, filter, liveFn) {
  let res: any = null;
  let threw = false;
  try { res = await liveFn(); } catch { threw = true; }
  if (!gradesLiveFailed(res, filter, threw)) return res;
  const mirror = await EDgradesFromMirrors(env).catch(() => null);
  if (!mirror) {
    return threw || !res
      ? { ok: false, error: "notes indisponibles (live + miroir vides)" }
      : res;
  }
  if (filter === true) return { ...mirror, _mirror: true };
  return EDgradesEnvelopeFromMirrors(mirror);
}

// averages / new-grades consomment la forme filter:true de EDgrades — on
// passe par le même wrapper pour hériter du fallback miroir, puis on
// vérifie que la forme notes est bien valide avant de la réutiliser.
export async function EDgradesFeedMaybeMirror(env, informations, liveFn) {
  const res = await EDgradesMaybeMirror(env, informations, true, liveFn);
  return gradesFeedValid(res) ? res : null;
}

export async function EDaveragesMaybeMirror(env, informations, liveFn) {
  const feed = await EDgradesFeedMaybeMirror(env, informations, liveFn);
  if (!feed) return { ok: false, error: "moyennes indisponibles (live + miroir vides)" };
  return EDaverages(feed);
}

export async function EDnewgradesMaybeMirror(env, informations, liveFn) {
  const feed = await EDgradesFeedMaybeMirror(env, informations, liveFn);
  if (!feed) return {};
  return EDnewgrades(feed);
}
