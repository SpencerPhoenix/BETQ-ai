// Offline, deterministic forecast-window policy. No network, token, dispatch or writes.
const MIN=60000, SHA=/^[a-f0-9]{40}$/, HASH=/^[a-f0-9]{64}$/, ID=/^[A-Za-z0-9_.:-]{1,100}$/;
const check=(ok,code)=>{if(!ok)throw Error(code)};
const stamp=t=>{check(Number.isSafeInteger(t),'INVALID_CLOCK');return new Date(t).toISOString()};
export function utc(value){
 check(typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value),'INVALID_UTC');
 const t=Date.parse(value);check(Number.isSafeInteger(t)&&stamp(t)===value.replace(/(\d\d:\d\d:\d\d)Z$/,'$1.000Z'),'INVALID_UTC');return t;
}
export function timing({leadMinutes=10,runwayMinutes=10,backupMinutes=5,measured=false,clockToleranceMs=5000}={}){
 check([leadMinutes,runwayMinutes,backupMinutes,clockToleranceMs].every(Number.isSafeInteger)&&leadMinutes>0&&leadMinutes<=60&&runwayMinutes>0&&runwayMinutes<45&&backupMinutes>=5&&backupMinutes<45-runwayMinutes&&clockToleranceMs>0&&clockToleranceMs<=30000,'INVALID_TIMING');
 return Object.freeze({lead:leadMinutes*MIN,runway:runwayMinutes*MIN,backup:backupMinutes*MIN,measured:measured===true,clockToleranceMs});
}
export function windowFor(f){
 check(f&&/^\d{4}_\d{2}_[A-Z]{2,3}_[A-Z]{2,3}$/.test(f.gameId)&&ID.test(f.providerGameId)&&f.officialIdentityVerified===true&&f.sourceAuthorized===true&&HASH.test(f.sourceDigest),'OFFICIAL_FIXTURE_UNVERIFIED');
 const k=utc(f.kickoff),version=f.providerGameId+'@'+stamp(k);
 return Object.freeze({key:f.gameId+'|'+version,gameId:f.gameId,providerGameId:f.providerGameId,version,kickoff:k,open:k-90*MIN,close:k-45*MIN,custodyDeadline:k-10*MIN});
}
// Greedy groups use an intersection, not a transitive union of overlapping windows.
// Never group fixtures if common capture runway cannot be guaranteed.
export function groupsFor(fixtures,p){
 check(Array.isArray(fixtures)&&fixtures.length<=32,'FIXTURE_BATCH_INVALID');
 const windows=fixtures.map(windowFor).sort((a,b)=>a.open-b.open||a.key.localeCompare(b.key));
 check(new Set(windows.map(w=>w.gameId)).size===windows.length,'DUPLICATE_FIXTURE');
 const groups=[];
 for(const w of windows){
  const g=groups.at(-1);
  if(g&&Math.min(g.close,w.close)-Math.max(g.open,w.open)>p.runway){
   g.members.push(w);g.open=Math.max(g.open,w.open);g.close=Math.min(g.close,w.close);g.custodyDeadline=Math.min(g.custodyDeadline,w.custodyDeadline);
  }else groups.push({members:[w],open:w.open,close:w.close,custodyDeadline:w.custodyDeadline});
 }
 return groups.map(g=>Object.freeze({...g,id:g.members.map(w=>w.key).sort().join('~'),members:Object.freeze(g.members),readinessAt:g.open-60*MIN,warmupAt:g.open-45*MIN,revalidateAt:g.open-15*MIN,dispatchAt:g.open-p.lead,backupAt:g.open+p.backup,lastClaimAt:g.close-p.runway}));
}
export function readinessReason({ready,group,now,p}){
 if(!ready||ready.platformAvailable!==true)return 'PLATFORM_UNAVAILABLE_OR_UNVERIFIED';
 if(ready.officialSourceAuthorized!==true||ready.inventoryComplete!==true)return 'OFFICIAL_INVENTORY_UNVERIFIED';
 if(!SHA.test(ready.releaseSha)||!HASH.test(ready.manifestSha)||ready.appReleaseSha!==ready.releaseSha||ready.collectorReleaseSha!==ready.releaseSha||ready.appManifestSha!==ready.manifestSha||ready.collectorManifestSha!==ready.manifestSha)return 'RELEASE_BINDING_MISMATCH';
 if(!SHA.test(ready.ledgerHead)||!HASH.test(ready.ledgerDigest)||ready.ledgerValidated!==true)return 'LEDGER_INTEGRITY_UNVERIFIED';
 if(ready.smokePassed!==true)return 'SMOKE_VECTOR_UNVERIFIED';
 if(!Number.isFinite(ready.githubClockOffsetMs)||Math.abs(ready.githubClockOffsetMs)>p.clockToleranceMs)return 'CLOCK_SKEW';
 if(ready.health!=='HEALTHY')return ready.health==='TIMEOUT'?'HEALTH_TIMEOUT':'PRODUCTION_HEALTH_UNVERIFIED';
 if(!Array.isArray(ready.currentKeys)||group.members.some(w=>!ready.currentKeys.includes(w.key)))return 'WINDOW_REVISED_OR_VOID';
 if(!Number.isSafeInteger(ready.checkedAt)||ready.checkedAt>now||now-ready.checkedAt>=5*MIN)return 'READINESS_STALE';
 return null;
}
const outcome=(action,reason,extra={})=>({action,reason,...extra});
const active=r=>r.status!=='completed';
const unresolved=i=>!['rejected','proven_not_sent','reconciled'].includes(i.state);
// Verified history, per-fixture outcomes and immutable binding are mandatory inputs.
// Ambiguous dispatch is not automatically cleared by wall-clock expiry.
export function decideWindow({now,group,p,ready,historyComplete=false,runs=[],intents=[],fixtureState={},mode='shadow',authority='none',approval=false,writerBusy=false}){
 stamp(now);check(['shadow','apply'].includes(mode),'MODE_INVALID');
 const due=group.members.filter(w=>fixtureState[w.key]!=='CUSTODY_CONFIRMED');
 if(!due.length)return outcome('NONE','SKIPPED_ALREADY_CAPTURED');
 if(due.some(w=>['WINDOW_REVISED','POSTPONED','VOID','MISSED','NO_ARCHIVE','FAILED_VERIFICATION'].includes(fixtureState[w.key])))return outcome('ALERT','TERMINAL_OR_REVISED_FIXTURE_REPLAN_REQUIRED');
 if(now>=group.custodyDeadline)return outcome('ALERT','CUSTODY_DEADLINE_ELAPSED');
 if(now>=group.lastClaimAt)return outcome('ALERT','NO_RUNWAY');
 if(now<group.readinessAt)return outcome('WAIT','NOT_DUE');
 if(now<group.dispatchAt)return outcome('CHECK',now>=group.revalidateAt?'REVALIDATE':now>=group.warmupAt?'WARMUP':'READINESS');
 if(!historyComplete)return outcome('ALERT','INCOMPLETE_HISTORY');
 const reason=readinessReason({ready,group,now,p});if(reason)return outcome('ALERT',reason);
 if(runs.some(r=>active(r)))return outcome('WAIT','RUN_IN_FLIGHT');
 if(runs.some(r=>r.integrityFailure===true||r.failureClass==='INTEGRITY'))return outcome('ALERT','INTEGRITY_FAILURE');
 if(runs.some(r=>r.conclusion==='success'&&r.custodyVerified!==true))return outcome('ALERT','SUCCESS_WITHOUT_VERIFIED_CUSTODY');
 if(intents.some(unresolved))return outcome('WAIT','UNRECONCILED_DISPATCH_INTENT');
 if(writerBusy)return outcome('WAIT','GLOBAL_LEDGER_WRITER_BUSY');
 if(intents.length>=2)return outcome('ALERT','ATTEMPT_CAP');
 if(runs.some(r=>r.conclusion!=='success'&&r.failureClass!=='TRANSIENT'))return outcome('ALERT','FAILURE_CLASS_UNVERIFIED');
 if(intents.length&&(now<group.backupAt||now-Math.max(...intents.map(i=>i.at))<p.backup))return outcome('WAIT','BACKUP_COOLDOWN');
 if(mode==='shadow')return outcome('SHADOW','WOULD_DISPATCH',{members:due.map(w=>w.key)});
 if(authority!=='cloudflare'||approval!==true||p.measured!==true)return outcome('ALERT','ACTIVATION_OR_MEASUREMENT_REQUIRED');
 return outcome('RESERVE','READY',{members:due.map(w=>w.key)});
}
// Use the same strongly consistent Durable Object for all groups and the global
// one-file ledger writer. This adapter only reserves; it has no transport.
export async function reserveWindow(storage,input,requestId){
 check(/^[a-f0-9]{32}$/.test(requestId),'REQUEST_ID_INVALID');
 return storage.transaction(async tx=>{
  const state=await tx.get('model-window-reservations-v1')??{intents:[],writer:null};
  check(Array.isArray(state.intents)&&state.intents.every(i=>typeof i.id==='string'&&Array.isArray(i.members)&&Number.isSafeInteger(i.at)),'JOURNAL_INVALID');
  const relevant=state.intents.filter(i=>i.groupId===input.group.id||i.members.some(k=>input.group.members.some(w=>w.key===k)));
  const busy=state.writer!==null||state.intents.some(i=>unresolved(i)&&!relevant.includes(i));
  const d=decideWindow({...input,intents:relevant,writerBusy:busy});
  if(d.action!=='RESERVE')return d;
  check(!state.intents.some(i=>i.id===requestId),'DUPLICATE_REQUEST_ID');
  const intent={id:requestId,groupId:input.group.id,members:d.members,at:input.now,state:'reserved'};
  await tx.put('model-window-reservations-v1',{intents:[...state.intents,intent],writer:requestId});
  return outcome('RESERVED','DURABLE_INTENT',{intent});
 });
}
export function claimGate({window,now,p,currentKey,custodyConfirmed=false,releaseMatched=false}){
 stamp(now);
 if(currentKey!==window.key)return 'WINDOW_REVISED';
 if(custodyConfirmed)return 'SKIPPED_ALREADY_CAPTURED';
 if(!releaseMatched)return 'RELEASE_BINDING_MISMATCH';
 if(now<window.open)return 'WAIT_UNTIL_OPEN';
 if(now>=window.close-p.runway)return 'NO_RUNWAY';
 return 'CLAIM_ALLOWED';
}
export function custodyGate({window,readbackAt,verified,expectedHead,actualHead}){
 if(!SHA.test(expectedHead)||actualHead!==expectedHead)return 'LEDGER_HEAD_DIVERGED';
 if(verified!==true)return 'FAILED_VERIFICATION';
 const at=utc(readbackAt);
 if(at<window.open||at>=window.custodyDeadline)return 'FAILED_VERIFICATION';
 return 'CUSTODY_CONFIRMED';
}
