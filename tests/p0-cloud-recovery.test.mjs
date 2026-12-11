import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {deflateRawSync} from 'node:zlib';
import {readFile} from 'node:fs/promises';
import {DIGEST,CANARY,SOURCE,EVIDENCE,slot,utc,runSlot,decide,requestKey,verifyDigestArchive,verifyCanaryArchive,unzip,sha256} from '../ops/p0-cloud-recovery/core.mjs';
import {GitHub} from '../ops/p0-cloud-recovery/github.mjs';
import {runTick} from '../ops/p0-cloud-recovery/service.mjs';

const day='2026-12-07',s=slot(day),now=utc(day+'T11:00:00Z'),ID='a'.repeat(32),ID2='b'.repeat(32);
const run=(change={})=>({id:100,workflow_id:DIGEST.id,head_branch:'main',event:'schedule',status:'completed',conclusion:'failure',created_at:day+'T08:12:00Z',run_started_at:day+'T08:12:00Z',updated_at:day+'T08:13:00Z',run_attempt:1,...change});
const recovery=(change={})=>run({id:101,event:'workflow_dispatch',display_title:'P0 recovery '+day+' #'+ID,created_at:day+'T10:15:00Z',...change});
const choice=(change={})=>decide({slot:s,now,runs:[],intents:[],...change});

test('missed primary may be recovered after grace only',()=>{
 assert.equal(choice().action,'DISPATCH');assert.equal(choice({now:s.grace-1}).action,'WAIT');assert.equal(choice({now:s.cutoff}).reason,'SLOT_EXPIRED_NO_BACKFILL');
});
test('an authenticated receipt suppresses dispatch but does not relabel it',()=>{
 for(const status of ['VERIFIED_MANUAL','VERIFIED_RECOVERY','VERIFIED_LATE_PRIMARY','PUBLICATION_IN_PROGRESS'])assert.deepEqual(choice({receiptStatus:status}),{action:'NONE',reason:status});
});
for(const status of ['queued','pending','requested','waiting','in_progress','unknown'])test('in-flight '+status+' blocks duplicate dispatch',()=>{
 assert.notEqual(choice({runs:[run({status,created_at:day+'T10:55:00Z'})]}).action,'DISPATCH');
});
test('stuck primary or prior-day active run requires intervention',()=>{
 assert.equal(choice({runs:[run({status:'queued'})]}).reason,'RUN_STUCK');
 assert.notEqual(choice({runs:[run({status:'pending',created_at:'2026-12-06T22:00:00Z'})]}).action,'DISPATCH');
});
test('success with missing receipt fails closed',()=>assert.equal(choice({runs:[run({conclusion:'success'})]}).reason,'SUCCESS_WITHOUT_VALID_EVIDENCE'));
test('unknown or integrity failure cannot be retried',()=>assert.equal(choice({runs:[run()]}).reason,'UNCLASSIFIED_OR_INTEGRITY_FAILURE'));
test('positively classified transient run can be retried',()=>assert.equal(choice({runs:[run()],retryable:new Set([100])}).reason,'RETRY_VERIFIED_TRANSIENT'));
test('ordinary manual run is not a recovery',()=>assert.equal(choice({runs:[run({event:'workflow_dispatch'})]}).reason,'UNRECOGNIZED_MANUAL_RUN'));
test('push failure does not count as a failed scheduled attempt',()=>assert.equal(choice({runs:[run({event:'push'})]}).reason,'UNKNOWN_RUN_STATE'));
test('reservation covers accepted dispatch not yet visible',()=>{
 for(const state of ['reserved','accepted','uncertain']){
  const i={id:ID,state,at:now-1000};
  assert.equal(choice({intents:[i]}).reason,'UNRECONCILED_DISPATCH_INTENT');
  assert.equal(choice({intents:[{...i,at:now-2700001}]}).action,'ALERT');
 }
});
test('matching durable reservation and run count once',()=>{
 assert.equal(choice({runs:[recovery()],intents:[{id:ID,state:'accepted',runId:101,at:utc(day+'T10:14:00Z')}],retryable:new Set([101])}).action,'DISPATCH');
});
test('history preserves cooldown across restart',()=>assert.equal(choice({runs:[recovery({created_at:day+'T10:59:00Z'})],retryable:new Set([101])}).reason,'RECOVERY_COOLDOWN'));
test('cap includes rejected requests and GitHub history',()=>{
 assert.equal(choice({runs:[recovery()],intents:[{id:ID2,state:'rejected',at:utc(day+'T10:14:00Z')}],retryable:new Set([101])}).reason,'RECOVERY_CAP_REACHED');
});
test('duplicate request IDs and mismatching returned run IDs fail closed',()=>{
 assert.equal(choice({runs:[recovery(),recovery({id:102})]}).reason,'DUPLICATE_REQUEST_ID');
 assert.equal(choice({runs:[recovery()],intents:[{id:ID,state:'accepted',runId:102,at:now-1000}]}).reason,'DISPATCH_RUN_ID_MISMATCH');
});
test('invalid UTC date or future reservation fails closed',()=>{
 assert.throws(()=>utc('2026-02-30T10:12:00Z'),/INVALID_TIMESTAMP/);
 assert.throws(()=>choice({intents:[{id:ID,state:'reserved',at:now+1}]}),/BAD_RESERVATION/);
});
test('bounded randomized decision matrix never dispatches with active run, missing evidence after success, or expired slot',()=>{
 let seed=17;const rng=()=>((seed=(seed*1664525+1013904223)>>>0)/2**32);
 for(let i=0;i<3000;i++){
  const t=s.grace+Math.floor(rng()*(s.cutoff-s.grace+600000));
  const rs=Array.from({length:Math.floor(rng()*4)},(_,j)=>run({id:100+j,status:rng()<.4?'pending':'completed',conclusion:rng()<.25?'success':'failure'}));
  const r=choice({now:t,runs:rs,retryable:new Set(rs.map(x=>x.id))});
  if(t>=s.cutoff||rs.some(x=>x.status!=='completed'||x.conclusion==='success'))assert.notEqual(r.action,'DISPATCH');
 }
});

// In-memory serial transaction adapter models atomic durable writes; NOT a deployed DO test.
class Store {
 constructor(){this.map=new Map();this.chain=Promise.resolve();}
 async get(k){return structuredClone(this.map.get(k));}
 async put(k,v){this.map.set(k,structuredClone(v));}
 async sync(){}
 transaction(fn){const p=this.chain.then(()=>fn(this));this.chain=p.catch(()=>{});return p;}
}
const proof={status:'VERIFIED_PRIMARY',runId:100,attempt:1,artifactId:20,digest:'a'.repeat(64)};
const canaryProof={status:'VERIFIED_CANARY',runId:201,attempt:1,artifactId:21,requestId:ID,digest:'b'.repeat(64),day};
async function approved(store,at=now){await store.put('shadow-proof',{...proof,verifiedAt:at});await store.put('canary-proof',{...canaryProof,verifiedAt:at});}
const env={P0_MODE:'apply',P0_DISPATCH_AUTHORITY:'cloudflare',P0_LIVE_RECOVERY_APPROVED:'yes',P0_SINGLE_AUTHORITY_CONFIRMED:'yes',P0_GITHUB_TOKEN:'test-only'};
class API {
 constructor(store,change={}){this.store=store;this.sent=[];this.history=[];Object.assign(this,change);}
 async config(spec){return {...spec,id:spec.id??123};}
 async receipt(){return this.published??null;}
 async verifyReceipt(){return proof;}
 async runs(){return this.history;}
 async transient(){return this.retry===true;}
 async verifyCanary(){return canaryProof;}
 async dispatch(spec,s,key){
  const entries=await this.store.get('intents:'+(spec.prefix===CANARY.prefix?'canary':'digest')+':'+s.day);
  assert.ok(entries.some(x=>x.id===key&&x.state==='reserved'),'durable reservation must precede POST');
  this.sent.push(key);
  if(this.fail)throw Error('simulated response loss');
  return {state:'accepted',runId:201};
 }
}
const tick=(store,api,change={})=>runTick({storage:store,env,scheduledTime:now,clock:()=>now,apiFactory:()=>api,uuid:()=>ID,...change});
test('shadow never dispatches even when recovery is due',async()=>{
 const store=new Store(),api=new API(store);
 assert.equal((await tick(store,api,{env:{P0_MODE:'shadow'}})).status,'SHADOW_WOULD_DISPATCH');assert.equal(api.sent.length,0);
});
test('shadow stores authenticated receipt proof',async()=>{
 const store=new Store(),api=new API(store,{published:{}});
 await tick(store,api,{env:{P0_MODE:'shadow'}});
 assert.equal((await store.get('shadow-proof')).runId,100);assert.equal(api.sent.length,0);
});
test('live activation requires explicit approval and both proofs',async()=>{
 const store=new Store(),api=new API(store);
 await assert.rejects(tick(store,api),/ACTIVATION_GATES_NOT_MET/);
 await approved(store);
 await assert.rejects(tick(store,api,{env:{...env,P0_SINGLE_AUTHORITY_CONFIRMED:'no'}}),/ACTIVATION_APPROVAL_REQUIRED/);
});
test('initial proof expiry is enforced',async()=>{
 const store=new Store(),api=new API(store);await approved(store,now-8*86400000);
 await assert.rejects(tick(store,api),/ACTIVATION_PROOF_STALE/);
});
test('activated authority does not expire on day eight',async()=>{
 const store=new Store(),api=new API(store,{published:{}});
 await approved(store,now-8*86400000);
 await store.put('activation',{activatedAt:now-8*86400000,canaryRunId:201,shadowRunId:100,workflowBlob:DIGEST.blob});
 assert.equal((await tick(store,api)).status,'VERIFIED_PRIMARY');
});
test('stale cron and before-grace tick cannot dispatch',async()=>{
 const store=new Store(),api=new API(store);await approved(store);
 await assert.rejects(tick(store,api,{scheduledTime:now-16*60000}),/STALE_CRON_EVENT/);
 assert.equal((await tick(store,api,{scheduledTime:s.grace-1,clock:()=>s.grace-1})).status,'WITHIN_GRACE');
 assert.equal(api.sent.length,0);
});
test('two simultaneous supervisors sharing one durable coordinator reserve only one POST',async()=>{
 const store=new Store(),api=new API(store);await approved(store);
 const r=await Promise.all([tick(store,api),tick(store,api,{uuid:()=>ID2})]);
 assert.equal(api.sent.length,1);assert.equal(r.filter(x=>x.status==='DISPATCH_ACCEPTED_UNVERIFIED').length,1);
});
test('ambiguous POST survives redeploy without duplicate dispatch',async()=>{
 const store=new Store(),api=new API(store,{fail:true});await approved(store);
 await assert.rejects(tick(store,api),/response loss/);
 const next=new API(store);
 assert.equal((await tick(store,next,{uuid:()=>ID2})).status,'UNRECONCILED_DISPATCH_INTENT');assert.equal(next.sent.length,0);
});
test('late primary appearing between observations suppresses dispatch',async()=>{
 const store=new Store();await approved(store);
 let calls=0;const api=new API(store,{async receipt(){return ++calls===1?null:{};}});
 assert.equal((await tick(store,api)).status,'VERIFIED_PRIMARY');assert.equal(api.sent.length,0);
});
test('canary is isolated, approved separately, and verified from its own reserved request',async()=>{
 const store=new Store(),api=new API(store);
 const canaryEnv={P0_MODE:'canary',P0_DISPATCH_AUTHORITY:'cloudflare',P0_CANARY_APPROVED:'yes'};
 await assert.rejects(tick(store,api,{env:{P0_MODE:'canary',P0_DISPATCH_AUTHORITY:'cloudflare'}}),/CANARY_APPROVAL_REQUIRED/);
 assert.equal((await tick(store,api,{env:canaryEnv})).status,'DISPATCH_ACCEPTED_UNVERIFIED');
 assert.deepEqual(await store.get('intents:digest:'+day),undefined);
 api.history=[run({id:201,workflow_id:123,event:'workflow_dispatch',display_title:'P0 canary '+day+' #'+ID,conclusion:'success'})];
 assert.equal((await tick(store,api,{env:canaryEnv})).status,'VERIFIED_CANARY');
 assert.equal((await store.get('canary-proof')).runId,201);assert.equal(api.sent.length,1);
});
test('canary does not approve an unrelated manual success',async()=>{
 const store=new Store(),api=new API(store,{history:[run({workflow_id:123,event:'workflow_dispatch',display_title:'P0 canary '+day+' #'+ID,conclusion:'success'})]});
 const r=await tick(store,api,{env:{P0_MODE:'canary',P0_DISPATCH_AUTHORITY:'cloudflare',P0_CANARY_APPROVED:'yes'}});
 assert.equal(r.status,'SUCCESS_WITHOUT_VALID_EVIDENCE');assert.equal(await store.get('canary-proof'),undefined);
});
test('storage failure before durable commit prevents any POST',async()=>{
 const store=new Store(),api=new API(store);await approved(store);store.sync=async()=>{throw Error('storage unavailable');};
 await assert.rejects(tick(store,api),/storage unavailable/);assert.equal(api.sent.length,0);
});

// Deterministic ZIP fixture builder, testing stored and deflated entries without network.
function zip(entries,method=8){
 const local=[],central=[];let off=0;
 for(const [name,body] of Object.entries(entries)){
  const n=Buffer.from(name),plain=Buffer.from(body),packed=method===8?deflateRawSync(plain):plain;
  const l=Buffer.alloc(30),c=Buffer.alloc(46);
  l.writeUInt32LE(0x04034b50,0);l.writeUInt16LE(20,4);l.writeUInt16LE(method,8);l.writeUInt32LE(packed.length,18);l.writeUInt32LE(plain.length,22);l.writeUInt16LE(n.length,26);
  c.writeUInt32LE(0x02014b50,0);c.writeUInt16LE(20,4);c.writeUInt16LE(20,6);c.writeUInt16LE(method,10);c.writeUInt32LE(packed.length,20);c.writeUInt32LE(plain.length,24);c.writeUInt16LE(n.length,28);c.writeUInt32LE(off,42);
  local.push(l,n,packed);central.push(c,n);off+=l.length+n.length+packed.length;
 }
 const directory=Buffer.concat(central),e=Buffer.alloc(22);
 e.writeUInt32LE(0x06054b50,0);e.writeUInt16LE(Object.keys(entries).length,8);e.writeUInt16LE(Object.keys(entries).length,10);e.writeUInt32LE(directory.length,12);e.writeUInt32LE(off,16);
 return Buffer.concat([...local,directory,e]);
}
const hash=b=>createHash('sha256').update(b).digest('hex');
function games(){
 let teams='ARI ATL BAL BUF CAR CHI CIN CLE DAL DEN DET GB HOU IND JAX KC LA LAC LV MIA MIN NE NO NYG NYJ PHI PIT SEA SF TB TEN WAS'.split(' '),out=[];
 for(let w=1;w<=17;w++){
  for(let i=0;i<16;i++){
   const [away,home]=[teams[i],teams[31-i]],week=w===17&&i<8?18:w;
   out.push({gameId:'2026_'+String(week).padStart(2,'0')+'_'+away+'_'+home,week,away,home,sourceGameType:'REG',sourceGameDate:'2026-12-07',sourceGameTime:'13:00',sourceClockTimezone:'NOT_VERIFIED',sourceKickoffUtc:'NOT_VERIFIED'});
  }
  teams=[teams[0],teams.at(-1),...teams.slice(1,-1)];
 }return out;
}
function digestFixture(change=()=>{},method=8){
 const observedAt=day+'T10:10:05.000Z',source={url:SOURCE,bodySha256:'b'.repeat(64),sourcePublishedAt:null,rightsBeyondUpstreamGrantVerified:false,licenseUrl:'https://creativecommons.org/licenses/by/4.0/',attribution:'Synthetic nflverse test fixture'};
 const obj={schema:1,kind:'BETQ_NFLVERSE_SCHEDULE_VINTAGE_V1',season:2026,capturedAt:observedAt,source,games:games(),completeLeagueCoverageVerified:false,forecastReconstruction:false,paidRequests:0};
 const r={schema:1,kind:'P0_LICENSED_SCHEDULE_DIGEST_V1',utcDay:day,observedAt,upstreamBodySha256:source.bodySha256,githubRunId:100,runAttempt:1,season:2026,fixtureCount:272,sourceUrl:SOURCE,attribution:source.attribution,licenseUrl:source.licenseUrl,sourcePublicationTimeVerified:false,independentExternalTimestamp:false,paidOddsRequests:0,evidenceBranch:EVIDENCE,forecastLedgerModified:false};
 const l={utcDay:day,source:'nflverse',sourceObservedAt:observedAt,upstreamBodySha256:source.bodySha256,fixtureCount:272,qualifiedAsOfficial:false,paidRequests:0};
 change(obj,r,l);const data=JSON.stringify(obj)+'\n';r.snapshotSha256=l.snapshotSha256=hash(data);
 const bytes=zip({'schedule.json':data,'SHA256SUMS.txt':r.snapshotSha256+'  schedule.json\n','receipt.json':JSON.stringify(l)},method);
 return {bytes,r,a:{id:20,name:'betq-p0-licensed-schedule-100-1',digest:'sha256:'+hash(bytes),expired:false}};
}
for(const method of [0,8])test('exact digest and full structural inventory verified, ZIP method '+method,async()=>{
 const {bytes,r,a}=digestFixture(()=>{},method);assert.equal(await verifyDigestArchive(bytes,a,r,s),r.snapshotSha256);
});
for(const [label,change,reason] of [
 ['duplicate fixture',o=>{o.games[271]=o.games[0];},'FIXTURE_IDENTITY_INVALID'],
 ['bad date',o=>{o.games[0].sourceGameDate='2026-02-30';},'INVALID_TIMESTAMP'],
 ['unverified kickoff elevated',o=>{o.games[0].sourceKickoffUtc='2026-12-07T13:00:00Z';},'UNVERIFIED_KICKOFF_UPGRADED'],
 ['paid requests',o=>{o.paidRequests=1;},'SOURCE_OR_PAID_SCOPE_VIOLATION'],
 ['official qualification',(o,r,l)=>{l.qualifiedAsOfficial=true;},'SOURCE_OR_PAID_SCOPE_VIOLATION'],
 ['wrong season',(o,r)=>{o.season=r.season=2025;},'OBSERVATION_IDENTITY_MISMATCH']
])test('recomputed hash does not conceal '+label,async()=>{const {bytes,r,a}=digestFixture(change);await assert.rejects(verifyDigestArchive(bytes,a,r,s),new RegExp(reason));});
test('archive tamper is detected before unpacking',async()=>{const {bytes,r,a}=digestFixture();bytes[4]^=1;await assert.rejects(verifyDigestArchive(bytes,a,r,s),/ZIP_DIGEST_MISMATCH/);});
test('unexpected member and path traversal rejected',async()=>{
 await assert.rejects(unzip(zip({'../x':'x'}),['x']),/ZIP_MEMBER/);
 await assert.rejects(unzip(zip({x:'x',y:'y'}),['x']),/ZIP_DIRECTORY/);
});
test('canary bytes bind request, run and attempt',async()=>{
 const r=run({id:201,run_started_at:day+'T10:15:00Z',updated_at:day+'T10:15:30Z',run_attempt:1});
 const data=JSON.stringify({kind:'P0_RECOVERY_CANARY_V1',day,requestId:ID,runId:201,attempt:1,observedAt:day+'T10:15:05Z',paidRequests:0,productionEvidenceModified:false});
 const b=zip({'canary.json':data,'SHA256SUMS.txt':hash(data)+'  canary.json\n'}),a={digest:'sha256:'+hash(b)};
 assert.equal(await verifyCanaryArchive(b,a,r,s,ID),hash(data));
 await assert.rejects(verifyCanaryArchive(b,a,r,s,ID2),/CANARY_RECEIPT_MISMATCH/);
});

// API tests: no live GitHub token or network. Every request uses injected transport.
const response=(obj,status=200,headers={})=>new Response(JSON.stringify(obj),{status,headers});
test('API incomplete history cannot be interpreted as absence',async()=>{
 const gh=new GitHub('fake',async()=>response({total_count:2,workflow_runs:[run()]}));
 await assert.rejects(gh.pages('/actions/runs','workflow_runs'),/INCOMPLETE_HISTORY/);
});
test('workflow identity and exact blob pins required',async()=>{
 const gh=new GitHub('fake',async url=>url.endsWith('/BETQ-ai')?response({full_name:'SpencerPhoenix/BETQ-ai',default_branch:'main'}):url.includes('/actions/workflows/')?response({id:DIGEST.id,path:'.github/workflows/'+DIGEST.path,state:'active'}):response({sha:'changed'}));
 await assert.rejects(gh.config(DIGEST),/WORKFLOW_CHANGED_REVIEW_REQUIRED/);
});
test('missing branch read is not missing evidence',async()=>{
 const gh=new GitHub('fake',async()=>response({},404));
 await assert.rejects(gh.receipt(s),/GITHUB_HTTP_404/);
});
test('authenticated branch then dated 404 is absence',async()=>{
 let n=0;const gh=new GitHub('fake',async()=>++n===1?response({ref:'refs/heads/'+EVIDENCE}):response({},404));
 assert.equal(await gh.receipt(s),null);
});
test('API authentication, rate limiting and platform failure are distinct',async()=>{
 for(const [status,headers,reason] of [[401,{},'GITHUB_HTTP_401'],[403,{},'GITHUB_HTTP_403'],[403,{'x-ratelimit-remaining':'0'},'GITHUB_RATE_LIMITED'],[429,{},'GITHUB_RATE_LIMITED'],[503,{},'PLATFORM_UNAVAILABLE']]){
  const gh=new GitHub('fake',async()=>response({},status,headers));
  await assert.rejects(gh.get('/test'),new RegExp(reason));
 }
});
test('artifact redirect cannot carry authorization to object storage',async()=>{
 let n=0;const gh=new GitHub('fake',async(url,opts)=>{
  if(++n===1){assert.equal(opts.headers.Authorization,'Bearer fake');return new Response(null,{status:302,headers:{location:'https://test.blob.core.windows.net/test'}});}
  assert.equal(opts.headers,undefined);assert.equal(opts.redirect,'error');return new Response('bytes');
 });
 assert.equal(Buffer.from(await gh.resource('/actions/artifacts/1/zip')).toString(),'bytes');
});
test('unapproved artifact redirect rejected',async()=>{
 const gh=new GitHub('fake',async()=>new Response(null,{status:302,headers:{location:'https://example.com/private'}}));
 await assert.rejects(gh.resource('/actions/artifacts/1/zip'),/ARTIFACT_REDIRECT_UNVERIFIED/);
});
test('current API dispatch response binds returned run ID; legacy response stays unconfirmed',async()=>{
 for(const status of [200,204]){
  const gh=new GitHub('fake',async(url,opts)=>{
   assert.match(url,/\/actions\/workflows\/437800152\/dispatches$/);assert.equal(opts.method,'POST');
   assert.deepEqual(JSON.parse(opts.body),{ref:'main',inputs:{slot_key:s.key,request_id:ID}});
   return status===200?response({workflow_run_id:101}):new Response(null,{status:204});
  },{dispatchAuthority:'cloudflare'});
  assert.deepEqual(await gh.dispatch(DIGEST,s,ID),status===200?{state:'accepted',runId:101}:{state:'accepted'});
 }
});
test('receipt verifier checks both jobs, exact bytes and publication deadline',async()=>{
 const {bytes,r,a}=digestFixture();
 const gh=new GitHub('fake');
 gh.get=async()=>run({conclusion:'success',created_at:day+'T10:10:00Z',run_started_at:day+'T10:10:00Z',updated_at:day+'T10:11:00Z'});
 gh.jobs=async()=>[{name:'snapshot',conclusion:'success',started_at:day+'T10:10:00Z',completed_at:day+'T10:10:20Z'},{name:'publish',conclusion:'success',started_at:day+'T10:10:20Z',completed_at:day+'T10:11:00Z'}];
 gh.artifact=async()=>[a,bytes];
 assert.equal((await gh.verifyReceipt(r,s,DIGEST)).status,'VERIFIED_PRIMARY');
 gh.jobs=async()=>[{name:'snapshot',conclusion:'success'}];
 await assert.rejects(gh.verifyReceipt(r,s,DIGEST),/RECEIPT_JOB_MISMATCH/);
});
test('canary and production workflow blob pins match actual checked-in bytes',async()=>{
 for(const spec of [DIGEST,CANARY]){
  const file=await readFile(new URL('../.github/workflows/'+spec.path,import.meta.url));
  const h=createHash('sha1').update('blob '+file.length+'\0').update(file).digest('hex');
  assert.equal(h,spec.blob);
 }
});
test('canary has no production writer, source credentials, or scheduled trigger',async()=>{
 const w=await readFile(new URL('../.github/workflows/p0-recovery-canary.yml',import.meta.url),'utf8');
 assert.match(w,/^permissions:\n  contents: read$/m);assert.match(w,/^  workflow_dispatch:$/m);assert.match(w,/^    if: github.ref == 'refs\/heads\/main'$/m);
 assert.doesNotMatch(w,/contents: write|actions: write|secrets\.|^\s*schedule:|nflverse|ODDS_API_KEY|git push|evidence\/p0-schedule-digests/m);
});
test('checked-in deployment defaults cannot dispatch and has no public endpoint',async()=>{
 const w=await readFile(new URL('../ops/p0-cloud-recovery/wrangler.toml',import.meta.url),'utf8');
 assert.match(w,/P0_MODE = "shadow"/);assert.match(w,/P0_CANARY_APPROVED = "no"/);assert.match(w,/P0_LIVE_RECOVERY_APPROVED = "no"/);assert.match(w,/P0_SINGLE_AUTHORITY_CONFIRMED = "no"/);assert.match(w,/workers_dev = false/);assert.match(w,/preview_urls = false/);assert.match(w,/new_sqlite_classes = \["RecoveryCoordinator"\]/);
});


test('missing, invalid, or retired dispatch authority blocks all write modes',async()=>{
  for(const mode of ['apply','canary']){
    for(const authority of [undefined,'none','python','unexpected']){
      const store=new Store(),api=new API(store);await approved(store);
      await assert.rejects(tick(store,api,{env:{...env,P0_MODE:mode,P0_DISPATCH_AUTHORITY:authority,P0_CANARY_APPROVED:'yes'}}),/DISPATCH_AUTHORITY_(?:INVALID|REQUIRED)/);
      assert.equal(api.sent.length,0);
    }
  }
});
test('shadow uses read-only transport even with cloudflare flag',async()=>{
  const store=new Store(),api=new API(store);let actual;
  const result=await tick(store,api,{env:{...env,P0_MODE:'shadow'},apiFactory:(token,authority)=>{actual=authority;return api;}});
  assert.equal(actual,'none');assert.equal(result.status,'SHADOW_WOULD_DISPATCH');assert.equal(api.sent.length,0);
});
test('transport refuses direct writes, unapproved dispatcher and non-pinned workflow',async()=>{
  let calls=0;const fetcher=async()=>{calls++;return response({workflow_run_id:101});};
  const readonly=new GitHub('fake',fetcher),active=new GitHub('fake',fetcher,{dispatchAuthority:'cloudflare'});
  await assert.rejects(readonly.dispatch(DIGEST,s,ID),/GITHUB_WRITE_AUTHORITY_REQUIRED/);
  await assert.rejects(active.request('/actions/workflows/437800152/dispatches',{method:'POST'}),/GITHUB_WRITE_AUTHORITY_REQUIRED/);
  await assert.rejects(active.request('/contents/other',{method:'PUT'}),/GITHUB_WRITE_AUTHORITY_REQUIRED/);
  await assert.rejects(active.dispatch({...DIGEST,id:123},s,ID),/DISPATCH_SCOPE_UNVERIFIED/);
  await assert.rejects(active.dispatch({...CANARY,id:123},s,ID),/DISPATCH_SCOPE_UNVERIFIED/);
  assert.equal(calls,0);
});
test('deployment default explicitly denies write authority',async()=>{
 const w=await readFile(new URL('../ops/p0-cloud-recovery/wrangler.toml',import.meta.url),'utf8');
 assert.match(w,/P0_DISPATCH_AUTHORITY = "none"/);
});

test('run slot uses actual start across midnight, not creation or start calendar date',()=>{
 assert.equal(runSlot(run({created_at:day+'T23:55:00Z',run_started_at:'2026-12-08T00:05:00Z'})).key,s.key);
 assert.equal(runSlot(run({created_at:day+'T23:55:00Z',run_started_at:'2026-12-08T08:12:00Z'})).key,slot('2026-12-08').key);
});
test('mismatched canonical reservation key fails closed',()=>{
 assert.throws(()=>choice({intents:[{id:ID,state:'reserved',at:now-1000,slotKey:slot('2026-12-06').key}]}),/BAD_RESERVATION/);
});

const v2LateMetadata={slotKey:s.key,trigger:'primary',eventName:'schedule',schedule:'12 8 * * *',requestId:null,executionStartedAt:'2026-12-08T01:29:58Z',githubRunId:100,runAttempt:1};
const lateFixture=(change=()=>{})=>digestFixture((o,r,l)=>{
 const observedAt='2026-12-08T01:30:10.000Z';
 o.capturedAt=observedAt;
 Object.assign(r,v2LateMetadata,{schema:2,kind:'P0_LICENSED_SCHEDULE_DIGEST_V2',observedAt,observationUtcDay:'2026-12-08'});
 Object.assign(l,v2LateMetadata,{sourceObservedAt:observedAt,observationUtcDay:'2026-12-08'});change(o,r,l);
});
test('V2 verifier accepts exact next-day bytes for genuine late primary, never on-time',async()=>{
 const {bytes,r,a}=lateFixture(),gh=new GitHub('fake');
 gh.get=async()=>run({conclusion:'success',created_at:v2LateMetadata.executionStartedAt,run_started_at:v2LateMetadata.executionStartedAt,updated_at:'2026-12-08T01:30:25Z'});
 gh.jobs=async()=>[{name:'snapshot',conclusion:'success',started_at:'2026-12-08T01:30:00Z',completed_at:'2026-12-08T01:30:14Z'},{name:'publish',conclusion:'success',started_at:'2026-12-08T01:30:15Z',completed_at:'2026-12-08T01:30:25Z'}];
 gh.artifact=async()=>[a,bytes];
 const proof=await gh.verifyReceipt(r,s,DIGEST);
 assert.equal(proof.status,'VERIFIED_LATE_PRIMARY_AFTER_CUTOFF');assert.equal(proof.observedAt,r.observedAt);assert.equal(proof.slotKey,s.key);
});
test('V2 verifier rejects altered observation day or run metadata even with recomputed hashes',async()=>{
 for(const change of [(o,r,l)=>{l.observationUtcDay=day;},(o,r,l)=>{l.runAttempt=2;}]){
  const {bytes,r,a}=lateFixture(change);await assert.rejects(verifyDigestArchive(bytes,a,r,s),/(?:OBSERVATION_IDENTITY_MISMATCH|SLOT_METADATA_MISMATCH)/);
 }
});
