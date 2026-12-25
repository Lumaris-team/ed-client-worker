import { sessionParts } from "./files.js";
import { edFetch } from "./net.js";
import { getCacheValue } from "../cache/get.js";
import { setCacheValue } from "../cache/set.js";

function decodeHomework(raw: string) {
  const bytes = Uint8Array.from(atob(raw), c => c.charCodeAt(0));
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes); }
  catch { return new TextDecoder("windows-1252").decode(bytes); }
}

function stripHtml(html) {
  if (!html) return null;
  let text = String(html)
    .replace(/<\s*br\s*\/?\s*>/gi, "\u0000")
    .replace(/<\/p\s*>/gi, "\u0000")
    .replace(/<\/div\s*>/gi, "\u0000")
    .replace(/<[^>]*>/g, "");
  text = text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;/g, "'");
  const parts = text
    .split("\u0000")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  let result = parts[0];
  for (let i = 1; i < parts.length; i++) {
    const prev = result.trimEnd();
    result += /[.!?]$/.test(prev) ? " " : ". ";
    result += parts[i];
  }
  return result.replace(/\s+/g, " ").trim();
}

// Raw cahierdetexte.awp payload ({code, data:{date:[devoirs]}}) → same shape
// the sync pipeline consumes. When the client fetched the yearly list
// itself (iOS/extension — ED blocks worker egress), the per-date detail
// calls never ran, so `contenu` is empty: decode it from the base64
// aFaire.contenu embedded in each devoir, like the detail-fetch path does.
export function enrichHomeworkPayload(json) {
  const data = json?.data;
  if (!data || typeof data !== "object") return json;
  for (const list of Object.values<any>(data)) {
    if (!Array.isArray(list)) continue;
    for (const devoir of list) {
      if (!devoir || typeof devoir !== "object" || devoir.contenu) continue;
      const brut = devoir?.aFaire?.contenu
        ?? devoir?.aFaire?.contenuDeSeance?.contenu
        ?? devoir?.contenuDeSeance?.contenu
        ?? null;
      if (!brut || typeof brut !== "string") continue;
      try {
        devoir.contenu = stripHtml(decodeHomework(brut));
      } catch { /* pas du base64 — on laisse vide */ }
    }
  }
  return json;
}

export async function EDhomeworks(env, informations, filter) {
  const ED_USER_AGENT = env.USER_AGENT || "EDMOBILE";
  const ED_VERSION = "6.15.1";
  function normalizeCookieHeader(rawCookies) {
    if (!rawCookies) return "Cookies error";
    const text = Array.isArray(rawCookies)
      ? rawCookies.join("; ")
      : String(rawCookies);
    const parts = text
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    const attrs = new Set([
      "secure",
      "httponly",
      "samesite",
      "path",
      "domain",
      "expires",
      "max-age",
    ]);
    const cookies = [];
    for (const part of parts) {
      const eq = part.indexOf("=");
      if (eq <= 0) continue;
      const key = part.slice(0, eq).trim().toLowerCase();
      if (attrs.has(key)) continue;
      cookies.push(part);
    }
    return cookies.join("; ");
  }
  function extractGtk(rawCookies) {
    const cookieHeader = normalizeCookieHeader(rawCookies);
    const match = cookieHeader.match(/(?:^|;\s*)GTK=([^;]+)/i);
    return match ? match[1] : null;
  }
  function safeParse(text) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  async function readResponse(response) {
    const raw = await response.text();
    return {
      status: response.status,
      raw,
      json: safeParse(raw),
    };
  }
  async function postED(url, token, cookieHeader, body) {
    return edFetch(env, url, {
      method: "POST",
      headers: {
        Accept: "application/json, text/plain, */*",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": ED_USER_AGENT,
        "X-Token": token,
        "X-Version": ED_VERSION,
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
      body,
    });
  }
  async function tryEndpoint(url, token, cookieHeader, primaryBody, fallbackBody) {
    const first = await readResponse(await postED(url, token, cookieHeader, primaryBody));
    const code1 = first.json?.code ?? null;
    if (code1 === 520 || code1 === 525) {
      const second = await readResponse(await postED(url, token, cookieHeader, fallbackBody));
      const code2 = second.json?.code ?? null;
      return {
        chosen: second,
        alternate: first,
        code: code2,
      };
    }
    return {
      chosen: first,
      alternate: null,
      code: code1,
    };
  }
  function formatYMD(date) {
    return date.toISOString().slice(0, 10);
  }
  function getSchoolYearBounds(now = new Date()) {
    const year = now.getMonth() >= 8 ? now.getFullYear() : now.getFullYear() - 1;
    return {
      dateDebut: formatYMD(new Date(Date.UTC(year, 8, 1))),
      dateFin: formatYMD(new Date(Date.UTC(year + 1, 6, 31))),
    };
  }
  const source = informations?.resp ?? informations?.json ?? informations ?? {};
  const login = source?.originalLogin ?? source;
  const account = login?.data?.accounts?.[0] ?? source?.data?.accounts?.[0] ?? null;
  const token = informations?.token ?? source?.token ?? login?.token ?? account?.token ?? null;
  const eleveId = informations?.eleveId ?? source?.eleveId ?? account?.id ?? null;
  const cookieHeader = normalizeCookieHeader(informations?.cookies ?? source?.cookies);
  const gtk = extractGtk(informations?.cookies ?? source?.cookies);
  if (!token || !eleveId) {
    return {
      ok: false,
      error: "Informations incomplètes: token ou eleveId manquant.",
      received: informations ?? null,
    };
  }
  const schoolBounds = getSchoolYearBounds();
  const urls = [
    `https://api.ecoledirecte.com/v3/Eleves/${eleveId}/cahierdetexte.awp?verbe=get`,
    `https://api.ecoledirecte.com/v3/eleves/${eleveId}/cahierdetexte.awp?verbe=get`,
  ];
  const primaryBody = `data=${JSON.stringify({
    anneeScolaire: "",
  })}`;
  const fallbackBody = `data=${JSON.stringify({
    token,
    ...schoolBounds,
  })}`;
  let attempt = null;
  let endpointUsed = null;
  for (const url of urls) {
    const res = await tryEndpoint(url, token, cookieHeader, primaryBody, fallbackBody);
    attempt = res;
    endpointUsed = url;
    const code = res.chosen.json?.code ?? null;
    const valid =
      res.chosen.status >= 200 &&
      res.chosen.status < 300 &&
      Number(code ?? 200) === 200 && res.chosen.json?.data != null;
    if (valid) break;
  }
  const homeworks = attempt.chosen;
  const homeworksCode = homeworks.json?.code ?? null;
  const invalid = homeworksCode === 520;
  const expired = homeworksCode === 525;
  const forbidden = homeworksCode === 403;
  if (filter === true && (homeworks.status !== 200 || Number(homeworksCode ?? 200) !== 200 || !homeworks.json?.data)) throw new Error("Session ÉcoleDirecte indisponible.");
  const homeworkDetails = {};
  if (
    homeworks.status >= 200 &&
    homeworks.status < 300 &&
    homeworks.json?.data
  ) {
    // Détails par date : 1 sous-requête ED chacun. Sans garde-fou, une année
    // scolaire complète dépassait la limite Workers (50 subrequests
    // externes / invocation → Error 500 « too many subrequests »). Les
    // maps {idDevoir: contenu} sont donc cachées 3 h dans la Cache API et
    // chaque appel ne déclenche que MAX_DETAIL_FETCHES requêtes neuves —
    // les dates proches d'aujourd'hui d'abord, les suivantes se remplissent
    // au fil des appels (les dates en cache ne consomment rien).
    // EDsync lance grades+homeworks+timetable en parallèle dans le même
    // budget de 50 sous-requêtes — 12 laisse ~25 pour les deux autres.
    const MAX_DETAIL_FETCHES = 12;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const sortedDates = Object.keys(homeworks.json.data).sort((a, b) => {
      const da = Date.parse(`${a}T00:00:00Z`);
      const dbp = Date.parse(`${b}T00:00:00Z`);
      const ra = Number.isNaN(da) ? Infinity : Math.abs(da - today.getTime());
      const rb = Number.isNaN(dbp) ? Infinity : Math.abs(dbp - today.getTime());
      return ra - rb;
    });
    let detailFetches = 0;
    for (const date of sortedDates) {
      const cacheKey = `hwc:${eleveId}:${date}`;
      let dayMap = await getCacheValue(cacheKey).catch(() => null);
      if (!dayMap || typeof dayMap !== "object") {
        if (detailFetches >= MAX_DETAIL_FETCHES) continue;
        detailFetches++;
        try {
          const detailUrl =
            `https://api.ecoledirecte.com/v3/Eleves/${eleveId}/cahierdetexte/${date}.awp?verbe=get`;
          const detailResponse = await readResponse(
            await postED(
              detailUrl,
              token,
              cookieHeader,
              `data=${JSON.stringify({})}`
            )
          );
          const matieres = detailResponse.json?.data?.matieres;
          if (Array.isArray(matieres)) {
            dayMap = {};
            for (const matiere of matieres) {
              const idDevoir = matiere?.aFaire?.idDevoir ?? matiere?.id;
              if (idDevoir) {
                const contenuBrut =
                  matiere?.aFaire?.contenu ??
                  matiere?.aFaire?.contenuDeSeance?.contenu ??
                  null;
                let decoded = null;
                if (contenuBrut) {
                  try { decoded = decodeHomework(contenuBrut); } catch { decoded = null; }
                }
                dayMap[idDevoir] = decoded;
              }
            }
            await setCacheValue(cacheKey, dayMap, 10800).catch(() => {});
          }
        } catch { /* une date en échec ne doit pas faire échouer tout l'appel */ }
      }
      if (dayMap && typeof dayMap === "object") {
        Object.assign(homeworkDetails, dayMap);
      }
    }
  }
  for (const [date, devoirs] of Object.entries((homeworks.json?.data ?? {}) as Record<string, any[]>)) {
    if (!Array.isArray(devoirs)) continue;
    homeworks.json.data[date] = devoirs.map((devoir) => ({
      ...devoir,
      contenu: stripHtml(homeworkDetails[devoir.idDevoir] ?? devoir.contenu ?? null),
    }));
  }
  enrichHomeworkPayload(homeworks.json);
  if (filter !== true) {
    return {
      ok:
        !invalid &&
        !expired &&
        !forbidden &&
        homeworks.status >= 200 &&
        homeworks.status < 300,
      eleveId,
      token,
      gtk,
      cookieHeader,
      session: {
        invalid,
        expired,
        forbidden,
        homeworksCode,
      },
      homeworks: {
        status: homeworks.status,
        raw: homeworks.raw,
        json: homeworks.json,
      },
      debug: {
        homeworksAlternate: attempt.alternate,
        homeworksEndpoint: endpointUsed,
        schoolBounds,
      },
      originalLogin: login ?? null,
    };
  };
  // Filter and organize the response
  return homeworks.json
}

export async function EDhomeworksDone(env, informations, id, done) {
  const ED_USER_AGENT = env.USER_AGENT || "EDMOBILE";
  const ED_VERSION = "6.15.1";
  function toBool(v) {
    if (typeof v === "boolean") return v;
    if (v === 1 || v === "1") return true;
    if (typeof v === "string") return v.toLowerCase() === "true";
    return false;
  }
  const {token, eleveId, cookieHeader} = sessionParts(informations);
  if (!token || !eleveId) throw new Error("Session ÉcoleDirecte expirée.");
  const isDone = toBool(done);
  const idNum = Number(id);
  const body = {
    idDevoirsEffectues: isDone ? [idNum] : [],
    idDevoirsNonEffectues: isDone ? [] : [idNum],
  };
  const url = `https://api.ecoledirecte.com/v3/Eleves/${eleveId}/cahierdetexte.awp?verbe=put`;
  const res = await edFetch(env, url, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": ED_USER_AGENT,
      "X-Token": token,
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      "X-Version": ED_VERSION,
    },
    body: `data=${JSON.stringify(body)}`
  });
  const result: any = await res.json().catch(() => null);
  if (!res.ok || Number(result?.code) !== 200) {
    if ([401,403,520,525].includes(Number(result?.code ?? res.status))) throw new Error("Session expirée");
    throw new Error("Mise à jour refusée.");
  }
  if (env.SCHOOL_DATA) {
    await env.SCHOOL_DATA.prepare("UPDATE homeworks SET done = ? WHERE id_devoir = ?")
      .bind(isDone ? 1 : 0, String(idNum)).run().catch(() => {});
  }
  return { ok:true, done:isDone };
}
