import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Project } from '../../src/model/v1/types';
import { createProjectStore } from '../../src/state/v1/project-store';
import type { SpectrumCommand, SpectrumReply } from '../../src/engine/v1/spectrum-protocol';
import type { SpectrumRequest, SpectrumRun } from '../../src/engine/v1/spectrum-device';

const project: Project = {id:'job',name:'job',rootModuleDefinitionId:'root',
  componentDefinitions:[{id:'d',kind:'component',name:'source',ports:[{id:'p',direction:'out',type:'RF'}],
    parameters:[{kind:'numeric',id:'gain',name:'Gain',unit:'ratio',valueKind:'fixed',overridable:true}]}],
  moduleDefinitions:[{id:'root',kind:'module',name:'root',ports:[],instances:[{id:'s',name:'source',definitionId:'d'}]}]};
const endpoint = {instancePath:['s'],portId:'p'};
const request: SpectrumRequest = {observations:[endpoint],sources:[{endpoint,
  signal:{type:'RF',reference:{plane:'loaded',impedanceOhm:50},lines:[]}}]};
const result: SpectrumRun = {devices:[],observations:[],diagnostics:[]};
class TestWorker {
  onmessage: Worker['onmessage'] = null;
  onerror: Worker['onerror'] = null;
  onmessageerror: Worker['onmessageerror'] = null;
  terminated = 0;
  command!: SpectrumCommand;
  postMessage(command:SpectrumCommand) { this.command = structuredClone(command); }
  terminate() { this.terminated++; }
  queue(message:SpectrumReply) {
    const callback = this.onmessage;
    return () => callback?.call(this as unknown as Worker,new MessageEvent('message',{data:message}));
  }
}

test('task, revision and catalog version must match; edit/delete/open/cancel clear results and release workers',async()=>{
  const workers: TestWorker[]=[];
  const store=createProjectStore(project,()=>{const w=new TestWorker();workers.push(w);return w;});
  const launch=()=>{const finished=store.spectrum.run(request), worker=workers.at(-1)!, job=worker.command.job;
    return {finished,worker,job,late:worker.queue({job,status:'done',result})};};
  const first=launch();
  store.setView('physical');
  const running={status:'running' as const,job:first.job,progress:{completed:1,total:2,
    device:{instancePath:['s'],status:'computed' as const}}};
  first.worker.queue(running)();
  for(const changed of [{modelVersion:'other'},{taskId:42},{revision:99}]) {
    first.worker.queue({status:'done',job:{...first.job,...changed},result})();
    assert.deepEqual(store.spectrum.getSnapshot(),running);
  }
  assert.ok(store.commit(p=>({...p,instanceSettings:[{instancePath:['s'],parameterOverrides:{gain:{kind:'fixed',value:2}}}]})).ok);
  assert.equal((await first.finished).status,'cancelled');
  const second=launch(); assert.ok(second.job.revision>first.job.revision);
  first.late(); assert.equal(store.spectrum.getSnapshot().status,'running');
  const third=launch(); assert.equal((await second.finished).status,'cancelled');
  second.late(); third.late(); assert.equal((await third.finished).status,'done');
  assert.equal(store.spectrum.getSnapshot().status,'done');
  assert.ok(store.commit(p=>({...p,instanceSettings:[],moduleDefinitions:p.moduleDefinitions.map(m=>({...m,instances:[]}))})).ok);
  assert.equal(store.spectrum.getSnapshot().status,'idle');
  const old=launch(); assert.ok(store.replaceProject({...project,id:'new'}).ok);
  old.late(); assert.equal((await old.finished).status,'cancelled'); assert.equal(store.spectrum.getSnapshot().status,'idle');
  const last=launch(); store.spectrum.cancel(); last.late(); assert.equal((await last.finished).status,'cancelled');
  assert.ok(workers.every(w=>w.terminated===1 && !w.onmessage && !w.onerror && !w.onmessageerror));
  assert.equal(store.getSnapshot().canUndo,false);
});

test('worker error, message error, time limit and startup failure release the active task',async()=>{
  const worker=new TestWorker(),store=createProjectStore(project,()=>worker);
  for (const error of ['onerror','onmessageerror'] as const) {
    const promise=store.spectrum.run(request);
    (worker[error] as ((e:{message:string})=>void))({message:'broken'});
    assert.equal((await promise).status,'failed');
  }
  assert.equal((await store.spectrum.run({...request,limits:{maxRunMs:5}})).status,'failed');
  assert.equal(worker.terminated,3);
  const bad=createProjectStore(project,()=>{throw Error('denied');});
  const failed=await bad.spectrum.run(request);
  assert.equal(failed.status,'failed'); assert.equal(failed.reason,'denied');
  assert.equal(store.getSnapshot().canUndo,false);
});
