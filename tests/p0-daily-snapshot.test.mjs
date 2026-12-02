import test from 'node:test';
import assert from 'node:assert/strict';
import {snapshotOfficialSchedule} from '../scripts/snapshot-official-schedule.mjs';

test('daily schedule snapshots reject invalid week scopes before requesting',async()=>{
 let called=0;
 await assert.rejects(snapshotOfficialSchedule({season:2026,weeks:[12,12],fetchImpl:async()=>{called++}}),/P0_SNAPSHOT_SCOPE_INVALID/);
 await assert.rejects(snapshotOfficialSchedule({season:2026,weeks:[19],fetchImpl:async()=>{called++}}),/P0_SNAPSHOT_SCOPE_INVALID/);
 assert.equal(called,0);
});
test('unavailable public schedule yields an explicit incomplete vintage, never a success',async()=>{
 const urls=[];
 const snapshot=await snapshotOfficialSchedule({season:2026,weeks:[12],clock:()=>Date.parse('2026-12-02T02:00:00.000Z'),
  fetchImpl:async(url,opts)=>{urls.push([url,opts.credentials]);return new Response('missing',{status:503,headers:{'content-type':'text/html'}});}});
 assert.equal(snapshot.fullCoverage,false);assert.equal(snapshot.failures.length,1);
 assert.equal(snapshot.observations.length,0);assert.equal(snapshot.paidRequests,0);
 assert.equal(snapshot.forecastReconstruction,false);
 assert.equal(urls.length,1);assert.equal(urls[0][1],'omit');
 assert.ok(urls[0][0].startsWith('https://www.nfl.com/scores/2026/'));
});
test('no source timestamp is fabricated for unavailable week',async()=>{
 const snapshot=await snapshotOfficialSchedule({season:2026,weeks:[11],clock:()=>Date.parse('2026-12-02T02:00:00.000Z'),
 fetchImpl:async()=>{throw Error('network down')}});
 assert.equal(snapshot.observations.length,0);assert.equal(snapshot.failures[0].reason,'OFFICIAL_SCHEDULE_UNAVAILABLE');
 assert.equal(snapshot.capturedAt,'2026-12-02T02:00:00.000Z');
});

test('unavailable out-of-horizon future official week stays visible without false near-term failure',async()=>{
 const snapshot=await snapshotOfficialSchedule({season:2026,weeks:[16],clock:()=>Date.parse('2026-12-02T02:00:00.000Z'),
  fetchImpl:async()=>new Response('unavailable',{status:404,headers:{'content-type':'text/html'}})});
 assert.equal(snapshot.fullCoverage,false);
 assert.equal(snapshot.nearTermComplete,true);
 assert.deepEqual(snapshot.incompleteFutureWeeks.map(x=>x.week),[16]);
 assert.equal(snapshot.observations.length,0);
});
test('unavailable near-term week is a real audit failure condition',async()=>{
 const snapshot=await snapshotOfficialSchedule({season:2026,weeks:[13],clock:()=>Date.parse('2026-12-02T02:00:00.000Z'),
  fetchImpl:async()=>new Response('unavailable',{status:503,headers:{'content-type':'text/html'}})});
 assert.equal(snapshot.nearTermComplete,false);
 assert.equal(snapshot.failures[0].week,13);
});
