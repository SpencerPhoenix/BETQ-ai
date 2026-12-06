import {test} from 'node:test';
import assert from 'node:assert/strict';
import {requestReservedModel,captureFailureReason} from '../src/model-only-capture-request.mjs';
const game='2026_13_DET_ATL',base=Date.parse('2026-12-06T16:40:00Z');
const reply=(status,headers)=>new Response('{}',{status,headers});
test('Temporary error retries once within the same window with no credentials or preview parameter',async()=>{
 let now=base,calls=0;
 await assert.rejects(requestReservedModel(game,{cutoff:base+60000,clock:()=>now,sleep:async ms=>{now+=ms;},
 fetchImpl:async(url,opts)=>{calls++;assert.equal(opts.credentials,'omit');assert.equal(url,'https://betq-ai.onrender.com/api/game-evaluation?gameId='+game);return reply(503);}}),/GAME_CARD_UPSTREAM_HTTP/);
 assert.equal(calls,2);
});
test('No retry after cutoff or with insufficient runway; access and rate limits fail closed',async()=>{
 for(const [status,left,reason] of [[503,20000,'GAME_CARD_UPSTREAM_HTTP'],[403,60000,'GAME_CARD_FORBIDDEN'],[429,60000,'GAME_CARD_RATE_LIMITED'],[503,0,'WINDOW_CLOSED']]){
  let calls=0;await assert.rejects(requestReservedModel(game,{cutoff:base+left,clock:()=>base,sleep:()=>assert.fail('must not retry'),fetchImpl:async()=>{calls++;return reply(status);}}),e=>captureFailureReason(e)===reason);
  assert.equal(calls,left?1:0);
 }
});
test('Identity mismatch never retries, and a late response never qualifies',async()=>{
 let calls=0,now=base;
 await assert.rejects(requestReservedModel(game,{cutoff:base+60000,clock:()=>now,expectedRelease:{commit:'required'},fetchImpl:async()=>{calls++;return reply(200,{'content-type':'application/json'});}}),/GAME_CARD_RELEASE_CHANGED/);
 assert.equal(calls,1);
 await assert.rejects(requestReservedModel(game,{cutoff:base+60000,clock:()=>now,fetchImpl:async()=>{now+=60001;return reply(200,{'content-type':'application/json'});}}),/WINDOW_CLOSED/);
});

test('One temporary failure followed by success records the successful request clock only',async()=>{
 let now=base,calls=0;
 const result=await requestReservedModel(game,{cutoff:base+60000,clock:()=>now,sleep:async ms=>{now+=ms;},
 fetchImpl:async()=>{calls++;now+=100;return calls===1?reply(503):new Response(JSON.stringify({gameId:game,available:false,market:{available:false}}),{headers:{'content-type':'application/json'}});}});
 assert.equal(calls,2);
 assert.equal(result.requestStartedAt,new Date(base+1100).toISOString());
 assert.equal(result.receivedAt,new Date(base+1200).toISOString());
});
