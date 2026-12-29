// P0_COLLECTOR_WINDOW_V1 — V1 ledger compatible, no network or credentials.
import {gameScope} from './on-demand-game.mjs';
const MIN=60000, SHA=/^[a-f0-9]{40}$/;
const fail=code=>{throw Error('P0_WINDOW_'+code)};
const check=(ok,code)=>{if(!ok)fail(code)};
const iso=x=>typeof x==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(x)&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString()===x.replace(/(\d\d:\d\d:\d\d)Z$/,'$1.000Z');
export function parseCollectorScope(raw='',expectedRelease='',boundRelease=''){
 if(!raw&&!expectedRelease)return null;
 check(typeof raw==='string'&&raw.length>0&&raw.length<=10000&&SHA.test(expectedRelease)&&expectedRelease===boundRelease,'RELEASE_OR_SCOPE_INVALID');
 let entries;try{entries=JSON.parse(raw)}catch{fail('INVALID_JSON')}
 check(Array.isArray(entries)&&entries.length>=1&&entries.length<=16,'FIXTURE_COUNT_INVALID');
 const seen=new Set(),windows=[];
 for(const e of entries){
  check(e&&Object.keys(e).sort().join(',')==='gameId,kickoff,providerGameId'&&typeof e.gameId==='string'&&!seen.has(e.gameId)&&typeof e.providerGameId==='string'&&/^[A-Za-z0-9_.:-]{1,99}$/.test(e.providerGameId)&&iso(e.kickoff),'FIXTURE_INVALID');
  gameScope(e.gameId);seen.add(e.gameId);const k=Date.parse(e.kickoff);
  windows.push(Object.freeze({gameId:e.gameId,providerGameId:e.providerGameId,kickoff:new Date(k).toISOString(),open:k-90*MIN,close:k-45*MIN,deadline:k-10*MIN}));
 }
 const open=Math.max(...windows.map(x=>x.open)),close=Math.min(...windows.map(x=>x.close));
 check(open<close,'NO_WINDOW_OVERLAP');
 return Object.freeze({windows:Object.freeze(windows),open,close,expectedRelease});
}
export function assertWindowOpen(scope,now=Date.now()){
 if(!scope)return;
 check(Number.isSafeInteger(now),'CLOCK_INVALID');
 check(now>=scope.open,'NOT_OPEN');
 check(now<scope.close,'CLOSED');
}
export async function waitForWindow(scope,{clock=Date.now,sleep=ms=>new Promise(r=>setTimeout(r,ms)),maxWaitMs=15*MIN}={}){
 if(!scope)return;
 let now=clock();
 check(Number.isSafeInteger(now)&&Number.isSafeInteger(maxWaitMs)&&maxWaitMs>=0&&maxWaitMs<=15*MIN,'CLOCK_INVALID');
 check(scope.open-now<=maxWaitMs,'TOO_EARLY');
 const initial=now;
 while(now<scope.open){
  await sleep(Math.min(scope.open-now,1000));
  const next=clock();check(Number.isSafeInteger(next)&&next>now&&next-initial<=maxWaitMs+MIN,'CLOCK_STALLED_OR_DELAYED');now=next;
 }
 assertWindowOpen(scope,now);
}
export function assertScopeGame(scope,g){
 if(!scope)return;
 const w=scope.windows.find(x=>x.gameId===g.gameId);
 check(w&&w.providerGameId===g.providerGameId&&iso(g.kickoff)&&Date.parse(g.kickoff)===Date.parse(w.kickoff),'FIXTURE_CHANGED_OR_UNSCOPED');
}
// Filter exact fresh official receipts; existing V1 reservations and misses
// are immutable and never claimed again (including a flexed kickoff).
export function selectScopedReceipts(scope,receipts,ledger,now=Date.now()){
 if(!scope)return {receipts,outcomes:[]};
 assertWindowOpen(scope,now);
 const selected=[],outcomes=[];
 for(const w of scope.windows){
  const matches=receipts.flatMap(r=>r.games.filter(g=>g.gameId===w.gameId).map(g=>({r,g})));
  check(matches.length===1,'OFFICIAL_FIXTURE_UNVERIFIED');
  const {r,g}=matches[0];assertScopeGame(scope,g);
  check(iso(r.observedAt)&&Date.parse(r.observedAt)<=now&&now-Date.parse(r.observedAt)<5*MIN&&g.scheduleStatus==='SCHEDULED'&&g.summaryPhase==='PREGAME'&&g.final===false,'OFFICIAL_FIXTURE_UNVERIFIED');
  const old=ledger.events.filter(e=>e.gameId===w.gameId);
  if(old.some(e=>e.type==='CUSTODY')){outcomes.push({gameId:w.gameId,status:'SKIPPED_ALREADY_CAPTURED'});continue;}
  if(old.some(e=>e.type==='MISSED'||e.type==='CAPTURE_FAILED')){outcomes.push({gameId:w.gameId,status:'SKIPPED_EXISTING_TERMINAL'});continue;}
  if(old.some(e=>e.type==='RESERVED'||e.type==='CAPTURED')){outcomes.push({gameId:w.gameId,status:'BLOCKED_UNRESOLVED_RESERVATION'});continue;}
  const existing=selected.find(x=>x.sourceUrl===r.sourceUrl&&x.observedAt===r.observedAt&&x.sourceBodySha256===r.sourceBodySha256);
  if(existing)existing.games.push(g);else selected.push({...r,games:[g]});
  outcomes.push({gameId:w.gameId,status:'ELIGIBLE'});
 }
 return {receipts:selected,outcomes};
}
export function scopeFromEnv(env=process.env){
 return parseCollectorScope(env.P0_FIXTURE_WINDOWS??'',env.P0_EXPECTED_RELEASE_SHA??'',env.BETQ_MODEL_ONLY_RELEASE_SHA??'');
}
// Enforce K−10 on NEW custody records only, not the historical V1 validator.
export function newPublicationDeadlines(previous,next){
 const added=next.events.slice(previous?.events.length??0);
 const captures=new Map(next.events.filter(e=>e.type==='CAPTURED').map(e=>[e.id,e]));
 return added.filter(e=>e.type==='CAPTURED'||e.type==='CUSTODY').map(e=>{
  const c=e.type==='CAPTURED'?e:captures.get(e.payload.captureId);
  check(c&&iso(c.payload.record.kickoff)&&iso(e.at),'CUSTODY_IDENTITY_INVALID');
  const deadline=Date.parse(c.payload.record.kickoff)-10*MIN;
  check(Date.parse(e.at)<deadline,'CUSTODY_DEADLINE_ELAPSED');
  return deadline;
 });
}
export function assertPublicationRunway(deadlines,now=Date.now()){
 check(Number.isSafeInteger(now)&&deadlines.every(Number.isSafeInteger),'CLOCK_INVALID');
 check(deadlines.every(d=>now<d),'CUSTODY_DEADLINE_ELAPSED');
}
