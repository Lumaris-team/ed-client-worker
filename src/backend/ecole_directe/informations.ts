import { edFetch } from "./net.js";
import { setCacheValue } from "../cache/set.js";
import { getCacheValue } from "../cache/get.js";

const ED_USER_AGENT = "Lumaris-Dashboard/1.0 (+https://lumaris.fr)";

function edUserAgent(env) {
  return env.USER_AGENT || ED_USER_AGENT;
}

const norm = (s) =>
  String(s)
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

// Fires the school_data D1 refresh jobs (homeworks + grades) after a fresh
// login — the same jobs the hourly cron runs. Best-effort, never throws.
export function triggerEdRefresh(env, ctx = null) {
  if (!env?.CRONS) return;
  const trigger = (job) => env.CRONS
    .fetch(`https://crons.internal/run?job=${job}`, { method: "POST" })
    .then((r) => r.json().catch(() => ({})))
    .catch(() => ({}));
  const jobs = Promise.allSettled([trigger("homeworks"), trigger("grades")]);
  if (ctx?.waitUntil) ctx.waitUntil(jobs);
  else jobs.catch(() => {});
}

// Tries to answer the 2FA questionnaire automatically using the account
// secrets (BORN_DAY / BORN_MONTH / BORN_YEAR / ED_CLASS / ED_TEACHER).
// Returns the matching proposition, or null when the question isn't handled
// or the secrets aren't configured — caller then falls back to the manual
// client-side QCM flow.
function tryAutoAnswerQCM(question, propositions, env) {
  const secrets = {
    jour: env.BORN_DAY,
    mois: env.BORN_MONTH,
    annee: env.BORN_YEAR,
    professeur: env.ED_TEACHER,
    classe: env.ED_CLASS,
  };
  const q = norm(question);
  let expected = null;
  if (q.includes("jour")) expected = secrets.jour;
  else if (q.includes("mois")) expected = secrets.mois;
  else if (q.includes("annee") || q.includes("année") || q.includes("ann")) expected = secrets.annee;
  else if (q.includes("professeur")) expected = secrets.professeur;
  else if (q.includes("classe")) expected = secrets.classe;
  if (expected === null || expected === undefined || expected === "") return null;
  const match = propositions.find((p) => norm(p) === norm(expected));
  return match || null;
}

// Fetches a fresh GTK from login.awp?gtk=1. Throws when ED refuses — callers
// fall back to the client-provided/cached GTK (edGtk) in that case.
async function fetchGtk(env) {
  const userAgent = edUserAgent(env);
  const apiVersion = "4.75.0";
  const gtkRes = await edFetch(env, `https://api.ecoledirecte.com/v3/login.awp?gtk=1&v=${apiVersion}`, {
    method: "GET",
    headers: {
      "User-Agent": userAgent,
      "Accept": "application/json, text/plain, */*",
      "Referer": "https://www.ecoledirecte.com/",
      "Origin": "https://www.ecoledirecte.com"
    }
  });
  const cookies = [];
  if (typeof gtkRes.headers.getSetCookie === "function") {
    cookies.push(...gtkRes.headers.getSetCookie());
  }
  const rawSetCookie = gtkRes.headers.get("set-cookie");
  if (rawSetCookie && cookies.length === 0) cookies.push(rawSetCookie);
  const gtk = cookies.map((c) => c.match(/GTK=([^;]+)/)?.[1]).find(Boolean);
  if (!gtk) {
    const bodyText = await gtkRes.text().catch(() => "");
    throw new Error(`GTK introuvable (HTTP ${gtkRes.status}): ${bodyText.slice(0, 160)}`);
  }
  return { gtk, cookies };
}

// GTK resolution order: fresh gtk=1 → cached edGtk (client-provided or from a
// previous session). ED may block the gtk endpoint from Worker IPs while
// still accepting logins that carry a valid GTK.
async function getGtk(env) {
  try {
    const fresh = await fetchGtk(env);
    await setCacheValue("edGtk", { gtk: fresh.gtk, cookies: fresh.cookies });
    return fresh;
  } catch (e) {
    const warm = await getCacheValue("edGtk");
    if (warm?.gtk) {
      const cookies = Array.isArray(warm.cookies) && warm.cookies.length
        ? warm.cookies
        : [`GTK=${warm.gtk}`];
      return { gtk: warm.gtk, cookies, reused: true };
    }
    throw e;
  }
}

// POST login.awp with an explicit GTK — shared by fresh logins, relogins and
// client-provided GTK sessions. Returns { json, gtk, cookies, token }.
export async function edLogin(env, { gtk, cookies, isRelogin = false, extraFa = null }) {
  const userAgent = edUserAgent(env);
  const user = env.ED_USERNAME || env.ED_USER;
  const password = env.ED_PASSWORD;
  const apiVersion = "4.75.0";

  const payload = {
    identifiant: user,
    motdepasse: password,
    isRelogin,
    uuid: ""
  };
  if (Array.isArray(extraFa) && extraFa.length > 0) (payload as any).fa = extraFa;
  const body = new URLSearchParams();
  body.append("data", JSON.stringify(payload));
  const res = await edFetch(env, `https://api.ecoledirecte.com/v3/login.awp?v=${apiVersion}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": userAgent,
      "Accept": "application/json, text/plain, */*",
      "Referer": "https://www.ecoledirecte.com/",
      "Origin": "https://www.ecoledirecte.com",
      "X-Gtk": gtk,
      "Cookie": cookies.join("; ")
    },
    body: body.toString()
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Réponse login invalide: ${text.slice(0, 200)}`);
  }
  const tokenFromHeader = res.headers.get("x-token") || res.headers.get("X-Token") || "";
  const token = tokenFromHeader || json.token || "";
  return { json, gtk, cookies, token };
}

// Persists a working session so the <29min cache path and future relogins
// reuse it instead of hitting gtk=1 every call.
async function cacheSession(env, session) {
  await setCacheValue("edToken", session);
  await setCacheValue("edTokenTime", Math.floor(Date.now() / 60000));
  if (session?.gtk) {
    await setCacheValue("edGtk", { gtk: session.gtk, cookies: session.cookies });
  }
  await setCacheValue("edPendingLogin", null);
}

// Posts the chosen proposition to ÉcoleDirecte, then re-logins with the
// returned fa factors and caches the session. Shared by the automatic and
// manual (client-answered) QCM paths.
async function completeQCMLogin(env, pending, selected, ctx = null) {
  const userAgent = edUserAgent(env);

  const body = new URLSearchParams();
  body.set("data", JSON.stringify({
    choix: btoa(unescape(encodeURIComponent(selected)))
  }));
  const resQcm = await edFetch(env,
    "https://api.ecoledirecte.com/v3/connexion/doubleauth.awp?verbe=post", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Token": pending.token,
      "Cookie": (pending.cookies || []).join("; "),
      "User-Agent": userAgent
    },
    body: body.toString()
  });
  const qcmJson: any = await resQcm.json();
  if (qcmJson.code !== 200 || !qcmJson.data?.cn || !qcmJson.data?.cv) {
    throw new Error(`Échec QCM: ${JSON.stringify(qcmJson)}`);
  }

  // Re-login with the fa factors — GTK falls back to the cached/client one
  // when login.awp?gtk=1 is unreachable from this egress. When the pending
  // login came from a client-supplied credential refresh, those credentials
  // are used instead of the worker secrets.
  const lc = pending?.login;
  const envLogin = lc?.username
    ? { ...env, ED_USERNAME: lc.username, ED_USER: lc.username, ED_PASSWORD: lc.password, __credLogin: lc }
    : env;
  const { gtk, cookies } = await getGtk(env);
  const relogin = await edLogin(envLogin, {
    gtk, cookies,
    isRelogin: false,
    extraFa: [{ cn: qcmJson.data.cn, cv: qcmJson.data.cv }],
  });
  if (relogin.json.code !== 200) {
    throw new Error(`Re-login après QCM échoué: ${JSON.stringify(relogin.json)}`);
  }

  const session = { json: relogin.json, gtk: relogin.gtk, cookies: relogin.cookies, token: relogin.token };
  await cacheSession(env, session);
  triggerEdRefresh(env, ctx);
  return session;
}

// Returns either a logged-in session ({ token, json, gtk, cookies }) or a
// { qcm_required: true, question, propositions } marker when ÉcoleDirecte
// asks for the 2FA questionnaire — the client answers it via EDanswerQCM.
export async function EDinformations(env, new_token) {
  // Answering the informations if a correct and actual response is saved
  if (
    (Math.floor(Date.now() / 60000) - await getCacheValue("edTokenTime")) < 29 &&
    new_token !== true
  ) {
    return await getCacheValue("edToken")
  };

  const userAgent = edUserAgent(env);
  const user = env.ED_USERNAME || env.ED_USER;
  const password = env.ED_PASSWORD;
  if (!user || !password) {
    throw new Error("Identifiants ÉcoleDirecte manquants (ED_USERNAME / ED_PASSWORD)");
  }

  // Resolve the first login response, in order:
  // 1. a pending 250 login stashed by EDimportGtk (GTK provided by the client),
  // 2. a warm relogin on the cached/client GTK (isRelogin — no gtk=1 needed),
  // 3. a fresh gtk=1 + login (the classic path, kept as fallback).
  let first = null;

  const pendingLogin = await getCacheValue("edPendingLogin");
  if (pendingLogin?.token && pendingLogin?.json?.code === 250 &&
      (Date.now() - Number(pendingLogin.at || 0)) < 10 * 60 * 1000) {
    first = pendingLogin;
    await setCacheValue("edPendingLogin", null);
  }

  if (!first && new_token !== true) {
    const warmGtk = await getCacheValue("edGtk");
    if (warmGtk?.gtk) {
      try {
        const warmCookies = Array.isArray(warmGtk.cookies) && warmGtk.cookies.length
          ? warmGtk.cookies
          : [`GTK=${warmGtk.gtk}`];
        const relogin = await edLogin(env, { gtk: warmGtk.gtk, cookies: warmCookies, isRelogin: true });
        if ([200, 250].includes(relogin.json?.code)) first = relogin;
      } catch { /* warm relogin failed — fall through to fresh login */ }
    }
  }

  if (!first) {
    const { gtk, cookies } = await getGtk(env);
    first = await edLogin(env, { gtk, cookies, isRelogin: false });
  }

  if (first.json.code === 200) {
    const session = { json: first.json, gtk: first.gtk, cookies: first.cookies, token: first.token || first.json.token };
    await cacheSession(env, session);
    return { ...session, account: first.json.data };
  }
  if (first.json.code !== 250) {
    throw new Error(first.json.message || `Login failed with code ${first.json.code}`);
  }
  if (!first.token) {
    throw new Error(`Token absent sur le login 250: ${JSON.stringify(first.json)}`);
  }

  // QCM 2FA — forwarded to the client, answered via EDanswerQCM.
  const challengeRes = await edFetch(env, "https://api.ecoledirecte.com/v3/connexion/doubleauth.awp?verbe=get", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": userAgent,
      "Accept": "application/json, text/plain, */*",
      "Referer": "https://www.ecoledirecte.com/",
      "Origin": "https://www.ecoledirecte.com",
      "X-Token": first.token,
      "Cookie": first.cookies.join("; ")
    },
    body: new URLSearchParams({
      data: JSON.stringify({})
    }).toString()
  });
  const challengeText = await challengeRes.text();
  let challenge = null;
  try {
    challenge = JSON.parse(challengeText);
  } catch {
    throw new Error(`Réponse QCM invalide: ${challengeText.slice(0, 200)}`);
  }
  if (challenge.code === 520) {
    throw new Error(`Token invalide pendant l'accès au QCM: ${challengeText.slice(0, 200)}`);
  }
  if (challenge.code !== 200 || !challenge.data) {
    throw new Error(`QCM 2FA introuvable: ${challengeText.slice(0, 200)}`);
  }
  const question = challenge.data.question ? atob(challenge.data.question) : null;
  const propositions = Array.isArray(challenge.data.propositions)
    ? challenge.data.propositions.map((p) => {
        try { return atob(p); } catch { return ""; }
      }).filter(Boolean)
    : [];
  if (!question || propositions.length === 0) {
    throw new Error(`QCM 2FA introuvable: ${challengeText.slice(0, 200)}`);
  }

  // Automatic answer first — uses the account secrets configured on this
  // worker. Falls back to the manual client-side QCM when the question
  // isn't handled or the secrets are missing.
  const autoAnswer = tryAutoAnswerQCM(question, propositions, env);
  if (autoAnswer) {
    try {
      const session = await completeQCMLogin(env, { token: first.token, cookies: first.cookies }, autoAnswer);
      await setCacheValue("edQcmPending", null);
      return session;
    } catch (e) {
      console.log(`Auto QCM failed (${e.message}), falling back to manual QCM`);
    }
  }

  // Stash the pending session so EDanswerQCM can complete the login. When the
  // login attempt carried client-supplied credentials (session/login), they
  // ride along so the post-QCM relogin uses the same account.
  await setCacheValue("edQcmPending", {
    token: first.token,
    cookies: first.cookies,
    propositions,
    login: (env as any).__credLogin || null,
  });

  return {
    qcm_required: true,
    question,
    propositions,
  };
}

// Completes a pending 2FA login: posts the user's chosen proposition back to
// ÉcoleDirecte, then re-logins with the returned fa factors and caches the
// session like a normal login.
export async function EDanswerQCM(env, choiceIndex, ctx = null) {
  const pending = await getCacheValue("edQcmPending");
  if (!pending?.token || !Array.isArray(pending.propositions)) {
    throw new Error("Aucun questionnaire en attente — relancez la synchronisation");
  }
  const selected = pending.propositions[Number(choiceIndex)];
  if (!selected) {
    throw new Error("Réponse QCM invalide");
  }

  try {
    const session = await completeQCMLogin(env, pending, selected, ctx);
    await setCacheValue("edQcmPending", null);
    return session;
  } catch (e) {
    await setCacheValue("edQcmPending", null);
    throw e;
  }
}
