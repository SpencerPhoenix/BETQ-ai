#!/usr/bin/env node
/** P0 live read-only readiness probe. No odds, no model capture, no publication. */
import {createHash} from 'node:crypto';
import {writeFile,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {validateModelLedger} from '../src/scheduled-model-ledger.mjs';

export const BRANCH='evidence/model-only-scheduled';
const PREFIX='https://api.github.com/repos/SpencerPhoenix/BETQ-ai';
const SHA40=/^[a-f0-9]{40}$/;
const SHA64=/^[a-f0-9]{64}$/;
const MAX=8*1024*1024;
const fail=(code)=>{throw new Error(code);};

export function sanitizedHttp(response){
 const h=response.headers;
 const safe=(key)=>{const value=h.get(key);return value&&/^[a-zA-Z0-9 .:_-]{1,120}$/.test(value)?value:null;};
 return {status:response.status,requestId:safe('x-github-request-id'),rateLimitRemaining:safe('x-ratelimit-remaining'),rateLimitReset:safe('x-ratelimit-reset'),retryAfter:safe('retry-after'),classification:response.status===403?'UNKNOWN_403':response.status===429?'RATE_LIMIT':response.status===401?'UNAUTHORIZED':'HTTP_ERROR'};
}
export function createReadClient({token,fetchImpl=fetch}={}){
 if(!token||typeof token!=='string')fail('READ_TOKEN_REQUIRED');
 return async function get(path){
  if(!/^\/(git\/ref\/heads\/evidence\/model-only-scheduled|git\/commits\/[a-f0-9]{40}|git\/trees\/[a-f0-9]{40}|git\/blobs\/[a-f0-9]{40})$/.test(path))fail('READ_PATH_NOT_ALLOWED');
  const response=await fetchImpl(PREFIX+path,{method:'GET',redirect:'error',signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'BETQ-P0-readiness'}});
  if(!response.ok){const info=sanitizedHttp(response);const error=new Error('GITHUB_READ_'+info.status);error.diagnostic=info;throw error;}
  const bytes=await response.arrayBuffer();
  if(bytes.byteLength>MAX*2)fail('READ_RESPONSE_TOO_LARGE');
  return JSON.parse(new TextDecoder().decode(bytes));
 };
}
export async function probeLedger({token,fetchImpl=fetch,at=new Date().toISOString(),exportDir=null}={}){
 const get=createReadClient({token,fetchImpl});
 const ref=await get('/git/ref/heads/'+BRANCH);
 const head=ref?.object?.sha;
 if(ref?.ref!=='refs/heads/'+BRANCH||ref?.object?.type!=='commit'||!SHA40.test(head||''))fail('READ_HEAD_INVALID');
 const commit=await get('/git/commits/'+head),treeSha=commit?.tree?.sha;
 if(!SHA40.test(treeSha||''))fail('READ_COMMIT_INVALID');
 const tree=await get('/git/trees/'+treeSha);
 if(tree?.truncated||!Array.isArray(tree?.tree)||tree.tree.length!==1||tree.tree[0].path!=='ledger.json'||tree.tree[0].type!=='blob'||tree.tree[0].mode!=='100644'||!SHA40.test(tree.tree[0].sha))fail('READ_BRANCH_NOT_LEDGER_ONLY');
 const blob=await get('/git/blobs/'+tree.tree[0].sha);
 if(blob?.encoding!=='base64'||typeof blob.content!=='string'||!Number.isSafeInteger(blob.size)||blob.size<0||blob.size>MAX)fail('READ_BLOB_INVALID');
 const encoded=blob.content.replace(/\s/g,'');
 if(!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded))fail('READ_BLOB_INVALID');
 const bytes=Buffer.from(encoded,'base64');
 if(bytes.length!==blob.size||bytes.toString('base64')!==encoded)fail('READ_BLOB_INVALID');
 const decoded=bytes.toString('utf8');
 if(!Buffer.from(decoded,'utf8').equals(bytes))fail('READ_BLOB_INVALID');
 const ledger=validateModelLedger(JSON.parse(decoded));
 // Second head read is mandatory: never claim stable if the branch moved during prefetch.
 const second=await get('/git/ref/heads/'+BRANCH);
 if(second?.object?.sha!==head)fail('READ_HEAD_CHANGED');
 const sha256=createHash('sha256').update(bytes).digest('hex');
 if(!SHA64.test(sha256))fail('READ_DIGEST_INVALID');
 if(exportDir){
  // Keep the exact verified bytes; the downstream publisher independently verifies the branch head.
  await mkdir(exportDir,{recursive:true});
  const ledgerPath=join(exportDir,'ledger.json');
  await writeFile(ledgerPath,bytes,{flag:'wx',mode:0o600});
  await writeFile(ledgerPath+'.publication-checkpoint.json',JSON.stringify({repository:'SpencerPhoenix/BETQ-ai',branch:BRANCH,sha:head}),{flag:'wx',mode:0o600});
  await writeFile(join(exportDir,'readiness-manifest.json'),JSON.stringify({schema:1,sourceCommit:head,ledgerSha256:sha256,bytes:bytes.length,checkedAt:at,releaseSha:process.env.BETQ_MODEL_ONLY_RELEASE_SHA||null})+'\n',{flag:'wx',mode:0o600});
 }
 const counts={events:ledger.events.length,artifacts:Object.keys(ledger.artifacts).length,custody:ledger.events.filter(x=>x.type==='CUSTODY').length,finals:ledger.events.filter(x=>x.type==='FINAL').length};
 return {schema:1,stage:'READ_ONLY_PREFLIGHT',checkedAt:at,branch:BRANCH,headSha:head,ledgerSha256:sha256,...counts,headStable:true,readOnly:true,marketRequests:0,publicationPerformed:false,productionChanged:false};
}
export async function main(env=process.env){
 if(env.GITHUB_REPOSITORY!=='SpencerPhoenix/BETQ-ai')fail('REPOSITORY_MISMATCH');
 try{
  const result=await probeLedger({token:env.GITHUB_TOKEN,exportDir:env.P0_LEDGER_EXPORT_DIR||null});
  if(env.GITHUB_STEP_SUMMARY)await writeFile(env.GITHUB_STEP_SUMMARY,'### BETQ P0 live read-only probe\n\n'+Object.entries(result).map(([k,v])=>'- '+k+': '+v).join('\n')+'\n',{flag:'a'});
  console.log(JSON.stringify(result));return result;
 }catch(error){
  const diagnosis={stage:'READ_ONLY_PREFLIGHT',error:String(error.message).slice(0,100),...(error.diagnostic||{})};
  console.error(JSON.stringify(diagnosis));
  if(env.GITHUB_STEP_SUMMARY)await writeFile(env.GITHUB_STEP_SUMMARY,'### BETQ P0 read-only probe failed\n\n'+JSON.stringify(diagnosis)+'\n',{flag:'a'});
  throw error;
 }
}
if(process.argv[1]?.endsWith('/p0-live-readiness.mjs'))main().catch(()=>{process.exitCode=1;});
