import test from 'node:test';
import assert from 'node:assert/strict';
import {retryUnavailableOfficialWeeks,fetchFinalScheduleCsv} from '../src/model-final-source-retry.mjs';
const url='https://github.com/nflverse/nflverse-data/releases/download/schedules/games.csv';
const response=(status,text)=>new Response(text,{status,headers:{'content-type':'text/csv'}});
test('official week retry only touches failed weeks and preserves successful receipts',async()=>{
 const initial=[{week:11,available:true,receipt:{sentinel:'unaltered'}},{week:12,available:false,reason:'OFFICIAL_SCHEDULE_UNAVAILABLE'}];
 const accessed=[];
 const r=await retryUnavailableOfficialWeeks(initial,{season:2026,wait:async()=>{},createFeed:()=>({getWeek:async (season,week)=>{accessed.push([season,week]);return {available:true,receipt:{week}};}})});
 assert.deepEqual(accessed,[[2026,12]]);assert.deepEqual(r.recoveredWeeks,[12]);assert.deepEqual(r.stillUnavailableWeeks,[]);
 assert.deepEqual(r.reads[0],initial[0]);assert.equal(r.reads[1].receipt.week,12);
});
test('official no-failure path performs zero retries',async()=>{
 const r=await retryUnavailableOfficialWeeks([{week:11,available:true}],{season:2026,createFeed:()=>{throw Error('SHOULD_NOT_CALL');}});
 assert.deepEqual(r.attemptedWeeks,[]);
});
test('official persistent outage remains unavailable and cannot turn into a final',async()=>{
 const r=await retryUnavailableOfficialWeeks([{week:12,available:false}],{season:2026,wait:async()=>{},createFeed:()=>({getWeek:async()=>({available:false,reason:'OFFICIAL_SCHEDULE_UNAVAILABLE'})})});
 assert.deepEqual(r.stillUnavailableWeeks,[12]);assert.equal(r.reads[0].available,false);
});
test('nflverse transient HTTP error retries once without paid calls',async()=>{
 let n=0;const requests=[];
 const r=await fetchFinalScheduleCsv(url,{wait:async()=>{},fetchImpl:async (u,opts)=>{requests.push([u,opts.credentials]);return ++n===1?response(503,'down'):response(200,'game_id,season\n');}});
 assert.equal(r.available,true);assert.equal(r.attempts,2);assert.equal(n,2);assert.ok(requests.every(([u,credentials])=>u===url&&credentials==='omit'));
});
test('nflverse persistent failures remain unavailable and carry bounded reason',async()=>{
 let n=0;
 const r=await fetchFinalScheduleCsv(url,{wait:async()=>{},fetchImpl:async()=>{n++;return response(403,'private content must not appear');}});
 assert.equal(r.available,false);assert.equal(r.reason,'HTTP_403');assert.equal(r.csv,null);assert.equal(n,2);
});
test('unsupported domains cannot be called',async()=>{
 let called=false;
 await assert.rejects(fetchFinalScheduleCsv('https://example.com/odds',{fetchImpl:async()=>{called=true;}}),/FINAL_SOURCE_URL_INVALID/);
 assert.equal(called,false);
});
