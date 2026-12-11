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
