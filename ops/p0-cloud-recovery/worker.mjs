import {DurableObject} from 'cloudflare:workers';
import {runTick} from './service.mjs';
import {Unsafe} from './core.mjs';
export class RecoveryCoordinator extends DurableObject {
  constructor(ctx,env){super(ctx,env);this.busy=false;}
  async fetch(request){
    if(request.method!=='POST'||new URL(request.url).pathname!=='/internal/cron')return new Response('Not found',{status:404});
    if(this.busy)return Response.json({status:'COORDINATOR_BUSY'});
    this.busy=true;
    try{
      const body=await request.json();
      const result=await runTick({storage:this.ctx.storage,env:this.env,scheduledTime:body.scheduledTime});
      // Record a small daily heartbeat; no token, signed URL, or upstream payload is logged.
      await this.ctx.storage.put('last-tick',{...result,tickAt:Date.now()});
      console.log(JSON.stringify(result));
      return Response.json(result);
    }catch(e){
      const result={status:'FAIL_CLOSED',error:e instanceof Unsafe?e.code:'UNEXPECTED_FAILURE',tickAt:Date.now(),paidRequests:0};
      await this.ctx.storage.put('last-tick',result).catch(()=>{});
      console.error(JSON.stringify(result));
      return Response.json(result,{status:503});
    }finally{this.busy=false;}
  }
}
export default {
  async scheduled(controller,env,ctx){
    // All modes use the same object identity, so reservations and canary proof survive deploys.
    const stub=env.RECOVERY_COORDINATOR.get(env.RECOVERY_COORDINATOR.idFromName('betq-p0-single-authority-v1'));
    const r=await stub.fetch('https://internal.invalid/internal/cron',{method:'POST',body:JSON.stringify({scheduledTime:controller.scheduledTime})});
    if(!r.ok)throw Error('RECOVERY_TICK_FAILED');
  },
  async fetch(){return new Response('Not found',{status:404});}
};
