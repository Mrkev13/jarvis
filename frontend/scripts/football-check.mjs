// MRK-251: fotbalová evidence v prohlížeči – záložka Fotbal, statistiky sezóny, formulář (zápas/neúčast),
// archivace, deep link ?football=, mobil bez přetečení. Build + `next start -p 3033` předem; bez backendu a LLM.
// PLAYWRIGHT_MODULE / PLAYWRIGHT_CHROMIUM jako v ui-check.mjs. Screenshoty do scripts/.ui-check/.
import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import {MODULES} from '../lib/modules.ts';
import {stubLongRequests} from './network-stubs.mjs';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM,args:['--no-sandbox']});
const out=new URL('./.ui-check/',import.meta.url);mkdirSync(out,{recursive:true});
const BASE=process.env.UI_BASE_URL||'http://127.0.0.1:3033';
const workout={id:1,performed_on:'2026-10-08',title:'Testovací trénink',notes:null,duration_minutes:30,sets:[]};
const entry=(o)=>({kind:'match',kind_label:'Zápas',played_on:'2026-10-04',attended:true,position:'Obránce',minutes:90,opponent:'Testovací FC',notes:null,workout_id:null,rehab_session_id:null,archived:false,season:'2026/27',...o});
const entries=[entry({id:1}),entry({id:2,kind:'training',kind_label:'Trénink',opponent:null,minutes:null,position:null,workout_id:1,played_on:'2026-10-02'}),entry({id:3,attended:false,minutes:null,position:null,played_on:'2026-09-27'})];
const past=entry({id:9,played_on:'2025-10-01',opponent:'Loňský FC',season:'2025/26'});
const stats={matches:2,matches_played:1,matches_missed:1,minutes:90,avg_minutes:90,trainings:1,trainings_attended:1,training_attendance_pct:100,minutes_by_position:[{position:'Obránce',minutes:90}]};
for(const width of [1366,390]) {
  const calls=[];
  const ctx=await browser.newContext({viewport:{width,height:1000},hasTouch:width===390,colorScheme:'dark'});
  await stubLongRequests(ctx);
  await ctx.route('http://127.0.0.1:8000/**',async route=>{
    const req=route.request();const path=new URL(req.url()).pathname;let body={};
    if(path==='/modules')body={modules:MODULES.map(m=>({id:m.id,label:m.label,implemented:m.implemented,enabled:m.defaultEnabled,available:m.defaultEnabled&&m.implemented,default_enabled:m.defaultEnabled,source:'default',locked:false,depends_on:[],capabilities:m.capabilities}))};
    if(path==='/fitness/exercises'||path==='/fitness/rehab/exercises')body={exercises:[]};
    if(path==='/fitness/workouts')body={workouts:[workout]};
    if(path==='/fitness/rehab/sessions')body={sessions:[]};
    if(path==='/fitness/progress')body={week_start:'2026-10-05',week_workouts:1,week_rehab_sessions:0,recent_workouts:[],recent_rehab_sessions:[]};
    const season=new URL(req.url()).searchParams.get('season');
    if(path==='/fitness/football')body=season==='2025'?{season:'2025/26',season_start:2025,entries:[past],stats:{...stats,matches:1,matches_played:1,trainings:0,trainings_attended:0,training_attendance_pct:null}}:season&&season!=='2026'?{season:`${season}/${String(Number(season)+1).slice(2)}`,season_start:Number(season),entries:[],stats}:{season:'2026/27',season_start:2026,entries,stats};
    const detail=/^\/fitness\/football\/(\d+)$/.exec(path);
    if(detail&&req.method()==='GET')body=[...entries,past].find(e=>e.id===Number(detail[1]))??{};
    if(detail&&req.method()==='GET'&&!body.id){await route.fulfill({status:404,json:{detail:'Záznam neexistuje.'},headers:{'Access-Control-Allow-Origin':BASE,'Access-Control-Allow-Credentials':'true'}});return;}
    if(path.startsWith('/fitness/football')&&req.method()!=='GET'){calls.push({method:req.method(),path,body:req.postDataJSON()});body=entries[0];}
    if(path==='/notifications/summary')body={unread_count:0};
    await route.fulfill({status:200,json:body,headers:{'Access-Control-Allow-Origin':BASE,'Access-Control-Allow-Credentials':'true'}});
  });
  const page=await ctx.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(`${BASE}/fitness?football=1`);
  const statsCard=page.getByTestId('football-stats');
  await statsCard.waitFor();
  assert.equal(await page.getByRole('tab',{name:'Fotbal',exact:true}).getAttribute('aria-selected'),'true','deep link otevře záložku Fotbal');
  const statsText=await statsCard.innerText();
  assert.match(statsText,/Sezóna 2026\/27/);assert.match(statsText,/1 \/ 2/);assert.match(statsText,/90 min · Ø 90 min\/zápas/);assert.match(statsText,/100 %/);
  assert.doesNotMatch(await statsCard.locator('dl').innerText(),/doporuč|zdrav|návrat/i,'statistiky bez hodnocení');
  await page.getByText('Zápas vs. Testovací FC · 90 min · Obránce',{exact:true}).waitFor();
  await page.getByText('Zápas vs. Testovací FC · neúčast',{exact:true}).waitFor();
  await page.getByRole('link',{name:'trénink #1',exact:true}).waitFor();
  await page.getByRole('button',{name:'Zapsat zápas / trénink',exact:true}).click();
  const form=page.getByTestId('football-form');
  await form.getByLabel('Odehrané minuty (volitelné)').fill('75');
  await form.getByLabel('Pozice (volitelné)').fill('Záložník');
  await form.getByLabel('Soupeř (volitelné)').fill('Syntetický SK');
  await form.getByLabel('Navázat trénink (volitelné)').selectOption('1');
  assert.equal(await page.locator('body').evaluate(e=>e.scrollWidth>window.innerWidth),false,'horizontální přetečení');
  await page.screenshot({path:new URL(`football-${width}.png`,out).pathname,fullPage:true});
  await form.getByRole('button',{name:'Uložit',exact:true}).click();
  await page.getByRole('status').filter({hasText:'Uloženo'}).waitFor();
  assert.deepEqual(calls[0].body,{kind:'match',played_on:calls[0].body.played_on,attended:true,position:'Záložník',minutes:75,opponent:'Syntetický SK',notes:null,workout_id:1,rehab_session_id:null});
  // neúčast: minuty a pozice se neposílají
  await page.getByRole('button',{name:'Zapsat zápas / trénink',exact:true}).click();
  await page.getByTestId('football-form').getByLabel('Zúčastnil jsem se').uncheck();
  assert.equal(await page.getByTestId('football-form').getByLabel('Odehrané minuty (volitelné)').count(),0);
  await page.getByTestId('football-form').getByRole('button',{name:'Uložit',exact:true}).click();
  await page.getByRole('status').filter({hasText:'Uloženo'}).waitFor();
  assert.equal(calls[1].body.attended,false);assert.equal(calls[1].body.minutes,null);
  await page.getByRole('button',{name:'Archivovat',exact:true}).first().click();
  await page.getByRole('status').filter({hasText:'Uloženo'}).waitFor();
  assert.deepEqual({method:calls[2].method,path:calls[2].path,body:calls[2].body},{method:'PATCH',path:'/fitness/football/1',body:{archived:true}});
  // review #318: odkaz z hledání na záznam minulé sezóny otevře jeho sezónu a záznam zvýrazní
  await page.goto(`${BASE}/fitness?football=9`);
  await page.getByTestId('football-stats').getByText('Sezóna 2025/26',{exact:true}).waitFor();
  const target=page.locator('#football-9');
  await target.getByText('Zápas vs. Loňský FC · 90 min · Obránce',{exact:true}).waitFor();
  assert.match(await target.getAttribute('class'),/bg-accent/,'cílový záznam je zvýrazněný');
  await page.getByRole('button',{name:'Další sezóna',exact:true}).click();
  await page.getByTestId('football-stats').getByText('Sezóna 2026/27',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Předchozí sezóna',exact:true}).click();
  await page.getByTestId('football-stats').getByText('Sezóna 2025/26',{exact:true}).waitFor();
  // neexistující cíl: stránka nespadne, ukáže aktuální sezónu
  await page.goto(`${BASE}/fitness?football=404`);
  await page.getByTestId('football-stats').getByText('Sezóna 2026/27',{exact:true}).waitFor();
  assert.equal(errors.length,0,errors.join('\n'));await ctx.close();
  console.log(`Fotbal ${width}px: deep link (i minulá sezóna), přepínání sezón, statistiky, formulář, neúčast, archivace, přetečení a screenshot PASS`);
}
await browser.close();
