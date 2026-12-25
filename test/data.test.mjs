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

const {timetableGridFromPayload,rebaseTimetable,EDtimetable}=await import('../src/backend/ecole_directe/timetable.ts');
const {EDcloudList,EDfileDownload,EDcloudMkdir,EDcloudDelete,EDworkspaces,EDcloudUpload}=await import('../src/backend/ecole_directe/files.ts');
const {EDhomeworksDone}=await import('../src/backend/ecole_directe/homeworks.ts');
const session = {token:'new',eleveId:81,resp:{token:'old',data:{accounts:[{id:1}]}},cookies:['GTK=a; Path=/']};
const mock = fn=>({EGRESS:{fetch:fn}});

test('Paris Monday, DST, clock-only and timestamp lessons, finite fortnight and old mirrors',()=>{
  const now=new Date('2026-03-22T23:30:00Z');
  const grid=timetableGridFromPayload({data:{cours:[
    {date:'2026-03-23',horaireDebut:'9:00',horaireFin:'10:00'},
    {start:'2026-03-23T07:00:00Z',end:'2026-03-23T08:00:00Z'},
    {start:'2026-03-30 08:15',end:'2026-03-30 09:00'},
    {date:'2026-04-06',horaireDebut:'12:00'}
  ]}},now);
  assert.equal(grid.weekStart,'2026-03-23');
  assert.deepEqual(grid.semaineA.lundi.map(x=>x.horaireDebut),['08:00','09:00']);
  assert.equal(grid.semaineB.lundi.length,1);
  const old=rebaseTimetable(grid,now,new Date('2026-03-29T22:30:00Z'));
  assert.equal(old.semaineA.lundi[0].horaireDebut,'08:15');
  assert.equal(old.semaineB.lundi.length,0);
  assert.equal(rebaseTimetable(grid,now,new Date('2026-04-06')),null);
});
test('one valid empty fortnight is a holiday, no outdated fallback',async()=>{
  let calls=0;
  const grid=await EDtimetable(mock((url,opts)=>{
    calls++;
    const data=JSON.parse(opts.body.slice(5));
    assert.equal(Date.parse(data.dateFin)-Date.parse(data.dateDebut),13*86400000);
    assert.match(url,/\/81\//);
    return Response.json({code:200,data:[]});
  }),session,true);
  assert.deepEqual(grid.semaineA.lundi,[]);
  assert.equal(calls,1);
});
test('semester codes and metadata excluded from numerical averages',async()=>{
  const grades=formatEDGrades({data:{periodes:[{codePeriode:'S01'},{codePeriode:'S02'}],
    notes:[{codePeriode:'S02',libelleMatiere:'Arts',valeur:'12,5'}]}});
  const result=await EDaverages({...grades,_mirror:true});
  assert.equal(result.trimestre2.moyenne_generale,12.5);
  assert.equal(result._mirror,undefined);
});
test('workspace reads do not join, cross-scope writes stop before transport',async()=>{
  const requests=[];
  const env=mock((url,opts)=>{
    requests.push(url);
    assert.equal(opts.headers['X-Token'],'new');
    assert.equal(opts.headers.Cookie,'GTK=a');
    if(url.includes('espacestravail')) return Response.json({code:200,data:{espacesTravail:[{id:9,cloud:true,estMembre:true},{id:10,cloud:true,estMembre:false}]}});
    return Response.json({code:200,data:[{type:'folder',libelle:'Été',id:'\\RNE\\W\\9\\Été',isLoaded:false}]});
  });
  assert.equal((await EDworkspaces(env,session)).workspaces.length,1);
  const dir=await EDcloudList(env,session,'W:9');
  assert.equal(dir.readonly,true);
  assert.equal(dir.folders[0].loaded,false);
  await assert.rejects(EDcloudDelete(env,session,{nodes:dir.folders}));
  await assert.rejects(EDcloudMkdir(env,session,{parent:'\\RNE\\E\\42\\a',name:'test'}));
  await assert.rejects(EDcloudMkdir(env,session,{parent:'',name:'..'}));
  assert.equal(requests.length,2);
});
test('ED session errors never become empty folders or attachments',async()=>{
  const env=mock(()=>Response.json({code:525}));
  await assert.rejects(EDcloudList(env,session,'E'),/Session/);
  await assert.rejects(EDfileDownload(env,session,'\\RNE\\E\\81\\a.pdf'),/Session/);
  const body=new FormData();
  body.append('file',new Blob(['abc']),'note.txt');
  await assert.rejects(EDcloudUpload(mock(()=>new Response('<html>')),session,body,''));
  const resp=await EDfileDownload(mock((url,opts)=>{
    assert.deepEqual(JSON.parse(new URLSearchParams(opts.body).get('data')),{idEntity:9,typeEntity:'W'});
    return new Response('{"ok":1}',{headers:{'content-type':'application/json','content-disposition':'attachment'}});
  }),session,'\\RNE\\W\\9\\notes.json');
  assert.deepEqual(await resp.json(),{ok:1});
});
test('homework updates use selected pupil and only persist acknowledged changes',async()=>{
  let update;
  const env=mock((url,opts)=>{
    assert.match(url,/Eleves\/81/);
    assert.deepEqual(JSON.parse(opts.body.slice(5)).idDevoirsEffectues,[1234567]);
    return Response.json({code:200});
  });
  env.SCHOOL_DATA={prepare:()=>({bind:(...args)=>({run:async()=>{update=args}})})};
  assert.deepEqual(await EDhomeworksDone(env,session,1234567,true),{ok:true,done:true});
  assert.deepEqual(update,[1,'1234567']);
  await assert.rejects(EDhomeworksDone(mock(()=>Response.json({code:403})),session,42,false));
});
