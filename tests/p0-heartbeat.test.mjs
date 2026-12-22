import test from 'node:test';import assert from 'node:assert/strict';
import {sendHeartbeat} from '../ops/p0-cloud-recovery/heartbeat.mjs';
const fakeUrl='https://hc-ping.com/00000000-0000-0000-0000-000000000001';
test('only completed ticks ping the UUID secret endpoint; never follow redirect',async()=>{
 let calls=0;const fetchImpl=async(url,opts)=>{calls++;assert.equal(url,fakeUrl);assert.equal(opts.redirect,'error');assert.equal(opts.credentials,'omit');return new Response('OK');};
 assert.equal((await sendHeartbeat({url:fakeUrl,fetchImpl,completed:false})).status,'HEARTBEAT_WITHHELD_INCOMPLETE_TICK');assert.equal(calls,0);
 const r=await sendHeartbeat({url:fakeUrl,fetchImpl,completed:true});assert.deepEqual(r,{status:'HEARTBEAT_SENT'});assert.equal(calls,1);
});
test('heartbeat never returns secret URL, including transport errors and malformed targets',async()=>{
 let calls=0;
 for(const url of ['https://example.invalid/'+fakeUrl,'http://hc-ping.com/00000000-0000-0000-0000-000000000001',fakeUrl+'?x=1','https://u:p@hc-ping.com/00000000-0000-0000-0000-000000000001',undefined]){
  const r=await sendHeartbeat({url,completed:true,fetchImpl:async()=>{calls++;throw Error('unexpected')}});
  assert.deepEqual(r,{status:'HEARTBEAT_SECRET_INVALID'});
 }
 assert.equal(calls,0);
 const failed=await sendHeartbeat({url:fakeUrl,completed:true,fetchImpl:async()=>{throw Error(fakeUrl)}});
 assert.deepEqual(failed,{status:'HEARTBEAT_TRANSPORT_FAILED'});
 assert.deepEqual(await sendHeartbeat({url:fakeUrl,completed:true,fetchImpl:async()=>new Response('failure',{status:503})}),{status:'HEARTBEAT_HTTP_FAILED'});
});
