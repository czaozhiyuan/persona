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
  assert.ok(initial.series.length === 2 && initial.series.every((s) => s.label.startsWith('当前')));
  await download('导出 CSV', 'initial.csv');
  assert.ok(!readFileSync(join(output, 'initial.csv'), 'utf8').includes('"comparison",'));
  await button('保留本次曲线作对比', figure).click();
  async function verifyOverlay(coordinate, unit, file) {
    await figure.getByLabel('光谱横轴').selectOption(coordinate);
    await status('新计算').waitFor();
    await panel.getByLabel('显示图形').selectOption({ label: '光谱线功率 · ' + unit + ' · dBm' });
    const m = await metadata();
    assert.deepEqual(
      m.runs.map((r) => r.analysis.spectrum.coordinate),
      [coordinate, 'offset']
    );
    assert.deepEqual(
      m.series.map((s) => [s.label.split(' ')[0], s.xUnit]),
      [
        ['当前', unit],
        ['当前', unit],
        ['对比', unit],
        ['对比', unit],
      ]
    );
    await download('导出 CSV', file);
    const rows = readFileSync(join(output, file), 'utf8')
      .trim()
      .split(/\r?\n/)
      .slice(1)
      .map((line) => line.slice(1, -1).split('","'));
    for (const role of ['current', 'comparison']) {
      const records = rows.filter((r) => r[0] === role && r[1].includes('THROUGH'));
      assert.ok(records.length > 2 && records.every((r, i) => r[4] === unit && (!i || +r[3] > +records[i - 1][3])));
    }
    const select = panel.getByLabel('游标曲线');
    await select.selectOption({ index: 2 });
    await panel.getByLabel('游标采样').fill('1');
    const historical = rows.filter((r) => r[0] === 'comparison' && r[1].includes('THROUGH'))[1];
    const label = await panel.getByLabel('游标采样').locator('..').innerText();
    assert.ok(label.includes(Number((+historical[3]).toPrecision(7)) + ' ' + unit), label);
    return rows.filter((r) => r[0] === 'comparison' && r[1].includes('THROUGH'));
  }
  const thz = await verifyOverlay('absolute', 'THz', 'absolute.csv');
  const nm = await verifyOverlay('wavelength', 'nm', 'wavelength.csv');
  assert.equal(thz.length, nm.length);
  assert.ok(Math.abs(+thz[0][3] * +nm.at(-1)[3] - 299792.458) < 1e-8);
  assert.equal(thz[0][5], nm.at(-1)[5]);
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

  await figure.getByLabel('已保存分析').selectOption('bias-sweep');
  await figure.getByLabel('观察指标 1').selectOption('optical-target');
  const selectPort = async (i, id) => {
    const port = figure.getByLabel('观察端口 ' + i);
    await port.selectOption(
      await port
        .locator('option')
        .filter({ hasText: new RegExp('ring:' + id + '$') })
        .getAttribute('value')
    );
  };
  await selectPort(1, 'THROUGH');
  await button('添加观察点', figure).click();
  await figure.getByLabel('观察指标 2').selectOption('optical-target');
  await selectPort(2, 'DROP');
  await button('运行扫描', figure).click();
  await status('新计算').waitFor();
  const scan = figure.getByRole('region', { name: 'Figure 结果', exact: true });
  const through = scan.getByRole('checkbox', { name: /THROUGH/i }),
    drop = scan.getByRole('checkbox', { name: /DROP/i });
  await through.uncheck();
  async function onlyDrop() {
    assert.equal(await through.isChecked(), false);
    assert.equal(await drop.isChecked(), true);
    const m = JSON.parse(await scan.locator('svg metadata').textContent());
    assert.equal(m.series.length, 1);
    assert.match(m.series[0].label, /DROP/i);
    await download('导出 CSV', 'drop.csv');
    const rows = readFileSync(join(output, 'drop.csv'), 'utf8').trim().split(/\r?\n/).slice(1);
    assert.ok(rows.length > 1 && rows.every((row) => row.split('","')[1].includes('DROP')));
  }
  await onlyDrop();
  await button('保存分析设置', figure).click();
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
  await verifyOverlay('wavelength', 'nm', 'restored.csv');
  await figure.getByLabel('已保存分析').selectOption('bias-sweep');
  await status('新计算').waitFor();
  await onlyDrop();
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
