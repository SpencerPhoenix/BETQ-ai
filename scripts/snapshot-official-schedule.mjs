#!/usr/bin/env node
/** Daily NFL official schedule observation. Read-only, no odds, never reconstructs past source vintages. */
import {mkdir,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve,join} from 'node:path';
import {createOfficialGameFeed,discoveryWeeks} from '../src/on-demand-game.mjs';

export async function snapshotOfficialSchedule({season=new Date().getUTCFullYear(),weeks=Array.from({length:18},(_,i)=>i+1),fetchImpl=fetch,clock=Date.now}={}){
 if(!Number.isInteger(season)||season<2020||season>2100||!Array.isArray(weeks)||!weeks.length||new Set(weeks).size!==weeks.length||weeks.some(w=>!Number.isInteger(w)||w<1||w>18))throw Error('P0_SNAPSHOT_SCOPE_INVALID');
 const observations=[],failures=[],feed=createOfficialGameFeed({fetchImpl,clock});
 for(const week of weeks){
  const result=await feed.getWeek(season,week);
  if(!result.available){failures.push({week,reason:result.reason??'UNAVAILABLE'});continue;}
  const r=result.receipt;
  observations.push({season,week,sourceUrl:r.sourceUrl,observedAt:r.observedAt,
   sourcePublishedAt:r.sourcePublishedAt,sourceBodySha256:r.sourceBodySha256,
   games:r.games.map(g=>({providerGameId:g.providerGameId,gameId:g.gameId,home:g.home,away:g.away,
     kickoff:g.kickoff,gameDate:g.gameDate,status:g.scheduleStatus,neutralSite:g.neutralSite,
     final:g.final,summaryPhase:g.summaryPhase}))});
 }
 const capturedAt=new Date(clock()).toISOString();
 const discovered=discoveryWeeks(clock());
 const nearTerm=discovered.season===season?[...new Set([...discovered.weeks,Math.min(18,Math.max(...discovered.weeks)+1)])].filter(w=>weeks.includes(w)):weeks;
 const missingRequired=failures.filter(f=>nearTerm.includes(f.week));
 const out={schema:1,policy:'P0_DAILY_OFFICIAL_SCHEDULE_VINTAGE_V1',season,capturedAt,
  purpose:'SOURCE_OBSERVATION_ONLY_NOT_PROOF_OF_PREVIOUS_AS_OF_VINTAGES',
  sourceIndependentAttestation:false,fullCoverage:observations.length===weeks.length,
  requestedWeeks:weeks,nearTermRequiredWeeks:nearTerm,nearTermComplete:missingRequired.length===0,
  incompleteFutureWeeks:failures.filter(f=>!nearTerm.includes(f.week)),observations,failures,paidRequests:0,forecastReconstruction:false};
 return out;
}
export async function main(){
 const now=new Date(),dir=resolve(process.env.P0_SNAPSHOT_DIR||'audit-output/p0-schedule');
 const snapshot=await snapshotOfficialSchedule({season:now.getUTCMonth()<3?now.getUTCFullYear()-1:now.getUTCFullYear()});
 const content=JSON.stringify(snapshot,null,2)+'\n',sha256=createHash('sha256').update(content).digest('hex');
 await mkdir(dir,{recursive:true});
 await writeFile(join(dir,'official-schedule-observation.json'),content,{flag:'wx'});
 await writeFile(join(dir,'SHA256SUMS.txt'),sha256+'  official-schedule-observation.json\n',{flag:'wx'});
 const receipt={capturedAt:snapshot.capturedAt,sourceCount:snapshot.observations.length,failures:snapshot.failures,
   nearTermRequiredWeeks:snapshot.nearTermRequiredWeeks,nearTermComplete:snapshot.nearTermComplete,
   snapshotSha256:sha256,fullCoverage:snapshot.fullCoverage,paidRequests:0};
 console.log(JSON.stringify(receipt));
 if(process.env.GITHUB_STEP_SUMMARY)await writeFile(process.env.GITHUB_STEP_SUMMARY,
  '## P0 Official schedule daily source vintage\n\n'+
  '- Observed at: '+snapshot.capturedAt+'\n- Week coverage: '+snapshot.observations.length+'/'+snapshot.requestedWeeks.length+
  '\n- SHA-256: `'+sha256+'`\n- Missing weeks: '+(snapshot.failures.map(f=>f.week).join(', ')||'none')+
  '\n- Source publication time: NOT VERIFIED\n- No wagering or paid odds requests\n',{flag:'a'});
 if(!snapshot.nearTermComplete)process.exitCode=1;
}
if(process.argv[1]?.endsWith('/snapshot-official-schedule.mjs'))main().catch(e=>{console.error(JSON.stringify({kind:'P0_DAILY_SNAPSHOT_FAILED',reason:typeof e.message==='string'&&e.message.startsWith('P0_')?e.message:'SOURCE_OR_DISK_FAILURE'}));process.exitCode=1});
