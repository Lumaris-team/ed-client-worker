import { EDfunction } from "./backend/ecole_directe/index.js";
import { EDinformations } from "./backend/ecole_directe/informations.js";
import { EDfileDownload } from "./backend/ecole_directe/files.js";
import { EDsync } from "./backend/ecole_directe/sync.js";

// ed-client-worker — internal ÉcoleDirecte API.
//
// This worker is NOT meant to be reached from the public internet: it is
// called by other workers of the same Cloudflare account through a service
// binding (e.g. env.ED_CLIENT.fetch(...)). It owns the whole ED session —
// login, cookies, token cache and the 2FA (QCM) relay — so callers just ask
// for a feature and get the data back.
//
// Routes (subpath of the request path):
//   GET  /info          student account info (also triggers login / QCM)
//   GET  /grades        grades            (header "filter: true" = light)
//   GET  /averages      grade averages
//   GET  /new-grades    grades since last check (used by the cron workflow)
//   GET  /homeworks     homework list     (header "filter: true" = light)
//   POST /homeworks     { id, done }      mark homework done/undone
//   GET  /timetable     timetable         (header "filter: true" = week grid)
//   POST /qcm           { choice }        answer the pending 2FA questionnaire
//
// When ÉcoleDirecte requires the 2FA questionnaire, every route returns
// { qcm_required: true, question, propositions } — the caller must relay it
// to the end user and POST the answer to /qcm before retrying.

const JSON_HEADERS = { "Content-Type": "application/json", "Cache-Control":"no-store" };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.origin !== "https://ed.internal") return new Response(null, {status:404});
    const method = request.method;

    let body = null;
    const contentType = request.headers.get("content-type") || "";
    if (method !== "GET" && method !== "HEAD") {
      if (contentType.includes("multipart/form-data")) {
        body = await request.formData();
      } else {
        try {
          body = JSON.parse(await request.text());
        } catch {
          body = {};
        }
      }
    }

    try {
      const subpath = url.pathname.replace(/^\/+/, "");
      // ED cloud file download streams raw bytes — it must bypass the JSON
      // wrapper, so it is intercepted before EDfunction.
      if (subpath.startsWith("files/download/") && method === "GET") {
        const informations: any = await EDinformations(env, false);
        if (informations?.qcm_required) {
          return new Response(JSON.stringify({error:"ed_reconnect"}), { status:409, headers: JSON_HEADERS });
        }
        const unc = decodeURIComponent(subpath.slice("files/download/".length));
        return await EDfileDownload(env, informations, unc);
      }
      const result = await EDfunction(env, subpath, method, request.headers, body, ctx);
      return new Response(JSON.stringify(result), { headers: JSON_HEADERS });
    } catch (e) {
      console.error("School data request failed");
      const message = e?.message || "ED error";
      // Session-cold marker: the client (e.g. iOS native login) can detect
      // this and provide a session obtained from a non-blocked IP. Covers the
      // whole login/QCM failure surface — GTK, relay block, bad credentials,
      // 2FA errors — so the caller always gets the last D1 snapshot in
      // parallel instead of a bare error.
      const sessionCold = /GTK|relais|HTTP 40[13]|login|token|QCM|2FA|Session|identifiant|motdepasse|auth/i.test(message);
      return new Response(JSON.stringify({ error: "ÉcoleDirecte indisponible.", ed_session_cold: sessionCold }), {
        status: sessionCold ? 409 : 502,
        headers: JSON_HEADERS,
      });
    }
  },

  // Every 30 min: the big SYNC — keeps the ED session/token warm in cache,
  // refreshes the school_data D1 mirrors (ed_marks, homeworks, ed_timetable)
  // and pushes iOS notifications on new grades / cancelled courses.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        try {
          const result = await EDsync(env, { force: true });
          console.log("School sync finished");
        } catch (e) {
          console.error("School sync failed");
        }
      })()
    );
  },
};
