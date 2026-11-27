// Bounded work queue: retain input order, drain cancelled work before rejecting.
async function concurrent(items,worker,{signal,state={limit:2},maxWorkers}={}){
  const stop=new AbortController(),taskSignal=AbortSignal.any([stop.signal,...(signal?[signal]:[])]);
  const results=new Array(items.length);let next=0,error;
  const poolSize=Math.max(1,Math.min(8,Number(maxWorkers)||state.limit||2));
  async function lane(laneIndex){
    while(!taskSignal.aborted){
      if(laneIndex>=Math.max(1,state.limit))return;
      const index=next++;if(index>=items.length)return;
      try{results[index]=await worker(items[index],index,taskSignal);}
      catch(failure){if(!error)error=failure;stop.abort();return;}
    }
  }
  await Promise.allSettled(Array.from({length:poolSize},(_,i)=>lane(i)));
  if(error)throw error;
  signal?.throwIfAborted();
  return results;
}
module.exports={concurrent};
