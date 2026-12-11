import test from 'node:test';import assert from 'node:assert/strict';
import {matchCaptureReceipt,dispatchLog} from '../ops/p0-cloud-recovery/capture-receipt-metadata.mjs';
const sha='a'.repeat(40),hash='b'.repeat(64),id='c'.repeat(32),t='2026-12-14T23:45:00.000Z';
const ts=m=>new Date(Date.parse(t)+m*60000).toISOString();
const w={key:'2026_14_PIT_JAX|v1',open:Date.parse(t),close:Date.parse(ts(45)),custodyDeadline:Date.parse(ts(80))};
const expected={groupId:'test-window',requestId:id,releaseSha:sha,manifestSha:hash,priorLedgerHead:sha,workflowId:100,workflowHeadSha:sha,runId:200,windows:[w]};
const run={id:200,run_attempt:1,workflow_id:100,head_branch:'main',head_sha:sha,event:'workflow_dispatch',status:'completed',conclusion:'success',run_started_at:ts(-2),display_title:'BETQ window #'+id};
const job=(name,start,end)=>({name,started_at:ts(start),completed_at:ts(end),conclusion:'success'});
const jobs=[job('prepare',-2,0),job('capture',0,2),job('publish',2,5)];
const receipt={schema:1,kind:'BETQ_MODEL_WINDOW_RECEIPT_V1',groupId:expected.groupId,requestId:id,releaseSha:sha,manifestSha:hash,priorLedgerHead:sha,ledgerCommit:sha,ledgerSha256:hash,artifactSha256:hash,artifactId:300,runId:200,attempt:1,paidRequests:0,bytesVerifiedInJob:true,publishedAt:ts(4),results:[{windowKey:w.key,status:'CUSTODY_CONFIRMED',captureId:hash,capturedAt:ts(1),readbackAt:ts(3)}]};
const check=extra=>matchCaptureReceipt({receipt,run,jobs,expected,authenticated:true,now:Date.parse(ts(6)),...extra});
test('metadata match suppresses dispatch without independent acceptance',()=>{
 const r=check({});assert.equal(r.status,'MATCHED_PENDING_INDEPENDENT_AUDIT');assert.equal(r.independentBytesVerified,false);assert.equal(r.blockDispatch,true);
});
test('unauthenticated 404 is not verified absence',()=>{
 assert.equal(check({receipt:null,authenticated:false}).blockDispatch,true);
 assert.equal(check({receipt:null}).status,'ABSENT');
});
test('run identity, attempt, release and required job checks fail closed',()=>{
 for(const extra of [{run:{...run,run_attempt:2}},{run:{...run,head_sha:'d'.repeat(40)}},{jobs:jobs.slice(1)},{receipt:{...receipt,releaseSha:'d'.repeat(40)}},{receipt:{...receipt,requestId:'d'.repeat(32)}}])assert.equal(check(extra).status,'ALERT');
 assert.equal(check({run:{...run,status:'in_progress'}}).status,'WAIT');
});
test('fallback binds request ID exactly; late custody or missing result fails',()=>{
 assert.equal(check({expected:{...expected,runId:null}}).status,'MATCHED_PENDING_INDEPENDENT_AUDIT');
 assert.equal(check({expected:{...expected,runId:null},run:{...run,display_title:'unmatched'}}).reason,'RECEIPT_RUN_MISMATCH');
 for(const results of [[],[{...receipt.results[0],readbackAt:ts(80)}],[{...receipt.results[0],capturedAt:ts(46)}]])assert.equal(check({receipt:{...receipt,results}}).status,'ALERT');
});
test('named failed outcome is not a custody success and must alert',()=>{
 const r=check({receipt:{...receipt,results:[{windowKey:w.key,status:'MISSED',reason:'NO_RUNWAY'}]}});
 assert.equal(r.needsAttention,true);assert.equal(r.independentBytesVerified,false);
});
test('dispatch log uses allowlisted fields only',()=>{
 const base={target:'model-window',requestId:id,groupId:'window-test',at:t,state:'ACCEPTED',runId:200,token:'never log',heartbeatUrl:'never log'};
 const out=dispatchLog(base);assert.deepEqual(Object.keys(out),['target','requestId','groupId','at','state','runId']);
 assert.throws(()=>dispatchLog({...base,target:'unreviewed'}),/DISPATCH_LOG_INVALID/);
});
