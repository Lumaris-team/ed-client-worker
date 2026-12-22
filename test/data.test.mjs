import test from 'node:test';
import assert from 'node:assert/strict';
import './resolve.mjs';
const {EDaverages,formatEDGrades}=await import('../src/backend/ecole_directe/grades.ts');
const {enrichHomeworkPayload}=await import('../src/backend/ecole_directe/homeworks.ts');

test('ED grades normalize decimals, keep zeros and omit excluded notes and metadata',async()=>{
  const notes=[{valeur:'7,5',noteSur:10,coef:2},{valeur:0,coef:1},{valeur:20,nonSignificatif:true},
    {valeur:20,coef:'0'},{valeur:'Abs.'},{valeur:'5abc'}]
    .map(row=>({codePeriode:'A001',libelleMatiere:'Maths',...row}));
  const grades=formatEDGrades({data:{notes}});
  const report=await EDaverages({...grades,trimestre:{},trimetre:{}});
  assert.equal(report.trimestre1.moyenne_generale,10);
  assert.equal(report.trimestre,undefined);
  assert.equal(report.trimestre2.moyenne_generale,null);
});
test('embedded homework uses UTF-8 accents, skips invalid data and preserves existing details',()=>{
  const contenu=Buffer.from('<p>Étudier l’énergie &amp; le CO₂.</p>').toString('base64');
  const rows=[{aFaire:{contenu}},{contenu:'Déjà lu',aFaire:{contenu}},{aFaire:{contenu:'*'}}];
  enrichHomeworkPayload({data:{'2026-01-19':rows}});
  assert.equal(rows[0].contenu,'Étudier l’énergie & le CO₂.');
  assert.equal(rows[1].contenu,'Déjà lu');
  assert.equal(rows[2].contenu,undefined);
});
