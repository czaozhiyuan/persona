import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const html = resolve(process.argv[2] ?? 'artifacts/v1/persona-v1.html');
const browser = await chromium.launch({channel:'chrome'});
try {
  const page = await browser.newPage({offline:true});
  const requests = [], failures = [], workerUrls = [];
  page.on('request',r=>{ if (/^https?:/.test(r.url())) requests.push(r.url()); });
  page.on('pageerror',e=>failures.push(e.message));
  page.on('worker',worker=>workerUrls.push(worker.url()));
  page.on('dialog',dialog=>dialog.accept());
  await page.goto(pathToFileURL(html).href);
  const project = {id:'offline-spectrum',name:'离线频谱测试',rootModuleDefinitionId:'root',
    componentDefinitions:[{kind:'component',id:'source',name:'光源',ports:[{id:'out',type:'OPTICAL',direction:'out'}]}],
    moduleDefinitions:[{kind:'module',id:'root',name:'系统',ports:[],instances:[{id:'laser',name:'光源',definitionId:'source'}]}]};
  await page.getByLabel('工程 JSON 文件').setInputFiles({name:'snapshot.json',mimeType:'application/json',
    buffer:Buffer.from(JSON.stringify({format:'persona-project',schemaVersion:2,project}))});
  const result = await page.evaluate(async () => {
    // B2 is a store API. Reach the mounted Workbench prop without adding a production debug global or UI.
    const root=document.getElementById('root'), key=Object.keys(root).find(k=>k.startsWith('__reactContainer$'));
    function mountedStore() {
      const pending=[root[key].stateNode.current];
      while(pending.length) {
        const fiber=pending.pop(), store=fiber.memoizedProps?.store;
        if(store?.getSnapshot().project.id==='offline-spectrum') return store;
        if(fiber.child) pending.push(fiber.child);
        if(fiber.sibling) pending.push(fiber.sibling);
      }
    }
    for(let i=0;i<120 && !mountedStore();i++) await new Promise(r=>requestAnimationFrame(r));
    const store=mountedStore();
    if(!store) throw Error('Imported Workbench store unavailable');
    const snapshot=store.getSnapshot(), endpoint={instancePath:['laser'],portId:'out'};
    const signal={type:'OPTICAL',reference:{plane:'laser output'},fields:[{carrierHz:193e12,polarization:'x',
      coherenceId:'laser',lines:[{frequencyHz:0,amplitude:{re:Math.sqrt(.001),im:0}}]}]};
    const request={sources:[{endpoint,signal}],observations:[endpoint,endpoint]};
    const good=await store.spectrum.run(request);
    const unsupported=await store.spectrum.run(request,'unknown-catalog');
    const pending=store.spectrum.run(request); store.spectrum.cancel();
    const cancelled=await pending;
    return {good,unsupported,cancelled,unchanged:store.getSnapshot()===snapshot};
  });
  assert.equal(result.good.status,'done',JSON.stringify(result.good));
  assert.deepEqual(result.good.result.diagnostics,[]);
  assert.equal(result.good.result.devices.length,1);
  assert.equal(result.good.result.devices[0].modelId,'explicit-output-source');
  assert.equal(result.good.result.observations.length,2);
  for (const sample of result.good.result.observations) assert.ok(Math.abs(sample.signal.fields[0].lines[0].amplitude.re**2-.001)<1e-12);
  assert.equal(result.unsupported.status,'failed'); assert.match(result.unsupported.reason,/版本/);
  assert.equal(result.cancelled.status,'cancelled'); assert.equal(result.unchanged,true);
  assert.ok(workerUrls.length>=2 && workerUrls.every(url=>/^(blob|data):/.test(url)));
  assert.deepEqual(requests,[]); assert.deepEqual(failures,[]);
  console.log(JSON.stringify({chrome:browser.version(),html,observations:2,powerW:.001,workers:workerUrls.length,requests,failures}));
} finally { await browser.close(); }
