// Client-fed ED data sync owned by ed-client-worker.
//
// Each run:
//   1. accepts only filtered school feeds fetched by the user's device,
//   2. refreshes the school_data D1 mirrors:
//        - grades    → ed_marks   (source='ed', is_new on first sight)
//        - homeworks → ed_homeworks  (signature diff, is_new/deleted flags)
//        - timetable → ed_timetable snapshot (single row, cold-session render)
//   3. pushes an iOS notification through crons-client-worker /run?job=notify
//      when a client import reveals NEW grades or newly cancelled courses.
//      The APNs/FCM secrets stay on the crons worker — only the notification
//      payload transits.
//
// Detection stores live in school_data so restarts never re-notify:
//   ed_marks.signature        — grade identity (same as EDnewgrades)
//   ed_timetable.payload      — previous timetable grid for cancel diffs
//   ed_homeworks.signature    — homework content hash

import { sanitizeEdImport } from "./privacy.js";
import { formatEDGrades } from "./grades.js";
import { enrichHomeworkPayload } from "./homeworks.js";
import { filterUpcomingCancelledCourses, filterUpcomingModifiedCourses, timetableCancelledCoursesFromPayload, timetableCoursesNext3MonthsFromPayload, timetableModifiedCoursesFromSnapshots, timetableCourseKey, timetableGridFromPayload, timetableSchoolBreaksFromPayload } from "./timetable.js";
import { logWarn, logError, errMsg } from "../../log.js";

const PERIODS = ["trimestre1", "trimestre2", "trimestre3", "semestre1", "semestre2", "examen_blanc", "annee"];
const PERIOD_LABELS: Record<string, string> = {
  trimestre1: "Trimestre 1",
  trimestre2: "Trimestre 2",
  trimestre3: "Trimestre 3",
  semestre1: "Semestre 1",
  semestre2: "Semestre 2",
  examen_blanc: "Examen blanc",
  annee: "Année",
};

// Defensive alias used for old mirror rows while they are rewritten.
const stripTeacherNames = sanitizeEdImport;

// ---------- D1 table ensure ----------

let marksReady = false;
async function ensureMarksTable(db) {
  if (marksReady) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS ed_marks (
    mark_id INTEGER NOT NULL,
    periode TEXT NOT NULL,
    matiere TEXT NOT NULL,
    titre TEXT,
    note TEXT NOT NULL,
    note_sur TEXT NOT NULL,
    coefficient TEXT,
    non_significatif BOOLEAN NOT NULL DEFAULT 0,
    date TEXT,
    date_saisie TEXT,
    commentaire TEXT,
    classe_moyenne TEXT,
    classe_min TEXT,
    classe_max TEXT,
    source TEXT,
    is_new BOOLEAN,
    signature TEXT
  )`).run();
  for (const col of ["source TEXT", "is_new BOOLEAN", "signature TEXT", "commentaire TEXT"]) {
    try { await db.prepare(`ALTER TABLE ed_marks ADD COLUMN ${col}`).run(); } catch { /* exists */ }
  }
  marksReady = true;
}

let hwReady = false;
let homeworkSyncQueueReady = false;
let legacyHomeworkRowsSanitized = false;
let legacyTimetableSanitized = false;
async function ensureHomeworksTable(db) {
  if (hwReady) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS ed_homeworks (
    id_devoir   TEXT PRIMARY KEY,
    date        TEXT,
    signature   TEXT NOT NULL,
    title       TEXT,
    subject     TEXT,
    done        INTEGER NOT NULL DEFAULT 0,
    is_new      INTEGER NOT NULL DEFAULT 0,
    deleted     INTEGER NOT NULL DEFAULT 0,
    first_seen  TEXT NOT NULL,
    last_seen   TEXT NOT NULL,
    last_changed TEXT,
    raw         TEXT,
    content_signature TEXT,
    prev_raw    TEXT,
    task_change_sig TEXT
  )`).run();
  for (const col of ["content_signature TEXT", "prev_raw TEXT", "task_change_sig TEXT"]) {
    try { await db.prepare(`ALTER TABLE ed_homeworks ADD COLUMN ${col}`).run(); } catch { /* exists */ }
  }
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_ed_homeworks_deleted ON ed_homeworks(deleted)").run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_ed_homeworks_date ON ed_homeworks(date)").run();
  hwReady = true;
}

async function ensureHomeworkSyncQueueTable(db) {
  if (homeworkSyncQueueReady) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS ed_homework_sync_queue (
    id_devoir TEXT PRIMARY KEY NOT NULL,
    done INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  )`).run();
  homeworkSyncQueueReady = true;
}

async function sanitizeLegacyHomeworks(db) {
  if (legacyHomeworkRowsSanitized) return;
  await ensureHomeworksTable(db);
  const { results = [] } = await db.prepare("SELECT id_devoir, raw, prev_raw FROM ed_homeworks WHERE raw IS NOT NULL OR prev_raw IS NOT NULL").all();
  const updates = [];
  for (const row of results as any[]) {
    let raw = row.raw;
    let prev = row.prev_raw;
    try { if (raw) raw = stableStringify(sanitizeEdImport(JSON.parse(raw))); } catch { raw = null; }
    try { if (prev) prev = stableStringify(sanitizeEdImport(JSON.parse(prev))); } catch { prev = null; }
    if (raw !== row.raw || prev !== row.prev_raw) {
      updates.push(db.prepare("UPDATE ed_homeworks SET raw = ?, prev_raw = ? WHERE id_devoir = ?").bind(raw, prev, row.id_devoir));
    }
  }
  for (let i = 0; i < updates.length; i += 100) await db.batch(updates.slice(i, i + 100));
  legacyHomeworkRowsSanitized = true;
}

async function sanitizeLegacyTimetable(db) {
  if (legacyTimetableSanitized) return;
  const row = await db.prepare("SELECT payload FROM ed_timetable WHERE id = 1").first();
  if (row?.payload) {
    try {
      const clean = stableStringify(sanitizeEdImport(JSON.parse(row.payload)));
      if (clean !== row.payload) {
        await db.prepare("UPDATE ed_timetable SET payload = ? WHERE id = 1").bind(clean).run();
      }
    } catch { /* an invalid legacy snapshot is not trusted or rewritten */ }
  }
  legacyTimetableSanitized = true;
}

let ttReady = false;
async function ensureTimetableTable(db) {
  if (ttReady) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS ed_timetable (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`).run();
  ttReady = true;
}

// Toutes les tables miroirs en une fois — utilisé par les lecteurs D1
// (ex. EDsubjectsFromMirrors) qui ne passent pas par EDsync.
export async function ensureMirrorTables(db) {
  await ensureMarksTable(db);
  await ensureHomeworksTable(db);
  await ensureHomeworkSyncQueueTable(db);
  await ensureTimetableTable(db);
  await sanitizeLegacyHomeworks(db);
  await sanitizeLegacyTimetable(db);
}

// ---------- helpers ----------

function norm(v: any): string {
  return String(v ?? "").trim();
}

function truthy(v: any): number {
  return v === true || v === 1 || ["1", "true", "oui"].includes(String(v ?? "").trim().toLowerCase()) ? 1 : 0;
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Same identity as crons grades.ts / EDnewgrades makeNoteId.
function makeNoteId(periode: string, matiere: string, note: any): string {
  return [
    norm(periode), norm(matiere), norm(note?.dateSaisie), norm(note?.date),
    norm(note?.titre), norm(note?.note), norm(note?.noteSur),
    norm(note?.coefficient), norm(note?.min), norm(note?.max),
    norm(note?.significatif), norm(note?.moyenne),
  ].join("||");
}

function flattenGrades(grades: any) {
  const out: { periode: string; matiere: string; note: any; signature: string }[] = [];
  if (!grades || typeof grades !== "object") return out;
  for (const periode of PERIODS) {
    const matieres = grades[periode];
    if (!matieres || typeof matieres !== "object") continue;
    for (const [matiere, notes] of Object.entries<any>(matieres)) {
      if (!Array.isArray(notes)) continue;
      for (const note of notes) {
        out.push({ periode, matiere, note, signature: makeNoteId(periode, matiere, note) });
      }
    }
  }
  return out;
}

function flattenHomeworks(payload) {
  const map = new Map<string, { devoir: any; date: string | null }>();
  const data = payload?.data;
  if (!data || typeof data !== "object") return map;
  for (const [date, list] of Object.entries<any>(data)) {
    if (!Array.isArray(list)) continue;
    for (const devoir of list) {
      const id = devoir?.aFaire?.idDevoir ?? devoir?.idDevoir ?? devoir?.aFaire?.id ?? devoir?.id;
      if (id === null || id === undefined) continue;
      map.set(String(id), { devoir, date });
    }
  }
  return map;
}

// Deep clone minus the "done" flags — checking a devoir on ED must NOT
// count as a content modification (otherwise every task check would fire a
// notification + AI rewrite of the linked Lumaris task).
const DONE_KEYS = new Set(["fait", "effectue", "done", "realise", "completed"]);
function stripDoneFlags(value) {
  if (Array.isArray(value)) return value.map(stripDoneFlags);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (DONE_KEYS.has(String(k).toLowerCase())) continue;
      out[k] = stripDoneFlags(v);
    }
    return out;
  }
  return value;
}

function extractHomeworkFields(devoir) {
  const title =
    devoir?.titre ?? devoir?.intitule ?? devoir?.devoir ??
    devoir?.aFaire?.devoir ?? devoir?.matiere?.aFaire?.devoir ?? null;
  const subject =
    devoir?.matiere?.libelle ?? devoir?.matiere?.nom ?? devoir?.matiere ??
    devoir?.aFaire?.matiere?.libelle ?? null;
  const doneRaw = devoir?.fait ?? devoir?.effectue ?? devoir?.done ?? devoir?.aFaire?.fait ?? 0;
  return {
    title: typeof title === "string" ? title : title != null ? String(title) : null,
    subject: typeof subject === "string" ? subject : subject != null ? String(subject) : null,
    done: [1,true,"1","true"].includes(doneRaw) ? 1 : 0,
  };
}

// ---------- timetable: cancelled-course diff ----------

// Used only to recognize cancellations already visible in a pre-three-month mirror.
function cancelledCourses(tt: any): Map<string, any> {
  const out = new Map<string, any>();
  if (!tt || typeof tt !== "object") return out;
  for (const grid of [tt.semaineA, tt.semaineB]) {
    if (!grid || typeof grid !== "object") continue;
    for (const list of Object.values<any>(grid)) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (entry?.isAnnule !== true && entry?.isAnnule !== 1 && entry?.isAnnule !== "true") continue;
        out.set(timetableCourseKey(entry), {
          key: timetableCourseKey(entry), date: entry.date,
          horaireDebut: entry.horaireDebut, horaireFin: entry.horaireFin,
          subject: entry.matiereEnseignee || entry.libelle || entry.matiere || "Cours",
          salle: entry.salle || "", isAnnule: true,
        });
      }
    }
  }
  return out;
}

// ---------- push relay (crons-client-worker owns APNs/FCM secrets) ----------

async function notify(env, payload: { title: string; body: string; click?: string; kind?: string; id?: string; exclude?: string }) {
  if (!env.CRONS) return { skipped: "CRONS binding missing" };
  try {
    const res = await env.CRONS.fetch("https://crons.internal/run?job=notify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    return await res.json().catch(() => ({ status: res.status }));
  } catch (e) {
    return { error: e?.message };
  }
}

// ---------- D1 sync steps ----------

async function syncGrades(db, grades): Promise<{ checked: number; inserted: number; fresh: any[]; seeding: boolean }> {
  await ensureMarksTable(db);
  await db.prepare("UPDATE ed_marks SET is_new = 0 WHERE source = 'ed' AND is_new = 1").run();
  // Purge rows whose period key the current scheme no longer emits (e.g.
  // trimestre* stored before the school switched to semesters).
  const validPeriods = Object.keys(grades || {}).filter((k) =>
    /^(?:trimestre|semestre)\d+$|^examen_blanc$|^annee$/.test(k));
  if (validPeriods.length) {
    const ph = validPeriods.map(() => "?").join(",");
    await db.prepare(`DELETE FROM ed_marks WHERE source = 'ed' AND periode NOT IN (${ph})`)
      .bind(...validPeriods).run();
  }
  const flat = flattenGrades(grades);
  if (flat.length === 0) return { checked: 0, inserted: 0, fresh: [], seeding: false };

  const { results: seenRows } = await db
    .prepare("SELECT signature FROM ed_marks WHERE source = 'ed' AND signature IS NOT NULL")
    .all();
  const seen = new Set<string>((seenRows || []).map((r: any) => String(r.signature)));
  const seeding = seen.size === 0;

  const fresh = flat.filter((f) => !seen.has(f.signature));
  if (fresh.length === 0) return { checked: flat.length, inserted: 0, fresh: [], seeding };

  let markId = Number((await db.prepare("SELECT COALESCE(MAX(mark_id), 0) + 1 AS id FROM ed_marks").first())?.id) || 1;
  const now = new Date().toISOString().slice(0, 10);
  const statements = fresh.map((f) => {
    const n = f.note || {};
    const id = markId++;
    return db.prepare(
      `INSERT INTO ed_marks
         (mark_id, periode, matiere, titre, note, note_sur, coefficient,
          non_significatif, date, date_saisie, classe_moyenne, classe_min,
          classe_max, commentaire, source, is_new, signature)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ed', ?, ?)`
    ).bind(
      id, f.periode, f.matiere, norm(n.titre) || null,
      norm(n.note) || "?", norm(n.noteSur) || "20", norm(n.coefficient) || "1",
      truthy(n.significatif), norm(n.date) || null, norm(n.dateSaisie) || now,
      norm(n.moyenne) || null, norm(n.min) || null, norm(n.max) || null,
      norm(n.commentaire) || null,
      seeding ? 0 : 1, f.signature
    );
  });
  for (let i = 0; i < statements.length; i += 100) {
    await db.batch(statements.slice(i, i + 100));
  }
  return { checked: flat.length, inserted: fresh.length, fresh, seeding };
}

async function syncHomeworks(db, payload): Promise<Record<string, any>> {
  await sanitizeLegacyHomeworks(db);
  const seen = flattenHomeworks(payload);
  if (seen.size === 0) return { skipped_empty: 1 };

  const { results: pendingRows = [] } = await db.prepare(
    "SELECT id_devoir, done FROM ed_homework_sync_queue"
  ).all();
  const pendingDone = new Map<string, number>((pendingRows || []).map((row: any) => [String(row.id_devoir), Number(row.done) === 1 ? 1 : 0]));

  const { results: existingRows } = await db.prepare("SELECT * FROM ed_homeworks").all();
  const existing = new Map<string, any>((existingRows || []).map((r: any) => [String(r.id_devoir), r]));

  const now = new Date().toISOString();
  const statements = [];
  const stats: Record<string, number> = { inserted: 0, modified: 0, deleted: 0, restored: 0, unchanged: 0 };
  const fresh: { id: string; date: string | null; fields: any; devoir: any }[] = [];
  // Content-level change events (done-flag toggles excluded) — drive task
  // updates + notifications. kind: "modified" | "restored" | "deleted".
  const changed: { id: string; kind: string; date: string | null; fields: any }[] = [];

  for (const [id, { devoir, date }] of seen) {
    const cleanDevoir = sanitizeEdImport(devoir ?? {});
    const signature = await sha256Hex(stableStringify(cleanDevoir));
    const contentSig = await sha256Hex(stableStringify(stripDoneFlags(cleanDevoir)));
    const fields = extractHomeworkFields(cleanDevoir);
    const doneToStore = pendingDone.has(id) ? pendingDone.get(id) : fields.done;
    // Le JSON brut persisté est assaini (pas de nom de professeur en D1) ;
    // les signatures restent calculées sur l'objet complet pour ne pas
    // invalider le diff existant.
    const rawJson = stableStringify(cleanDevoir);
    const row = existing.get(id);

    if (!row) {
      statements.push(db.prepare(
        `INSERT INTO ed_homeworks
           (id_devoir, date, signature, content_signature, title, subject, done, is_new, deleted,
            first_seen, last_seen, last_changed, raw, task_change_sig)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?)`
      ).bind(id, date ?? null, signature, contentSig, fields.title, fields.subject,
             doneToStore, now, now, now, rawJson, contentSig));
      stats.inserted++;
      fresh.push({ id, date: date ?? null, fields, devoir: cleanDevoir });
      continue;
    }

    const wasDeleted = Number(row.deleted) === 1;
    const changedSig = row.signature !== signature;
    // NULL baseline (rows created before content_signature existed, or by
    // the crons job) → conservatively treat as a content change so a real
    // edit is never missed; done-only toggles on seeded rows stay quiet.
    const prevContentSig = row.content_signature ?? null;
    const contentChanged = prevContentSig == null ? changedSig : prevContentSig !== contentSig;

    if (changedSig || wasDeleted) {
      // task_change_sig is reset only on a REAL content change (or a
      // restore) → the drain below pushes exactly those to the linked task.
      const resetTaskSig = contentChanged || wasDeleted ? "" : (row.task_change_sig ?? null);
      // prev_raw repart l'ancien raw — assaini aussi (il peut dater d'avant
      // le filtre professeurs).
      const prevRawJson = row.raw
        ? stableStringify(stripTeacherNames(safeJsonParse(row.raw) ?? {}))
        : (row.prev_raw ?? null);
      statements.push(db.prepare(
        `UPDATE ed_homeworks SET
           date = ?, signature = ?, content_signature = ?, prev_raw = ?,
           title = ?, subject = ?, done = ?,
           is_new = 1, deleted = 0, last_seen = ?, last_changed = ?, raw = ?,
           task_change_sig = ?
         WHERE id_devoir = ?`
      ).bind(date ?? null, signature, contentSig, prevRawJson,
             fields.title, fields.subject,
             doneToStore, now, now, rawJson, resetTaskSig, id));
      if (wasDeleted) stats.restored++; else stats.modified++;
      if (contentChanged || wasDeleted) {
        changed.push({ id, kind: wasDeleted ? "restored" : "modified", date: date ?? null, fields });
      }
    } else {
      statements.push(db.prepare(
        "UPDATE ed_homeworks SET last_seen = ?, content_signature = COALESCE(content_signature, ?), task_change_sig = COALESCE(task_change_sig, ?) WHERE id_devoir = ?"
      ).bind(now, contentSig, contentSig, id));
      stats.unchanged++;
    }
  }

  for (const [id, row] of existing) {
    if (!seen.has(id) && Number(row.deleted) !== 1) {
      statements.push(db.prepare(
        "UPDATE ed_homeworks SET is_new = 1, deleted = 1, last_changed = ?, task_change_sig = '' WHERE id_devoir = ?"
      ).bind(now, id));
      stats.deleted++;
      changed.push({
        id, kind: "deleted", date: row.date ?? null,
        fields: extractHomeworkFields(safeJsonParse(row.raw)),
      });
    }
  }

  for (let i = 0; i < statements.length; i += 100) {
    await db.batch(statements.slice(i, i + 100));
  }
  return { ...stats, fresh, changed } as any;
}

function safeJsonParse(s) {
  try { return s ? JSON.parse(s) : null; } catch { return null; }
}

// ---------- Lumaris task creation for new devoirs ----------

const TASK_TABLES = ["tasks", "repeat_tasks", "events", "repeat_events", "trash_tasks", "trash_events"];

// Turns a brand-new ED devoir into a Lumaris task (validated=false → the
// « Devoirs » review queue). Fields are enriched by ai-client-worker
// (AI Search over all workspace D1s + model); on failure a minimal row is
// still created so the devoir is never lost.
async function createTaskFromHomework(env, tdb, item): Promise<boolean> {
  const hwId = String(item.id);
  // Dedup: one Lumaris task per ED devoir, ever.
  const dup = await tdb.prepare("SELECT task_id FROM tasks WHERE homeworks_id = ? LIMIT 1").bind(hwId).first();
  if (dup) return false;

  let fields: any = {};
  let evaluation = false;
  if (env.AI_CLIENT && await automaticHomeworkAI(env)) {
    try {
      const res = await env.AI_CLIENT.fetch(new Request("https://ai.internal/enrich-homework", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id_devoir: item.id,
          title: item.fields?.title,
          subject: item.fields?.subject,
          date: item.date,
          content: typeof item.devoir === "object" ? (item.devoir?.contenu ?? "") : "",
        }),
      }));
      const data: any = await res.json().catch(() => ({}));
      if (data?.ok && data.fields && typeof data.fields === "object") {
        fields = data.fields;
        evaluation = data.evaluation === true;
      }
    } catch { /* fall through to minimal fields */ }
  }

  if (!fields.title) fields.title = item.fields?.title || "Devoir";
  fields.is_homework = 1;
  fields.scope = "school";
  fields.homeworks_id = hwId;
  fields.validated = 0;
  fields.path = fields.path || "/";
  if (!fields.remind_date && item.date) {
    fields.remind_date = `${String(item.date).slice(0, 10)}T12:00:00`;
  }
  const ad: any = {
    ed_homework_id: hwId,
    suggested_from: "ed-auto",
    ed_sync: true, // checking the task checks the devoir on ÉcoleDirecte
  };
  if (evaluation) ad.ed_evaluation = true;
  fields.additional_data = JSON.stringify(ad);

  // validated column is created lazily by main-client-worker — make sure it
  // exists here too or the INSERT below would silently drop the flag.
  try { await tdb.prepare("ALTER TABLE tasks ADD COLUMN validated INTEGER").run(); } catch { /* exists */ }

  let max = 0;
  for (const t of TASK_TABLES) {
    try {
      const r = await tdb.prepare(`SELECT COALESCE(MAX(task_id), 0) AS m FROM ${t}`).first();
      max = Math.max(max, Number(r?.m) || 0);
    } catch { /* table may not exist */ }
  }

  const { results: cols } = await tdb.prepare("PRAGMA table_info(tasks)").all();
  const names = new Set((cols || []).map((c: any) => c.name));
  // Mêmes défauts que CREATE_DEFAULTS du main-client-worker : les colonnes
  // NOT NULL sans valeur feraient échouer l'INSERT (ex. is_done).
  const CREATE_DEFAULTS: Record<string, any> = {
    path: "/",
    is_done: 0,
    remind: 0,
    is_homework: 0,
    push_tasks: 0,
    frequency: "custom",
  };
  const entries = Object.entries({ ...CREATE_DEFAULTS, ...fields, task_id: max + 1, validated: 0 })
    .filter(([k]) => names.has(k));
  if (!entries.length) return false;
  const keys = entries.map(([k]) => k);
  await tdb.prepare(
    `INSERT INTO tasks (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`
  ).bind(...entries.map(([, v]) => v)).run();
  return true;
}

// Drains the backlog of ED devoirs flagged is_new=1 that have no Lumaris
// task yet (dedup by homeworks_id). Runs every cycle so failed creations and
// >20-devoir bursts are retried on the next pass; capped per cycle to stay
// inside cron CPU limits.
async function createTasksForHomeworks(env, db): Promise<any> {
  const tdb = env.TIMETABLE;
  if (!tdb) return { skipped: "TIMETABLE binding missing" };
  try {
    const { results: pending } = await db.prepare(
      "SELECT id_devoir, date, title, subject, raw, content_signature FROM ed_homeworks WHERE is_new = 1 AND deleted = 0 ORDER BY date LIMIT 60"
    ).all();
    if (!pending?.length) return { pending: 0 };

    const { results: linked } = await tdb.prepare(
      "SELECT homeworks_id FROM tasks WHERE homeworks_id IS NOT NULL AND homeworks_id != ''"
    ).all();
    const linkedIds = new Set((linked || []).map((r: any) => String(r.homeworks_id)));

    let created = 0, skipped = 0, failed = 0;
    for (const row of pending) {
      if (created >= 20) break;
      const hwId = String(row.id_devoir);
      if (linkedIds.has(hwId)) { skipped++; continue; }
      let devoir: any = null;
      try { devoir = row.raw ? JSON.parse(row.raw) : null; } catch { devoir = null; }
      const fields = extractHomeworkFields(devoir);
      try {
        if (await createTaskFromHomework(env, tdb, {
          id: hwId, date: row.date, fields, devoir,
        })) {
          created++; linkedIds.add(hwId);
          // Fresh task already reflects the latest devoir — mark the change
          // as pushed so the update drain doesn't rewrite it needlessly.
          await db.prepare(
            "UPDATE ed_homeworks SET task_change_sig = content_signature WHERE id_devoir = ?"
          ).bind(hwId).run().catch(() => {});
        } else skipped++;
      } catch (e: any) {
        failed++;
        logWarn("edsync.task.create_failed", { devoir: hwId, error: errMsg(e) });
      }
    }
    return { pending: pending.length, created, skipped, failed };
  } catch (e: any) {
    return { error: e?.message || "task drain failed" };
  }
}

// ---------- Lumaris task updates on devoir modification / deletion ----------

// Fields copied into the AI prompt as "current task content".
const TASK_SNAPSHOT_KEYS = [
  "title", "text_body", "remind_date", "duration", "steps", "learn_method",
  "subject_id", "chapter_id", "methods_id", "priority_id", "attention_level_id",
  "done", "validated",
];

// Pushes one homework change into its linked Lumaris task: validated=0 +
// AI-rewritten content (previous task + previous/new ED devoir). On AI
// failure the task is still un-validated and flagged so nothing is lost.
async function applyHomeworkTaskUpdate(env, tdb, hw, task): Promise<string> {
  const hwId = String(hw.id_devoir);
  const deleted = Number(hw.deleted) === 1;
  const kind = deleted ? "deleted" : "modified";

  const prevTask: any = {};
  for (const k of TASK_SNAPSHOT_KEYS) {
    if (task[k] !== undefined && task[k] !== null) prevTask[k] = task[k];
  }

  let fields: any = {};
  let evaluation: boolean | null = null;
  let summary = "";
  if (env.AI_CLIENT && await automaticHomeworkAI(env)) {
    try {
      const res = await env.AI_CLIENT.fetch(new Request("https://ai.internal/update-homework-task", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind,
          title: hw.title,
          subject: hw.subject,
          date: hw.date,
          previous_task: prevTask,
          previous_devoir: deleted ? safeJsonParse(hw.raw) : safeJsonParse(hw.prev_raw),
          new_devoir: deleted ? null : safeJsonParse(hw.raw),
        }),
      }));
      const data: any = await res.json().catch(() => ({}));
      if (data?.ok && data.fields && typeof data.fields === "object") {
        fields = data.fields;
        evaluation = typeof data.evaluation === "boolean" ? data.evaluation : null;
        summary = String(data.change_summary || "").slice(0, 500);
      }
    } catch { /* fall through — validated=0 + flag still applied below */ }
  }

  const ad = safeJsonParse(task.additional_data) || {};
  ad.ed_change = {
    at: new Date().toISOString(),
    kind,
    summary: summary || (env.AI_CLIENT ? "contenu non mis à jour (IA indisponible)" : "IA non configurée"),
    hw: hwId,
  };
  if (evaluation === true) ad.ed_evaluation = true;
  else if (evaluation === false) ad.ed_evaluation = false;

  const { results: cols } = await tdb.prepare("PRAGMA table_info(tasks)").all();
  const names = new Set((cols || []).map((c: any) => c.name));
  names.delete("task_id"); // never overwrite the primary key
  const entries = Object.entries({ ...fields, validated: 0, additional_data: JSON.stringify(ad) })
    .filter(([k]) => names.has(k));
  if (!entries.length) return "skipped";
  const sets = entries.map(([k]) => `${k} = ?`);
  await tdb.prepare(
    `UPDATE tasks SET ${sets.join(", ")} WHERE task_id = ?`
  ).bind(...entries.map(([, v]) => v), task.task_id).run();
  return summary ? "updated" : "flagged";
}

// Drains homework rows whose linked task hasn't received the latest ED
// change yet (task_change_sig != content_signature). Runs every cycle —
// capped so bursts trickle over successive syncs. Rows with no linked task
// are marked done immediately: a task created later gets fresh content anyway.
async function drainHomeworkTaskUpdates(env, db): Promise<any> {
  const tdb = env.TIMETABLE;
  if (!tdb) return { skipped: "TIMETABLE binding missing" };
  try {
    const { results: pending } = await db.prepare(
      `SELECT id_devoir, date, title, subject, raw, prev_raw, deleted, content_signature
       FROM ed_homeworks
       WHERE task_change_sig IS NOT NULL AND task_change_sig != content_signature
       ORDER BY last_changed LIMIT 60`
    ).all();
    if (!pending?.length) return { pending: 0 };

    let updated = 0, flagged = 0, noTask = 0, failed = 0;
    for (const hw of pending) {
      if (updated + flagged >= 8) break; // AI budget per cycle
      const hwId = String(hw.id_devoir);
      try {
        const task = await tdb.prepare(
          "SELECT * FROM tasks WHERE homeworks_id = ? LIMIT 1"
        ).bind(hwId).first();
        if (!task) {
          noTask++;
          await db.prepare(
            "UPDATE ed_homeworks SET task_change_sig = content_signature WHERE id_devoir = ?"
          ).bind(hwId).run().catch(() => {});
          continue;
        }
        const outcome = await applyHomeworkTaskUpdate(env, tdb, hw, task);
        if (outcome === "updated") updated++;
        else if (outcome === "flagged") flagged++;
        else failed++;
        await db.prepare(
          "UPDATE ed_homeworks SET task_change_sig = content_signature WHERE id_devoir = ?"
        ).bind(hwId).run().catch(() => {});
      } catch (e: any) {
        failed++;
        logWarn("edsync.task.update_failed", { devoir: hwId, error: errMsg(e) });
      }
    }
    return { pending: pending.length, updated, flagged, no_task: noTask, failed };
  } catch (e: any) {
    return { error: e?.message || "task update drain failed" };
  }
}

// Stores the timetable snapshot (same single-row format main-client-worker
// writes) and returns the courses that are NEWLY cancelled vs the previous
// snapshot — i.e. present+cancelled now, absent-or-not-cancelled before.
async function syncTimetable(db, tt, cancelledNext3Months: any[] = [], schoolBreaks: any[] = [], coursesNext3Months: any[] = []): Promise<{ stored: boolean; newlyCancelled: any[]; newlyModified: any[]; cancelledCount: number; modifiedCount: number }> {
  await ensureTimetableTable(db);

  // Pas de nom de professeur en D1 : la grille est assainie avant stockage.
  // Le diff tourne sur les versions assainies (ancienne ligne D1 possiblement
  // brute incluse) pour que les clés restent cohérentes des deux côtés.
  const clean = sanitizeEdImport(tt);
  const prev = await db.prepare("SELECT payload FROM ed_timetable WHERE id = 1").first();
  let prevCancelled = new Map<string, any>();
  let prevCourses: any[] = [];
  let prevModified: any[] = [];
  let hasPreviousSnapshot = false;
  let hadThreeMonthBaseline = false;
  if (prev?.payload) {
    try {
      const previous = stripTeacherNames(JSON.parse(prev.payload));
      hasPreviousSnapshot = true;
      hadThreeMonthBaseline = Array.isArray(previous?.cancelledNext3Months);
      prevCourses = Array.isArray(previous?.coursesNext3Months) ? previous.coursesNext3Months : [];
      prevModified = Array.isArray(previous?.modifiedNext3Months) ? previous.modifiedNext3Months : [];
      prevCancelled = hadThreeMonthBaseline
        ? new Map(previous.cancelledNext3Months.filter((item) => item?.key).map((item) => [item.key, item]))
        : cancelledCourses(previous);
    } catch { /* corrupt row */ }
  }

  const cleanCancellations = filterUpcomingCancelledCourses(sanitizeEdImport(cancelledNext3Months));
  const currentCancelled = new Map(cleanCancellations.map((item) => [item.key, item]));
  const cleanCourses = sanitizeEdImport(Array.isArray(coursesNext3Months) ? coursesNext3Months : []);
  const cleanModifications = filterUpcomingModifiedCourses(
    sanitizeEdImport(timetableModifiedCoursesFromSnapshots(prevCourses, cleanCourses, prevModified)),
  );

  await db.prepare(
    "INSERT INTO ed_timetable (id, payload, created_at) VALUES (1, ?, ?) " +
    "ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, created_at = excluded.created_at"
  ).bind(JSON.stringify({
    semaineA: clean.semaineA, semaineB: clean.semaineB, weekStart:clean.weekStart,
    cancelledNext3Months: cleanCancellations, cancellationHorizonMonths:3,
    coursesNext3Months: cleanCourses, modifiedNext3Months: cleanModifications, modificationHorizonMonths:3,
    schoolBreaks: Array.isArray(schoolBreaks) ? schoolBreaks : [],
  }), new Date().toISOString()).run();

  // The first import after upgrading from the two-week mirror is a baseline,
  // not a real-time cancellation event; avoid sending a burst of old alerts.
  const newlyCancelled = hasPreviousSnapshot && hadThreeMonthBaseline
    ? [...currentCancelled].filter(([key]) => !prevCancelled.has(key)).map(([, item]) => item)
    : [];
  // Same baseline rule for replaced/moved courses. Cancellations already have
  // their own alert, and an edit seen in the previous snapshot stays quiet.
  const previousEdits = new Map(prevModified.filter((item) => item?.key)
    .map((item) => [item.key, stableStringify(item.after ?? null)]));
  const newlyModified = hasPreviousSnapshot && prevCourses.length > 0
    ? cleanModifications.filter((item) => item?.after?.isAnnule !== true &&
        previousEdits.get(item.key) !== stableStringify(item.after ?? null))
    : [];
  return { stored: true, newlyCancelled, newlyModified, cancelledCount:cleanCancellations.length, modifiedCount:cleanModifications.length };
}

// ---------- main entry ----------

interface SyncFeeds {
  grades?: any;
  homeworks?: any;
  timetable?: any;
  cancelledNext3Months?: any[];
  coursesNext3Months?: any[];
  schoolBreaks?: any[];
}

interface SyncState {
  freshGrades: any[];
  gradesSeeding: boolean;
  hwChanged: any[];
  hwSynced: boolean;
  newlyCancelled: any[];
  newlyModified: any[];
}

// Steps 3a-3c — writes the three D1 mirrors (ed_marks, ed_homeworks,
// ed_timetable) and returns the diff state the notification/task phases
// need. Pure D1 work: fast enough to be awaited inside a client request.
async function syncMirrors(env, db, feeds: SyncFeeds) {
  const result: any = {};
  const state: SyncState = {
    freshGrades: [], gradesSeeding: false,
    hwChanged: [], hwSynced: false, newlyCancelled: [], newlyModified: [],
  };
  const { grades, homeworks, timetable, cancelledNext3Months, coursesNext3Months, schoolBreaks } = feeds;

  // 3a. Grades → ed_marks + notification payload.
  if (grades && typeof grades === "object" && !grades.error && (grades.trimestre1 || grades.trimestre2 || grades.trimestre3 || grades.semestre1 || grades.semestre2 || grades.annee || grades.examen_blanc)) {
    try {
      const g = await syncGrades(db, grades);
      result.grades = { checked: g.checked, inserted: g.inserted };
      state.freshGrades = g.fresh;
      state.gradesSeeding = g.seeding;
    } catch (e) {
      result.grades = { error: e?.message };
    }
  } else {
    result.grades = { skipped: grades?.error || "empty or invalid feed" };
  }

// 3b. Homeworks → ed_homeworks table (signature diff). Task creation and
  // updates are deferred to syncTasksAndNotify — they call ai-client-worker
  // and must not block a client-facing request.
  if (homeworks && typeof homeworks === "object" && !homeworks.error && Number(homeworks.code ?? 200) === 200 && homeworks.data) {
    try {
      const hw = await syncHomeworks(db, homeworks);
      result.homeworks = { inserted: hw.inserted, modified: hw.modified, deleted: hw.deleted, restored: hw.restored, unchanged: hw.unchanged };
      state.hwChanged = Array.isArray(hw.changed) ? hw.changed : [];
      state.hwSynced = true;
    } catch (e) {
      result.homeworks = { error: e?.message };
    }
  } else {
    result.homeworks = { skipped: homeworks?.error || "empty or invalid feed" };
  }

  // 3c. Timetable → ed_timetable snapshot + cancelled-course diff.
  if (timetable && typeof timetable === "object" && !timetable._mirror && !timetable.error && timetable.semaineA && timetable.semaineB) {
    try {
      const t = await syncTimetable(db, timetable, cancelledNext3Months, schoolBreaks, coursesNext3Months);
      result.timetable = { stored: t.stored, cancelled: t.cancelledCount, newlyCancelled: t.newlyCancelled.length, modified: t.modifiedCount };
      state.newlyCancelled = t.newlyCancelled;
      state.newlyModified = t.newlyModified;
    } catch (e) {
      result.timetable = { error: e?.message };
    }
  } else {
    result.timetable = { skipped: timetable?.error || "empty or invalid feed" };
  }

  return { result, state };
}

// Task drains + step 4 notifications — the slow part (AI enrichment calls
// to ai-client-worker, APNs relay). Runs inline for cron/live syncs, in
// ctx.waitUntil for client-driven imports.
async function syncTasksAndNotify(env, db, state: SyncState, notifications: any[], excludeToken = "") {
  const result: any = {};

  // Lumaris tasks for brand-new devoirs, then push modifications/deletions
  // into the linked tasks.
  if (state.hwSynced) {
    result.tasks = await createTasksForHomeworks(env, db);
    result.updates = await drainHomeworkTaskUpdates(env, db);
  }

  if (notifications.length > 0) {
    result.notify = [];
    for (const n of notifications) {
      result.notify.push(await notify(env, excludeToken ? { ...n, exclude: excludeToken } : n));
    }
  } else {
    result.notify = { skipped: "no new events" };
  }

  return result;
}

async function buildNotifications(state: SyncState): Promise<any[]> {
  const { freshGrades, gradesSeeding, hwChanged, newlyCancelled, newlyModified } = state;
  const notifications: any[] = [];
  if (!gradesSeeding && freshGrades.length > 0) {
    const lines = freshGrades.slice(0, 8).map((f) => {
      const n = f.note || {};
      const score = `${norm(n.note) || "?"}/${norm(n.noteSur) || "20"}`;
      const title = norm(n.titre) ? ` — ${norm(n.titre)}` : "";
      return `${f.matiere} : ${score}${title} (${PERIOD_LABELS[f.periode] || f.periode})`;
    });
    if (freshGrades.length > 8) lines.push(`… et ${freshGrades.length - 8} autre${freshGrades.length - 8 > 1 ? "s" : ""}`);
    notifications.push({
      title: freshGrades.length === 1 ? "Nouvelle note" : `${freshGrades.length} nouvelles notes`,
      body: lines.join("\n"),
      click: "lumaris://notes",
    });
  }
  // Devoirs modified/restored or deleted on ÉcoleDirecte → notification.
  const hwEdited = hwChanged.filter((c) => c.kind !== "deleted");
  const hwDeleted = hwChanged.filter((c) => c.kind === "deleted");
  const hwLine = (c: any) => {
    const f = c.fields || {};
    const parts = [f.title || "Devoir", f.subject, c.date ? String(c.date).slice(0, 10) : null].filter(Boolean);
    return parts.join(" — ");
  };
  if (hwEdited.length > 0) {
    const lines = hwEdited.slice(0, 8).map(hwLine);
    if (hwEdited.length > 8) lines.push(`… et ${hwEdited.length - 8} autre${hwEdited.length - 8 > 1 ? "s" : ""}`);
    notifications.push({
      title: hwEdited.length === 1 ? "Devoir modifié" : `${hwEdited.length} devoirs modifiés`,
      body: lines.join("\n"),
      click: "lumaris://homeworks",
    });
  }
  if (hwDeleted.length > 0) {
    const lines = hwDeleted.slice(0, 8).map(hwLine);
    if (hwDeleted.length > 8) lines.push(`… et ${hwDeleted.length - 8} autre${hwDeleted.length - 8 > 1 ? "s" : ""}`);
    notifications.push({
      title: hwDeleted.length === 1 ? "Devoir supprimé" : `${hwDeleted.length} devoirs supprimés`,
      body: lines.join("\n"),
      click: "lumaris://homeworks",
    });
  }
  if (newlyCancelled.length > 0) {
    const lines = newlyCancelled.slice(0, 8).map((c) =>
      `${c.subject || c.label || "Cours"} — ${c.date || c.day || "date à venir"}${c.horaireDebut ? ` à ${c.horaireDebut}` : ""}`);
    if (newlyCancelled.length > 8) lines.push(`… et ${newlyCancelled.length - 8} autre${newlyCancelled.length - 8 > 1 ? "s" : ""}`);
    notifications.push({
      title: newlyCancelled.length === 1 ? "Cours annulé" : `${newlyCancelled.length} cours annulés`,
      body: lines.join("\n"),
      click: "lumaris://emploi-du-temps",
    });
  }

  if (newlyModified.length > 0) {
    const lines = newlyModified.slice(0, 8).map((c) =>
      `${c.subject || "Cours"} — ${c.date || "date à venir"}${c.horaireDebut ? ` à ${c.horaireDebut}` : ""}${c.salle ? ` · ${c.salle}` : ""}`);
    if (newlyModified.length > 8) lines.push(`… et ${newlyModified.length - 8} autre${newlyModified.length - 8 > 1 ? "s" : ""}`);
    notifications.push({
      title: newlyModified.length === 1 ? "Cours modifié" : `${newlyModified.length} cours modifiés`,
      body: lines.join("\n"),
      click: "lumaris://emploi-du-temps",
    });
  }

  // Stable id: a device never shows the same event twice, whether it found it
  // during its own import or received it by push.
  const kinds = { "lumaris://notes": "marks", "lumaris://homeworks": "homeworks", "lumaris://emploi-du-temps": "courses" };
  return Promise.all(notifications.map(async (n) => ({
    ...n,
    kind: kinds[n.click] || "other",
    id: `${kinds[n.click] || "other"}-${(await sha256Hex(`${n.title}\n${n.body}`)).slice(0, 40)}`,
  })));
}

// EDsyncImported — sync from the filtered ÉcoleDirecte payloads the client
// fetched itself (iOS URLSession / browser with ED Connect). The worker
// never logs in or makes a request to the ED API.
//
// payloads: {
//   timetable: raw emploidutemps.awp JSON ({code, data:[…]})
//   homeworks: raw cahierdetexte.awp JSON ({code, data:{date:[…]}})
//   grades:    { notes: raw notes.awp JSON }
// }
//
// waitUntil: when provided (ctx.waitUntil), the D1 mirror writes are still
// awaited (fast) but task creation + notifications run in the background —
// the AI enrich calls must not push the client-facing request past its
// HTTP timeout.
export async function EDsyncImported(env, payloads, waitUntil: ((p: Promise<any>) => void) | null = null, originToken = "") {
  const db = env.SCHOOL_DATA;
  if (!db) return { skipped: "SCHOOL_DATA binding missing" };
  if (!payloads || typeof payloads !== "object") return { skipped: "no payloads" };

  await ensureMirrorTables(db);
  payloads = sanitizeEdImport(payloads);

  const feeds: SyncFeeds = { grades: null, homeworks: null, timetable: null, cancelledNext3Months: [], coursesNext3Months: [], schoolBreaks: [] };
  const result: any = { source: "client_payloads" };

  const notesJson = payloads?.grades?.notes ?? (payloads?.grades?.data?.notes ? payloads.grades : null);
  if (Number(notesJson?.code ?? 200) === 200 && Array.isArray(notesJson?.data?.notes)) {
    try {
      feeds.grades = formatEDGrades(notesJson);
    } catch (e: any) {
      feeds.grades = { error: e?.message };
      result.grades = { error: e?.message };
    }
  }
  const hwPayload = payloads?.homeworks;
  if (Number(hwPayload?.code ?? 200) === 200 && hwPayload?.data) feeds.homeworks = enrichHomeworkPayload(hwPayload);
  feeds.timetable = timetableGridFromPayload(payloads?.timetable);
  feeds.cancelledNext3Months = timetableCancelledCoursesFromPayload(payloads?.timetable);
  feeds.coursesNext3Months = timetableCoursesNext3MonthsFromPayload(payloads?.timetable);
  feeds.schoolBreaks = timetableSchoolBreaksFromPayload(payloads?.timetable);

  const { result: mirrorResult, state } = await syncMirrors(env, db, feeds);
  Object.assign(result, mirrorResult);
  // Returned to the importing device so it can show its own alerts at once.
  const events = await buildNotifications(state);
  result.events = events;

  const finish = async () => {
    const fin = await syncTasksAndNotify(env, db, state, events, originToken);
    if (state.hwSynced && result.homeworks) {
      result.homeworks.tasks = fin.tasks;
      result.homeworks.updates = fin.updates;
    }
    result.notify = fin.notify;
    return result;
  };

  if (waitUntil) {
    waitUntil(finish().catch((e) => logError("edsync.imported_finish.failed", { error: errMsg(e) })));
    result.deferred = true;
    return result;
  }
  return await finish();
}

// A missing setting, an unavailable database or a revoked choice must all
// preserve the ordinary import without sending schoolwork to a model.
export async function automaticHomeworkAI(env) {
  try {
    const row = await env.SCHOOL_DATA.prepare("SELECT homework_ai FROM privacy_choices WHERE id=1").first();
    return row?.homework_ai === 1;
  } catch { return false; }
}
