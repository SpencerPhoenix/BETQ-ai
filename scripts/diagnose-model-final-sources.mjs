#!/usr/bin/env node
/** Read-only, no-odds source diagnosis. Never changes the evidence branch. */
import {createOfficialGameFeed} from '../src/on-demand-game.mjs';
import {NFLVERSE_SCHEDULE} from '../src/scheduled-model-ledger.mjs';
import {readBoundedText} from '../src/integrity.mjs';
const whitelist=new Set(['www.nfl.com','github.com','release-assets.githubusercontent.com']);
function safeError(e){return ['AbortError','TimeoutError'].includes(e?.name)?'TIMEOUT': e?.code==='ENOTFOUND'?'DNS_ERROR':'FETCH_OR_PARSE_FAILURE';}
export async function diagnose({fetchImpl=fetch,clock=Date.now,weeks=[11,12],season=2026}={}){
 const calls=[],wrapped=async(url,opts={})=>{
  const host=new URL(url).hostname;
  if(!whitelist.has(host))throw Error('UNEXPECTED_HOST');
  const t=clock();
  try{
   const response=await fetchImpl(url,{...opts,credentials:'omit',redirect:opts.redirect??'follow'});
   calls.push({host,path:new URL(url).pathname,method:'GET',status:response.status,contentType:response.headers.get('content-type')?.split(';')[0]??null,elapsedMs:Math.max(0,clock()-t)});
   return response;
  }catch(e){calls.push({host,path:new URL(url).pathname,method:'GET',status:null,error:safeError(e),elapsedMs:Math.max(0,clock()-t)});throw e;}
 };
 const feed=createOfficialGameFeed({fetchImpl:wrapped,clock});
 const official=[];
 for(const week of weeks){
  const r=await feed.getWeek(season,week);
  official.push({week,available:r.available,reason:r.reason||null,games:r.available?r.receipt.games.length:null,finalGames:r.available?r.receipt.games.filter(g=>g.final).length:null});
 }
 let nflverse={available:false,reason:'NOT_CHECKED'};
 try{
  const res=await wrapped(NFLVERSE_SCHEDULE,{signal:AbortSignal.timeout(15000)});
  if(!res.ok)throw Error('HTTP_'+res.status);
  const csv=await readBoundedText(res,12000000);
  nflverse={available:csv.startsWith('game_id,')||csv.includes('game_id,'),bytes:Buffer.byteLength(csv),reason:null};
  if(!nflverse.available)nflverse.reason='CSV_HEADER_UNRECOGNIZED';
 }catch(e){nflverse={available:false,reason:/^HTTP_\d+$/.test(e.message)?e.message:safeError(e)};}
 return {schema:1,kind:'SETTLEMENT_SOURCE_DIAGNOSIS',season,weeks,official,nflverse,calls,noOdds:true,ledgerWrites:0,providerCredits:0};
}
if(process.argv[1]?.endsWith('/diagnose-model-final-sources.mjs')){
 diagnose().then(r=>{console.log(JSON.stringify(r));if(!r.official.every(x=>x.available)||!r.nflverse.available)process.exitCode=0;}).catch(e=>{console.error(JSON.stringify({kind:'DIAGNOSIS_FAILED',reason:safeError(e)}));process.exitCode=1;});
}
