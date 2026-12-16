import { EDhomeworks } from "./homeworks.js";
import { EDtimetable } from "./timetable.js";
import { EDgrades } from "./grades.js";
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

const GRADE_PERIODS = ["trimestre1", "trimestre2", "trimestre3", "examen_blanc", "annee"];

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

export async function EDsubjects(env, informations) {
  const out = [];
  const map = new Map();
  const warnings = [];

  // 1) Homeworks — richest source: devoir.matiere carries ED ids.
  try {
    const hw = await EDhomeworks(env, informations, false);
    if (hw?.qcm_required) return hw;
    walk(hw?.homeworks?.json?.data ?? {}, out, map, "homeworks");
  } catch (error) {
    warnings.push(`homeworks: ${error?.message || error}`);
  }

  // 2) Timetable — cours names + any nested matière objects.
  try {
    const tt = await EDtimetable(env, informations, false);
    if (tt?.qcm_required) return tt;
    walk(tt?.timetable?.json ?? {}, out, map, "timetable");
  } catch (error) {
    warnings.push(`timetable: ${error?.message || error}`);
  }

  // 3) Grades — matière names only.
  try {
    const gr = await EDgrades(env, informations, true);
    if (gr?.qcm_required) return gr;
    for (const name of subjectNamesFromGrades(gr)) {
      collect(out, map, null, null, name, "grades");
    }
  } catch (error) {
    warnings.push(`grades: ${error?.message || error}`);
  }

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

// EDsubjectsFromMirrors — même agrégation que EDsubjects mais sourcée depuis
// les miroirs D1 (homeworks.raw, ed_timetable, ed_marks) au lieu d'appeler
// l'API ÉcoleDirecte. ED bloque l'egress des Workers : tant qu'aucun client
// n'a synchronisé, la liste est vide ; dès qu'un appareil a poussé ses
// payloads (session/full), les matières deviennent disponibles — c'est ce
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

  // 1) homeworks.raw — JSON du devoir complet : matiere porte les ids ED.
  try {
    const { results } = await db.prepare(
      "SELECT raw FROM homeworks WHERE deleted = 0 AND raw IS NOT NULL AND raw != ''"
    ).all();
    for (const row of results ?? []) {
      try { walk(JSON.parse(row.raw), out, map, "homeworks"); } catch { /* raw malformé */ }
    }
  } catch (e: any) {
    warnings.push(`homeworks: ${e?.message || e}`);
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
