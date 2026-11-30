import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const output = resolve('artifacts/port-spectrum-browser');
mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ offline: true, acceptDownloads: true, viewport: { width: 1660, height: 1050 } });
  await page.addInitScript(() => {
    window.showSaveFilePicker = undefined;
  });
  const errors = [],
    requests = [],
    workers = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    if (/^https?:/.test(request.url())) requests.push(request.url());
  });
  page.on('dialog', (dialog) => dialog.accept());
  page.on('worker', (worker) => workers.push(worker.url()));
  page.setDefaultTimeout(8000);
  await page.goto(pathToFileURL(resolve(process.argv[2] ?? 'artifacts/v1/persona-v1.html')).href);
  const button = (name, root = page) => root.getByRole('button', { name, exact: true });
  async function projectMenu(name) {
    if (!(await button(name).isVisible())) await page.getByText('工程', { exact: true }).first().click();
    await button(name).click();
  }
  const figure = page.getByRole('region', { name: '扫描与 Figure', exact: true });
  const status = (text) => figure.getByRole('status').filter({ hasText: text });
  const panel = figure.getByRole('region', { name: '端口 Figure 结果' });
  const metadata = async () => JSON.parse(await panel.locator('svg metadata').textContent());
  async function download(name, file) {
    const next = page.waitForEvent('download');
    await button(name, figure).click();
    await (await next).saveAs(join(output, file));
  }
  await projectMenu('双平行 MZM 频谱示例');
  await button('操作端口 直通 THROUGH').click();
  await button('添加频谱观察点').click();
  await status('新计算').waitFor();
  const initial = await metadata(),
    dc = (r) => r.metrics.find((x) => x.id === 'pd-dc').reading.value;
  assert.deepEqual(initial.runs[0].diagnostics, []);
  assert.ok(initial.runs[0].metrics.find((x) => x.id === 'rf-gain').reading.availability === 'available');
  assert.ok(dc(initial.runs[0]) > 0);
  assert.equal(await panel.getByLabel('显示图形').locator('option').count(), 5);
  await button('保留本次曲线作对比', figure).click();
  await figure.getByLabel('光谱横轴').selectOption('wavelength');
  await status('新计算').waitFor();
  await panel.getByLabel('显示图形').selectOption({ label: '光谱线功率 · nm · dBm' });
  await panel.getByLabel('游标采样').fill('1');
  for (const ext of ['SVG', 'PNG', 'CSV']) await download('导出 ' + ext, 'spectrum.' + ext.toLowerCase());
  assert.match(readFileSync(join(output, 'spectrum.csv'), 'utf8'), /optical-target/);
  assert.match(readFileSync(join(output, 'spectrum.svg'), 'utf8'), /nm/);
  assert.match(readFileSync(join(output, 'spectrum.png')).toString('latin1'), /iTXt/);
  await button('保存分析设置', figure).click();
  await status('新计算').waitFor();

  await figure.getByLabel('已保存分析').selectOption('bias-sweep');
  await status('新计算').waitFor();
  await download('导出 CSV', 'sweep.csv');
  const auto = figure.getByLabel(/自动更新/);
  if (await auto.isChecked()) await auto.uncheck();
  await figure.getByLabel('点数', { exact: true }).fill('150');
  await button('运行扫描', figure).click();
  await button('取消扫描', figure).click();
  await status('已取消').waitFor();
  await figure.getByLabel('点数', { exact: true }).fill('5');
  await button('运行扫描', figure).click();
  await status('新计算').waitFor();
  await figure.getByLabel('扫描维度').selectOption('two');
  const y = figure.getByLabel(/^Y 轴/).first();
  const phase = await y.locator('option').filter({ hasText: '音调 1 初相' }).getAttribute('value');
  await y.selectOption(phase);
  await figure.getByLabel(/Y 点数/).fill('3');
  await button('运行扫描', figure).click();
  await status('新计算').waitFor();
  await download('导出热力图 CSV', 'grid.csv');
  assert.match(readFileSync(join(output, 'grid.csv'), 'utf8'), /tone1Phase/);
  await figure.getByLabel('已保存分析').selectOption('ports');
  await status('新计算').waitFor();

  const saved = page.waitForEvent('download');
  await projectMenu('保存工程');
  await (await saved).saveAs(join(output, 'project.json'));
  const json = readFileSync(join(output, 'project.json'), 'utf8');
  assert.equal(JSON.parse(json).project.analyses.find((a) => a.id === 'ports').spectrum.coordinate, 'wavelength');
  assert.ok(!json.includes('voltageV'));
  await page.getByLabel('工程 JSON 文件').setInputFiles(join(output, 'project.json'));
  await page.locator('aside[aria-label="结构与器件库"]').getByText('CW 光源', { exact: true }).click();
  const property = page.locator('[data-effective-parameter="power"]');
  await property.locator('summary').click();
  const power = property.locator('input[name="value"]');
  await power.fill('3');
  await power.press('Tab');
  await property.locator('summary').filter({ hasText: '3 dBm' }).waitFor();
  await button('参数计算').click();
  await page.getByLabel('计算类别').selectOption('figure');
  await figure.getByLabel('已保存分析').selectOption('ports');
  await status('新计算').waitFor();
  await page.waitForFunction(() => {
    const node = document.querySelector('section[aria-label="端口 Figure 结果"] svg metadata');
    return node && JSON.parse(node.textContent).runs.length === 2;
  });
  const reopened = await metadata();
  assert.equal(await figure.getByLabel('光谱横轴').inputValue(), 'wavelength');
  assert.ok(Math.abs(dc(reopened.runs[0]) / dc(initial.runs[0]) - 10 ** 0.3) < 1e-9);
  assert.equal(dc(reopened.runs[1]), dc(initial.runs[0]));
  assert.deepEqual(requests, []);
  assert.deepEqual(errors, []);
  assert.ok(workers.length >= 15 && workers.every((url) => /^(blob|data):/.test(url)));
  console.log({
    chrome: browser.version(),
    workers: workers.length,
    requests,
    errors,
    dcBefore: dc(initial.runs[0]),
    dcAfter: dc(reopened.runs[0]),
  });
} finally {
  await browser.close();
}
