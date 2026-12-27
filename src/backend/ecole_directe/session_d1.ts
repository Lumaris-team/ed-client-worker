import { getCacheValue } from "../cache/get.js";
import { setCacheValue } from "../cache/set.js";
import { logWarn, errMsg } from "../../log.js";

// Persistance D1 de la session ÉcoleDirecte (gtk + cookies + token).
//
// La Cache API est PAR POINT DE PRÉSENCE : le cron EDsync (30 min) ou une
// requête peut tomber sur un colo différent de celui qui a stocké la session
// → tout était perdu et le gtk fourni par l'iPhone/le navigateur ne servait
// à rien. La table ed_session (ligne unique) rend la session restaurable
// depuis n'importe quel worker/colo.
//
// Règle : le gtk est TOUJOURS réutilisable pour un relogin (cookie anti-CSRF
// longue durée) ; le token n'est restauré que s'il a moins de 29 min — au-delà
// on garde le gtk et on relance un login.awp classique.

let ready = false;
async function ensureTable(db) {
  if (ready) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS ed_session (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    gtk TEXT,
    cookies TEXT,
    token TEXT,
    eleve_id INTEGER,
    json TEXT,
    updated_at TEXT NOT NULL
  )`).run();
  ready = true;
}

// UUID d'appareil stable pour l'auth « mobile » ED (sesouvenirdemoi+uuid)
// — comme l'app officielle : ED mémorise l'appareil et ne redemande le QCM
// 2FA qu'une fois par device. La Cache API est par colo → D1 pour que tous
// les points de présence partagent le même « appareil ». Surchargeable via
// la variable ED_DEVICE_UUID.
let deviceReady = false;
async function ensureDeviceTable(db) {
  if (deviceReady) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS ed_device (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    uuid TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`).run();
  deviceReady = true;
}

export async function getEdDeviceUUID(env) {
  if (env?.ED_DEVICE_UUID) return env.ED_DEVICE_UUID;
  const db = env?.SCHOOL_DATA;
  if (!db) return crypto.randomUUID();
  try {
    await ensureDeviceTable(db);
    const row = await db.prepare("SELECT uuid FROM ed_device WHERE id = 1").first();
    if (row?.uuid) return row.uuid;
    const uuid = crypto.randomUUID();
    await db.prepare(
      `INSERT INTO ed_device (id, uuid, updated_at) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET uuid = excluded.uuid, updated_at = excluded.updated_at`
    ).bind(uuid, new Date().toISOString()).run();
    return uuid;
  } catch {
    return crypto.randomUUID();
  }
}

function parseCookies(raw) {
  try {
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// Appelé à chaque session stockée en cache (login worker, import client,
// import gtk, post-QCM) — le gtk est enregistré EN MÊME TEMPS que le token.
export async function saveEdSession(env, session) {
  const db = env.SCHOOL_DATA;
  if (!db || !session) return;
  try {
    await ensureTable(db);
    await db.prepare(
      `INSERT INTO ed_session (id, gtk, cookies, token, eleve_id, json, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         gtk = excluded.gtk, cookies = excluded.cookies, token = excluded.token,
         eleve_id = excluded.eleve_id, json = excluded.json, updated_at = excluded.updated_at`
    ).bind(
      session.gtk ?? null,
      JSON.stringify(Array.isArray(session.cookies) ? session.cookies : []),
      session.token ?? "",
      session.eleveId ?? session.json?.data?.accounts?.[0]?.id ?? null,
      session.json ? JSON.stringify(session.json) : null,
      new Date().toISOString()
    ).run();
  } catch (e) {
    logWarn("ed.session.save_failed", { error: errMsg(e) });
  }
}

// Restaure edGtk/edToken dans la cache depuis D1. Ne touche jamais une
// entrée de cache déjà fraîche. Retourne ce qui a été restauré.
export async function restoreEdSession(env) {
  const out = { restored_token: false, restored_gtk: false };
  const db = env.SCHOOL_DATA;
  if (!db) return out;
  try {
    await ensureTable(db);
    const row = await db.prepare("SELECT * FROM ed_session WHERE id = 1").first();
    if (!row) return out;
    const cookies = parseCookies(row.cookies);

    // GTK — toujours utile : getGtk() le réutilise quand gtk=1 est bloqué.
    if (row.gtk) {
      const cached = await getCacheValue("edGtk");
      if (!cached?.gtk) {
        await setCacheValue("edGtk", {
          gtk: row.gtk,
          cookies: cookies.length ? cookies : [`GTK=${row.gtk}`],
        });
        out.restored_gtk = true;
      }
    }

    // Token — seulement dans la fenêtre « warm » de 29 min, avec son âge
    // d'origine pour que EDinformations l'expire correctement. Écrase un
    // token de cache périmé quand D1 en détient un plus frais (session
    // importée depuis un autre point de présence).
    if (row.token) {
      const updatedAt = Date.parse(row.updated_at || "") || 0;
      const ageMs = Date.now() - updatedAt;
      if (ageMs >= 0 && ageMs < 29 * 60 * 1000) {
        const existing = await getCacheValue("edToken");
        const existingTime = Number(await getCacheValue("edTokenTime")) || 0;
        const existingAgeMin = Math.floor(Date.now() / 60000) - existingTime;
        const existingStale = !existing?.token || existingAgeMin >= 29;
        if (existingStale) {
          let json = null;
          try { json = row.json ? JSON.parse(row.json) : null; } catch { /* corrupt */ }
          await setCacheValue("edToken", {
            token: row.token,
            gtk: row.gtk ?? undefined,
            cookies,
            json,
            eleveId: row.eleve_id ?? undefined,
          });
          await setCacheValue("edTokenTime", Math.floor((Date.now() - ageMs) / 60000));
          out.restored_token = true;
        }
      }
    }
    return out;
  } catch (e) {
    logWarn("ed.session.restore_failed", { error: errMsg(e) });
    return out;
  }
}
