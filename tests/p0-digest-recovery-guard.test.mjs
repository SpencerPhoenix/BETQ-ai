import test from 'node:test';
import assert from 'node:assert/strict';
import {preflight} from '../scripts/p0-digest-recovery-guard.mjs';
const day='2026-12-04',now=new Date(day+'T10:15:00Z'),token='fake';
const receipt={schema:1,sourceUrl:'https://github.com/nflverse/nflverse-data/releases/download/schedules/games.csv',upstreamBodySha256:'b'.repeat(64),season:2026,fixtureCount:272,sourcePublicationTimeVerified:false,independentExternalTimestamp:false,kind:'P0_LICENSED_SCHEDULE_DIGEST_V1',utcDay:day,evidenceBranch:'evidence/p0-schedule-digests',githubRunId:42,runAttempt:1,snapshotSha256:'a'.repeat(64),observedAt:day+'T10:13:00Z',paidOddsRequests:0,forecastLedgerModified:false};
const opts=fetchImpl=>({day,now,token,fetchImpl});
const response=(status,obj)=>new Response(JSON.stringify(obj),{status});
function fake(status,obj,branchStatus=200){let calls=0;return async()=>++calls===1?response(branchStatus,{}):response(status,obj);}
test('missing dated receipt allows recovery',async()=>assert.equal(await preflight(opts(fake(404,{}))),false));
test('existing valid receipt is no-op',async()=>assert.equal(await preflight(opts(fake(200,{encoding:'base64',content:Buffer.from(JSON.stringify(receipt)).toString('base64')}))),true));
test('bad receipt blocks recovery',async()=>assert.rejects(preflight(opts(fake(200,{encoding:'base64',content:Buffer.from('{}').toString('base64')}))),/P0_RECOVERY_BAD_RECEIPT/));
test('inaccessible branch is not a missing receipt',async()=>assert.rejects(preflight(opts(fake(404,{},404))),/P0_RECOVERY_BRANCH_UNVERIFIED/));
test('read denied',async()=>assert.rejects(preflight(opts(fake(403,{}))),/P0_RECOVERY_RECEIPT_READ_FAILED/));
test('stale recovery date cannot run',async()=>assert.rejects(preflight({...opts(fake(404,{})),day:'2026-12-03'}),/P0_RECOVERY_WRONG_DAY/));
test('before grace cannot run',async()=>assert.rejects(preflight({...opts(fake(404,{})),now:new Date(day+'T10:11:00Z')}),/P0_RECOVERY_OUTSIDE_WINDOW/));

// Extra tests for the new all-trigger guard and run-day validation.
import {resolveRunDay,verifyCaptureDay} from '../scripts/p0-digest-recovery-guard.mjs';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const source='https://github.com/nflverse/nflverse-data/releases/download/schedules/games.csv';
const full={...receipt,schema:1,sourceUrl:source,upstreamBodySha256:'b'.repeat(64),season:2026,fixtureCount:272,sourcePublicationTimeVerified:false,independentExternalTimestamp:false};
const encoded=r=>({encoding:'base64',content:Buffer.from(JSON.stringify(r)).toString('base64')});
const runId='42',requestId='a'.repeat(32);
const run={id:42,workflow_id:437800152,head_branch:'main',event:'schedule',created_at:day+'T10:14:00Z'};
const runOpts=(extra={})=>({runId,token,event:'schedule',now,fetchImpl:async()=>response(200,run),...extra});
test('late primary with recovery receipt is a no-op before source work',async()=>assert.equal(await preflight({...opts(fake(200,encoded(full))),event:'schedule',recovery:false}),true));
test('primary is permitted after slot and before grace',async()=>assert.equal(await preflight({...opts(fake(404,{})),now:new Date(day+'T08:15:00Z'),event:'schedule',recovery:false}),false));
test('primary before slot fails closed',async()=>assert.rejects(preflight({...opts(fake(404,{})),now:new Date(day+'T08:11:00Z'),event:'schedule',recovery:false}),/P0_RECOVERY_OFF_SLOT/));
test('invalid receipt clock time rejected',async()=>assert.rejects(preflight({...opts(fake(200,encoded({...full,observedAt:day+'T99:00:00Z'})))}),/P0_RECOVERY_BAD_RECEIPT/));
test('wrong season on published receipt rejected',async()=>assert.rejects(preflight({...opts(fake(200,encoded({...full,season:2025})))}),/P0_RECOVERY_BAD_RECEIPT/));
test('unverified source flags cannot be upgraded',async()=>assert.rejects(preflight({...opts(fake(200,encoded({...full,sourcePublicationTimeVerified:true})))}),/P0_RECOVERY_BAD_RECEIPT/));
test('invalid run ID cannot establish a date',async()=>assert.rejects(resolveRunDay(runOpts({fetchImpl:async()=>response(200,{...run,id:43})})),/P0_RECOVERY_RUN_UNVERIFIED/));
test('scheduled run resolves exact UTC date',async()=>assert.equal(await resolveRunDay(runOpts()),day));
test('prior UTC date queued run cannot capture today',async()=>assert.rejects(resolveRunDay(runOpts({fetchImpl:async()=>response(200,{...run,created_at:'2026-12-03T23:59:00Z'})})),/P0_RECOVERY_WRONG_DAY/));
test('recovery dispatch must carry unique request ID',async()=>assert.rejects(resolveRunDay(runOpts({event:'workflow_dispatch',requestedDay:day,requestId:''})),/P0_RECOVERY_REQUEST_INVALID/));
test('recovery dispatch resolves intended date',async()=>assert.equal(await resolveRunDay(runOpts({event:'workflow_dispatch',requestedDay:day,requestId,fetchImpl:async()=>response(200,{...run,event:'workflow_dispatch'})})),day));
test('malformed GitHub timestamp rejected',async()=>assert.rejects(resolveRunDay(runOpts({fetchImpl:async()=>response(200,{...run,created_at:'2026-02-30T10:14:00Z'})})),/P0_RECOVERY_RUN_UNVERIFIED/));
test('capture validation blocks cross-midnight observation',async()=>{const dir=await mkdtemp(join(tmpdir(),'betq-guard-'));try{const capturedAt='2026-12-05T00:00:01.000Z';await writeFile(join(dir,'schedule.json'),JSON.stringify({capturedAt,season:2026}));await writeFile(join(dir,'receipt.json'),JSON.stringify({utcDay:'2026-12-05',sourceObservedAt:capturedAt}));await assert.rejects(verifyCaptureDay(dir,day),/P0_RECOVERY_CAPTURE_DAY_MISMATCH/);}finally{await rm(dir,{recursive:true,force:true});}});
test('capture validation accepts same-date observation',async()=>{const dir=await mkdtemp(join(tmpdir(),'betq-guard-'));try{const capturedAt=day+'T10:15:02.000Z';await writeFile(join(dir,'schedule.json'),JSON.stringify({capturedAt,season:2026}));await writeFile(join(dir,'receipt.json'),JSON.stringify({utcDay:day,sourceObservedAt:capturedAt}));await verifyCaptureDay(dir,day);}finally{await rm(dir,{recursive:true,force:true});}});

import {resolveRunIdentity,preflightSlot,verifySlotCapture} from '../scripts/p0-digest-recovery-guard.mjs';
const lateRun={id:48690620608,run_attempt:1,workflow_id:437800152,head_branch:'main',event:'schedule',created_at:'2026-12-11T01:29:58Z',run_started_at:'2026-12-11T01:29:58Z'};
const lateOpts={runId:String(lateRun.id),attempt:'1',event:'schedule',schedule:'12 8 * * *',token:'mock',now:new Date('2026-12-11T01:30:09Z'),fetchImpl:async()=>response(200,lateRun)};
test('actual Dec 10 failure reproduced offline: authenticated late attempt maps to prior slot',async()=>{
 const m=await resolveRunIdentity(lateOpts);
 assert.equal(m.slotKey,'2026-12-10T08:12:00Z');assert.equal(m.executionStartedAt,lateRun.run_started_at);assert.equal(m.trigger,'primary');
 assert.equal(await preflightSlot({metadata:m,now:lateOpts.now,api:{receipt:async()=>null}}),false);
});
test('wrong attempt, absent schedule and cross-slot capture refuse',async()=>{
 await assert.rejects(resolveRunIdentity({...lateOpts,attempt:'2'}),/P0_RECOVERY_RUN_UNVERIFIED/);
 await assert.rejects(resolveRunIdentity({...lateOpts,schedule:''}),/SLOT_SCHEDULE_UNVERIFIED/);
 const m=await resolveRunIdentity(lateOpts);
 await assert.rejects(preflightSlot({metadata:m,now:new Date('2026-12-11T08:12:00Z'),api:{receipt:async()=>null}}),/P0_RECOVERY_OUTSIDE_WINDOW/);
});
test('late primary with verified prior receipt skips; incomplete or invalid proof does not',async()=>{
 const m=await resolveRunIdentity(lateOpts);
 assert.equal(await preflightSlot({metadata:m,now:lateOpts.now,api:{receipt:async()=>({}),verifyReceipt:async()=>({status:'VERIFIED_RECOVERY_REQUESTED'})}}),true);
 await assert.rejects(preflightSlot({metadata:m,now:lateOpts.now,api:{receipt:async()=>({}),verifyReceipt:async()=>({status:'PUBLICATION_IN_PROGRESS'})}}),/P0_RECOVERY_EXISTING_RECEIPT_UNVERIFIED/);
});
test('artifact retains actual next-day observation; slot metadata must match',async()=>{
 const m=await resolveRunIdentity(lateOpts),dir=await mkdtemp(join(tmpdir(),'betq-slot-'));
 try{
  const capturedAt='2026-12-11T01:30:10.000Z',r={...m,utcDay:'2026-12-10',observationUtcDay:'2026-12-11',sourceObservedAt:capturedAt};
  await writeFile(join(dir,'schedule.json'),JSON.stringify({capturedAt,season:2026}));
  await writeFile(join(dir,'receipt.json'),JSON.stringify(r));
  await verifySlotCapture(dir,m);
  await writeFile(join(dir,'receipt.json'),JSON.stringify({...r,observationUtcDay:'2026-12-10'}));
  await assert.rejects(verifySlotCapture(dir,m),/P0_RECOVERY_CAPTURE_DAY_MISMATCH/);
 }finally{await rm(dir,{recursive:true,force:true});}
});
