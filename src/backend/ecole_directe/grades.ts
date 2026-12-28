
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

export function EDaverages(filtered_note) {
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
