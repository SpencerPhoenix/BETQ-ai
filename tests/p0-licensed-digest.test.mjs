import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {NFL_TEAMS} from '../src/nfl-elo.mjs';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildLicensedScheduleVintage,writeLicensedScheduleVintage,SCHEDULE_URL} from '../scripts/snapshot-nflverse-schedule.mjs';
import {prepareDigest,publishDigest} from '../scripts/publish-p0-schedule-digest.mjs';

const header='game_id,season,game_type,week,gameday,gametime,away_team,home_team,away_score,home_score,location';
const csv=()=>{
 const ring=Object.values(NFL_TEAMS),rows=[];
 for(let week=1;week<=18;week++){
  for(let i=0;i<16;i++){
   if(week===18||week===1&&i<8||week===2&&i>=8)continue;
   const [away,home]=[ring[i],ring[31-i]];
   rows.push(['2026_'+String(week).padStart(2,'0')+'_'+away+'_'+home,2026,'REG',week,'2026-12-03','20:15',away,home,'','','Home'].join(','));
  }
  if(week>2)ring.splice(1,0,ring.pop());
 }
 // Split round 18: its missing half supplies the teams who had a bye in
 // round 1; the other half supplies those who had a bye in round 2.
 const fixed=ring;
 for(let i=0;i<16;i++){
  const [away,home]=[fixed[i],fixed[31-i]];
  rows.push(['2026_18_'+away+'_'+home,2026,'REG',18,'2026-12-03','20:15',away,home,'','','Home'].join(','));
 }
 return header+'\n'+rows.join('\n')+'\n';
};
test('non-approved schedule source is not contacted; nflverse CSV only, zero paid calls',async()=>{
 const calls=[];
 const r=await buildLicensedScheduleVintage({season:2026,clock:()=>Date.parse('2026-12-02T00:00:00Z'),
 fetchImpl:async(url,opts)=>{calls.push([url,opts.credentials]);return new Response(csv(),{status:200})}});
 assert.deepEqual(calls,[[SCHEDULE_URL,'omit']]);assert.equal(r.paidRequests,0);assert.equal(r.sourceKickoffUtc,undefined);
 assert.equal(r.games.length,272);assert.equal(r.games[0].sourceKickoffUtc,'NOT_VERIFIED');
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
test('snapshot rejects partial inventory and mismatched fixture identity',async()=>{
 const build=body=>buildLicensedScheduleVintage({season:2026,fetchImpl:async()=>new Response(body)});
 const lines=csv().trimEnd().split('\n');
 await assert.rejects(build(lines.slice(0,101).join('\n')),/P0_VINTAGE_SOURCE_INCOMPLETE/);
 await assert.rejects(build(csv().replace(',2026,REG,1,',',2026,REG,2,')),/P0_VINTAGE_SOURCE_IDENTITY_INVALID/);
 await assert.rejects(build(csv().replace('2026-12-03','2026-02-30')),/P0_VINTAGE_SOURCE_IDENTITY_INVALID/);
 await assert.rejects(build(csv().replace('20:15','24:15')),/P0_VINTAGE_SOURCE_IDENTITY_INVALID/);
});
test('source digest covers exact response bytes including UTF-8 BOM',async()=>{
 const body=Buffer.from('\ufeff'+csv());
 const r=await buildLicensedScheduleVintage({season:2026,fetchImpl:async()=>new Response(body)});
 assert.equal(r.source.bodySha256,createHash('sha256').update(body).digest('hex'));
});
test('publisher rejects a partially truncated artifact even with recomputed hashes',async()=>{
 const r=await buildLicensedScheduleVintage({season:2026,fetchImpl:async()=>new Response(csv())});
 const dir=await mkdtemp(join(tmpdir(),'betq-digest-'));
 try{
  r.games=r.games.slice(0,100);
  await writeLicensedScheduleVintage(dir,r);
  await assert.rejects(prepareDigest(dir,{runId:'12345',runAttempt:'1'}),/P0_VINTAGE_SOURCE_INCOMPLETE/);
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
