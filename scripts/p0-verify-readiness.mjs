#!/usr/bin/env node
/** Fail-closed validation of a verified read-only preflight artifact before the publisher touches it. */
import {readFile,readdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve,join} from 'node:path';
const fail=s=>{throw Error('P0_PREFLIGHT_'+s)};
export async function verifyReadiness(dir,{expectedRelease,now=Date.now()}={}){
 const files=(await readdir(dir)).sort();
 if(JSON.stringify(files)!==JSON.stringify(['ledger.json','ledger.json.publication-checkpoint.json','readiness-manifest.json']))fail('FILES_INVALID');
 const [raw,checkpointRaw,manifestRaw]=await Promise.all(['ledger.json','ledger.json.publication-checkpoint.json','readiness-manifest.json'].map(p=>readFile(join(dir,p))));
 if(raw.length>8*1024*1024)fail('LEDGER_OVERSIZED');
 const [cp,m]=[JSON.parse(checkpointRaw.toString('utf8')),JSON.parse(manifestRaw.toString('utf8'))];
 if(cp.repository!=='SpencerPhoenix/BETQ-ai'||cp.branch!=='evidence/model-only-scheduled'||!/^[a-f0-9]{40}$/.test(cp.sha||''))fail('CHECKPOINT_INVALID');
 if(m.schema!==1||m.sourceCommit!==cp.sha||!Number.isSafeInteger(m.bytes)||m.bytes!==raw.length||
 m.ledgerSha256!==createHash('sha256').update(raw).digest('hex'))fail('DIGEST_MISMATCH');
 if(typeof expectedRelease!=='string'||!/^[a-f0-9]{40}$/.test(expectedRelease)||m.releaseSha!==expectedRelease)fail('RELEASE_MISMATCH');
 const at=Date.parse(m.checkedAt);
 if(!Number.isFinite(at)||at>now+1500||now-at>12*60000)fail('TOO_OLD');
 return {valid:true,headSha:cp.sha,sha256:m.ledgerSha256};
}
if(process.argv[1]?.endsWith('/p0-verify-readiness.mjs')){
 const [dir,...extra]=process.argv.slice(2);
 if(!dir||extra.length)throw Error('Expected artifact directory');
 verifyReadiness(resolve(dir),{expectedRelease:process.env.BETQ_MODEL_ONLY_RELEASE_SHA}).then(v=>console.log(JSON.stringify(v))).catch(e=>{console.error(e.message);process.exitCode=1});
}
