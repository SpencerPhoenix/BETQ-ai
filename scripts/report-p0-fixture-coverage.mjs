#!/usr/bin/env node
/** Read-only official fixture coverage; only observed weeks are quantified. */
import {readFile,appendFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createOfficialGameFeed,discoveryWeeks} from '../src/on-demand-game.mjs';
import {reconcileFixtureCoverage} from '../src/p0-fixture-coverage.mjs';
const now=Date.now();
const {season,weeks:hint}=discoveryWeeks(now);
const weeks=[...new Set([Math.max(1,hint[0]-1),...hint])].filter(w=>w<=18).sort((a,b)=>a-b);
const ledgerPath=join(process.env.RUNNER_TEMP||'/tmp','betq-preflight','ledger.json');
const ledger=JSON.parse(await readFile(ledgerPath,'utf8'));
const feed=createOfficialGameFeed(),receipts=[],sourceFailures=[];
for(const week of weeks){
 const read=await feed.getWeek(season,week);
 if(read.available)receipts.push(read.receipt);
 else sourceFailures.push({week,reason:read.reason||'OFFICIAL_SOURCE_UNAVAILABLE'});
}
const report=reconcileFixtureCoverage({receipts,ledger,season,weeks,asOf:new Date().toISOString(),sourceFailures});
console.log(JSON.stringify({schema:report.schema,season,weeks,inventoryComplete:report.inventoryComplete,
 expectedFixtures:report.expectedFixtures,deadlinePassedEligible:report.deadlinePassedEligible,prePolicyEligible:report.prePolicyEligible,postPolicyEligible:report.postPolicyEligible,
 custodyConfirmed:report.custodyConfirmed,captureCoverage:report.captureCoverage,
 missingWeeks:report.missingWeeks,sourceFailures:report.sourceFailures,orphanLedger:report.orphanLedger,
 unresolved:report.unresolved.map(x=>({gameId:x.gameId,captureState:x.captureState,reason:x.reason})),
 dataVintage:report.coverageInterpretation,ledgerModified:false,paidRequests:0}));
if(process.env.GITHUB_STEP_SUMMARY)await appendFile(process.env.GITHUB_STEP_SUMMARY,
 '\n## P0 independent fixture coverage (descriptive)\n\n'+
 `- Scope: ${season}, weeks ${weeks.join(', ')}\n- Official fixtures observed: ${report.expectedFixtures}\n- Deadline-passed fixtures: ${report.deadlinePassedEligible}\n- Custody-confirmed: ${report.custodyConfirmed}\n- Inventory complete: ${report.inventoryComplete}\n- Coverage: ${report.captureCoverage===null?'WITHHELD':(100*report.captureCoverage).toFixed(2)+'%'}\n- Historical as-of coverage independently certified: NO\n- Unresolved rows: ${report.unresolved.length}\n\n`+
 '| Fixture | Kickoff UTC | Schedule | Capture | Reason |\n|---|---|---|---|---|\n'+
 report.rows.map(x=>`| ${x.gameId} | ${x.kickoff} | ${x.scheduleState} | ${x.captureState} | ${x.reason||'—'} |`).join('\n')+'\n');
if(!report.inventoryComplete)process.exitCode=1;
