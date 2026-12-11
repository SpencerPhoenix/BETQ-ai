import test from 'node:test';
import assert from 'node:assert/strict';
import {parseCollectorScope,waitForWindow,assertWindowOpen,assertScopeGame,selectScopedReceipts,newPublicationDeadlines,assertPublicationRunway} from '../src/model-collector-window.mjs';
const MIN=60000,sha='a'.repeat(40),k='2026-12-15T01:15:00.000Z',K=Date.parse(k),O=K-90*MIN,C=K-45*MIN;
const first={gameId:'2026_14_PIT_JAX',providerGameId:'official-1',kickoff:k};
const iso=t=>new Date(t).toISOString(),scope=(entries=[first])=>parseCollectorScope(JSON.stringify(entries),sha,sha);
const g={...first,scheduleStatus:'SCHEDULED',summaryPhase:'PREGAME',final:false};
const receipt={observedAt:iso(O),sourceUrl:'https://www.nfl.com/scores/2026/week-14',sourceBodySha256:'b'.repeat(64),games:[g,{...g,gameId:'2026_14_BUF_GB'}]};
test('scoped early start waits precisely to O and does not read/capture early',async()=>{
 let now=O-10001,waited=0;
 await waitForWindow(scope(),{clock:()=>now,sleep:async ms=>{now+=ms;waited+=ms;}});
 assert.equal(waited,10001);assert.equal(now,O);
 assert.doesNotThrow(()=>assertWindowOpen(scope(),O));
 assert.throws(()=>assertWindowOpen(scope(),O-1),/NOT_OPEN/);
});
test('late start and wake-up crossing C are refused; bounded early wait',async()=>{
 await assert.rejects(waitForWindow(scope(),{clock:()=>C}),/CLOSED/);
 await assert.rejects(waitForWindow(scope(),{clock:()=>O-16*MIN}),/TOO_EARLY/);
 let now=O-1;await assert.rejects(waitForWindow(scope(),{clock:()=>now,sleep:async()=>{now=C;}}),/CLOCK_STALLED_OR_DELAYED|CLOSED/);
 assert.throws(()=>assertWindowOpen(scope(),C),/CLOSED/);
});
test('exact bound release, valid scope, unique fixture IDs and true shared window required',()=>{
 assert.equal(parseCollectorScope(),null);
 assert.throws(()=>parseCollectorScope(JSON.stringify([first]),sha,'b'.repeat(40)),/RELEASE_OR_SCOPE_INVALID/);
 assert.throws(()=>scope([first,first]),/FIXTURE_INVALID/);
 const second={gameId:'2026_14_BUF_GB',providerGameId:'official-2',kickoff:iso(K+45*MIN)};
 assert.throws(()=>scope([first,second]),/NO_WINDOW_OVERLAP/);
 assert.equal(scope([first,{...second,kickoff:iso(K+20*MIN)}]).open,O+20*MIN);
 assert.throws(()=>scope([{...first,kickoff:'2026-02-30T01:15:00Z'}]),/FIXTURE_INVALID/);
});
test('scoped source admits exact current identity and excludes unrelated fixtures',()=>{
 const selected=selectScopedReceipts(scope(),[receipt],{events:[]},O);
 assert.deepEqual(selected.receipts[0].games,[g]);
 assert.equal(selected.outcomes[0].status,'ELIGIBLE');
 assert.throws(()=>assertScopeGame(scope(),{...g,providerGameId:'other'}),/FIXTURE_CHANGED_OR_UNSCOPED/);
 assert.throws(()=>selectScopedReceipts(scope(),[{...receipt,games:[{...g,kickoff:iso(K+MIN)}]}],{events:[]},O),/FIXTURE_CHANGED_OR_UNSCOPED/);
 assert.throws(()=>selectScopedReceipts(scope(),[receipt,receipt],{events:[]},O),/OFFICIAL_FIXTURE_UNVERIFIED/);
 assert.throws(()=>selectScopedReceipts(scope(),[{...receipt,observedAt:iso(O-5*MIN)}],{events:[]},O),/OFFICIAL_FIXTURE_UNVERIFIED/);
});
test('V1 duplicate, miss and unresolved reservation do not reopen or create replacement',()=>{
 for(const [type,status] of [['CUSTODY','SKIPPED_ALREADY_CAPTURED'],['MISSED','SKIPPED_EXISTING_TERMINAL'],['CAPTURE_FAILED','SKIPPED_EXISTING_TERMINAL'],['RESERVED','BLOCKED_UNRESOLVED_RESERVATION'],['CAPTURED','BLOCKED_UNRESOLVED_RESERVATION']]){
  const l={events:[{type,gameId:first.gameId}]},copy=structuredClone(l);
  const result=selectScopedReceipts(scope(),[receipt],l,O);
  assert.deepEqual(result.receipts,[]);assert.equal(result.outcomes[0].status,status);assert.deepEqual(l,copy);
 }
});
test('new publication guard enforces K-10 on exact suffix, old events untouched',()=>{
 const cap={id:'cap',type:'CAPTURED',at:iso(O+1000),payload:{record:{kickoff:k}}};
 const old={id:'old',type:'CUSTODY',at:iso(K-5*MIN),payload:{captureId:'cap'}};
 const previous={events:[cap,old]};
 assert.deepEqual(newPublicationDeadlines(previous,structuredClone(previous)),[]);
 const newCustody={id:'new',type:'CUSTODY',at:iso(K-10*MIN-1),payload:{captureId:'cap'}};
 const ds=newPublicationDeadlines({events:[cap]},{events:[cap,newCustody]});
 assert.deepEqual(ds,[K-10*MIN]);
 assert.doesNotThrow(()=>assertPublicationRunway(ds,K-10*MIN-1));
 assert.throws(()=>assertPublicationRunway(ds,K-10*MIN),/CUSTODY_DEADLINE_ELAPSED/);
 assert.throws(()=>newPublicationDeadlines({events:[cap]},{events:[cap,{...newCustody,at:iso(K-10*MIN)}]}),/CUSTODY_DEADLINE_ELAPSED/);
});

test('exact 15-minute early admission waits 900 seconds in a fake clock; no callback until open',async()=>{
 let now=O-15*MIN,elapsed=0,calls=0;
 const released=[];
 await waitForWindow(scope(),{clock:()=>now,sleep:async ms=>{
  assert.ok(now<O);assert.ok(ms>0&&ms<=1000&&now+ms<=O);
  calls++;elapsed+=ms;now+=ms;
 }});
 released.push(now);
 assert.equal(elapsed,900000);assert.equal(calls,900);
 assert.deepEqual(released,[O]);assert.doesNotThrow(()=>assertWindowOpen(scope(),now));
});
test('at exact open performs zero sleep; after exact close and 15m+1ms early both fail',async()=>{
 const never=async()=>assert.fail('must not wait');
 await waitForWindow(scope(),{clock:()=>O,sleep:never});
 await assert.rejects(waitForWindow(scope(),{clock:()=>C+1,sleep:never}),/P0_WINDOW_CLOSED/);
 await assert.rejects(waitForWindow(scope(),{clock:()=>O-15*MIN-1,sleep:never}),/P0_WINDOW_TOO_EARLY/);
});
test('forward wake at close or backward clock never releases the scoped runner',async()=>{
 let now=O-1000;
 await assert.rejects(waitForWindow(scope(),{clock:()=>now,sleep:async()=>{now=C;}}),/P0_WINDOW_CLOCK_STALLED_OR_DELAYED|P0_WINDOW_CLOSED/);
 now=O-1000;
 await assert.rejects(waitForWindow(scope(),{clock:()=>now,sleep:async()=>{now-=1;}}),/P0_WINDOW_CLOCK_STALLED_OR_DELAYED/);
});
test('duplicate dispatch after early wait uses fresh ledger, blocks duplicate capture and preserves historical miss',async()=>{
 let now=O-15*MIN;
 const prior={events:[{type:'MISSED',gameId:first.gameId,at:iso(O-1)}]};
 await waitForWindow(scope(),{clock:()=>now,sleep:async ms=>{now+=ms;}});
 const actual={events:[...prior.events,{type:'CUSTODY',gameId:'2026_14_BUF_GB'}]};
 const copy=structuredClone(actual);
 const result=selectScopedReceipts(scope(),[receipt],actual,now);
 assert.deepEqual(result.receipts,[]);
 assert.equal(result.outcomes[0].status,'SKIPPED_EXISTING_TERMINAL');
 assert.deepEqual(actual,copy);
 const completed={events:[{type:'RESERVED',gameId:first.gameId},{type:'CAPTURED',gameId:first.gameId},{type:'CUSTODY',gameId:first.gameId}]};
 for(let i=0;i<2;i++){
  const repeated=selectScopedReceipts(scope(),[receipt],completed,now);
  assert.deepEqual(repeated.receipts,[]);
  assert.equal(repeated.outcomes[0].status,'SKIPPED_ALREADY_CAPTURED');
 }
 assert.equal(completed.events.length,3);
});


// Exercise the real CLI and default clock/sleep on the PR's GitHub-hosted
// integrity runner. Only synthetic scope data; no GitHub token, fetch,
// reservation, publication, official feed, or model evaluation.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
const exec=promisify(execFile);
const cli=fileURLToPath(new URL('../scripts/model-collector-window-preflight.mjs',import.meta.url));
test('real wall-clock runner invokes preflight and cannot release before synthetic O',{timeout:25000},async()=>{
 const launched=Date.now(),open=launched+6000;
 const target={...first,kickoff:iso(open+90*MIN)};
 const env={PATH:process.env.PATH??'',P0_FIXTURE_WINDOWS:JSON.stringify([target]),P0_EXPECTED_RELEASE_SHA:sha,BETQ_MODEL_ONLY_RELEASE_SHA:sha};
 const {stdout,stderr}=await exec(process.execPath,[cli],{env,timeout:20000,maxBuffer:16384});
 const finished=Date.now(),proof=JSON.parse(stdout.trim());
 const observed=Date.parse(proof.observedAt);
 assert.equal(stderr,'');
 assert.equal(proof.status,'SCOPED_WINDOW_OPEN');
 assert.deepEqual(proof.fixtureIds,[first.gameId]);
 assert.ok(observed>=open&&observed<open+45*MIN,'real preflight must return inside the synthetic window');
 assert.ok(finished>=observed&&finished-launched>=6000,'real wall clock must actually have waited');
 const latenessMs=observed-open;
 console.log(JSON.stringify({kind:'P0_REAL_RUNNER_WAIT_V1',launchedAt:iso(launched),syntheticWindowOpen:iso(open),preflightReleasedAt:proof.observedAt,processFinishedAt:iso(finished),elapsedMs:finished-launched,latenessMs,syntheticOnly:true,paidRequests:0}));
});
