import { edFetch } from "./net.js";
import { setCacheValue } from "../cache/set.js";
import { getCacheValue } from "../cache/get.js";

// Pure formatter: raw notes.awp JSON ({code, data:{notes, periodes}}) →
// {trimestre1:{matiere:[…]}, …, trimestre}. Shared by EDgrades (live fetch)
// and EDsyncImported (client-provided payloads) so both produce the exact
// same shape for the D1 mirrors.
export function formatEDGrades(notesJson) {
  const allNotes = notesJson?.data?.notes ?? [];
  const allPeriodes = notesJson?.data?.periodes ?? [];
  // ED also uses establishment-specific semester and mock-exam codes.
  const terms = allPeriodes.filter(p => p?.codePeriode && !p.examenBlanc && p.codePeriode !== "A999Z")
    .sort((a,b) => String(a.dateDebut).localeCompare(String(b.dateDebut)));
  // Exactly two school periods → semester scheme; otherwise trimesters.
  // Keys carry the scheme so every client labels them correctly.
  const isSemestre = terms.length === 2;
  const filtered_note: any = isSemestre
    ? { semestre1: {}, semestre2: {}, examen_blanc: {}, annee: {} }
    : { trimestre1: {}, trimestre2: {}, trimestre3: {}, examen_blanc: {}, annee: {} };
  const periodeMap = Object.assign(Object.create(null), {
    A002X001: "examen_blanc",
    A999Z: "annee",
    ...(isSemestre
      ? { A001: "semestre1", A002: "semestre2" }
      : { A001: "trimestre1", A002: "trimestre2", A003: "trimestre3" })
  });
  terms.slice(0, isSemestre ? 2 : 3).forEach((term,i) => {
    periodeMap[term.codePeriode] ??= (isSemestre ? "semestre" : "trimestre") + (i+1);
  });
  for (const term of allPeriodes) if (term?.examenBlanc) periodeMap[term.codePeriode] = "examen_blanc";
  const validNotes = allNotes.filter(note => typeof note?.libelleMatiere === "string" && note.libelleMatiere.trim()
    && !(note.libelleMatiere in Object.prototype));
  for (const note of validNotes) {
    const trimestre = periodeMap[note.codePeriode];
    if (!trimestre || !filtered_note[trimestre]) continue;
    const matiere = note.libelleMatiere;
    if (!filtered_note[trimestre][matiere]) {
      filtered_note[trimestre][matiere] = [];
    }
    filtered_note[trimestre][matiere].push({
      note: note.valeur,
      noteSur: note.noteSur,
      coefficient: note.coef,
      significatif: note.nonSignificatif,
      max: note.maxClasse,
      min: note.minClasse,
      moyenne: note.moyenneClasse,
      titre: note.devoir,
      date: note.date,
      dateSaisie: note.dateSaisie
    });
  }
  for (const note of validNotes) {
    if (periodeMap[note.codePeriode] !== "examen_blanc") continue;
    const dateNote = new Date(note.date);
    let targetTrimestre = null;
    for (const periode of allPeriodes) {
      if (periode.examenBlanc || periode.codePeriode === "A999Z") continue;
      const debut = new Date(periode.dateDebut);
      const fin = new Date(periode.dateFin);
      if (dateNote >= debut && dateNote <= fin) {
        targetTrimestre = periodeMap[periode.codePeriode];
        break;
      }
    }

    if (!targetTrimestre) continue;
    const matiere = note.libelleMatiere;
    if (!filtered_note[targetTrimestre][matiere]) {
      filtered_note[targetTrimestre][matiere] = [];
    }
    filtered_note[targetTrimestre][matiere].push({
      note: note.valeur,
      noteSur: note.noteSur,
      coefficient: note.coef,
      significatif: note.nonSignificatif,
      max: note.maxClasse,
      min: note.minClasse,
      moyenne: note.moyenneClasse,
      titre: note.devoir,
      date: note.date,
      dateSaisie: note.dateSaisie,
    });
  }
  for (const periode of allPeriodes) {
    if (periode.examenBlanc || periode.codePeriode === "A999Z") continue;
    const debut = new Date(periode.dateDebut);
    const fin = new Date(periode.dateFin);
    const now = new Date();
    const dateActuel = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (dateActuel >= debut && dateActuel <= fin) {
      filtered_note.currentPeriod = periodeMap[periode.codePeriode];
      filtered_note.trimestre = periode;
      filtered_note.trimetre = periode; // Legacy clients
      break;
    }
  }
  filtered_note.periodScheme = isSemestre ? "semestre" : "trimestre";
  return filtered_note;
}

export async function EDgrades(env, informations, filter) {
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
  const source = informations?.resp ?? informations?.json ?? informations ?? {};
  const login = source?.originalLogin ?? source;
  const token = informations?.token ?? source?.token ?? login?.token ?? null;
  const eleveId = informations?.eleveId ?? source?.eleveId ?? login?.data?.accounts?.[0]?.id ?? null;
  const cookieHeader = normalizeCookieHeader(informations?.cookies ?? source?.cookies);
  const gtk = extractGtk(informations?.cookies ?? source?.cookies);
  if (!token || !eleveId) {
    return {
      ok: false,
      error: "Informations incomplètes: token ou eleveId manquant.",
      received: informations ?? null,
    };
  }
  const notesUrl = `https://api.ecoledirecte.com/v3/eleves/${eleveId}/notes.awp?verbe=get`;
  const timelineUrl = `https://api.ecoledirecte.com/v3/eleves/${eleveId}/timeline.awp?verbe=get`;
  const notesPrimary = 'data={"anneeScolaire":""}';
  const notesFallback = `data=${JSON.stringify({
    anneeScolaire: "",
    token,
  })}`;
  const timelinePrimary = "data={}";
  const timelineFallback = `data=${JSON.stringify({
    token,
  })}`;
  const notesAttempt = await tryEndpoint(
    notesUrl,
    token,
    cookieHeader,
    notesPrimary,
    notesFallback
  );
  if (filter === true) {
    const notes = notesAttempt.chosen;
    if (notes.status !== 200 || Number(notes.json?.code ?? 200) !== 200 || !Array.isArray(notes.json?.data?.notes))
      throw new Error("Réponse notes invalide.");
    return formatEDGrades(notes.json);
  }
  const timelineAttempt = await tryEndpoint(
    timelineUrl,
    token,
    cookieHeader,
    timelinePrimary,
    timelineFallback
  );
  const notes = notesAttempt.chosen;
  const timeline = timelineAttempt.chosen;
  const notesCode = notes.json?.code ?? null;
  const timelineCode = timeline.json?.code ?? null;
  const invalid = notesCode === 520 || timelineCode === 520;
  const expired = notesCode === 525 || timelineCode === 525;
  return {
    ok: !invalid && !expired && notes.status >= 200 && notes.status < 300 && timeline.status >= 200 && timeline.status < 300,
    eleveId,
    token,
    gtk,
    cookieHeader,
    session: {
      invalid,
      expired,
      notesCode,
      timelineCode,
    },
    notes: {
      status: notes.status,
      raw: notes.raw,
      json: notes.json,
    },
    timeline: {
      status: timeline.status,
      raw: timeline.raw,
      json: timeline.json,
    },
    debug: {
      notesAlternate: notesAttempt.alternate,
      timelineAlternate: timelineAttempt.alternate,
    },
    originalLogin: login ?? null,
  };
}

export async function EDaverages(filtered_note) {
  const result = {};
  for (const [trimestre, matieres] of Object.entries(filtered_note)) {
    if (!matieres || !/^(?:trimestre|semestre)\d+$|^examen_blanc$|^annee$/.test(trimestre)) continue;
    let totalGeneral = 0;
    let coefGeneral = 0;
    result[trimestre] = {
      matieres: {},
      moyenne_generale: null
    };
    for (const [matiere, notes] of Object.entries(matieres)) {
      let total = 0;
      let coefTotal = 0;
      if (!Array.isArray(notes)) continue;
      for (const note of notes) {
        // The historical field "significatif" contains ED's nonSignificatif flag.
        if (!note || [true, 1, "1", "true"].includes(note.significatif)) continue;
        const decimal = value => String(value ?? "").trim().replace(",", ".");
        const valeur = Number(decimal(note.note));
        const noteSur = Number(decimal(note.noteSur) || "20");
        const coef = Number(decimal(note.coefficient) || "1");
        if (!decimal(note.note) || ![valeur, noteSur, coef].every(Number.isFinite) || noteSur <= 0 || coef <= 0) continue;
        const note20 = (valeur / noteSur) * 20;
        total += note20 * coef;
        coefTotal += coef;
      }
      const moyenneMatiere =
        coefTotal > 0 ? total / coefTotal : null;
      result[trimestre].matieres[matiere] = moyenneMatiere;
      if (moyenneMatiere !== null) {
        totalGeneral += moyenneMatiere;
        coefGeneral += 1;
      }
    }
    result[trimestre].moyenne_generale =
      coefGeneral > 0
        ? totalGeneral / coefGeneral
        : null;
  }
  return result;
}

export async function EDnewgrades(filtered_note) {
    const CACHE_SEEN = "edGrades";
    function norm(v) {
        return String(v ?? "").trim();
    }
    function stableStringify(value) {
        if (value === null || typeof value !== "object") {
            return JSON.stringify(value);
        }
        if (Array.isArray(value)) {
            return `[${value.map(stableStringify).join(",")}]`;
        }
        const keys = Object.keys(value).sort();
        return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
    }
    function makeNoteId(periode, matiere, note) {
        return [
            norm(periode),
            norm(matiere),
            norm(note?.dateSaisie),
            norm(note?.date),
            norm(note?.titre),
            norm(note?.note),
            norm(note?.noteSur),
            norm(note?.coefficient),
            norm(note?.min),
            norm(note?.max),
            norm(note?.significatif),
            norm(note?.moyenne)
        ].join("||");
    }
    function isObject(value) {
        return value !== null && typeof value === "object" && !Array.isArray(value);
    }
    const rawSeen = await getCacheValue(CACHE_SEEN);
    const seenIds = new Set(Array.isArray(rawSeen) ? rawSeen : []);
    const result = {};
    if (!isObject(filtered_note)) {
        return {};
    }
    for (const [periode, matieres] of Object.entries(filtered_note)) {
        if (!isObject(matieres)) continue;
        for (const [matiere, notes] of Object.entries(matieres)) {
            if (!Array.isArray(notes) || notes.length === 0) continue;
            for (const note of notes) {
                if (!isObject(note)) continue;
                const id = makeNoteId(periode, matiere, note);
                if (seenIds.has(id)) {
                    continue;
                }
                seenIds.add(id);
                if (!result[periode]) {
                    result[periode] = {};
                }
                if (!result[periode][matiere]) {
                    result[periode][matiere] = [];
                }
                note["periode"] = periode
                result[periode][matiere].push(note);
            }
        }
    }
    await setCacheValue(CACHE_SEEN, Array.from(seenIds));
    return result;
}
