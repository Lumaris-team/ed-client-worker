import test from 'node:test';
import assert from 'node:assert/strict';
import './resolve.mjs';

const { EDaverages, formatEDGrades } = await import('../src/backend/ecole_directe/grades.ts');
const { enrichHomeworkPayload } = await import('../src/backend/ecole_directe/homeworks.ts');
const { timetableGridFromPayload, rebaseTimetable } = await import('../src/backend/ecole_directe/timetable.ts');
const { sanitizeEdImport } = await import('../src/backend/ecole_directe/privacy.ts');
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

test('embedded homework uses UTF-8 accents, skips invalid data and preserves existing details', () => {
  const contenu = Buffer.from('<p>Étudier l’énergie &amp; le CO₂.</p>').toString('base64');
  const rows = [{ aFaire:{ contenu } }, { contenu:'Déjà lu', aFaire:{ contenu } }, { aFaire:{ contenu:'*' } }];
  enrichHomeworkPayload({ data:{ '2026-01-19':rows } });
  assert.equal(rows[0].contenu, 'Étudier l’énergie & le CO₂.');
  assert.equal(rows[1].contenu, 'Déjà lu');
  assert.equal(rows[2].contenu, undefined);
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

test('import sanitization removes credentials and identity while preserving subject labels and useful dates', () => {
  const cleaned = sanitizeEdImport({
    token:'secret-token', GTK:'secret-gtk', cookies:['secret-cookie'],
    nom:'Élève', prenom:'Prénom', adresse:'Adresse', idEleve:42,
    username:'identifiant', idCompte:17, nomProf:'Professeur',
    timetable:{ data:[{ date:'2026-12-01', enseignant:'Professeur', matiere:{ nom:'Mathématiques', id:8 } }] },
  });
  assert.deepEqual(Object.keys(cleaned), ['timetable']);
  assert.equal(cleaned.timetable.data[0].date, '2026-12-01');
  assert.equal(cleaned.timetable.data[0].matiere.nom, 'Mathématiques');
  assert.equal(cleaned.timetable.data[0].enseignant, undefined);
  assert.equal(cleaned.username, undefined);
  assert.equal(cleaned.idCompte, undefined);
  assert.equal(cleaned.nomProf, undefined);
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
