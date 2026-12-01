import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {emptyModelLedger} from '../src/scheduled-model-ledger.mjs';
import {createReadClient,probeLedger,sanitizedHttp} from '../scripts/p0-live-readiness.mjs';

const A='a'.repeat(40),B='b'.repeat(40),C='c'.repeat(40),D='d'.repeat(40);
const ledgerText=JSON.stringify(emptyModelLedger('2026-11-17T09:46:08.832Z'))+'\n';
function mock({head=A,second=A,status=200,invalid=false}={}){
 let count=0,paths=[];
 const responses={
  ['/git/commits/'+A]:{tree:{sha:B}},
  ['/git/trees/'+B]:{truncated:false,tree:[{path:invalid?'unexpected.json':'ledger.json',type:'blob',mode:'100644',sha:C}]},
  ['/git/blobs/'+C]:{encoding:'base64',size:Buffer.byteLength(ledgerText),content:Buffer.from(ledgerText).toString('base64')}
 };
 const fetchImpl=async(url,opts)=>{
  const path=url.replace('https://api.github.com/repos/SpencerPhoenix/BETQ-ai','');paths.push({path,opts});
  if(status!==200)return new Response(JSON.stringify({message:'forbidden'}),{status,headers:{'x-github-request-id':'AA12:BB34','x-ratelimit-remaining':'0'}});
  const data=path==='/git/ref/heads/evidence/model-only-scheduled'?{ref:'refs/heads/evidence/model-only-scheduled',object:{type:'commit',sha:++count===1?head:second}}:responses[path];
  if(!data)throw new Error('UNEXPECTED_PATH '+path);
  return new Response(JSON.stringify(data),{status:200,headers:{'content-type':'application/json'}});
 };
 return {fetchImpl,paths};
}
test('read-only client rejects missing token',()=>assert.throws(()=>createReadClient({}),/READ_TOKEN_REQUIRED/));
test('read-only client rejects writes and unapproved endpoints',async()=>{
 const x=mock();const get=createReadClient({token:'test-token',fetchImpl:x.fetchImpl});
 await assert.rejects(get('/git/refs'),/READ_PATH_NOT_ALLOWED/);
 assert.equal(x.paths.length,0);
});
test('successful probe validates ledger and stable SHA',async()=>{
 const x=mock(),result=await probeLedger({token:'test-token',fetchImpl:x.fetchImpl});
 assert.equal(result.headSha,A);assert.equal(result.headStable,true);
 assert.equal(result.ledgerSha256,createHash('sha256').update(ledgerText).digest('hex'));
 assert.equal(result.marketRequests,0);
 assert.equal(x.paths.length,5);
 assert.ok(x.paths.every(y=>y.opts.method==='GET'&&y.opts.headers.Authorization==='Bearer test-token'));
});
test('refusing changed branch head',async()=>{await assert.rejects(probeLedger({token:'x',fetchImpl:mock({second:D}).fetchImpl}),/READ_HEAD_CHANGED/);});
test('refusing branch with unexpected file',async()=>{await assert.rejects(probeLedger({token:'x',fetchImpl:mock({invalid:true}).fetchImpl}),/READ_BRANCH_NOT_LEDGER_ONLY/);});
test('403 diagnostic is sanitized',async()=>{
 const x=mock({status:403});
 await assert.rejects(probeLedger({token:'secret-token',fetchImpl:x.fetchImpl}),e=>{
  assert.equal(e.message,'GITHUB_READ_403');
  assert.equal(e.diagnostic.requestId,'AA12:BB34');
  assert.equal(e.diagnostic.classification,'UNKNOWN_403');
  assert.equal(JSON.stringify(e.diagnostic).includes('secret-token'),false);
  return true;
 });
});
test('sanitizer refuses malicious request metadata',()=>{
 const result=sanitizedHttp({status:403,headers:new Headers({'x-github-request-id':'bad\n value'})});
 assert.equal(result.requestId,null);
});
