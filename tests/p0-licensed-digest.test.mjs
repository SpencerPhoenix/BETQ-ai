import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildLicensedScheduleVintage,writeLicensedScheduleVintage,SCHEDULE_URL} from '../scripts/snapshot-nflverse-schedule.mjs';
import {prepareDigest,publishDigest} from '../scripts/publish-p0-schedule-digest.mjs';

const header='game_id,season,game_type,week,gameday,gametime,away_team,home_team,away_score,home_score,location';
const csv=()=>header+'\n'+Array.from({length:100},(_,i)=>{
 const week=1+Math.floor(i/6),pairs=[['KC','LA'],['LA','KC'],['BUF','NYJ'],['NYJ','BUF'],['NO','CHI'],['CHI','NO']], [away,home]=pairs[i%6];
 return ['2026_'+String(week).padStart(2,'0')+'_'+away+'_'+home,2026,'REG',week,'2026-12-03','20:15',away,home,'','','Home'].join(',');
}).join('\n')+'\n';
test('non-approved schedule source is not contacted; nflverse CSV only, zero paid calls',async()=>{
 const calls=[];
 const r=await buildLicensedScheduleVintage({season:2026,clock:()=>Date.parse('2026-12-02T00:00:00Z'),
 fetchImpl:async(url,opts)=>{calls.push([url,opts.credentials]);return new Response(csv(),{status:200})}});
 assert.deepEqual(calls,[[SCHEDULE_URL,'omit']]);assert.equal(r.paidRequests,0);assert.equal(r.sourceKickoffUtc,undefined);
 assert.equal(r.games.length,100);assert.equal(r.games[0].sourceKickoffUtc,'NOT_VERIFIED');
 assert.ok(!JSON.stringify(r.games).includes('moneyline'));
});
test('source errors fail closed',async()=>{
 await assert.rejects(buildLicensedScheduleVintage({season:2026,fetchImpl:async()=>new Response('bad',{status:403})}),/P0_VINTAGE_SOURCE_HTTP_403/);
});
test('snapshot digest matches exact JSON bytes and binds a future append-only date path',async()=>{
 const r=await buildLicensedScheduleVintage({season:2026,clock:()=>Date.parse('2026-12-02T03:00:00.000Z'),
 fetchImpl:async()=>new Response(csv(),{status:200})});
 const dir=await mkdtemp(join(tmpdir(),'betq-digest-'));
 try{
  const receipt=await writeLicensedScheduleVintage(dir,r);
  const prepared=await prepareDigest(dir,{runId:'12345',runAttempt:'1'});
  assert.equal(prepared.path,'2026/12/02-nflverse.json');
  assert.equal(prepared.receipt.snapshotSha256,receipt.snapshotSha256);
  assert.equal(prepared.receipt.forecastLedgerModified,false);
  const path=join(dir,'SHA256SUMS.txt');
  assert.ok((await readFile(path,'utf8')).includes(receipt.snapshotSha256));
 }finally{await rm(dir,{recursive:true,force:true})}
});
test('publisher only creates dated receipt and requires exact authenticated readback',async()=>{
 const body={schema:1,utcDay:'2026-12-02'},prepared={path:'2026/12/02-nflverse.json',receipt:body};
 const expected=JSON.stringify(body,null,2)+'\n';
 let n=0;
 const res=await publishDigest(prepared,{token:'test-token',fetchImpl:async(url,opts)=>{
  n++;
  assert.ok(url.includes('/contents/2026/12/02-nflverse.json'));
  if(n===1)return new Response('',{status:404});
  if(n===2){assert.equal(opts.method,'PUT');const payload=JSON.parse(opts.body);assert.equal(payload.branch,'evidence/p0-schedule-digests');assert.equal(Buffer.from(payload.content,'base64').toString(),expected);return Response.json({content:{}})}
  return Response.json({encoding:'base64',content:Buffer.from(expected).toString('base64')});
 }});
 assert.equal(res.confirmed,true);assert.equal(n,3);
});
test('publisher never overwrites an existing different digest',async()=>{
 await assert.rejects(publishDigest({path:'2026/12/02-nflverse.json',receipt:{hello:'new'}},
 {token:'token',fetchImpl:async()=>Response.json({encoding:'base64',content:Buffer.from('other').toString('base64')})}),/P0_DIGEST_DATE_ALREADY_SEALED/);
});
