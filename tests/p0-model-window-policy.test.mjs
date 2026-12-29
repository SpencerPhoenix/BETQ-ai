import test from 'node:test';
import assert from 'node:assert/strict';
import {windowFor,groupsFor,timing,decideWindow,reserveWindow,claimGate,custodyGate} from '../ops/p0-cloud-recovery/model-window-policy.mjs';
const sha='a'.repeat(40),hash='b'.repeat(64),p=timing({measured:true});
const fixture=(extra={})=>({gameId:'2026_15_BUF_KC',providerGameId:'official-1',kickoff:'2026-12-14T00:30:00Z',officialIdentityVerified:true,sourceAuthorized:true,sourceDigest:hash,...extra});
const group=groupsFor([fixture()],p)[0],w=group.members[0],now=group.dispatchAt;
const ready=(g=group,t=now,extra={})=>({platformAvailable:true,officialSourceAuthorized:true,inventoryComplete:true,releaseSha:sha,manifestSha:hash,appReleaseSha:sha,collectorReleaseSha:sha,appManifestSha:hash,collectorManifestSha:hash,ledgerHead:sha,ledgerDigest:hash,ledgerValidated:true,smokePassed:true,githubClockOffsetMs:0,health:'HEALTHY',currentKeys:g.members.map(m=>m.key),checkedAt:t,...extra});
const input=(extra={})=>({now,group,p,ready:ready(),historyComplete:true,mode:'apply',authority:'cloudflare',approval:true,...extra});
const decide=extra=>decideWindow(input(extra));
const id=n=>n.toString(16).padStart(32,'0');
class Store{
 constructor(){this.m=new Map();this.chain=Promise.resolve();}
 async get(k){return structuredClone(this.m.get(k));}
 async put(k,v){this.m.set(k,structuredClone(v));}
 transaction(fn){const result=this.chain.then(()=>fn(this));this.chain=result.catch(()=>{});return result;}
}
test('time calculations cross midnight, with O, C and custody deadline independently defined',()=>{
 assert.equal(new Date(w.open).toISOString(),'2026-12-13T23:00:00.000Z');
 assert.equal(new Date(w.close).toISOString(),'2026-12-13T23:45:00.000Z');
 assert.equal(new Date(w.custodyDeadline).toISOString(),'2026-12-14T00:20:00.000Z');
 assert.equal(new Date(group.dispatchAt).toISOString(),'2026-12-13T22:50:00.000Z');
});
test('preflight timeline and scheduled-primary absence',()=>{
 for(const [t,r] of [[group.readinessAt,'READINESS'],[group.warmupAt,'WARMUP'],[group.revalidateAt,'REVALIDATE']])assert.equal(decide({now:t}).reason,r);
 assert.equal(decide({}).action,'RESERVE');
});
test('shadow, unmeasured, and retired authority cannot reserve',()=>{
 assert.equal(decide({mode:'shadow'}).action,'SHADOW');
 for(const extra of [{authority:'none'},{authority:'python'},{approval:false},{p:timing()}])assert.equal(decide(extra).reason,'ACTIVATION_OR_MEASUREMENT_REQUIRED');
});
test('missing official permission, fixture identity, or duplicate fixtures fail closed',()=>{
 assert.throws(()=>windowFor(fixture({sourceAuthorized:false})),/OFFICIAL_FIXTURE_UNVERIFIED/);
 assert.throws(()=>windowFor(fixture({officialIdentityVerified:false})),/OFFICIAL_FIXTURE_UNVERIFIED/);
 assert.throws(()=>groupsFor([fixture(),fixture()],p),/DUPLICATE_FIXTURE/);
 assert.equal(decide({ready:ready(group,now,{officialSourceAuthorized:false})}).reason,'OFFICIAL_INVENTORY_UNVERIFIED');
});
test('release mismatch and ledger divergence block dispatch',()=>{
 assert.equal(decide({ready:ready(group,now,{appReleaseSha:'c'.repeat(40)})}).reason,'RELEASE_BINDING_MISMATCH');
 assert.equal(decide({ready:ready(group,now,{ledgerValidated:false})}).reason,'LEDGER_INTEGRITY_UNVERIFIED');
 assert.equal(custodyGate({window:w,readbackAt:new Date(w.open).toISOString(),verified:true,expectedHead:sha,actualHead:'c'.repeat(40)}),'LEDGER_HEAD_DIVERGED');
});
test('platform outage, incomplete history, stale readiness and skew remain distinct',()=>{
 assert.equal(decide({historyComplete:false}).reason,'INCOMPLETE_HISTORY');
 assert.equal(decide({ready:ready(group,now,{platformAvailable:false})}).reason,'PLATFORM_UNAVAILABLE_OR_UNVERIFIED');
 assert.equal(decide({ready:ready(group,now-300000)}).reason,'READINESS_STALE');
 assert.equal(decide({ready:ready(group,now,{githubClockOffsetMs:6000})}).reason,'CLOCK_SKEW');
});
test('timeout is not readiness; later valid health can allow dispatch',()=>{
 assert.equal(decide({ready:ready(group,now,{health:'TIMEOUT'})}).reason,'HEALTH_TIMEOUT');assert.equal(decide({}).action,'RESERVE');
});
test('accepted, reserved, or uncertain intents never permit a blind duplicate',()=>{
 for(const state of ['reserved','accepted','uncertain'])assert.equal(decide({intents:[{state,at:now-86400000}]}).reason,'UNRECONCILED_DISPATCH_INTENT');
});
test('only proven rejected/not-sent or reconciled transient requests permit backup; cap holds',()=>{
 const later=group.backupAt,opts={now:later,ready:ready(group,later),intents:[{state:'rejected',at:now}]};
 assert.equal(decide(opts).action,'RESERVE');
 assert.equal(decide({...opts,now:later-1,ready:ready(group,later-1)}).reason,'BACKUP_COOLDOWN');
 assert.equal(decide({...opts,intents:[...opts.intents,{state:'proven_not_sent',at:now}]}).reason,'ATTEMPT_CAP');
});
test('all noncompleted statuses block and integrity failures never retry',()=>{
 for(const status of ['queued','pending','waiting','in_progress','unknown'])assert.equal(decide({runs:[{status}]}).reason,'RUN_IN_FLIGHT');
 assert.equal(decide({runs:[{status:'completed',conclusion:'failure',failureClass:'INTEGRITY'}]}).reason,'INTEGRITY_FAILURE');
 assert.equal(decide({runs:[{status:'completed',conclusion:'failure'}]}).reason,'FAILURE_CLASS_UNVERIFIED');
 assert.equal(decide({runs:[{status:'completed',conclusion:'success'}]}).reason,'SUCCESS_WITHOUT_VERIFIED_CUSTODY');
});
test('early job waits and last claim gate refuses exhausted runway',()=>{
 const gate=(t,extra={})=>claimGate({window:w,now:t,p,currentKey:w.key,releaseMatched:true,...extra});
 assert.equal(gate(w.open-1),'WAIT_UNTIL_OPEN');assert.equal(gate(w.open),'CLAIM_ALLOWED');
 assert.equal(gate(w.close-p.runway),'NO_RUNWAY');assert.equal(gate(w.open,{releaseMatched:false}),'RELEASE_BINDING_MISMATCH');
 assert.equal(decide({now:group.lastClaimAt}).reason,'NO_RUNWAY');
});
test('flex version changes; prior custody does not silently admit a revised kickoff',()=>{
 const revised=windowFor(fixture({kickoff:'2026-12-14T01:30:00Z'}));assert.notEqual(w.key,revised.key);
 assert.equal(claimGate({window:w,now:w.open,p,currentKey:revised.key,releaseMatched:true}),'WINDOW_REVISED');
 assert.equal(decide({ready:ready(group,now,{currentKeys:[revised.key]})}).reason,'WINDOW_REVISED_OR_VOID');
});
test('custody requires verified readback before buffer; skip existing custody; no reset of MISSED',()=>{
 assert.equal(custodyGate({window:w,readbackAt:new Date(w.custodyDeadline).toISOString(),verified:true,expectedHead:sha,actualHead:sha}),'FAILED_VERIFICATION');
 assert.equal(custodyGate({window:w,readbackAt:new Date(w.open).toISOString(),verified:false,expectedHead:sha,actualHead:sha}),'FAILED_VERIFICATION');
 assert.equal(custodyGate({window:w,readbackAt:new Date(w.custodyDeadline-1).toISOString(),verified:true,expectedHead:sha,actualHead:sha}),'CUSTODY_CONFIRMED');
 assert.equal(decide({fixtureState:{[w.key]:'CUSTODY_CONFIRMED'}}).reason,'SKIPPED_ALREADY_CAPTURED');
 for(const state of ['MISSED','NO_ARCHIVE','FAILED_VERIFICATION'])assert.equal(decide({fixtureState:{[w.key]:state}}).reason,'TERMINAL_OR_REVISED_FIXTURE_REPLAN_REQUIRED');
});
test('multi-fixture intersection and per-fixture suppression',()=>{
 const f2=fixture({gameId:'2026_15_LA_SF',providerGameId:'official-2',kickoff:'2026-12-14T00:40:00Z'});
 const g=groupsFor([fixture(),f2],p)[0];assert.equal(g.members.length,2);
 assert.equal(g.open,windowFor(f2).open);assert.equal(g.close,w.close);
 const t=g.dispatchAt,d=decideWindow(input({group:g,now:t,ready:ready(g,t),fixtureState:{[w.key]:'CUSTODY_CONFIRMED'}}));
 assert.deepEqual(d.members,[windowFor(f2).key]);
 assert.equal(groupsFor([fixture(),{...f2,kickoff:'2026-12-14T01:10:00Z'}],p).length,2);
});
test('two supervisors share durable reservation; restart and regrouping cannot duplicate',async()=>{
 const store=new Store(),r=await Promise.all([reserveWindow(store,input(),id(1)),reserveWindow(store,input(),id(2))]);
 assert.equal(r.filter(x=>x.action==='RESERVED').length,1);
 assert.notEqual((await reserveWindow(store,input(),id(3))).action,'RESERVED');
 const g2=groupsFor([fixture({gameId:'2026_15_LA_SF',providerGameId:'official-2'})],p)[0];
 assert.equal((await reserveWindow(store,input({group:g2,ready:ready(g2)}),id(4))).reason,'GLOBAL_LEDGER_WRITER_BUSY');
});
