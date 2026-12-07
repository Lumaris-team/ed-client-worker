import { EDfunction } from "./backend/ecole_directe/index.js";
import { EDgrades } from "./backend/ecole_directe/grades.js";
import { EDinformations } from "./backend/ecole_directe/informations.js";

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

const JSON_HEADERS = { "Content-Type": "application/json" };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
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
      const result = await EDfunction(env, subpath, method, request.headers, body, ctx);
      return new Response(JSON.stringify(result), { headers: JSON_HEADERS });
    } catch (e) {
      console.error("ED API ERROR:", e?.stack || e);
      const message = e?.message || "ED error";
      // Session-cold marker: the client (e.g. iOS native login) can detect
      // this and provide a session obtained from a non-blocked IP. Covers the
      // whole login/QCM failure surface — GTK, relay block, bad credentials,
      // 2FA errors — so the caller always gets the last D1 snapshot in
      // parallel instead of a bare error.
      const sessionCold = /GTK|relais|HTTP 40[13]|login|token|QCM|2FA|Session|identifiant|motdepasse|auth/i.test(message);
      return new Response(JSON.stringify({ error: message, ed_session_cold: sessionCold }), {
        status: 500,
        headers: JSON_HEADERS,
      });
    }
  },

  // Every 30 min: keep the ED session warm and refresh grades into D1.
  // Delegates to crons-client-worker /run?job=grades which calls back into
  // this worker's /grades endpoint (session cache makes it cheap).
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        try {
          if (env.CRONS) {
            const res = await env.CRONS.fetch("https://crons.internal/run?job=grades", {
              method: "POST",
            });
            console.log("ED warm cron → crons-client-worker:", res.status, await res.text());
          } else {
            // Fallback: warm the session directly without the D1 pipeline.
            const informations = await EDinformations(env, false);
            if (!informations?.qcm_required) {
              await EDgrades(env, informations, true);
            }
            console.log("ED warm cron: session refreshed directly");
          }
        } catch (e) {
          console.error("ED warm cron failed:", e?.stack || e);
        }
      })()
    );
  },
};
