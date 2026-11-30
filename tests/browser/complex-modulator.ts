import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { builtInDefinitions } from '../../src/library/v1/built-in';
import { parseProjectJson, serializeProjectJson } from '../../src/storage/v1/project-json';
import type { ComponentDefinition, Project } from '../../src/model/v1/types';
import { nestedModulator } from '../v1/fixtures/nested-modulator';

const fixed = (value: number) => ({ kind: 'fixed' as const, value });
const ids = ['library-laser', 'library-mzm'];
const project: Project = {
  id: 'field-figure', name: 'Modulator field', rootModuleDefinitionId: 'root',
  componentDefinitions: builtInDefinitions.filter(d => ids.includes(d.id)) as ComponentDefinition[],
  moduleDefinitions: [{
    kind: 'module', id: 'root', name: 'root', ports: [], instances: [
      { id: 'laser', name: 'CW', definitionId: ids[0], parameterOverrides: { power: fixed(0) } },
      { id: 'mod', name: 'MZM', definitionId: ids[1], parameterOverrides: { intrinsicLoss: fixed(0) } }],
    connections: [{ id: 'cw', from: { instanceId: 'laser', portId: 'OPT_OUT' }, to: { instanceId: 'mod', portId: 'LASER_IN' } }]
  }]
};
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ offline: true }), observed: string[] = [], failures: string[] = [], requests: string[] = [];
  page.on('worker', w => observed.push(w.url())); page.on('pageerror', e => failures.push(e.message));
  page.on('request', r => { if (/^https?:/.test(r.url())) requests.push(r.url()) }); page.on('dialog', d => d.accept());
  await page.goto(pathToFileURL(resolve(process.argv[2] ?? 'artifacts/v1/persona-v1.html')).href);
  async function open(json: string) {
    await page.getByLabel('工程 JSON 文件').setInputFiles({ name: 'field.json', mimeType: 'application/json', buffer: Buffer.from(json) });
    await page.getByRole('button', { name: '参数计算', exact: true }).click(); await page.getByLabel('计算类别').selectOption('figure');
  }
  await open(serializeProjectJson(project));
  page.setDefaultTimeout(6500);
  const panel = page.getByRole('region', { name: '扫描与 Figure', exact: true }), label = (name: string) => panel.getByLabel(new RegExp('^' + name));
  await label('分析模型').selectOption('modulator-field/1');
  async function selectContaining(name: string, text: string) {
    const select = label(name), option = select.locator('option').filter({ hasText: text }).first();
    await select.selectOption(await option.getAttribute('value') ?? '');
  }
  await selectContaining('观测光端口 · 平均光功率', 'mod:OPT_OUT');
  await selectContaining('X 轴', '臂间偏置');
  await label('采样方式').selectOption('list');
  await label('X 列表').fill('0,90,180');
  async function run() {
    await panel.getByRole('button', { name: '运行扫描' }).click();
    await panel.getByRole('status').filter({ hasText: '新计算' }).waitFor();
    const download = page.waitForEvent('download'); await panel.getByRole('button', { name: '导出 CSV', exact: true }).click();
    const stream = await (await download).createReadStream(); assert.ok(stream);
    let csv = ''; for await (const chunk of stream) csv += chunk;
    const values = csv.split(/\r?\n/).filter(r => r.includes('"field-power"')).map(r => Number(r.split('","')[13]));
    assert.equal(values.length, 3);[.001, .0005, 0].forEach((v, i) => assert.ok(Math.abs(v - values[i]) < 1e-14));
    return values;
  }
  await run(); await panel.getByRole('button', { name: '保存分析设置', exact: true }).click();
  const event = page.waitForEvent('download'); await page.getByRole('button', { name: '保存工程', exact: true }).click();
  const savedStream = await (await event).createReadStream(); assert.ok(savedStream);
  let saved = ''; for await (const chunk of savedStream) saved += chunk;
  assert.equal(parseProjectJson(saved).analyses![0].modelId, 'modulator-field'); await open(saved);
  const values = await run();
  await open(serializeProjectJson(nestedModulator()));
  await label('已保存分析').selectOption('order');
  await panel.getByRole('button', { name:'运行扫描' }).click();
  await panel.getByRole('status').filter({hasText:'新计算'}).waitFor();
  const csvDownload = page.waitForEvent('download');
  await panel.getByRole('button',{name:'导出 CSV',exact:true}).click();
  const csvStream = await (await csvDownload).createReadStream(); assert.ok(csvStream);
  let evidence = '';
  for await (const chunk of csvStream) evidence += chunk;
  const rows = evidence.split(/\r?\n/).filter(r=>r.includes('"field-power"')).map(r=>r.split('","'));
  assert.deepEqual(rows.map(r=>r[14]),['missing','missing','numerical-failure','ok','numerical-failure','ok','ok','ok']);
  assert.match(rows[2][15],/未收敛.*0\.0006704.*目标 1e-12 W/);
  assert.equal(rows[2][15],rows[4][15]);
  for (const i of [3,5,6,7]) assert.ok(Math.abs(Number(rows[i][13])-.001)<1e-12);
  assert.ok(observed.length >= 8 && observed.every(u => /^(blob|data):/.test(u)));
  assert.deepEqual(requests, []); assert.deepEqual(failures, []);
  console.log(JSON.stringify({ chrome: browser.version(), powerW: values, workers: observed.length, requests, failures }));
} finally { await browser.close() }
