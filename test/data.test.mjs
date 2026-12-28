import test from 'node:test';
import assert from 'node:assert/strict';
import './resolve.mjs';

const { EDaverages, formatEDGrades } = await import('../src/backend/ecole_directe/grades.ts');
const { enrichHomeworkPayload } = await import('../src/backend/ecole_directe/homeworks.ts');
const { timetableCancelledCoursesFromPayload, timetableGridFromPayload, rebaseTimetable } = await import('../src/backend/ecole_directe/timetable.ts');
const { sanitizeEdImport } = await import('../src/backend/ecole_directe/privacy.ts');
const { EDhomeworksFromMirrors } = await import('../src/backend/ecole_directe/mirrors.ts');
const { EDfunction } = await import('../src/backend/ecole_directe/index.ts');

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
          if (sql.startsWith('SELECT id_devoir, date, title, subject, done, raw FROM ed_homeworks')) {
            return { results: [{ id_devoir: '42', date: '2026-01-19', done: 0, raw }] };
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

test('import sanitization removes credentials and identity while preserving subject labels and useful dates', () => {
  const cleaned = sanitizeEdImport({
    token:'secret-token', GTK:'secret-gtk', cookies:['secret-cookie'],
    nom:'Élève', prenom:'Prénom', adresse:'Adresse', idEleve:42,
    username:'identifiant', idCompte:17, nomProf:'Professeur',
    homeworks:{ data:{ '2026-12-01':[{ aFaire:{ contenu:'devoir', commentaires:[{ auteur:'Nom privé', message:'privé' }] } }] } },
    grades:{ notes:[{ commentaire:'Commentaire scolaire utile' }] },
    timetable:{ data:[{ date:'2026-12-01', enseignant:'Professeur', matiere:{ nom:'Mathématiques', id:8 } }] },
  });
  assert.deepEqual(Object.keys(cleaned).sort(), ['grades', 'homeworks', 'timetable']);
  assert.equal(cleaned.timetable.data[0].date, '2026-12-01');
  assert.equal(cleaned.timetable.data[0].matiere.nom, 'Mathématiques');
  assert.equal(cleaned.timetable.data[0].enseignant, undefined);
  assert.equal(cleaned.username, undefined);
  assert.equal(cleaned.idCompte, undefined);
  assert.equal(cleaned.nomProf, undefined);
  assert.equal(cleaned.homeworks.data['2026-12-01'][0].aFaire.commentaires, undefined);
  assert.equal(cleaned.grades.notes[0].commentaire, 'Commentaire scolaire utile');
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
