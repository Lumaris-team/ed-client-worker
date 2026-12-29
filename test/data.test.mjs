import test from 'node:test';
import assert from 'node:assert/strict';
import './resolve.mjs';

const { EDaverages, formatEDGrades } = await import('../src/backend/ecole_directe/grades.ts');
const { enrichHomeworkPayload } = await import('../src/backend/ecole_directe/homeworks.ts');
const { timetableCancelledCoursesFromPayload, timetableCoursesNext3MonthsFromPayload, timetableModifiedCoursesFromSnapshots, timetableGridFromPayload, timetableSchoolBreaksFromPayload, timetableSnapshotFromD1, rebaseTimetable } = await import('../src/backend/ecole_directe/timetable.ts');
const { sanitizeEdImport } = await import('../src/backend/ecole_directe/privacy.ts');
const { EDhomeworksFromMirrors } = await import('../src/backend/ecole_directe/mirrors.ts');
const { EDfunction } = await import('../src/backend/ecole_directe/index.ts');
const { EDimportPayloads, normalizeEdImportPayloads } = await import('../src/backend/ecole_directe/import.ts');

test('ED grades normalize decimals, keep zeros and omit excluded notes and metadata', () => {
  const notes = [{ valeur:'7,5', noteSur:10, coef:2 }, { valeur:0, coef:1 },
    { valeur:20, nonSignificatif:true }, { valeur:20, coef:'0' }, { valeur:'Abs.' }, { valeur:'5abc' }]
    .map(row => ({ codePeriode:'A001', libelleMatiere:'Maths', ...row }));
  const grades = formatEDGrades({ data:{ notes } });
  const report = EDaverages({ ...grades, trimestre:{}, trimetre:{} });
  assert.equal(report.trimestre1.moyenne_generale, 10);
  assert.equal(report.trimestre, undefined);
  assert.equal(report.trimestre2.moyenne_generale, null);
});

test('homework detail keeps UTF-8 HTML, plain text, and existing full content', () => {
  const contenu = Buffer.from('<p>Étudier l’énergie &amp; le CO₂.</p>').toString('base64');
  const rows = [
    { aFaire:{ contenu } },
    { contenu:'Déjà lu', aFaire:{ contenu } },
    { contenu:'Contenu enregistré', aFaire:{} },
    { aFaire:{ contenu:'Lire les pages 4–6.' } },
    { aFaire:{ contenu:'*' } },
    { aFaire:{ contenu:Buffer.from('Hello!').toString('base64') } },
    { aFaire:{ contenu:Buffer.from('<p>Calculer x<sup>&#178;</sup>.</p>').toString('base64') } },
  ];
  enrichHomeworkPayload({ data:{ '2026-01-19':rows } });
  assert.equal(rows[0].contenu, 'Étudier l’énergie & le CO₂.');
  assert.equal(rows[1].contenu, 'Étudier l’énergie & le CO₂.');
  assert.equal(rows[2].contenu, 'Contenu enregistré');
  assert.equal(rows[3].contenu, 'Lire les pages 4–6.');
  assert.equal(rows[4].contenu, '*');
  assert.equal(rows[5].contenu, 'Hello!');
  assert.equal(rows[6].contenu, 'Calculer x².');
});

test('the homework mirror serves the complete stored assignment body back to clients', async () => {
  const raw = JSON.stringify({ idDevoir: 42, titre: 'Exercices', contenu: 'Calculer x².', aFaire: { idDevoir: 42, contenu: 'PHA+Q2FsY3VsZXIgeDwvcD4=' } });
  const db = {
    prepare(sql) {
      const statement = {
        bind() { return this; },
        async run() { return { success: true }; },
        async first() { return null; },
        async all() {
          if (sql.startsWith('SELECT id_devoir, date, title, subject, done, raw, last_seen FROM ed_homeworks')) {
            return { results: [{ id_devoir: '42', date: '2026-01-19', title: 'Exercices', subject: 'Maths', done: 0, raw, last_seen: '2026-01-19T08:30:00.000Z' }] };
          }
          return { results: [] };
        },
      };
      return statement;
    },
  };
  const mirror = await EDhomeworksFromMirrors({ SCHOOL_DATA: db });
  assert.equal(mirror.data['2026-01-19'][0].contenu, 'Calculer x².');
  assert.equal(mirror.data['2026-01-19'][0].aFaire.contenu, 'PHA+Q2FsY3VsZXIgeDwvcD4=');
  assert.equal(mirror.data['2026-01-19'][0].title, 'Exercices');
  assert.equal(mirror.data['2026-01-19'][0].matiereEnseignee, 'Maths');
  assert.equal(mirror._synced_at, '2026-01-19T08:30:00.000Z');
});

test('homework completion queue keeps the newest desired state until the device acknowledges it', async () => {
  const queue = new Map();
  const mirror = new Map();
  const db = { prepare(sql) {
    let args = [];
    return {
      bind(...values) { args = values; return this; },
      async run() {
        if (sql.startsWith('INSERT INTO ed_homework_sync_queue')) {
          queue.set(String(args[0]), { id_devoir: String(args[0]), done: Number(args[1]), updated_at: args[2] });
        } else if (sql.startsWith('UPDATE ed_homeworks SET done =')) {
          mirror.set(String(args[1]), Number(args[0]));
        } else if (sql.startsWith('DELETE FROM ed_homework_sync_queue')) {
          const current = queue.get(String(args[0]));
          if (current?.done === Number(args[1])) queue.delete(String(args[0]));
        }
        return { success: true, meta: { changes: 1 } };
      },
      async first() {
        if (sql.startsWith('SELECT done FROM ed_homework_sync_queue')) return queue.get(String(args[0])) ?? null;
        return null;
      },
      async all() {
        if (sql.startsWith('SELECT id_devoir, done, updated_at FROM ed_homework_sync_queue')) {
          return { results: [...queue.values()] };
        }
        return { results: [] };
      },
    };
  } };
  const env = { SCHOOL_DATA: db };
  const headers = new Headers();
  assert.deepEqual(await EDfunction(env, 'homeworks/queue-done', 'POST', headers, { id: '42', done: true }),
    { ok: true, queued: true, done: true });
  await EDfunction(env, 'homeworks/queue-done', 'POST', headers, { id: '42', done: false });
  const pending = await EDfunction(env, 'homeworks/pending', 'GET', headers, null);
  assert.equal(pending.homeworks.length, 1);
  assert.equal(pending.homeworks[0].done, false);

  const staleAck = await EDfunction(env, 'homeworks/done', 'POST', headers, { id: '42', done: true });
  assert.equal(staleAck.pending, true);
  const finalAck = await EDfunction(env, 'homeworks/done', 'POST', headers, { id: '42', done: false });
  assert.equal(finalAck.pending, false);
  assert.equal(mirror.get('42'), 0);
  assert.equal((await EDfunction(env, 'homeworks/pending', 'GET', headers, null)).homeworks.length, 0);
  assert.match((await EDfunction(env, 'homeworks/queue-done', 'POST', headers, { id: '42', done: 'true' })).error, /invalide/);
});

test('timetable normalizer handles Paris Monday, DST and rebases old snapshots', () => {
  const now = new Date('2026-03-22T23:30:00Z');
  const grid = timetableGridFromPayload({ data:{ cours:[
    { date:'2026-03-23', horaireDebut:'9:00', horaireFin:'10:00', matiere:{ libelle:'Maths', nom:'Mathématiques', enseignant:'À retirer' } },
    { start:'2026-03-23T07:00:00Z', end:'2026-03-23T08:00:00Z' },
    { start:'2026-03-30 08:15', end:'2026-03-30 09:00' },
    { date:'2026-04-06', horaireDebut:'12:00' },
  ] } }, now);
  assert.equal(grid.weekStart, '2026-03-23');
  assert.deepEqual(grid.semaineA.lundi.map(x => x.horaireDebut), ['08:00', '09:00']);
  const old = rebaseTimetable(grid, now, new Date('2026-03-29T22:30:00Z'));
  assert.equal(old.semaineA.lundi[0].horaireDebut, '08:15');
  assert.equal(old.semaineB.lundi.length, 0);
  assert.equal(rebaseTimetable(grid, now, new Date('2026-04-06')), null);
});

test('cancelled courses include the full next three calendar months but keep the visible grid at two weeks', () => {
  const now = new Date('2026-03-22T23:30:00Z'); // Paris is already Monday 23 March.
  const payload = { data:{ cours:[
    { date:'2026-03-30', horaireDebut:'08:00', horaireFin:'09:00', matiereEnseignee:'Maths', isAnnule:true },
    { start_date:'2026-06-23 09:00', end_date:'2026-06-23 10:00', matiere:'Physique', isAnnule:'true' },
    { date:'2026-06-24', horaireDebut:'10:00', horaireFin:'11:00', libelle:'Hors fenêtre', isAnnule:true },
    { date:'2026-05-01', horaireDebut:'11:00', horaireFin:'12:00', libelle:'Présent', isAnnule:false },
    { date:'2026-05-02', horaireDebut:'11:00', horaireFin:'12:00', libelle:'Présent', statut:'Non annulé' },
  ] } };
  const grid = timetableGridFromPayload(payload, now);
  const cancelled = timetableCancelledCoursesFromPayload(payload, now);
  assert.equal(grid.semaineB.lundi[0].matiereEnseignee, 'Maths');
  assert.equal(grid.semaineA.lundi.length, 0);
  assert.deepEqual(cancelled.map(x => x.subject), ['Maths', 'Physique']);
  assert.equal(cancelled[1].date, '2026-06-23');
});

test('modified courses compare full-range snapshots, retain changes, and honor explicit ED flags', () => {
  const now = new Date('2026-03-22T23:30:00Z');
  const priorPayload = { data:{ cours:[
    { idCours: 17, date:'2026-05-04', horaireDebut:'08:00', horaireFin:'09:00', matiereEnseignee:'Maths', salle:'B12' },
    { date:'2026-05-05', horaireDebut:'10:00', horaireFin:'11:00', matiereEnseignee:'Anglais', isModifie:true },
    { date:'2026-07-01', horaireDebut:'11:00', horaireFin:'12:00', matiereEnseignee:'Hors fenêtre', idCours: 19 },
  ] } };
  const currentPayload = { data:{ cours:[
    { idCours: 17, date:'2026-05-04', horaireDebut:'09:00', horaireFin:'10:00', matiereEnseignee:'Maths', salle:'C21' },
    { date:'2026-05-05', horaireDebut:'10:00', horaireFin:'11:00', matiereEnseignee:'Anglais', isModifie:true },
    { date:'2026-07-01', horaireDebut:'11:00', horaireFin:'12:00', matiereEnseignee:'Hors fenêtre', idCours: 19 },
  ] } };
  const prior = timetableCoursesNext3MonthsFromPayload(priorPayload, now);
  const current = timetableCoursesNext3MonthsFromPayload(currentPayload, now);
  assert.equal(prior.length, 2);
  const changes = timetableModifiedCoursesFromSnapshots(prior, current, [], now);
  assert.equal(changes.length, 2);
  assert.deepEqual(changes[0].changedFields, ['horaireDebut', 'horaireFin', 'salle']);
  assert.equal(changes[0].before.horaireDebut, '08:00');
  assert.equal(changes[0].after.horaireDebut, '09:00');
  assert.deepEqual(changes[1].changedFields, []);
  assert.equal(changes[1].isModifie, true);
  assert.equal(timetableModifiedCoursesFromSnapshots(current, current, changes, now).length, 2);
});

test('ambiguous fallback timetable identities are not reported as guessed changes', () => {
  const now = new Date('2026-03-22T23:30:00Z');
  const prior = timetableCoursesNext3MonthsFromPayload({ data:{ cours:[
    { date:'2026-04-02', horaireDebut:'08:00', horaireFin:'09:00', matiereEnseignee:'Maths' },
    { date:'2026-04-02', horaireDebut:'10:00', horaireFin:'11:00', matiereEnseignee:'Maths' },
  ] } }, now);
  const current = timetableCoursesNext3MonthsFromPayload({ data:{ cours:[
    { date:'2026-04-02', horaireDebut:'09:00', horaireFin:'10:00', matiereEnseignee:'Maths' },
    { date:'2026-04-02', horaireDebut:'11:00', horaireFin:'12:00', matiereEnseignee:'Maths' },
  ] } }, now);
  assert.deepEqual(timetableModifiedCoursesFromSnapshots(prior, current, [], now), []);
});

test('a unique date and subject still match when ED regenerates a course identifier', () => {
  const now = new Date('2026-03-22T23:30:00Z');
  const prior = timetableCoursesNext3MonthsFromPayload({ data:{ cours:[
    { idCours: 20, date:'2026-04-03', horaireDebut:'08:00', horaireFin:'09:00', matiereEnseignee:'Physique' },
  ] } }, now);
  const current = timetableCoursesNext3MonthsFromPayload({ data:{ cours:[
    { idCours: 21, date:'2026-04-03', horaireDebut:'09:00', horaireFin:'10:00', matiereEnseignee:'Physique' },
  ] } }, now);
  const changes = timetableModifiedCoursesFromSnapshots(prior, current, [], now);
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0].changedFields, ['horaireDebut', 'horaireFin']);
});

test('the D1 timetable endpoint includes the stored modified-course list', async () => {
  const day = (date) => new Intl.DateTimeFormat('sv-SE', { timeZone:'Europe/Paris', dateStyle:'short' }).format(date);
  const future = new Date(Date.now() + 30 * 86400000);
  const stale = new Date(Date.now() - 3 * 86400000);
  const currentDay = day(new Date());
  const [year, month, date] = currentDay.split('-').map(Number);
  const mondayDate = new Date(Date.UTC(year, month - 1, date));
  mondayDate.setUTCDate(mondayDate.getUTCDate() - ((mondayDate.getUTCDay() + 6) % 7));
  const days = ['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];
  const emptyWeek = Object.fromEntries(days.map(name => [name, []]));
  const payload = JSON.stringify({
    weekStart: mondayDate.toISOString().slice(0, 10), semaineA: emptyWeek, semaineB: emptyWeek,
    coursesNext3Months: [
      { key:'course:1', date:day(future), horaireDebut:'09:00', subject:'Maths' },
      { key:'course:2', date:day(stale), horaireDebut:'10:00', subject:'Anglais' },
    ],
    modifiedNext3Months: [
      { key:'id:1', date:day(future), subject:'Maths', horaireDebut:'09:00', before:{ horaireDebut:'08:00' }, after:{ horaireDebut:'09:00' } },
      { key:'id:2', date:day(stale), subject:'Anglais', horaireDebut:'10:00' },
    ],
  });
  const db = { prepare(sql) {
    return {
      bind() { return this; },
      async run() { return { success:true }; },
      async first() { return sql.includes('SELECT payload') ? { payload, created_at:new Date().toISOString() } : null; },
    };
  } };
  const result = await timetableSnapshotFromD1({ SCHOOL_DATA:db });
  assert.deepEqual(result.coursesNext3Months.map(item => item.key), ['course:1']);
  assert.deepEqual(result.modifiedNext3Months.map(item => item.key), ['id:1']);
  assert.equal(result.modifiedNext3Months[0].before.horaireDebut, '08:00');
});

test('school breaks are extracted only from labelled dated entries within three months', () => {
  const now = new Date('2026-11-30T12:00:00Z');
  const payload = { data:{ cours:[
    { dateDebut:'2026-12-19', dateFin:'2027-01-04', libelle:'Vacances de Noël' },
    { date:'2027-01-19', libelle:'Congés établissement' },
    { date:'2027-02-01', libelle:'Mathématiques', statut:'Annulé' },
    { date:'2027-04-02', libelle:'Vacances de printemps' },
  ] } };
  assert.deepEqual(timetableSchoolBreaksFromPayload(payload, now), [
    { start:'2026-12-19', end:'2027-01-04', label:'Vacances de Noël' },
    { start:'2027-01-19', end:'2027-01-19', label:'Congés établissement' },
  ]);
});

test('import sanitization removes credentials and identity while preserving subject labels and useful dates', () => {
  const cleaned = sanitizeEdImport({
    token:'secret-token', GTK:'secret-gtk', cookies:['secret-cookie'],
    nom:'Élève', prenom:'Prénom', adresse:'Adresse', idEleve:42,
    username:'identifiant', idCompte:17, nomProf:'Professeur',
    homeworks:{ data:{ '2026-12-01':[{ aFaire:{ contenu:'devoir', commentaires:[{ auteur:'Nom privé', message:'privé' }] } }] } },
    grades:{ notes:[{ commentaire:'Commentaire scolaire utile' }] },
    timetable:{ data:[{ date:'2026-12-01', enseignant:'Professeur', matiere:{ nom:'Mathématiques', id:8 }, salle:{ nom:'B12' } }] },
  });
  assert.deepEqual(Object.keys(cleaned).sort(), ['grades', 'homeworks', 'timetable']);
  assert.equal(cleaned.timetable.data[0].date, '2026-12-01');
  assert.equal(cleaned.timetable.data[0].matiere.nom, 'Mathématiques');
  assert.equal(cleaned.timetable.data[0].salle.nom, 'B12');
  assert.equal(cleaned.timetable.data[0].enseignant, undefined);
  assert.equal(cleaned.username, undefined);
  assert.equal(cleaned.idCompte, undefined);
  assert.equal(cleaned.nomProf, undefined);
  assert.equal(cleaned.homeworks.data['2026-12-01'][0].aFaire.commentaires, undefined);
  assert.equal(cleaned.grades.notes[0].commentaire, 'Commentaire scolaire utile');
});

test('ED import decodes JSON-text data feeds and keeps timetable available', async () => {
  const payloads = normalizeEdImportPayloads({
    timetable: {
      code: 200,
      data: JSON.stringify({ cours: [
        { date: '2026-12-30', horaireDebut: '09:00', horaireFin: '10:00', matiere: { nom: 'Mathématiques' }, enseignant: 'Professeur' },
      ] }),
    },
    homeworks: { code: 200, data: JSON.stringify({ '2026-12-30': [{ aFaire: { idDevoir: 42, contenu: 'Calculer x².' } }] }) },
    grades: { notes: { code: 200, data: JSON.stringify({ notes: [{ libelleMatiere: 'Mathématiques' }] }) } },
  });
  assert.equal(Array.isArray(payloads.timetable.data.cours), true);
  assert.equal(payloads.timetable.data.cours[0].enseignant, undefined);
  assert.equal(payloads.homeworks.data['2026-12-30'][0].aFaire.idDevoir, 42);
  assert.equal(payloads.grades.notes.data.notes[0].libelleMatiere, 'Mathématiques');

  const result = await EDimportPayloads({}, { payloads });
  assert.equal(result.imported.timetable, true);
  assert.equal(result.imported.homeworks, true);
  assert.equal(result.imported.grades, true);
});

test('server no longer exposes login, token warmth, QCM or file relay endpoints', async () => {
  const noHeaders = new Headers();
  assert.match((await EDfunction({}, 'info', 'GET', noHeaders, null)).error, /inconnue/);
  assert.match((await EDfunction({}, 'session/full', 'POST', noHeaders, { token:'secret' })).error, /Méthode/);
  assert.match((await EDfunction({}, 'files/workspaces', 'GET', noHeaders, null)).error, /inconnue/);
});

test('semester codes and metadata are excluded from numerical averages', () => {
  const grades = formatEDGrades({ data:{ periodes:[{ codePeriode:'S01' }, { codePeriode:'S02' }],
    notes:[{ codePeriode:'S02', libelleMatiere:'Arts', valeur:'12,5' }] } });
  const result = EDaverages({ ...grades, _mirror:true });
  assert.equal(result.semestre2.moyenne_generale, 12.5);
  assert.equal(result._mirror, undefined);
});
