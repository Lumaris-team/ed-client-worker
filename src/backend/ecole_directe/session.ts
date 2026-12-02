import { getCacheValue } from "../cache/get.js";
import { setCacheValue } from "../cache/set.js";

// Session warmth status for clients: lets the app know whether the worker
// holds a usable ED session or whether it must provide one natively
// (iOS URLSession is not CORS-bound and egresses via the user's IP).
export async function EDsessionStatus(env) {
  const tokenTime = await getCacheValue("edTokenTime");
  const token = await getCacheValue("edToken");
  const qcmPending = await getCacheValue("edQcmPending");
  const ageMin = tokenTime ? Math.floor(Date.now() / 60000) - Number(tokenTime) : null;
  const warm = Boolean(token?.token) && ageMin !== null && ageMin < 29;
  return {
    warm,
    age_minutes: ageMin,
    qcm_pending: Boolean(qcmPending?.token),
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
  const eleveId = body?.eleveId ?? null;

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

  await setCacheValue("edToken", session);
  await setCacheValue("edTokenTime", Math.floor(Date.now() / 60000));

  return { ok: true, warm: true, eleveId: session.eleveId ?? json?.data?.accounts?.[0]?.id ?? null };
}
