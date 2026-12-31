import { EDfunction } from "./backend/ecole_directe/index.js";
import { logInfo, logWarn, logError, errMsg } from "./log.js";

const JSON_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" };

async function handle(request: Request, env: any, ctx: any) {
  const url = new URL(request.url);
  if (url.origin !== "https://ed.internal") return new Response(null, { status: 404 });

  let body: any = null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    try { body = await request.json(); }
    catch { return Response.json({ error: "Requête JSON invalide." }, { status: 400, headers: JSON_HEADERS }); }
  }

  const subpath = url.pathname.replace(/^\/+/, "");
  const started = Date.now();
  try {
    const result = await EDfunction(env, subpath, request.method, request.headers, body, ctx);
    const status = result?.error ? 400 : 200;
    logInfo("http.request", { method: request.method, path: subpath, status, ms: Date.now() - started });
    return Response.json(result, { status, headers: JSON_HEADERS });
  } catch (error: any) {
    logWarn("ed.import.rejected", { path: subpath, error: String(error?.message || "invalid import").slice(0, 120) });
    // Import rules are written for the student; runtime and database errors are not.
    const message = String(error?.message || "");
    const internal = !message || (error instanceof Error && error.name !== "Error") ||
      /D1_|SQLITE|no such (?:table|column)|undefined|is not |cannot |binding/i.test(message);
    return Response.json({ error: internal ? "Import ÉcoleDirecte indisponible." : message.slice(0, 180) }, {
      status: /trop volumineux/.test(String(error?.message)) ? 413 : 400,
      headers: JSON_HEADERS,
    });
  }
}

export default {
  async fetch(request: Request, env: any, ctx: any) {
    const started = Date.now();
    try { return await handle(request, env, ctx); }
    catch (error) {
      logError("http.request.failed", { method: request.method, path: new URL(request.url).pathname, error: errMsg(error), ms: Date.now() - started });
      return Response.json({ error: "service_unavailable" }, { status: 500, headers: JSON_HEADERS });
    }
  },
};
