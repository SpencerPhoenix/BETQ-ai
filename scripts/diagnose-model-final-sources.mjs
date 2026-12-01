#!/usr/bin/env node
/** Read-only, no-odds source diagnosis. Never changes the evidence branch. */
import {createOfficialGameFeed} from '../src/on-demand-game.mjs';
import {NFLVERSE_SCHEDULE} from '../src/scheduled-model-ledger.mjs';
import {readBoundedText} from '../src/integrity.mjs';
import {parseCsv,cleanGames} from '../src/nfl-elo.mjs';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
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
 const official=[],officialById=new Map();
 for(const week of weeks){
  const r=await feed.getWeek(season,week);
  if(r.available)for(const game of r.receipt.games)officialById.set(game.gameId,game);
  official.push({week,available:r.available,reason:r.reason||null,games:r.available?r.receipt.games.length:null,finalGames:r.available?r.receipt.games.filter(g=>g.final).length:null});
 }
 let nflverse={available:false,reason:'NOT_CHECKED'},parsedGames=[];
 try{
  const res=await wrapped(NFLVERSE_SCHEDULE,{signal:AbortSignal.timeout(15000)});
  if(!res.ok)throw Error('HTTP_'+res.status);
  const csv=await readBoundedText(res,12000000);
  const rawGames=parseCsv(csv);
  parsedGames=cleanGames(rawGames,{today:new Date(clock()).toISOString().slice(0,10)});
  nflverse={available:true,bytes:Buffer.byteLength(csv),rawRows:rawGames.length,parsedRows:parsedGames.length,reason:null};
 }catch(e){nflverse={available:false,reason:/^HTTP_\d+$/.test(e.message)?e.message:safeError(e)};}
 let comparison={checked:false,reason:'NO_LEDGER_PROVIDED'};
 if(process.env.RUNNER_TEMP&&nflverse.available){
  try{
   const ledger=JSON.parse(await readFile(join(process.env.RUNNER_TEMP,'betq-preflight','ledger.json'),'utf8'));
   const custodied=new Set(ledger.events.filter(e=>e.type==='CUSTODY').map(e=>e.gameId));
   const reservations=ledger.events.filter(e=>e.type==='RESERVED'&&custodied.has(e.gameId));
   const reviewed=reservations.filter(e=>weeks.includes(e.payload.game.week)&&Date.parse(e.payload.game.kickoff)<clock()&&clock()-Date.parse(e.payload.game.kickoff)<14*86400000);
   const problems=[];
   for(const e of reviewed){
    const a=officialById.get(e.gameId),b=parsedGames.filter(g=>g.id===e.gameId);
    if(!a)problems.push({gameId:e.gameId,reason:'OFFICIAL_GAME_MISSING'});
    else if(!a.final)problems.push({gameId:e.gameId,reason:'OFFICIAL_NOT_FINAL'});
    else if(b.length!==1||a.home!==b[0].home||a.away!==b[0].away||a.homeScore!==b[0].homeScore||a.awayScore!==b[0].awayScore||a.gameDate!==b[0].date)
     problems.push({gameId:e.gameId,reason:'RESULT_MISMATCH'});
   }
   comparison={checked:true,qualifiedForIndependentSourceClaim:false,archivedCustodiedGames:reviewed.length,matched:reviewed.length-problems.length,problems};
  }catch(e){comparison={checked:false,reason:'LOCAL_LEDGER_OR_COMPARISON_UNAVAILABLE'};}
 }
 return {schema:1,kind:'SETTLEMENT_SOURCE_DIAGNOSIS',season,weeks,official,nflverse,comparison,calls,noOdds:true,ledgerWrites:0,providerCredits:0};
}
if(process.argv[1]?.endsWith('/diagnose-model-final-sources.mjs')){
 diagnose().then(r=>{console.log(JSON.stringify(r));if(!r.official.every(x=>x.available)||!r.nflverse.available)process.exitCode=0;}).catch(e=>{console.error(JSON.stringify({kind:'DIAGNOSIS_FAILED',reason:safeError(e)}));process.exitCode=1;});
}
