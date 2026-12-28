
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
    const start = c?.horaireDebut || c?.start || c?.debut;
    const date = [start,c?.start,c?.date,c?.dateDebut,c?.debut].map(civil).find(v=>/^\d{4}-\d\d-\d\d/.test(v))?.slice(0,10);
    const time = hm(start);
    if (!date || !time) continue;
    const index = (Date.parse(date)-monday)/dayMS;
    if (!Number.isInteger(index)) continue;
    dated++;
    if (index < 0 || index >= 14) continue;
    const week = index < 7 ? out.semaineA : out.semaineB;
    const isAnnule = [c.isAnnule,c.annule,c.annulee].some(v=>[true,1,"true","1"].includes(v));
    const matiereEnseignee = c.matiereEnseignee || c.libelle || c.matiere?.libelle || c.matiere?.nom ||
      (typeof c.matiere === "string" ? c.matiere : "");
    week[GRID_DAYS[index%7]].push({...c,date,isAnnule,matiereEnseignee,horaireDebut:time,horaireFin:hm(c.horaireFin || c.end || c.fin)});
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
  return result && {...result,_mirror:true,timetable_at:at};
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
    if (parsed?.semaineA && parsed?.semaineB) return rebaseTimetable(parsed,row.created_at);
    const grid = timetableGridFromPayload({ data: parsed?.raw ?? parsed });
    return grid && {...grid,_mirror:true,timetable_at:row.created_at};
  } catch {
    return null;
  }
}
