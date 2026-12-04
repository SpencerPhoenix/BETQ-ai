import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyModelLedger,ledgerEvent} from '../src/scheduled-model-ledger.mjs';
import {reconcileFixtureCoverage} from '../src/p0-fixture-coverage.mjs';
const day='2026-12-06T18:00:00.000Z',asOf='2026-12-06T18:01:00.000Z';
const game=(id='2026_13_KC_BUF',kickoff=day,providerGameId='nfl-provider-1')=>({gameId:id,providerGameId,home:'BUF',away:'KC',kickoff,scheduleStatus:'SCHEDULED'});
const receipt=(g=game())=>({season:2026,week:13,observedAt:'2026-12-06T17:55:00.000Z',sourceBodySha256:'a'.repeat(64),games:[g]});
const ledger=()=>emptyModelLedger('2026-12-01T00:00:00.000Z');
const run=(args={})=>reconcileFixtureCoverage({receipts:[receipt()],ledger:ledger(),season:2026,weeks:[13],asOf,...args});
test('fixture missing from all runs remains in inventory after deadline',()=>{const r=run();assert.equal(r.inventoryComplete,true);assert.equal(r.rows[0].captureState,'NO_ARCHIVE');assert.equal(r.deadlinePassedEligible,1);assert.equal(r.captureCoverage,0);assert.equal(r.rows[0].reason,'NO_LEDGER_EVENT')});
test('pre-deadline fixture is not a missed forecast',()=>{const r=run({asOf:'2026-12-06T16:00:00.000Z',receipts:[{...receipt(),observedAt:'2026-12-06T15:59:00.000Z'}]});assert.equal(r.rows[0].captureState,'NOT_DUE');assert.equal(r.captureCoverage,null);assert.equal(r.deadlinePassedEligible,0)});
test('missing official week withholds complete inventory and coverage',()=>{const r=run({receipts:[],sourceFailures:[{week:13,reason:'OFFICIAL_SOURCE_UNAVAILABLE'}]});assert.equal(r.inventoryComplete,false);assert.deepEqual(r.missingWeeks,[13]);assert.equal(r.captureCoverage,null)});
test('collision between two official game identities fails closed',()=>{assert.throws(()=>run({receipts:[{...receipt(),games:[game(),game()]}]}),/P0_COVERAGE_IDENTITY_COLLISION/)});
test('a mismatched official identity fails closed',()=>{assert.throws(()=>run({receipts:[receipt({...game(),away:'NYJ'})]}),/P0_COVERAGE_FIXTURE_ID_INVALID/)});
test('unknown provider identity sharing one ID fails closed',()=>{assert.throws(()=>run({receipts:[{...receipt(),games:[game(),{...game('2026_13_NO_CHI',day),home:'CHI',away:'NO'}]}]}),/P0_COVERAGE_IDENTITY_COLLISION/)});
test('a recorded missed window retains reason without claiming custody',()=>{const l=ledger();ledgerEvent(l,'MISSED','2026_13_KC_BUF',{kickoff:day,reason:'WINDOW_ELAPSED'},Date.parse('2026-12-06T17:35:00.000Z'));const r=run({ledger:l});assert.equal(r.rows[0].captureState,'MISSED');assert.equal(r.rows[0].reason,'WINDOW_ELAPSED')});
test('flexed kickoff moves into review, not automatically valid',()=>{const l=ledger();ledgerEvent(l,'MISSED','2026_13_KC_BUF',{kickoff:'2026-12-06T21:00:00.000Z',reason:'WINDOW_ELAPSED'},Date.parse('2026-12-06T17:35:00.000Z'));const r=run({ledger:l});assert.equal(r.rows[0].scheduleState,'WINDOW_REVISED');assert.equal(r.rows[0].captureState,'FAILED_VERIFICATION');assert.equal(r.rows[0].reason,'KICKOFF_REVISED_REQUIRES_REVIEW')});
test('UTC midnight kickoff is evaluated with absolute time',()=>{const r=run({receipts:[receipt(game('2026_13_KC_BUF','2026-12-07T00:15:00.000Z'))],asOf:'2026-12-06T23:30:00.000Z'});assert.equal(r.deadlinePassedEligible,1);assert.equal(r.rows[0].captureState,'NO_ARCHIVE')});
test('duplicate weekly receipts fail closed',()=>{assert.throws(()=>run({receipts:[receipt(),receipt()]}),/P0_COVERAGE_DUPLICATE_WEEK/)});
test('unobserved ledger game ID is flagged as orphan',()=>{const l=ledger();ledgerEvent(l,'MISSED','2026_13_NO_CHI',{kickoff:day,reason:'WINDOW_ELAPSED'},Date.parse('2026-12-06T17:35:00.000Z'));const r=run({ledger:l});assert.equal(r.inventoryComplete,false);assert.deepEqual(r.orphanLedger,['2026_13_NO_CHI']);assert.equal(r.captureCoverage,null)});

test('pre-policy windows are inventoried but excluded from operational denominator',()=>{
 const l=emptyModelLedger('2026-12-07T00:00:00.000Z');
 const r=run({ledger:l});
 assert.equal(r.deadlinePassedEligible,1);
 assert.equal(r.prePolicyEligible,1);
 assert.equal(r.postPolicyEligible,0);
 assert.equal(r.captureCoverage,null);
 assert.equal(r.rows[0].captureState,'NO_ARCHIVE');
});
test('post-policy missing capture counts against coverage but not inventory completeness',()=>{
 const r=run();assert.equal(r.inventoryComplete,true);assert.equal(r.postPolicyEligible,1);
 assert.equal(r.custodyConfirmed,0);assert.equal(r.captureCoverage,0);
});

test('a later miss and later orphan do not leak into an earlier coverage observation',()=>{
 const l=ledger(),later=Date.parse('2026-12-06T19:00:00.000Z');
 for(const id of ['2026_13_KC_BUF','2026_13_NO_CHI'])
   ledgerEvent(l,'MISSED',id,{kickoff:day,reason:'WINDOW_ELAPSED'},later);
 const before=run({ledger:l});
 assert.equal(before.inventoryComplete,true);
 assert.equal(before.rows[0].captureState,'NO_ARCHIVE');
 assert.equal(before.rows[0].ledgerGameId,null);
 assert.deepEqual(before.orphanLedger,[]);
 const after=run({ledger:l,asOf:'2026-12-06T19:00:00.000Z'});
 assert.equal(after.rows[0].captureState,'MISSED');
 assert.equal(after.captureCoverage,null);
});
