import { edFetch } from "./net.js";
import { setCacheValue } from "../cache/set.js";
import { getCacheValue } from "../cache/get.js";
import { EDsync } from "./sync.js";
import { saveEdSession, restoreEdSession, getEdDeviceUUID } from "./session_d1.js";
import { logWarn, errMsg } from "../../log.js";

const ED_USER_AGENT = "EDMOBILE";

function edUserAgent(env) {
  return env.USER_AGENT || ED_USER_AGENT;
}

const norm = (s) =>
  String(s)
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

// Kicks the big SYNC (D1 mirrors + push notifications) after a fresh login —
// covers every login path, including auto-login inside EDinformations.
// EDsync is throttled internally; best-effort, never throws.
export function triggerEdRefresh(env, ctx = null) {
  const run = () => EDsync(env).catch(() => ({}));
  if (ctx?.waitUntil) ctx.waitUntil(run());
  else run();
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
// Version de l'app mobile ED — le serveur l'exige à jour sur les endpoints
// sensibles (doubleauth refuse les tokens émis sous une version trop ancienne).
const ED_APP_VERSION = "6.15.1";

async function fetchGtk(env) {
  const userAgent = edUserAgent(env);
  const apiVersion = ED_APP_VERSION;
  const gtkRes = await edFetch(env, `https://api.ecoledirecte.com/v3/login.awp?gtk=1&v=${apiVersion}`, {
    method: "GET",
    headers: {
      "User-Agent": userAgent,
      "Accept": "application/json, text/plain, */*",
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
    // La cache edGtk est par point de présence — le miroir D1 peut en
    // détenir un (fourni par l'iPhone/le navigateur lors du dernier import).
    await restoreEdSession(env).catch(() => null);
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
export async function edLogin(env, { gtk, cookies, isRelogin = false, extraFa = null, cn = null, cv = null }) {
  const userAgent = edUserAgent(env);
  const user = env.ED_USERNAME || env.ED_USER;
  const password = env.ED_PASSWORD;
  const apiVersion = ED_APP_VERSION;

  // Auth « mobile » (sesouvenirdemoi + uuid stable) comme l'app officielle —
  // le chemin « classique » (uuid vide) renvoie 70018 resCountNotes côté ED
  // depuis que Aplim l'a cassé pour les clients tiers.
  const payload: any = {
    identifiant: user,
    motdepasse: password,
    isReLogin: isRelogin,
    sesouvenirdemoi: true,
    uuid: await getEdDeviceUUID(env)
  };
  // Le client web envoie cn/cv à la fois au niveau racine du payload ET dans
  // fa[] — n'envoyer que fa[] fait rejeter le challenge (« identifiants
  // invalides ») même avec la bonne réponse.
  if (cn) payload.cn = cn;
  if (cv) payload.cv = cv;
  if (Array.isArray(extraFa) && extraFa.length > 0) (payload as any).fa = extraFa;
  const body = new URLSearchParams();
  body.append("data", JSON.stringify(payload));
  const res = await edFetch(env, `https://api.ecoledirecte.com/v3/login.awp?v=${apiVersion}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": userAgent,
      "Accept": "application/json, text/plain, */*",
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
  const token = tokenFromHeader || json.token || json?.data?.token || "";
  // X-Token tourne à chaque réponse et le login 250 émet un 2FA-Token que
  // doubleauth exige — capturés pour la suite du flow (comme captureAuthHeaders).
  const twoFaToken = res.headers.get("2fa-token") || res.headers.get("2FA-Token") || "";
  const xGtkHeader = res.headers.get("x-gtk") || res.headers.get("X-GTK") || "";
  return { json, gtk, cookies, token, twoFaToken, xGtk: xGtkHeader || gtk };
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
  // Miroir D1 : n'importe quel cron/colo peut restaurer gtk + token.
  await saveEdSession(env, session);
}

// Posts the chosen proposition to ÉcoleDirecte, then re-logins with the
// returned fa factors and caches the session. Shared by the automatic and
// manual (client-answered) QCM paths.
async function completeQCMLogin(env, pending, selected, ctx = null) {
  const userAgent = edUserAgent(env);
  const apiVersion = ED_APP_VERSION;

  const qcmHeaders: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    "Accept": "application/json, text/plain, */*",
    "User-Agent": userAgent,
    "X-Token": pending.token,
    "Cookie": (pending.cookies || []).join("; "),
  };
  // Le 2FA-Token émis par le login 250 (ou renouvelé par verbe=get) est exigé
  // sur doubleauth — sans lui ED répond 520 « token invalide ».
  if (pending.twoFaToken) qcmHeaders["2FA-Token"] = pending.twoFaToken;

  const body = new URLSearchParams();
  body.set("data", JSON.stringify({
    choix: btoa(unescape(encodeURIComponent(selected)))
  }));
  const resQcm = await edFetch(env,
    `https://api.ecoledirecte.com/v3/connexion/doubleauth.awp?verbe=post&v=${apiVersion}`, {
    method: "POST",
    headers: qcmHeaders,
    body: body.toString()
  });
  const qcmJson: any = await resQcm.json();
  if (qcmJson.code !== 200 || !qcmJson.data?.cn || !qcmJson.data?.cv) {
    throw new Error(`Échec QCM: ${JSON.stringify(qcmJson)}`);
  }

  // Re-login avec les facteurs cn/cv — à la fois au niveau racine du payload
  // et dans fa[] (comme le client web) — plus un GTK frais. Les credentials
  // viennent du pending quand le login portait des identifiants client.
  const lc = pending?.login;
  const envLogin = lc?.username
    ? { ...env, ED_USERNAME: lc.username, ED_USER: lc.username, ED_PASSWORD: lc.password, __credLogin: lc }
    : env;
  const { gtk, cookies } = await getGtk(env);
  const relogin = await edLogin(envLogin, {
    gtk, cookies,
    isRelogin: false,
    cn: qcmJson.data.cn,
    cv: qcmJson.data.cv,
    extraFa: [{ cn: qcmJson.data.cn, cv: qcmJson.data.cv, uniq: false }],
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
    const cached = await getCacheValue("edToken");
    if (cached?.token) return cached;
  };

  // Session froide : la Cache API est par point de présence — le cron
  // EDsync ou cette requête peut tomber sur un autre colo que celui qui a
  // stocké la session. Le miroir D1 (school_data.ed_session) restaure le
  // gtk toujours, et le token tant qu'il a moins de 29 min.
  if (new_token !== true) {
    await restoreEdSession(env).catch(() => null);
    const restored = await getCacheValue("edToken");
    const restoredTime = await getCacheValue("edTokenTime");
    if (restored?.token && restoredTime &&
        (Math.floor(Date.now() / 60000) - Number(restoredTime)) < 29) {
      return restored;
    }
  }

  const userAgent = edUserAgent(env);
  const user = env.ED_USERNAME || env.ED_USER;
  const password = env.ED_PASSWORD;
  if (!user || !password) {
    throw new Error("Identifiants ÉcoleDirecte manquants (ED_USERNAME / ED_PASSWORD)");
  }

  // Jusqu'à 3 connexions complètes par appel : quand le QCM 2FA n'est pas
  // reconnu par les secrets du worker, on repart du début — GTK frais +
  // login.awp — pour tirer un autre questionnaire, ED piochant la question
  // au hasard à chaque session. La mémoire des réponses vit côté client
  // (Keychain iOS / localStorage web). Au-delà, le dernier QCM est relayé
  // au client comme avant.
  const MAX_QCM_ATTEMPTS = 3;
  let pendingConsumed = false;
  let lastChallenge: any = null;

  for (let attempt = 0; attempt < MAX_QCM_ATTEMPTS; attempt++) {
    // Classic flow: a pending 250 login stashed by EDimportGtk first (client
    // GTK), otherwise a fresh gtk=1 + login.awp — same as the original worker.
    let first = null;

    const pendingLogin = await getCacheValue("edPendingLogin");
    if (!pendingConsumed && pendingLogin?.token && pendingLogin?.json?.code === 250 &&
        (Date.now() - Number(pendingLogin.at || 0)) < 10 * 60 * 1000) {
      first = pendingLogin;
      pendingConsumed = true;
      await setCacheValue("edPendingLogin", null);
    }

    if (!first) {
      const { gtk, cookies } = await getGtk(env);
      first = await edLogin(env, { gtk, cookies, isRelogin: false });
    }

    const pendingToken = first.token || first.json?.token || first.json?.data?.token || "";

    if (first.json.code === 200) {
      const session = { json: first.json, gtk: first.gtk, cookies: first.cookies, token: pendingToken || first.token };
      await cacheSession(env, session);
      return { ...session, account: first.json.data };
    }
    if (first.json.code !== 250) {
      throw new Error(first.json.message || `Login failed with code ${first.json.code}`);
    }
    if (!pendingToken) {
      throw new Error(`Token absent sur le login 250: ${JSON.stringify(first.json)}`);
    }
    // data.totp=true → le 2FA est une application d'authentification (code à 6
    // chiffres), pas le questionnaire à choix — doubleauth.awp répondrait 520.
    if (first.json?.data?.totp === true) {
      throw new Error("ÉcoleDirecte exige une vérification par application (TOTP) — désactive-la dans les réglages ED ou reconnecte-toi sur ecoledirecte.com");
    }

    // QCM 2FA — forwarded to the client, answered via EDanswerQCM. X-Token et
    // 2FA-Token (émis par le login 250) sont exigés ; X-Token tourne à chaque
    // réponse et est recapturé pour la suite.
    const qcmHeaders: Record<string, string> = {
      "Content-Type": "application/x-www-form-urlencoded",
      "Accept": "application/json, text/plain, */*",
      "User-Agent": userAgent,
      "X-Token": pendingToken,
      "Cookie": first.cookies.join("; "),
    };
    if (first.twoFaToken) qcmHeaders["2FA-Token"] = first.twoFaToken;
    const challengeRes = await edFetch(env,
      `https://api.ecoledirecte.com/v3/connexion/doubleauth.awp?verbe=get&v=${ED_APP_VERSION}`, {
      method: "POST",
      headers: qcmHeaders,
      body: new URLSearchParams({
        data: JSON.stringify({})
      }).toString()
    });
    // Rotation : le token renvoyé par cette réponse remplace celui du login.
    const rotatedToken = challengeRes.headers.get("x-token") || challengeRes.headers.get("X-Token") || "";
    const rotatedTwoFa = challengeRes.headers.get("2fa-token") || challengeRes.headers.get("2FA-Token") || "";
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

    // Automatic answer first — secrets configurés sur le worker. Les
    // réponses mémorisées vivent côté client (Keychain iOS / localStorage
    // web) : elles ne sont plus partagées via D1. Fallback sur le QCM
    // manuel quand la question est inconnue.
    const autoAnswer = tryAutoAnswerQCM(question, propositions, env);
    const effectivePending = {
      token: rotatedToken || pendingToken,
      twoFaToken: rotatedTwoFa || first.twoFaToken || "",
      cookies: first.cookies,
      login: (env as any).__credLogin || null,
      question,
    };
    if (autoAnswer) {
      try {
        const session = await completeQCMLogin(env, effectivePending, autoAnswer);
        await setCacheValue("edQcmPending", null);
        return session;
      } catch (e) {
        logWarn("ed.qcm.manual_required", { error: errMsg(e) });
        // La réponse mémorisée a été rejetée par ED : on mémorise quand même
        // ce QCM comme dernier recours et on relaie au client.
        lastChallenge = { ...effectivePending, propositions };
        break;
      }
    }

    lastChallenge = { ...effectivePending, propositions };
    // QCM inconnu → on retente une connexion complète pour tirer une autre
    // question (le pending login n'est consommé qu'à la première tentative).
    if (attempt + 1 < MAX_QCM_ATTEMPTS) {
      await new Promise((r) => setTimeout(r, 700));
    }
  }

  if (lastChallenge) {
    // Stash the pending session so EDanswerQCM can complete the login. When
    // the login attempt carried client-supplied credentials, they ride
    // along inside effectivePending.login so the post-QCM relogin uses the
    // same account.
    await setCacheValue("edQcmPending", lastChallenge);

    return {
      qcm_required: true,
      question: lastChallenge.question,
      propositions: lastChallenge.propositions,
    };
  }
  throw new Error("Login failed — aucune tentative n'a abouti");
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
