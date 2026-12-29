#!/usr/bin/env node
// P0_COLLECTOR_WINDOW_V1 — runner waits before downloading the fresh ledger.
import {scopeFromEnv,waitForWindow} from '../src/model-collector-window.mjs';
try{
 const scope=scopeFromEnv();
 await waitForWindow(scope);
 console.log(JSON.stringify({status:scope?'SCOPED_WINDOW_OPEN':'UNSCOPED_LEGACY',fixtureIds:scope?.windows.map(w=>w.gameId)??[],observedAt:new Date().toISOString()}));
}catch(e){console.error(/^P0_WINDOW_/.test(e.message)?e.message:'P0_WINDOW_PREFLIGHT_FAILED');process.exitCode=1;}
