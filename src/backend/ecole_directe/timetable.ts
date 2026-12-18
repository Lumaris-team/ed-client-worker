import { edFetch } from "./net.js";

const GRID_DAYS = ["lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche"];
const GRID_DAY_INDEX: Record<number, string> = {
  0: "dimanche", 1: "lundi", 2: "mardi", 3: "mercredi",
  4: "jeudi", 5: "vendredi", 6: "samedi",
};

// Raw emploidutemps.awp payload ({code, data:[…]} or {data:{cours:[…]}}) →
// {semaineA:{jour:[…]}, semaineB:{…}}. Same bucketing as the web
// cachedTimetableWeeks(): courses are sorted into the current Monday's week
// and the following one, relative to now.
export function timetableGridFromPayload(payload: any) {
  const raw = payload?.data ?? payload?.json?.data;
  const courses = Array.isArray(raw) ? raw : (Array.isArray(raw?.cours) ? raw.cours : null);
  if (!courses?.length) return null;

  const out: any = { semaineA: {}, semaineB: {} };
  for (const w of ["semaineA", "semaineB"]) {
    for (const d of GRID_DAYS) out[w][d] = [];
  }

  const now = new Date();
  const dow = now.getDay() === 0 ? 7 : now.getDay(); // lundi=1 … dimanche=7
  const monday = new Date(now);
  monday.setDate(now.getDate() - dow + 1);
  monday.setHours(0, 0, 0, 0);
  const weekStart = [monday, new Date(monday.getTime() + 7 * 86400000)];

  for (const c of courses) {
    const start = c?.horaireDebut ?? c?.start;
    if (!start) continue;
    const d = new Date(start);
    if (Number.isNaN(d.getTime())) continue;
    const dayName = GRID_DAY_INDEX[d.getDay()];
    if (!dayName) continue;
    const weekIdx = d >= weekStart[1] ? 1 : d >= weekStart[0] ? 0 : -1;
    if (weekIdx === -1) continue;
    out[weekIdx === 0 ? "semaineA" : "semaineB"][dayName].push(c);
  }
  return out;
}

// Last timetable mirror in school_data.ed_timetable (single-row table
// written by EDsync / main-client-worker). Served when ED is unreachable
// from the worker egress so clients keep rendering the last-known planning
// instead of an empty grid. Returns null when absent/unusable.
async function timetableSnapshotFromD1(env) {
  const db = env.SCHOOL_DATA;
  if (!db) return null;
  try {
    // La table n'existe que si un sync/store a déjà abouti — sans ce
    // CREATE, chaque lecture sur une base vierge loguait « d1_run ERROR:
    // no such table » (attrapé, mais bruit dans les logs worker).
    await db.prepare(`CREATE TABLE IF NOT EXISTS ed_timetable (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`).run();
    const row = await db.prepare("SELECT payload FROM ed_timetable WHERE id = 1").first();
    if (!row?.payload) return null;
    const parsed = JSON.parse(row.payload);
    if (parsed?.semaineA && parsed?.semaineB) return parsed;
    return timetableGridFromPayload({ data: parsed?.raw ?? parsed });
  } catch {
    return null;
  }
}

export async function EDtimetable(env, informations, filter) {
  const ED_USER_AGENT = env.USER_AGENT || "Lumaris-Dashboard/1.0";
  const ED_VERSION = "4.101.4";
  function normalizeCookieHeader(rawCookies) {
    if (!rawCookies) return "";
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
  async function readResponse(response): Promise<any> {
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
    if (code1 === 520 || code1 === 525 || code1 === 403) {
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
  function pad2(n) {
    return String(n).padStart(2, "0");
  }
  function toYMD(date) {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  }
  function addDays(date, days) {
    const copy = new Date(date);
    copy.setDate(copy.getDate() + days);
    return copy;
  }
  function startOfWeek(date) {
    const copy = new Date(date);
    const day = copy.getDay(); // 0 = dimanche
    const diff = day === 0 ? -6 : 1 - day;
    copy.setDate(copy.getDate() + diff);
    return copy;
  }
  function resolveRange(source) {
    const today = new Date();
    const dateDebut = source?.dateDebut || source?.dateStart || source?.debut;
    const dateFin = source?.dateFin || source?.dateEnd || source?.fin;
    const avecTrous =
      typeof source?.avecTrous === "boolean"
        ? source.avecTrous
        : false;
    if (dateDebut && dateFin) {
      return { dateDebut, dateFin, avecTrous };
    }
    if (source?.date) {
      return {
        dateDebut: source.date,
        dateFin: source.date,
        avecTrous,
      };
    }
    if (source?.week === true || source?.semaine === true) {
      const start = startOfWeek(today);
      return {
        dateDebut: toYMD(start),
        dateFin: toYMD(addDays(start, 6)),
        avecTrous,
      };
    }
    return {
      dateDebut: toYMD(today),
      dateFin: toYMD(today),
      avecTrous,
    };
  }
  const source = informations?.resp ?? informations?.json ?? informations ?? {};
  const login = source?.originalLogin ?? source;
  const account = login?.data?.accounts?.[0] ?? source?.data?.accounts?.[0] ?? null;
  const token = source?.token ?? login?.token ?? account?.token ?? null;
  const eleveId = source?.eleveId ?? account?.id ?? null;
  const cookieHeader = normalizeCookieHeader(source?.cookies ?? informations?.cookies);
  const gtk = extractGtk(source?.cookies ?? informations?.cookies);
  if (!token || !eleveId) {
    return {
      ok: false,
      error: "Informations incomplètes: token ou eleveId manquant.",
      received: informations ?? null,
    };
  }
  const range = resolveRange(source);
  const urls = [
    `https://api.ecoledirecte.com/v3/E/${eleveId}/emploidutemps.awp?verbe=get`,
    `https://api.ecoledirecte.com/v3/Eleves/${eleveId}/emploidutemps.awp?verbe=get`,
    `https://api.ecoledirecte.com/v3/eleves/${eleveId}/emploidutemps.awp?verbe=get`,
  ];
  const primaryBody = `data=${JSON.stringify({
    dateDebut: range.dateDebut,
    dateFin: range.dateFin,
    avecTrous: range.avecTrous,
  })}`;
  const fallbackBody = `data=${JSON.stringify({
    token,
    dateDebut: range.dateDebut,
    dateFin: range.dateFin,
    avecTrous: range.avecTrous,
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
      code !== 520 &&
      code !== 525 &&
      code !== 403;
    if (valid) break;
  }
  const timetable = attempt.chosen;
  const timetableCode = timetable.json?.code ?? null;
  if (filter !== true) {
    return {
      ok:
        timetable.status >= 200 &&
        timetable.status < 300 &&
        timetableCode !== 520 &&
        timetableCode !== 525 &&
        timetableCode !== 403,
      eleveId,
      token,
      gtk,
      cookieHeader,
      session: {
        invalid: timetableCode === 520,
        expired: timetableCode === 525,
        forbidden: timetableCode === 403,
        timetableCode,
      },
      timetable: {
        status: timetable.status,
        raw: timetable.raw,
        json: timetable.json,
      },
      debug: {
        timetableAlternate: attempt.alternate,
        timetableEndpoint: endpointUsed,
        requestedRange: range,
      },
      originalLogin: login ?? null,
    };
  };
  const jours = [
    "lundi",
    "mardi",
    "mercredi",
    "jeudi",
    "vendredi",
    "samedi"
  ];

  const result = {
    semaineA: {},
    semaineB: {}
  };

  const edt: any = {
    semaineA: {},
    semaineB: {}
  };

  // Si la sonde a échoué sur les 3 URLs (session morte, ED 403 l'egress
  // worker…), les 12 appels journaliers échoueraient à l'identique et
  // exploseraient le quota de sous-requêtes : on rend la grille vide.
  const probeValid =
    timetable.status >= 200 &&
    timetable.status < 300 &&
    timetableCode !== 520 &&
    timetableCode !== 525 &&
    timetableCode !== 403;
  if (!probeValid) {
    // ED injoignable depuis l'egress worker : servir le dernier snapshot D1
    // plutôt qu'une grille vide — les clients affichent le planning connu.
    const snapshot = await timetableSnapshotFromD1(env);
    if (snapshot) return snapshot;
    // Pas de snapshot non plus : signaler l'échec au lieu d'une grille vide
    // (sinon l'app affiche un planning vide sans explication).
    return {
      ...edt,
      ed_unreachable: true,
      error: "ÉcoleDirecte est injoignable pour le moment — reconnecte-toi pour charger l'emploi du temps.",
    };
  }

  const lundiSemaineA = startOfWeek(new Date());
  const lundiSemaineB = addDays(lundiSemaineA, 7);

  // Sous-requêtes Workers (gratuit) : 50/appel, partagées avec EDsync qui
  // lance grades+homeworks+timetable en parallèle. L'ancienne boucle tentait
  // 3 URLs × 2 bodies par jour → ~72 fetchs → « too many subrequests ».
  // On utilise d'abord l'endpointHaving gagné la sonde (1 tryEndpoint =
  // ≤2 fetchs/jour) et les autres URLs seulement en secours.
  const dayUrls = [endpointUsed, ...urls.filter((u) => u !== endpointUsed)].filter(Boolean);

  for (const [nomSemaine, lundiBase] of [
    ["semaineA", lundiSemaineA],
    ["semaineB", lundiSemaineB]
  ] as [string, Date][]) {

    for (let i = 0; i < 6; i++) {

      const date = addDays(lundiBase, i);
      const ymd = toYMD(date);

      const body = `data=${JSON.stringify({
        dateDebut: ymd,
        dateFin: ymd,
        avecTrous: range.avecTrous
      })}`;

      const fallbackBody = `data=${JSON.stringify({
        token,
        dateDebut: ymd,
        dateFin: ymd,
        avecTrous: range.avecTrous
      })}`;

      let jourResponse = null;

      for (const url of dayUrls) {

        const res = await tryEndpoint(
          url,
          token,
          cookieHeader,
          body,
          fallbackBody
        );

        const code = res.chosen.json?.code ?? null;

        if (
          res.chosen.status >= 200 &&
          res.chosen.status < 300 &&
          code !== 520 &&
          code !== 525 &&
          code !== 403
        ) {
          jourResponse = res.chosen.json?.data ?? [];
          break;
        }
      }

      edt[nomSemaine][jours[i]] = jourResponse ?? [];
    }
  }

  // Sonde OK mais toutes les jours en échec (ED intermittent) : même
  // fallback D1 qu'en cas de sonde invalide — une grille vide serait un
  // faux « journée libre » pour les clients.
  const totalCourses = ["semaineA", "semaineB"].reduce((n, w) =>
    n + Object.values<any>(edt[w] || {}).reduce((m, l) => m + (Array.isArray(l) ? l.length : 0), 0), 0);
  if (totalCourses === 0) {
    const snapshot = await timetableSnapshotFromD1(env);
    if (snapshot) return snapshot;
  }

  return edt;
}
