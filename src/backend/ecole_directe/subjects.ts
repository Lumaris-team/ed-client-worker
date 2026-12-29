import { ensureMirrorTables } from "./sync.js";

// Aggregates every matière ÉcoleDirecte knows about the student:
//  - homework `devoir.matiere` objects carry the real ED ids (id/code/libelle)
//  - timetable cours expose names (matiereEnseignee / libelle)
//  - grades expose names only (libelleMatiere keys)
// Returns a deduplicated list so callers can reconcile local subjects.

const MATIERE_ID_KEYS = ["idMatiere", "id", "matiereId"];
const MATIERE_CODE_KEYS = ["codeMatiere", "code"];
const MATIERE_NAME_KEYS = [
  "libelleMatiere",
  "libelle",
  "nom",
  "name",
  "matiereEnseignement",
  "matiereEnseignee",
];
// String-valued keys that only ever carry a subject *name* (cours headers…).
const NAME_ONLY_KEYS = new Set([
  "matiereEnseignee",
  "matiereEnseignement",
  "libelleMatiere",
  "nomMatiere",
]);

function normName(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function pick(obj, keys) {
  for (const key of keys) {
    const value = obj?.[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return null;
}

function collect(out, map, id, code, name, source) {
  const cleanName = normName(name);
  if (!cleanName && (id === null || id === undefined || id === "")) return;
  const key = id !== null && id !== undefined && id !== ""
    ? `id:${id}`
    : `name:${cleanName.toLowerCase()}`;
  const existing = map.get(key);
  const entry = {
    id: id ?? null,
    code: code ?? null,
    name: cleanName || `Matière ${id}`,
    sources: existing ? existing.sources : [],
  };
  if (source && !entry.sources.includes(source)) entry.sources.push(source);
  if (!existing) {
    map.set(key, entry);
    out.push(entry);
    return;
  }
  // Merge: prefer the richest fields seen so far.
  existing.id = existing.id ?? entry.id;
  existing.code = existing.code ?? entry.code;
  if ((!existing.name || existing.name === `Matière ${existing.id}`) && entry.name) {
    existing.name = entry.name;
  }
  for (const s of entry.sources) {
    if (!existing.sources.includes(s)) existing.sources.push(s);
  }
}

function addMatiereObject(out, map, obj, source) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
  collect(
    out, map,
    pick(obj, MATIERE_ID_KEYS),
    pick(obj, MATIERE_CODE_KEYS),
    pick(obj, MATIERE_NAME_KEYS),
    source
  );
}

function walk(node, out, map, source, depth = 0) {
  if (!node || typeof node !== "object" || depth > 15) return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, out, map, source, depth + 1);
    return;
  }
  if (source === "timetable" && (node.horaireDebut || node.horaireFin || node.start || node.end)) {
    const rawSubject = node.matiereEnseignee || node.libelleCourt || node.libelle || node.intitule || node.matiere;
    const name = rawSubject && typeof rawSubject === "object"
      ? rawSubject.libelle || rawSubject.nom || rawSubject.name
      : rawSubject;
    if (typeof name === "string" && normName(name) && normName(name).toLocaleLowerCase("fr-FR") !== "cours") {
      collect(out, map, null, null, name, source);
    }
  }
  // Native ED matière record (idMatiere / codeMatiere / libelleMatiere).
  if (
    node.idMatiere !== undefined ||
    node.codeMatiere !== undefined ||
    node.libelleMatiere !== undefined
  ) {
    addMatiereObject(out, map, node, source);
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "matiere" || key === "matieres") {
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item && typeof item === "object") addMatiereObject(out, map, item, source);
          else if (typeof item === "string" && normName(item)) {
            collect(out, map, null, null, item, source);
          }
        }
      } else if (value && typeof value === "object") {
        addMatiereObject(out, map, value, source);
      } else if (typeof value === "string" && normName(value)) {
        collect(out, map, null, null, value, source);
      }
      continue;
    }
    if (typeof value === "string" && NAME_ONLY_KEYS.has(key) && normName(value)) {
      collect(out, map, null, null, value, source);
    }
    walk(value, out, map, source, depth + 1);
  }
}

const GRADE_PERIODS = ["trimestre1", "trimestre2", "trimestre3", "semestre1", "semestre2", "examen_blanc", "annee"];

function subjectNamesFromGrades(grades) {
  const names = [];
  if (!grades || typeof grades !== "object") return names;
  for (const periode of GRADE_PERIODS) {
    const matieres = grades[periode];
    if (!matieres || typeof matieres !== "object") continue;
    for (const name of Object.keys(matieres)) {
      if (normName(name)) names.push(name);
    }
  }
  return names;
}

export function subjectsFromFeeds(data:any,warnings:string[] = []) {
  const out = [];
  const map = new Map();
  walk(data.homeworks?.data, out, map, "homeworks");
  walk(data.timetable, out, map, "timetable");
  for (const name of subjectNamesFromGrades(data.grades)) collect(out,map,null,null,name,"grades");
  return finalizeSubjects(out, map, warnings);
}

// Merge name-only sightings into id-bearing entries with the same name —
// homework matière objects carry ids while timetable/grades only carry names.
function finalizeSubjects(out, map, warnings) {
  const byName = new Map();
  for (const entry of out) {
    if (entry.id !== null && entry.id !== undefined && entry.id !== "") {
      const key = entry.name.toLowerCase();
      if (!byName.has(key)) byName.set(key, entry);
    }
  }
  const merged = [];
  for (const entry of out) {
    const hasId = entry.id !== null && entry.id !== undefined && entry.id !== "";
    if (!hasId) {
      const target = byName.get(entry.name.toLowerCase());
      if (target) {
        for (const s of entry.sources) {
          if (!target.sources.includes(s)) target.sources.push(s);
        }
        continue;
      }
    }
    merged.push(entry);
  }
  merged.sort((a, b) => a.name.localeCompare(b.name, "fr"));
  return {
    ok: true,
    subjects: merged,
    count: merged.length,
    warnings,
  };
}

// EDsubjectsFromMirrors — agrégation sourcée depuis les miroirs D1
// (ed_homeworks.raw, ed_timetable, ed_marks). Tant qu'aucun appareil n'a
// synchronisé ses flux, la liste est vide ; après import, les matières sont
// disponibles — c'est ce
// qui alimente la réconciliation nocturne subjects-sync de l'updater.
export async function EDsubjectsFromMirrors(env) {
  const db = env.SCHOOL_DATA;
  if (!db) return { ok: false, error: "SCHOOL_DATA binding missing", subjects: [], count: 0 };
  const out = [];
  const map = new Map();
  const warnings = [];

  try {
    await ensureMirrorTables(db);
  } catch (e: any) {
    return { ok: false, error: `mirror tables: ${e?.message || e}`, subjects: [], count: 0 };
  }

  // 1) ed_homeworks.raw — JSON du devoir complet : matiere porte les ids ED.
  try {
    const { results } = await db.prepare(
      "SELECT raw FROM ed_homeworks WHERE deleted = 0 AND raw IS NOT NULL AND raw != ''"
    ).all();
    for (const row of results ?? []) {
      try { walk(JSON.parse(row.raw), out, map, "ed_homeworks"); } catch { /* raw malformé */ }
    }
  } catch (e: any) {
    warnings.push(`ed_homeworks: ${e?.message || e}`);
  }

  // 2) ed_timetable — grille {semaineA/B} ou payload brut cours.
  try {
    const row = await db.prepare("SELECT payload FROM ed_timetable WHERE id = 1").first();
    if (row?.payload) {
      const parsed = JSON.parse(row.payload);
      const grid = parsed?.semaineA || parsed?.semaineB
        ? parsed
        : { data: parsed?.raw ?? parsed };
      walk(grid, out, map, "timetable");
      // The persisted three-month snapshot has a normalized `subject` field;
      // include it too because some ED timetable rows expose no semaineA/B
      // entries after normalization.
      for (const listName of ["coursesNext3Months", "cancelledNext3Months", "modifiedNext3Months"]) {
        const courses = parsed?.[listName];
        if (!Array.isArray(courses)) continue;
        for (const course of courses) {
          const subject = String(course?.subject ?? "").trim();
          if (subject && subject.toLocaleLowerCase("fr-FR") !== "cours") {
            collect(out, map, null, null, subject, "timetable");
          }
        }
      }
    }
  } catch (e: any) {
    warnings.push(`timetable: ${e?.message || e}`);
  }

  // 3) ed_marks — noms de matières (équivalent des notes live).
  try {
    const { results } = await db.prepare(
      "SELECT DISTINCT matiere FROM ed_marks WHERE source = 'ed' AND matiere IS NOT NULL AND matiere != ''"
    ).all();
    for (const r of results ?? []) {
      collect(out, map, null, null, r.matiere, "grades");
    }
  } catch (e: any) {
    warnings.push(`grades: ${e?.message || e}`);
  }

  const result = finalizeSubjects(out, map, warnings);
  return { ...result, source: "d1_mirrors" };
}
