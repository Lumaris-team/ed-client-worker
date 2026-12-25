import { edFetch } from "./net.js";

const GRID_DAYS = ["lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche"];
const dayMS = 86400000;
const paris = new Intl.DateTimeFormat("sv-SE", { timeZone:"Europe/Paris", dateStyle:"short", timeStyle:"medium" });
function civil(value) {
  const text = String(value ?? "");
  if (value instanceof Date || /(?:Z|[+-]\d\d:?\d\d)$/.test(text)) {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? paris.format(date) : "";
  }
  return text;
}
function mondayOf(value) {
  const date = new Date(civil(value).slice(0,10) + "T00:00:00Z");
  return date.getTime() - ((date.getUTCDay()+6)%7)*dayMS;
}
function hm(value) {
  const match = civil(value).match(/(?:^|[ T])([01]?\d|2[0-3]):([0-5]\d)/);
  return match ? match[1].padStart(2,"0")+":"+match[2] : "";
}
function dateKey(ms) { return new Date(ms).toISOString().slice(0,10); }

// Work in Paris school dates, independently of the Worker's UTC clock and DST.
export function timetableGridFromPayload(payload: any, now = new Date()) {
  if (Number(payload?.code ?? payload?.json?.code ?? 200) !== 200) return null;
  const raw = Array.isArray(payload) ? payload : payload?.data ?? payload?.json?.data;
  const courses = Array.isArray(raw) ? raw : raw?.cours;
  if (!Array.isArray(courses)) return null;
  const monday = mondayOf(now);
  const out:any = { semaineA:{}, semaineB:{}, weekStart:dateKey(monday) };
  for (const week of [out.semaineA,out.semaineB]) for (const day of GRID_DAYS) week[day] = [];
  let dated = 0;
  for (const c of courses) {
    const start = c?.horaireDebut || c?.start || c?.debut;
    const date = [start,c?.start,c?.date,c?.dateDebut,c?.debut].map(civil).find(v=>/^\d{4}-\d\d-\d\d/.test(v))?.slice(0,10);
    const time = hm(start);
    if (!date || !time) continue;
    const index = (Date.parse(date)-monday)/dayMS;
    if (!Number.isInteger(index)) continue;
    dated++;
    if (index < 0 || index >= 14) continue;
    const week = index < 7 ? out.semaineA : out.semaineB;
    const isAnnule = [c.isAnnule,c.annule,c.annulee].some(v=>[true,1,"true","1"].includes(v));
    const matiereEnseignee = c.matiereEnseignee || c.libelle || c.matiere?.libelle || c.matiere?.nom ||
      (typeof c.matiere === "string" ? c.matiere : "");
    week[GRID_DAYS[index%7]].push({...c,date,isAnnule,matiereEnseignee,horaireDebut:time,horaireFin:hm(c.horaireFin || c.end || c.fin)});
  }
  if (courses.length && !dated) return null;
  for (const week of [out.semaineA,out.semaineB]) for (const day of GRID_DAYS)
    week[day].sort((a,b)=>a.horaireDebut.localeCompare(b.horaireDebut));
  return out;
}

export function rebaseTimetable(grid, at, now = new Date()) {
  const origin = mondayOf(grid.weekStart || at);
  if (!Number.isFinite(origin) || Math.abs(mondayOf(now)-origin) >= 14*dayMS) return null;
  const courses = [];
  for (const [i,week] of [grid.semaineA,grid.semaineB].entries()) {
    for (const [j,day] of GRID_DAYS.entries()) {
      for (const c of week?.[day] || []) courses.push({...c,date:c.date || dateKey(origin+(i*7+j)*dayMS)});
    }
  }
  const result = timetableGridFromPayload({data:courses},now);
  return result && {...result,_mirror:true,timetable_at:at};
}

// Last timetable mirror in school_data.ed_timetable (single-row table
// written by EDsync / main-client-worker). Served when ED is unreachable
// from the worker egress so clients keep rendering the last-known planning
// instead of an empty grid. Returns null when absent/unusable.
export async function timetableSnapshotFromD1(env) {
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
    const row = await db.prepare("SELECT payload, created_at FROM ed_timetable WHERE id = 1").first();
    if (!row?.payload) return null;
    const parsed = JSON.parse(row.payload);
    if (parsed?.semaineA && parsed?.semaineB) return rebaseTimetable(parsed,row.created_at);
    const grid = timetableGridFromPayload({ data: parsed?.raw ?? parsed });
    return grid && {...grid,_mirror:true,timetable_at:row.created_at};
  } catch {
    return null;
  }
}

export async function EDtimetable(env, informations, filter) {
  const ED_USER_AGENT = env.USER_AGENT || "EDMOBILE";
  const ED_VERSION = "6.15.1";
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
  const now = new Date();
  const monday = mondayOf(now);
  const range = filter === true
    ? {dateDebut:dateKey(monday), dateFin:dateKey(monday + 13*dayMS), avecTrous:false}
    : resolveRange(source);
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
    const res = await tryEndpoint(url, token, cookieHeader, primaryBody, fallbackBody).catch(()=>null);
    if (!res) continue;
    attempt = res;
    endpointUsed = url;
    const code = res.chosen.json?.code ?? null;
    const valid =
      res.chosen.status >= 200 &&
      res.chosen.status < 300 &&
      Number(code ?? 200) === 200 && res.chosen.json?.data != null;
    if (valid) break;
  }
  if (!attempt) {
    const backup = filter === true ? await timetableSnapshotFromD1(env) : null;
    if (backup) return backup;
    throw new Error("Session ÉcoleDirecte indisponible.");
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
  // One range request also keeps an empty holiday week distinct from an error.
  const grid = timetable.status === 200 && Number(timetableCode ?? 200) === 200
    ? timetableGridFromPayload(timetable.json,now) : null;
  if (grid) return grid;
  const snapshot = await timetableSnapshotFromD1(env);
  if (snapshot) return snapshot;
  throw new Error("Session ÉcoleDirecte indisponible.");
}
