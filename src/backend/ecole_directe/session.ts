import { getCacheValue } from "../cache/get.js";
import { setCacheValue } from "../cache/set.js";
import { edLogin, EDinformations, triggerEdRefresh } from "./informations.js";
import { saveEdSession } from "./session_d1.js";
import { EDtimetable, timetableGridFromPayload } from "./timetable.js";
import { EDhomeworks, enrichHomeworkPayload } from "./homeworks.js";
import { EDgrades, EDaverages, formatEDGrades } from "./grades.js";
import { subjectsFromFeeds } from "./subjects.js";
import { EDsyncImported } from "./sync.js";

// Session warmth status for clients: lets the app know whether the worker
// holds a usable ED session or whether it must provide one natively
// (iOS URLSession is not CORS-bound and egresses via the user's IP).
export async function EDsessionStatus(env) {
  const tokenTime = await getCacheValue("edTokenTime");
  const token = await getCacheValue("edToken");
  const qcmPending = await getCacheValue("edQcmPending");
  const edGtk = await getCacheValue("edGtk");
  const ageMin = tokenTime ? Math.floor(Date.now() / 60000) - Number(tokenTime) : null;
  const warm = Boolean(token?.token) && ageMin !== null && ageMin < 29;
  return {
    warm,
    age_minutes: ageMin,
    qcm_pending: Boolean(qcmPending?.token),
    gtk_cached: Boolean(edGtk?.gtk),
    has_credentials: Boolean(env.ED_USERNAME || env.ED_USER) && Boolean(env.ED_PASSWORD),
  };
}

// Imports a session obtained outside this worker (e.g. iOS URLSession login
// from the user's own IP). The session shape mirrors what a successful
// login() produces: { json, gtk, cookies, token }.
//
// body: {
//   token:    string   — x-token from the ED login response
//   cookies:  string[] | string — raw Set-Cookie values or a "; "-joined header
//   json?:    object   — full login response JSON (kept for accounts/eleveId)
//   gtk?:     string   — GTK value if known
//   eleveId?: number|string — student id, used when json is absent
// }
export async function EDimportSession(env, body) {
  const token = String(body?.token || "").trim();
  if (!token) {
    throw new Error("token manquant dans la session fournie");
  }

  let cookies: string[] = [];
  const raw = body?.cookies;
  if (Array.isArray(raw)) {
    cookies = raw.map((c) => String(c).trim()).filter(Boolean);
  } else if (typeof raw === "string" && raw.trim()) {
    cookies = raw.split(";").map((c) => c.trim()).filter(Boolean);
  }

  const json = (body?.json && typeof body.json === "object") ? body.json : null;
  const eleveId = body?.eleveId ?? json?.data?.accounts?.[0]?.id ?? null;
  if (!Number.isSafeInteger(Number(eleveId)) || Number(eleveId) <= 0) throw new Error("Élève invalide.");

  const session: any = {
    token,
    cookies,
    gtk: body?.gtk ? String(body.gtk) : null,
    json: json || {
      code: 200,
      data: { accounts: eleveId != null ? [{ id: Number(eleveId) }] : [] },
    },
  };
  if (eleveId != null) {
    session.eleveId = Number(eleveId);
    if (session.json && typeof session.json === "object") {
      session.json.eleveId = Number(eleveId);
      const accounts = session.json?.data?.accounts;
      if ((!Array.isArray(accounts) || accounts.length === 0)) {
        session.json.data = session.json.data || {};
        session.json.data.accounts = [{ id: Number(eleveId) }];
      }
    }
  }

  // Le gtk du client (iOS / navigateur) est enregistré EN MÊME TEMPS que le
  // token : getGtk() le réutilise quand ED bloque gtk=1 depuis les IPs
  // workers, et le miroir D1 le rend disponible à tous les colos/crons.
  let gtk = body?.gtk ? String(body.gtk).trim() : "";
  if (!gtk) {
    const gtkCookie = cookies.find((c) => /^GTK=/i.test(c));
    gtk = gtkCookie?.match(/^GTK=([^;\s]+)/i)?.[1] || "";
  }
  if (gtk) {
    session.gtk = gtk;
    await setCacheValue("edGtk", {
      gtk,
      cookies: cookies.length ? cookies : [`GTK=${gtk}`],
    });
  }

  await setCacheValue("edToken", session);
  await setCacheValue("edTokenTime", Math.floor(Date.now() / 60000));
  await saveEdSession(env, session);

  return { ok: true, warm: true, eleveId: session.eleveId ?? json?.data?.accounts?.[0]?.id ?? null };
}

// Imports a GTK obtained by the client itself (browser on ecoledirecte.com —
// CORS prevents the website from reading it, but document.cookie exposes it
// there). The worker then performs the full login.awp POST with that GTK.
//
// body: {
//   gtk:     string — GTK value, or a full cookie string containing GTK=...
//   cookies: string[] | string — optional extra cookies (rarely needed)
// }
// Returns { ok, token, account } on success, or { qcm_required: true } when
// ÉcoleDirecte answers with the 2FA challenge — the pending login is stashed
// so the next /info call completes the QCM flow automatically.
export async function EDimportGtk(env, body) {
  const user = env.ED_USERNAME || env.ED_USER;
  const password = env.ED_PASSWORD;
  if (!user || !password) {
    throw new Error("Identifiants ÉcoleDirecte manquants (ED_USERNAME / ED_PASSWORD)");
  }

  // Accept a bare GTK hex or any cookie string containing GTK=<value>.
  let gtk = "";
  const rawGtk = String(body?.gtk || "").trim();
  const cookieMatch = rawGtk.match(/(?:^|;\s*)GTK=([^;\s]+)/i);
  if (cookieMatch) {
    gtk = cookieMatch[1];
  } else if (/^[0-9a-f]{16,}$/i.test(rawGtk)) {
    gtk = rawGtk;
  }
  if (!gtk) throw new Error("gtk manquant ou invalide — collez la valeur du cookie GTK (ou tout le document.cookie) depuis ecoledirecte.com");

  let cookies = [];
  const rawCookies = body?.cookies;
  if (Array.isArray(rawCookies)) cookies = rawCookies.map((c) => String(c).trim()).filter(Boolean);
  else if (typeof rawCookies === "string" && rawCookies.trim()) cookies = rawCookies.split(";").map((c) => c.trim()).filter(Boolean);
  if (!cookies.some((c) => /^GTK=/i.test(c))) cookies.unshift(`GTK=${gtk}`);

  // Always usable for future relogins, even before the login succeeds.
  await setCacheValue("edGtk", { gtk, cookies });

  const login = await edLogin(env, { gtk, cookies, isRelogin: false });

  if (login.json?.code === 250) {
    // 2FA required — stash the pending login so EDinformations picks it up
    // and runs the normal QCM flow (auto-answer or client relay).
    await setCacheValue("edPendingLogin", {
      json: login.json,
      gtk: login.gtk,
      cookies: login.cookies,
      token: login.token || login.json?.token || login.json?.data?.token || "",
      twoFaToken: login.twoFaToken || "",
      at: Date.now(),
    });
    return { ok: false, qcm_required: true, gtk_accepted: true };
  }
  if (login.json?.code !== 200) {
    throw new Error(login.json?.message || `Login failed with code ${login.json?.code}`);
  }

  const session = {
    json: login.json,
    gtk: login.gtk,
    cookies: login.cookies,
    token: login.token || login.json.token || "",
    eleveId: login.json?.data?.accounts?.[0]?.id ?? null,
  };
  await setCacheValue("edToken", session);
  await setCacheValue("edTokenTime", Math.floor(Date.now() / 60000));
  await setCacheValue("edPendingLogin", null);
  await saveEdSession(env, session);

  return {
    ok: true,
    warm: true,
    gtk_accepted: true,
    token: session.token ? "…" + session.token.slice(-6) : null,
    eleveId: session.eleveId,
    account: login.json?.data ?? null,
  };
}

// Credential login — the client collected the ÉcoleDirecte identifiant +
// mot de passe itself (the « Actualiser » button in Notes/Planning when the
// worker-side update fails). Runs the standard pipeline with those
// credentials instead of the worker secrets: fresh GTK → login.awp → QCM
// relay when required → session cached → D1 refresh jobs kicked off.
//
// body: { username, password }
// Returns { qcm_required, question, propositions } when ED asks the 2FA —
// the client answers via POST /qcm like any other cold session.
export async function EDloginCredentials(env, body, ctx = null) {
  const username = String(body?.username || "").trim();
  const password = String(body?.password || "");
  if (!username || !password) {
    throw new Error("Identifiant et mot de passe ÉcoleDirecte requis");
  }

  // A stale pending GTK login must not leak into this attempt.
  await setCacheValue("edPendingLogin", null);

  const envCreds: any = {
    ...env,
    ED_USERNAME: username,
    ED_USER: username,
    ED_PASSWORD: password,
    __credLogin: { username, password },
  };
  // new_token forces the fresh login path (no warm-session shortcut) so the
  // provided credentials are actually used.
  const session: any = await EDinformations(envCreds, true);
  if (session?.qcm_required) return session;
  if (!session?.token) {
    throw new Error("Session ÉcoleDirecte incomplète — aucun token retourné");
  }

  // Le processus se met en route : D1 mirrors refresh like the hourly cron.
  triggerEdRefresh(env, ctx);

  return {
    ok: true,
    warm: true,
    eleveId: session.eleveId ?? session.json?.data?.accounts?.[0]?.id ?? null,
    account: session.json?.data ?? session.account ?? null,
  };
}

// Full client-driven import — the browser ran the whole ÉcoleDirecte flow
// itself (console script on www.ecoledirecte.com: the only place where both
// the user's IP and the ED CORS origin are available). Used when the worker
// egress is blocked even for login.awp with a client-provided GTK.
//
// body: same session fields as EDimportSession (token, cookies, gtk,
// eleveId, json/informations) + optional `payloads` raw ED responses kept
// by the caller for the D1 trace.
//
// Side effects:
//   - stores the session exactly like EDimportSession,
//   - the caller (EDfunction) kicks EDsync via ctx.waitUntil, which refreshes
//     school_data D1 and pushes notifications — same as every session import,
//   - collects every endpoint through the normal pipeline and returns them
//     in the exact format the frontend expects.
export async function EDimportFull(env, body, ctx) {
  const imported = await EDimportSession(env, body);

  // Prefer the device's completed fetches. A second request from the
  // Worker may be blocked or cover only today instead of the full fortnight.
  const data: any = {};
  const errors: any = {};
  const payloads = body?.payloads ?? {};
  const notes = payloads.grades?.notes ?? payloads.grades;
  if (Number(notes?.code ?? 200) === 200 && Array.isArray(notes?.data?.notes))
    data.grades = formatEDGrades(notes);
  if (Number(payloads.homeworks?.code ?? 200) === 200 && payloads.homeworks?.data)
    data.homeworks = enrichHomeworkPayload(payloads.homeworks);
  data.timetable = timetableGridFromPayload(payloads.timetable);
  if (!data.grades || !data.homeworks || !data.timetable) {
    const info = await EDinformations(env, false);
    const collect = async (key, fn) => {
      if (data[key]) return;
      try { data[key] = await fn(); }
      catch { errors[key] = "indisponible"; }
      if (data[key]?.error) errors[key] = "indisponible";
    };
    await Promise.all([
      collect("timetable", () => EDtimetable(env,info,true)),
      collect("grades", () => EDgrades(env,info,true)),
      collect("homeworks", () => EDhomeworks(env,info,true)),
    ]);
  }
  data.subjects = subjectsFromFeeds(data);
  if (data.grades && !data.grades.error) data.averages = await EDaverages(data.grades);

  // Les payloads bruts envoyés par le client (iOS / script console — ED
  // bloque l'egress worker) alimentent directement les miroirs D1 : notes,
  // devoirs et planning sont persistés sans aucun nouvel appel ED. Les
  // écritures D1 sont attendues (rapides) ; création de tâches IA et
  // notifications partent en arrière-plan via ctx.waitUntil pour ne pas
  // dépasser le timeout HTTP du client.
  let syncResult: any;
  let payloadsSync = false;
  if (body?.payloads && typeof body.payloads === "object" && Object.keys(body.payloads).length) {
    payloadsSync = true;
    try {
      syncResult = await EDsyncImported(env, body.payloads,
        ctx?.waitUntil ? (p) => ctx.waitUntil(p) : null);
    } catch (e) {
      syncResult = { error:"Synchronisation incomplète." };
      errors.sync = "indisponible";
    }
  }

  return {
    ...imported,
    full: true,
    data,
    sync: syncResult,
    payloads_sync: payloadsSync || undefined,
    errors: Object.keys(errors).length ? errors : undefined,
    note: "Session stockée — si des endpoints répondent en erreur, ED bloque aussi les données depuis nos serveurs ; les payloads bruts restent dans la trace D1.",
  };
}
