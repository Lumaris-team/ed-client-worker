import { EDhomeworks } from "./homeworks.js";
import { EDtimetable } from "./timetable.js";
import { EDgrades } from "./grades.js";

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

  // Merge name-only sightings into id-bearing entries with the same name —
  // homework matière objects carry ids while timetable/grades only carry names.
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
