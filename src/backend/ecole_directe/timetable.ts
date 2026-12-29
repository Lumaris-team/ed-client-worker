
import { sanitizeEdImport } from "./privacy.js";

const GRID_DAYS = ["lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche"];
const dayMS = 86400000;
const paris = new Intl.DateTimeFormat("sv-SE", { timeZone:"Europe/Paris", dateStyle:"short", timeStyle:"medium" });
function civil(value) {
  const text = String(value ?? "");
  if (value instanceof Date || /(?:Z|[+-]\d\d:?\d\d)$/.test(text)) {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? paris.format(date) : "";
  }
  return text;
}
function mondayOf(value) {
  const date = new Date(civil(value).slice(0,10) + "T00:00:00Z");
  return date.getTime() - ((date.getUTCDay()+6)%7)*dayMS;
}
function hm(value) {
  const match = civil(value).match(/(?:^|[ T])([01]?\d|2[0-3]):([0-5]\d)/);
  return match ? match[1].padStart(2,"0")+":"+match[2] : "";
}
function dateKey(ms) { return new Date(ms).toISOString().slice(0,10); }
function addCalendarMonths(date, months) {
  const [year, month, day] = date.split("-").map(Number);
  const target = new Date(Date.UTC(year, month - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  return `${target.getUTCFullYear()}-${String(target.getUTCMonth() + 1).padStart(2,"0")}-${String(Math.min(day,lastDay)).padStart(2,"0")}`;
}
function courseStart(course) {
  return course?.horaireDebut || course?.start || course?.debut || course?.start_date || "";
}
function courseEnd(course) {
  return course?.horaireFin || course?.end || course?.fin || course?.end_date || "";
}
function courseDate(course) {
  return [courseStart(course), course?.date, course?.dateDebut, course?.date_debut]
    .map(civil).find(value => /^\d{4}-\d\d-\d\d/.test(value))?.slice(0,10) || "";
}
function courseSubject(course) {
  const matiere = course?.matiere;
  return String(course?.matiereEnseignee || course?.libelleCourt || course?.libelle || course?.intitule ||
    matiere?.libelle || matiere?.nom || (typeof matiere === "string" ? matiere : "Cours"));
}
const SCHOOL_BREAK_RE = /\b(?:vacances?|cong[eé]s|jours? f[eé]ri[eé]s?|fermeture(?:s)?)\b/i;
function schoolBreakLabel(course) {
  const found = [];
  const visit = (value, depth = 0) => {
    if (depth > 3 || found.length >= 12 || value == null) return;
    if (typeof value === "string") {
      if (value.length < 240 && SCHOOL_BREAK_RE.test(value)) found.push(value.trim());
      return;
    }
    if (Array.isArray(value)) { for (const child of value.slice(0, 20)) visit(child, depth + 1); return; }
    if (typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        if (/^(?:libelle|libelleCourt|libelleLong|intitule|titre|nom|type|description|statut|nature|evenement|matiere|journee)$/i.test(key)) visit(child, depth + 1);
      }
    }
  };
  visit(course);
  return found.find((text) => SCHOOL_BREAK_RE.test(text)) || null;
}
function dateOnly(value) {
  const text = civil(value);
  return /^\d{4}-\d\d-\d\d/.test(text) ? text.slice(0, 10) : "";
}

/** Périodes explicitement marquées congés/vacances dans le flux ED. */
export function timetableSchoolBreaksFromPayload(payload, now = new Date(), horizonMonths = 3) {
  if (Number(payload?.code ?? payload?.json?.code ?? 200) !== 200) return [];
  const raw = Array.isArray(payload) ? payload : payload?.data ?? payload?.json?.data;
  const courses = Array.isArray(raw) ? raw : raw?.cours;
  if (!Array.isArray(courses)) return [];
  const today = civil(now).slice(0, 10);
  const end = addCalendarMonths(today, Math.max(1, Number(horizonMonths) || 3));
  const ranges = new Map();
  for (const item of courses) {
    const label = schoolBreakLabel(item);
    if (!label) continue;
    const start = dateOnly(item?.dateDebut ?? item?.date_debut ?? item?.date ?? item?.start_date ?? courseStart(item));
    const finish = dateOnly(item?.dateFin ?? item?.date_fin ?? item?.end_date ?? courseEnd(item)) || start;
    if (!start || !finish || finish < start || finish < today || start > end) continue;
    const clippedStart = start < today ? today : start;
    const clippedEnd = finish > end ? end : finish;
    const key = `${clippedStart}|${clippedEnd}|${label}`;
    ranges.set(key, { start: clippedStart, end: clippedEnd, label: label.slice(0, 120) });
  }
  return [...ranges.values()].sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
}
function cancelled(course) {
  const flags = [course?.isAnnule, course?.annule, course?.annulee];
  if (flags.some(value => [true,1,"true","1"].includes(value))) return true;
  return [course?.statut, course?.status, course?.libelleStatut, course?.etat]
    .some(value => typeof value === "string" && /annul/i.test(value) && !/\b(?:non|pas)\s+annul/i.test(value));
}

function modified(course) {
  const flags = [course?.isModifie, course?.modifie, course?.modifiee, course?.modified, course?.isModified];
  if (flags.some(value => [true, 1, "true", "1"].includes(value))) return true;
  return [course?.statut, course?.status, course?.libelleStatut, course?.etat]
    .some(value => typeof value === "string" && /modifi/i.test(value) && !/(?:non|pas)\s+modifi/i.test(value));
}

function courseIdentity(course, date, subject) {
  const id = course?.idCours ?? course?.id_cours ?? course?.idSeance ?? course?.id_seance ??
    course?.idEvenement ?? course?.id_evenement ?? course?.id;
  if (id !== undefined && id !== null && String(id).trim()) return { key: `id:${String(id).trim()}`, kind: "id" };
  return { key: `date-subject:${date}|${subject.toLocaleLowerCase("fr-FR")}`, kind: "date-subject" };
}

function courseRoom(course) {
  const value = course?.salle;
  return String(value && typeof value === "object" ? value.libelle ?? value.nom ?? "" : value ?? "").trim();
}

function rawCourses(payload) {
  if (Number(payload?.code ?? payload?.json?.code ?? 200) !== 200) return [];
  const raw = Array.isArray(payload) ? payload : payload?.data ?? payload?.json?.data;
  const courses = Array.isArray(raw) ? raw : raw?.cours;
  return Array.isArray(courses) ? courses : [];
}

/** Privacy-safe course summaries used to detect timetable edits over the whole three-month feed. */
export function timetableCoursesNext3MonthsFromPayload(payload, now = new Date(), horizonMonths = 3) {
  const today = civil(now).slice(0, 10);
  const end = addCalendarMonths(today, Math.max(1, Number(horizonMonths) || 3));
  return rawCourses(payload).flatMap(course => {
    const date = courseDate(course);
    if (!date || date < today || date > end) return [];
    const subject = courseSubject(course).trim() || "Cours";
    const identity = courseIdentity(course, date, subject);
    const fallbackKey = `date-subject:${date}|${subject.toLocaleLowerCase("fr-FR")}`;
    return [{
      key: identity.key,
      identityKind: identity.kind,
      fallbackKey,
      date,
      horaireDebut: hm(courseStart(course)),
      horaireFin: hm(courseEnd(course)),
      subject,
      salle: courseRoom(course),
      isAnnule: cancelled(course),
      isModifie: modified(course),
    }];
  }).sort((a, b) => a.date.localeCompare(b.date) || a.horaireDebut.localeCompare(b.horaireDebut) || a.subject.localeCompare(b.subject));
}

function uniqueCourseIndex(courses, identityKind, keyField = "key") {
  const counts = new Map();
  for (const course of courses) {
    if (identityKind && course?.identityKind !== identityKind) continue;
    const key = course?.[keyField];
    if (!key) continue;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const out = new Map();
  for (const course of courses) {
    if (identityKind && course?.identityKind !== identityKind) continue;
    const key = course?.[keyField];
    if (key && counts.get(key) === 1) out.set(key, course);
  }
  return out;
}

const MODIFIED_FIELDS = [
  ["date", "date"], ["horaireDebut", "horaireDebut"], ["horaireFin", "horaireFin"],
  ["subject", "subject"], ["salle", "salle"], ["isAnnule", "isAnnule"],
];

/**
 * Compare successive full-range snapshots and retain detected edits until the course date
 * leaves the three-month window. Fallback date+subject matches are used only when unique.
 */
export function timetableModifiedCoursesFromSnapshots(previousCourses, currentCourses, previousChanges = [], now = new Date(), horizonMonths = 3) {
  const today = civil(now).slice(0, 10);
  const end = addCalendarMonths(today, Math.max(1, Number(horizonMonths) || 3));
  const prevById = uniqueCourseIndex(Array.isArray(previousCourses) ? previousCourses : [], "id");
  const currById = uniqueCourseIndex(Array.isArray(currentCourses) ? currentCourses : [], "id");
  const prevByFallback = uniqueCourseIndex(Array.isArray(previousCourses) ? previousCourses : [], null, "fallbackKey");
  const currByFallback = uniqueCourseIndex(Array.isArray(currentCourses) ? currentCourses : [], null, "fallbackKey");
  const next = new Map();

  for (const current of Array.isArray(currentCourses) ? currentCourses : []) {
    if (!current?.key || current.date < today || current.date > end) continue;
    const previous = current.identityKind === "id" ? prevById.get(current.key) : null;
    const matched = previous || (currByFallback.get(current.fallbackKey) === current ? prevByFallback.get(current.fallbackKey) : null);
    const changedFields = matched
      ? MODIFIED_FIELDS.filter(([field]) => String(matched[field] ?? "") !== String(current[field] ?? "")).map(([, field]) => field)
      : [];
    if (!changedFields.length && !current.isModifie) continue;
    const old = matched ? {
      date: matched.date, horaireDebut: matched.horaireDebut, horaireFin: matched.horaireFin,
      subject: matched.subject, salle: matched.salle, isAnnule: !!matched.isAnnule,
    } : null;
    const after = {
      date: current.date, horaireDebut: current.horaireDebut, horaireFin: current.horaireFin,
      subject: current.subject, salle: current.salle, isAnnule: !!current.isAnnule,
    };
    next.set(current.key, {
      key: current.key,
      date: current.date,
      subject: current.subject,
      horaireDebut: current.horaireDebut,
      horaireFin: current.horaireFin,
      salle: current.salle,
      before: old,
      after,
      changedFields,
      isModifie: !!current.isModifie,
    });
  }

  for (const item of Array.isArray(previousChanges) ? previousChanges : []) {
    if (!item?.key || !/^\d{4}-\d\d-\d\d$/.test(String(item.date || "")) || item.date < today || item.date > end) continue;
    if (!next.has(item.key)) next.set(item.key, item);
  }
  return [...next.values()].sort((a, b) => a.date.localeCompare(b.date) || String(a.horaireDebut || "").localeCompare(String(b.horaireDebut || "")));
}

export function filterUpcomingModifiedCourses(courses, now = new Date(), horizonMonths = 3) {
  return filterUpcomingCourses(courses, now, horizonMonths);
}

export function filterUpcomingCourses(courses, now = new Date(), horizonMonths = 3) {
  if (!Array.isArray(courses)) return [];
  const today = civil(now).slice(0, 10);
  const end = addCalendarMonths(today, Math.max(1, Number(horizonMonths) || 3));
  return courses.filter(course => /^\d{4}-\d\d-\d\d$/.test(String(course?.date || "")) && course.date >= today && course.date <= end);
}

export function timetableCourseKey(course) {
  const pick = value => String(typeof value === "object" && value !== null
    ? (value.libelle ?? value.nom ?? value.id ?? "") : value ?? "").trim();
  return [
    pick(courseDate(course)), pick(hm(courseStart(course))), pick(hm(courseEnd(course))),
    pick(course?.salle), pick(courseSubject(course)),
  ].join("|");
}

/** Cancelled lessons across the next three calendar months, independent of the two-week UI grid. */
export function timetableCancelledCoursesFromPayload(payload, now = new Date(), horizonMonths = 3) {
  if (Number(payload?.code ?? payload?.json?.code ?? 200) !== 200) return [];
  const raw = Array.isArray(payload) ? payload : payload?.data ?? payload?.json?.data;
  const courses = Array.isArray(raw) ? raw : raw?.cours;
  if (!Array.isArray(courses)) return [];
  const today = civil(now).slice(0,10);
  const end = addCalendarMonths(today, Math.max(1, Number(horizonMonths) || 3));
  const out = new Map();
  for (const course of courses) {
    const date = courseDate(course);
    if (!date || date < today || date > end || !cancelled(course)) continue;
    const start = hm(courseStart(course));
    const finish = hm(courseEnd(course));
    const rawRoom = course?.salle;
    const room = String(rawRoom && typeof rawRoom === "object" ? rawRoom.libelle ?? rawRoom.nom ?? "" : rawRoom ?? "").trim();
    const subject = courseSubject(course).trim() || "Cours";
    const record = {
      key: timetableCourseKey({ ...course, date, horaireDebut:start, horaireFin:finish }),
      date, horaireDebut:start, horaireFin:finish, subject, salle:room, isAnnule:true,
    };
    out.set(record.key, record);
  }
  return [...out.values()].sort((a,b) => a.date.localeCompare(b.date) || a.horaireDebut.localeCompare(b.horaireDebut));
}

export function filterUpcomingCancelledCourses(courses, now = new Date(), horizonMonths = 3) {
  if (!Array.isArray(courses)) return [];
  const today = civil(now).slice(0,10);
  const end = addCalendarMonths(today, Math.max(1, Number(horizonMonths) || 3));
  return courses.filter(course => /^\d{4}-\d\d-\d\d$/.test(String(course?.date || "")) && course.date >= today && course.date <= end);
}

// Work in Paris school dates, independently of the Worker's UTC clock and DST.
export function timetableGridFromPayload(payload: any, now = new Date()) {
  if (Number(payload?.code ?? payload?.json?.code ?? 200) !== 200) return null;
  const raw = Array.isArray(payload) ? payload : payload?.data ?? payload?.json?.data;
  const courses = Array.isArray(raw) ? raw : raw?.cours;
  if (!Array.isArray(courses)) return null;
  const monday = mondayOf(now);
  const out:any = { semaineA:{}, semaineB:{}, weekStart:dateKey(monday) };
  for (const week of [out.semaineA,out.semaineB]) for (const day of GRID_DAYS) week[day] = [];
  let dated = 0;
  for (const c of courses) {
    const start = courseStart(c);
    const date = courseDate(c);
    const time = hm(start);
    if (!date) continue;
    const index = (Date.parse(date)-monday)/dayMS;
    if (!Number.isInteger(index)) continue;
    dated++;
    if (!time || index < 0 || index >= 14) continue;
    const week = index < 7 ? out.semaineA : out.semaineB;
    const isAnnule = cancelled(c);
    week[GRID_DAYS[index%7]].push({...c,date,isAnnule,matiereEnseignee:courseSubject(c),horaireDebut:time,horaireFin:hm(courseEnd(c))});
  }
  if (courses.length && !dated) return null;
  for (const week of [out.semaineA,out.semaineB]) for (const day of GRID_DAYS)
    week[day].sort((a,b)=>a.horaireDebut.localeCompare(b.horaireDebut));
  return out;
}

export function rebaseTimetable(grid, at, now = new Date()) {
  const origin = mondayOf(grid.weekStart || at);
  if (!Number.isFinite(origin) || Math.abs(mondayOf(now)-origin) >= 14*dayMS) return null;
  const courses = [];
  for (const [i,week] of [grid.semaineA,grid.semaineB].entries()) {
    for (const [j,day] of GRID_DAYS.entries()) {
      for (const c of week?.[day] || []) courses.push({...c,date:c.date || dateKey(origin+(i*7+j)*dayMS)});
    }
  }
  const result = timetableGridFromPayload({data:courses},now);
  return result && {
    ...result,
    cancelledNext3Months: filterUpcomingCancelledCourses(grid.cancelledNext3Months, now),
    cancellationHorizonMonths: 3,
    coursesNext3Months: filterUpcomingCourses(grid.coursesNext3Months, now),
    modifiedNext3Months: filterUpcomingModifiedCourses(grid.modifiedNext3Months, now),
    modificationHorizonMonths: 3,
    schoolBreaks: Array.isArray(grid.schoolBreaks) ? grid.schoolBreaks : [],
    _mirror:true,
    timetable_at:at,
  };
}

// Last timetable mirror in school_data.ed_timetable (single-row table
// written by EDsync / main-client-worker). Served when ED is unreachable
// from the worker egress so clients keep rendering the last-known planning
// instead of an empty grid. Returns null when absent/unusable.
export async function timetableSnapshotFromD1(env) {
  const db = env.SCHOOL_DATA;
  if (!db) return null;
  try {
    // La table n'existe que si un sync/store a déjà abouti — sans ce
    // CREATE, chaque lecture sur une base vierge loguait « d1_run ERROR:
    // no such table » (attrapé, mais bruit dans les logs worker).
    await db.prepare(`CREATE TABLE IF NOT EXISTS ed_timetable (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`).run();
    const row = await db.prepare("SELECT payload, created_at FROM ed_timetable WHERE id = 1").first();
    if (!row?.payload) return null;
    const parsed = sanitizeEdImport(JSON.parse(row.payload));
    const cleanPayload = JSON.stringify(parsed);
    if (cleanPayload !== row.payload) {
      await db.prepare("UPDATE ed_timetable SET payload = ? WHERE id = 1").bind(cleanPayload).run();
    }
    if (parsed?.semaineA && parsed?.semaineB) {
      const rebased = rebaseTimetable(parsed,row.created_at);
      return rebased && {
        ...rebased,
        cancelledNext3Months: filterUpcomingCancelledCourses(parsed.cancelledNext3Months),
        cancellationHorizonMonths: 3,
        modifiedNext3Months: filterUpcomingModifiedCourses(parsed.modifiedNext3Months),
        modificationHorizonMonths: 3,
        schoolBreaks: Array.isArray(parsed.schoolBreaks)
          ? parsed.schoolBreaks
          : timetableSchoolBreaksFromPayload({ data: parsed.raw ?? parsed }),
      };
    }
    const raw = parsed?.raw ?? parsed;
    const grid = timetableGridFromPayload({ data: raw });
    return grid && {
      ...grid,
      cancelledNext3Months: timetableCancelledCoursesFromPayload({ data: raw }),
      coursesNext3Months: timetableCoursesNext3MonthsFromPayload({ data: raw }),
      modifiedNext3Months: filterUpcomingModifiedCourses(parsed?.modifiedNext3Months),
      cancellationHorizonMonths: 3,
      modificationHorizonMonths: 3,
      schoolBreaks: timetableSchoolBreaksFromPayload({ data: raw }),
      _mirror:true,
      timetable_at:row.created_at,
    };
  } catch {
    return null;
  }
}
