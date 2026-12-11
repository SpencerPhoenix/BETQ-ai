#!/usr/bin/env node
/** Append only schedule-digest receipt in separate evidence branch. Publisher alone gets token. */
import {readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {SCHEDULE_URL,validateRegularSeasonInventory} from './snapshot-nflverse-schedule.mjs';
import {assertSlotObservation,assertSameSlotMetadata,SLOT_METADATA_FIELDS} from '../ops/p0-cloud-recovery/slot-key.mjs';
const REPO='SpencerPhoenix/BETQ-ai',BRANCH='evidence/p0-schedule-digests';
const sha256=b=>createHash('sha256').update(b).digest('hex');
const validHash=s=>/^[a-f0-9]{64}$/.test(s);
export async function prepareDigest(directory,{runId,runAttempt,metadata=null}={}){
 const dir=resolve(directory),snapshot=await readFile(join(dir,'schedule.json')),
  sums=await readFile(join(dir,'SHA256SUMS.txt'),'utf8'),receipt=JSON.parse(await readFile(join(dir,'receipt.json'),'utf8'));
 if(sums!==sha256(snapshot)+'  schedule.json\n'||!validHash(receipt.upstreamBodySha256)||receipt.snapshotSha256!==sha256(snapshot))throw Error('P0_DIGEST_ARTIFACT_MISMATCH');
 const obj=JSON.parse(snapshot.toString('utf8')),date=receipt.utcDay;
 validateRegularSeasonInventory(obj.games,obj.season);
 if(metadata){const slot=assertSlotObservation(metadata,obj.capturedAt);assertSameSlotMetadata(metadata,receipt);
 if(date!==slot.day||receipt.observationUtcDay!==obj.capturedAt.slice(0,10)||metadata.githubRunId!==Number(runId)||metadata.runAttempt!==Number(runAttempt)||obj.season!==Number(date.slice(0,4))-(Number(date.slice(5,7))<3?1:0))throw Error('P0_DIGEST_SLOT_IDENTITY_INVALID');
 }else if(receipt.slotKey!==undefined)throw Error('P0_DIGEST_SLOT_METADATA_REQUIRED');
 if(!/^20\d{2}-\d{2}-\d{2}$/.test(date)||typeof obj.capturedAt!=='string'||!Number.isFinite(Date.parse(obj.capturedAt))||new Date(obj.capturedAt).toISOString()!==obj.capturedAt||(!metadata&&obj.capturedAt.slice(0,10)!==date)||receipt.sourceObservedAt!==obj.capturedAt||obj.kind!=='BETQ_NFLVERSE_SCHEDULE_VINTAGE_V1'||obj.source?.bodySha256!==receipt.upstreamBodySha256||obj.source.url!==SCHEDULE_URL||receipt.source!=='nflverse'||
  obj.games?.length!==receipt.fixtureCount||!Array.isArray(obj.games)||!validHash(receipt.snapshotSha256))throw Error('P0_DIGEST_RECEIPT_INVALID');
 if(!/^\d+$/.test(String(runId))||!/^\d+$/.test(String(runAttempt)))throw Error('P0_DIGEST_RUN_ID_INVALID');
 return {path:date.slice(0,4)+'/'+date.slice(5,7)+'/'+date.slice(8,10)+'-nflverse.json',
  receipt:{schema:metadata?2:1,kind:metadata?'P0_LICENSED_SCHEDULE_DIGEST_V2':'P0_LICENSED_SCHEDULE_DIGEST_V1',utcDay:date,observedAt:obj.capturedAt,
   ...(metadata?{observationUtcDay:obj.capturedAt.slice(0,10),...Object.fromEntries(SLOT_METADATA_FIELDS.map(k=>[k,metadata[k]]))}:{}),
   snapshotSha256:receipt.snapshotSha256,upstreamBodySha256:receipt.upstreamBodySha256,
   githubRunId:Number(runId),runAttempt:Number(runAttempt),season:obj.season,fixtureCount:receipt.fixtureCount,
   sourceUrl:obj.source.url,attribution:obj.source.attribution,licenseUrl:obj.source.licenseUrl,
   sourcePublicationTimeVerified:false,independentExternalTimestamp:false,paidOddsRequests:0,
   evidenceBranch:BRANCH,forecastLedgerModified:false}};
}
export async function publishDigest(prepared,{fetchImpl=fetch,token}={}){
 if(!token)throw Error('P0_DIGEST_TOKEN_MISSING');
 const path=prepared.path,content=JSON.stringify(prepared.receipt,null,2)+'\n';
 const endpoint='https://api.github.com/repos/'+REPO+'/contents/'+path+'?ref='+encodeURIComponent(BRANCH);
 const headers={Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28',
   Authorization:'Bearer '+token,'User-Agent':'BETQ-p0-digest-anchor'};
 const check=async()=>{
  const r=await fetchImpl(endpoint,{headers,redirect:'error',signal:AbortSignal.timeout(15000)});
  if(r.status===404)return null;if(!r.ok)throw Error('P0_DIGEST_GITHUB_READ_'+r.status);
  const v=await r.json();if(v.encoding!=='base64'||typeof v.content!=='string')throw Error('P0_DIGEST_UNEXPECTED_RESPONSE');
  const bytes=Buffer.from(v.content.replace(/\s/g,''),'base64').toString('utf8');
  return bytes;
 };
 const before=await check();
 if(before!==null){if(before!==content)throw Error('P0_DIGEST_DATE_ALREADY_SEALED');return {alreadySealed:true,path};}
 const r=await fetchImpl(endpoint.split('?')[0],{method:'PUT',headers:{...headers,'Content-Type':'application/json'},redirect:'error',
  body:JSON.stringify({message:'Anchor daily nflverse source digest '+prepared.receipt.utcDay,content:Buffer.from(content).toString('base64'),branch:BRANCH}),
  signal:AbortSignal.timeout(15000)});
 if(!r.ok)throw Error('P0_DIGEST_GITHUB_WRITE_'+r.status);
 const after=await check();if(after!==content)throw Error('P0_DIGEST_REMOTE_READBACK_MISMATCH');
 return {alreadySealed:false,path,confirmed:true};
}
// V2 publisher: atomic expectedHeadOid compare-and-swap, never a force push.
// Legacy publishDigest is retained for historical offline contract tests.
export async function publishSlotDigest(prepared,{fetchImpl=fetch,token}={}){
 if(!token)throw Error('P0_DIGEST_TOKEN_MISSING');
 const r=prepared.receipt,slot=assertSlotObservation(r,r.observedAt);
 if(r.schema!==2||r.kind!=='P0_LICENSED_SCHEDULE_DIGEST_V2'||prepared.path!==slot.day.replaceAll('-','/')+'-nflverse.json')throw Error('P0_DIGEST_SLOT_IDENTITY_INVALID');
 const path=prepared.path,body=JSON.stringify(r,null,2)+'\n',root='https://api.github.com/repos/'+REPO;
 const headers={Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28',Authorization:'Bearer '+token,'User-Agent':'BETQ-p0-digest-anchor','Content-Type':'application/json'};
 const sha=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
 const api=async(p,{method='GET',data,allowMissing=false}={})=>{
  const response=await fetchImpl(root+p,{method,headers,body:data===undefined?undefined:JSON.stringify(data),redirect:'error',signal:AbortSignal.timeout(15000)});
  if(allowMissing&&response.status===404)return null;
  if(!response.ok)throw Error('P0_DIGEST_GITHUB_'+(method==='GET'?'READ_':'WRITE_')+response.status);
  return response.json();
 };
 const readHead=async()=>{const head=await api('/git/ref/heads/'+BRANCH);if(head.ref!=='refs/heads/'+BRANCH||head.object?.type!=='commit'||!sha(head.object.sha))throw Error('P0_DIGEST_BRANCH_UNVERIFIED');return head.object.sha;};
 const check=async(ref)=>{const item=await api('/contents/'+path+'?ref='+encodeURIComponent(ref),{allowMissing:true});if(item===null)return null;if(item.encoding!=='base64'||typeof item.content!=='string')throw Error('P0_DIGEST_UNEXPECTED_RESPONSE');return Buffer.from(item.content.replace(/\s/g,''),'base64').toString('utf8');};
 const base=await readHead(),before=await check(base);
 if(before!==null){if(before!==body)throw Error('P0_DIGEST_DATE_ALREADY_SEALED');if(await readHead()!==base||await check(BRANCH)!==body)throw Error('P0_DIGEST_REMOTE_READBACK_MISMATCH');return {alreadySealed:true,path,confirmed:true};}
 // The mutation atomically checks the exact expected head (including a rewind).
 // The file was proven absent at that immutable commit. No fallback to PUT.
 const mutation=await fetchImpl('https://api.github.com/graphql',{method:'POST',headers,redirect:'error',signal:AbortSignal.timeout(15000),body:JSON.stringify({
  query:'mutation Anchor($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }',
  variables:{input:{branch:{repositoryNameWithOwner:REPO,branchName:BRANCH},expectedHeadOid:base,message:{headline:'Anchor nflverse schedule slot '+r.slotKey},fileChanges:{additions:[{path,contents:Buffer.from(body).toString('base64')}]}}}
 })});
 if(!mutation.ok)throw Error('P0_DIGEST_GITHUB_WRITE_'+mutation.status);
 const result=await mutation.json();
 if(result.errors?.length)throw Error('P0_DIGEST_CAS_REFUSED');
 const commit=result.data?.createCommitOnBranch?.commit?.oid;
 if(!sha(commit))throw Error('P0_DIGEST_COMMIT_INVALID');
 if(await check(commit)!==body||await readHead()!==commit||await check(BRANCH)!==body)throw Error('P0_DIGEST_REMOTE_READBACK_MISMATCH');
 return {alreadySealed:false,path,confirmed:true,commit};

}
async function main(){
 if(process.env.GITHUB_REPOSITORY!==REPO||process.env.GITHUB_REF!=='refs/heads/main'||
  !['schedule','workflow_dispatch'].includes(process.env.GITHUB_EVENT_NAME))throw Error('P0_DIGEST_SCOPE_INVALID');
 const metadata=JSON.parse(process.env.P0_SLOT_METADATA||'null');
 if(!metadata)throw Error('P0_DIGEST_SLOT_METADATA_REQUIRED');
 const prepared=await prepareDigest(process.env.P0_SNAPSHOT_DIR,{runId:process.env.GITHUB_RUN_ID,runAttempt:process.env.GITHUB_RUN_ATTEMPT,metadata});
 const result=await publishSlotDigest(prepared,{token:process.env.GITHUB_TOKEN});
 console.log(JSON.stringify({...result,sha256:prepared.receipt.snapshotSha256,paidOddsRequests:0}));
}
if(process.argv[1]?.endsWith('/publish-p0-schedule-digest.mjs'))main().catch(e=>{console.error(e.message?.startsWith('P0_DIGEST_')?e.message:'P0_DIGEST_FAILURE');process.exitCode=1});
