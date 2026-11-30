import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const html = resolve(process.argv[2] ?? 'artifacts/v1/persona-v1.html');
const inputs = join(dirname(html), 'field');
const output = resolve('artifacts/test-results/field-examples');
mkdirSync(output, { recursive: true });
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const reference = json(join(inputs, 'reference.json'));
const projects = ['small-signal', 'times-2', 'times-4', 'times-8', 'rf-lo', 'ring', 'fiber-dsb', 'fiber-ssb'];
const example = name => json(join(inputs, name + '.json'));
const near = (a, b, limit) => assert.ok(Math.abs(a - b) <= limit, `${a} vs ${b}, tolerance ${limit}`);
const dbm = w => 10 * Math.log10(1000 * w);
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ offline: true, acceptDownloads: true, viewport: { width: 1690, height: 1020 } });
  const errors = [], requests = [], workers = [], results = [], faults = [];
  page.setDefaultTimeout(10000);
  page.on('request', r => { if (/^https?:/.test(r.url())) requests.push(r.url()); });
  page.on('pageerror', e => errors.push(e.message));
  page.on('worker', w => workers.push(w.url()));
  page.on('dialog', d => d.accept());
  await page.addInitScript(() => { window.showSaveFilePicker = undefined; });
  const figure = page.getByRole('region', { name: '扫描与 Figure', exact: true });
  const button = (name, region = figure) => region.getByRole('button', { name, exact: true });
  const status = text => figure.getByRole('status').filter({ hasText: text });
  const metadata = async () => JSON.parse(await figure.locator('[aria-label="端口 Figure 结果"] svg metadata').textContent());
  async function open(file, expanded) {
    await page.goto(pathToFileURL(html).href);
    await page.getByLabel('工程 JSON 文件').setInputFiles(file);
    if (expanded !== undefined) {
      const slider = page.getByRole('slider', { name: '模块展开深度' });
      await slider.focus();
      await slider.press(expanded ? 'End' : 'Home');
      assert.equal(await slider.inputValue(), await slider.getAttribute(expanded ? 'max' : 'min'));
      assert.ok(+await slider.getAttribute('max') > +await slider.getAttribute('min'));
    }
    await button('参数计算', page).click();
    await page.getByLabel('计算类别').selectOption('figure');
  }
  async function download(control, path) {
    const event = page.waitForEvent('download');
    await control.click();
    await (await event).saveAs(path);
  }
  function checkFixed(id, cfg, metrics) {
    assert.ok(metrics.every(m => ['available', 'log-zero'].includes(m.reading.availability)), JSON.stringify(metrics));
    const target = metrics.find(m => m.id === 'rf-target').reading.value;
    if (id === 'small-signal') near(metrics.find(m => m.id === 'rf-gain').reading.value, reference.quadratureGainDb, .01);
    if (id.startsWith('times-')) {
      const row = reference.harmonics[id.slice(6)];
      near(target, dbm(cfg.id === 'spur' ? row.spurW : row.powerW), .05);
    }
    if (id === 'rf-lo') near(target, dbm(reference.mix[cfg.spectrum.targetGHz].powerW), .05);
    if (id === 'ring') {
      for (const m of metrics.filter(m => m.id === 'rf-target')) {
        near(m.reading.value, dbm(reference.rings[0][m.endpoint.instancePath[0].slice(3)].powerW), .05);
      }
    }
    if (id === 'fiber-dsb') assert.ok(10 ** ((target - 30) / 10) / .001 < 1e-14);
    if (id === 'fiber-ssb') near(target, dbm(reference.fibers.ssb[19747115399][10].powerW), .05);
  }
  async function run(id, cfg, suffix = '') {
    await figure.getByLabel('已保存分析').selectOption(cfg.id);
    const fixed = cfg.spectrum?.view === 'fixed';
    await button(fixed ? '运行观察' : '运行扫描').click();
    await status('新计算').waitFor();
    const base = join(output, id + '-' + cfg.id + suffix);
    let metrics;
    if (fixed) {
      const meta = await metadata(), result = meta.runs[0];
      assert.equal(meta.stale, false);
      assert.equal(result.analysis.id, cfg.id);
      assert.deepEqual(result.diagnostics, []);
      metrics = result.metrics;
      checkFixed(id, cfg, metrics);
    }
    await download(button(cfg.figure.second ? '导出热力图 CSV' : '导出 CSV'), base + '.csv');
    if (id === 'rf-lo' && fixed && !suffix) {
      await figure.getByLabel('显示图形').selectOption({ label: '电压复相位 · GHz · deg' });
      await download(button('导出 CSV'), base + '-phase.csv');
    }
    if (id === 'times-4' && cfg.id === 'signal' && !suffix) {
      await download(button('导出 SVG'), base + '.svg');
      await download(button('导出 PNG'), base + '.png');
      assert.match(readFileSync(base + '.svg', 'utf8'), /<metadata>/);
      assert.match(readFileSync(base + '.png').toString('latin1'), /iTXt/);
    }
    results.push({ project: id, analysis: cfg.id, suffix, metrics });
    return metrics;
  }
  for (const id of projects) {
    const file = join(inputs, id + '.json'), project = example(id).project;
    await open(file, id === 'times-4' ? false : undefined);
    const baseline = await run(id, project.analyses[0]);
    for (const analysis of project.analyses.slice(1)) await run(id, analysis);
    if (!await button('保存工程', page).isVisible()) await page.getByText('工程', { exact: true }).first().click();
    const saved = join(output, id + '-reopened.json');
    await download(button('保存工程', page), saved);
    assert.deepEqual(json(saved).project.analyses, project.analyses);
    await open(saved, id === 'times-4' ? true : undefined);
    assert.deepEqual(await run(id, project.analyses[0], '-reopen'), baseline);
  }

  await open(join(dirname(html), 'v1-analytic-migration.json'));
  await page.getByLabel('计算类别').selectOption('links');
  await page.locator('#link-selection').selectOption('mzm-link');
  const legacyGain = Number.parseFloat(await page.locator('[data-metric="gainDb"]').first().textContent());
  near(legacyGain, reference.quadratureGainDb, .01);

  async function fault(name, id, change, expected) {
    const payload = example(id);
    change(payload.project);
    await open({ name: name + '.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(payload)) });
    await figure.getByLabel('已保存分析').selectOption(payload.project.analyses[0].id);
    await button('运行观察').click();
    await status('已完成 · 含诊断').waitFor();
    const alert = figure.getByRole('alert').filter({ hasText: expected }).first();
    await alert.waitFor();
    const meta = await metadata();
    const metric = meta.runs[0].metrics.find(m => m.id === 'rf-target');
    assert.equal(metric.reading.availability, 'unavailable', name);
    faults.push({ name, message: await alert.textContent(), result: metric.reading });
  }
  const instance = (p, id) => p.moduleDefinitions[0].instances.find(i => i.id === id);
  const set = (p, id, key, value) => { instance(p, id).parameterOverrides[key] = { kind: 'fixed', value }; };
  await fault('invalid-load', 'times-2', p => set(p, 'rf', 'impedance', 75), /outside-domain.*阻抗/);
  await fault('truncation', 'times-4', p => set(p, 'mod', 'sidebandOrder', 2), /numerical-failure.*未收敛/);
  await fault('unsupported-device', 'small-signal', p => {
    delete p.componentDefinitions.find(d => d.id === 'library-mzm').fieldModel;
  }, /unsupported.*频谱模型/);
  await fault('unknown-coherence', 'fiber-ssb', p => set(p, 'upper', 'coherenceGroup', 0), /unsupported.*(相位|相干)/);

  // Hold a real completed Worker message so a UI configuration change can overtake it deterministically.
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      set onmessage(handler) {
        super.onmessage = handler && (event => {
          if (window.holdSpectrum && event.data?.status === 'done') {
            window.heldSpectrum = () => handler.call(this, event);
          } else handler.call(this, event);
        });
      }
    };
  });
  await open(join(inputs, 'times-2.json'));
  const cfg = example('times-2').project.analyses[0];
  await run('times-2', cfg, '-before-stale');
  await page.evaluate(() => { window.holdSpectrum = true; });
  await button('运行观察').click();
  await page.waitForFunction(() => typeof window.heldSpectrum === 'function');
  await figure.getByLabel('目标 RF 频率 / 频带起点 (GHz)').fill('4');
  await status('已过期').waitFor();
  assert.equal((await metadata()).stale, true);
  await page.evaluate(() => { window.holdSpectrum = false; });
  await button('运行观察').click();
  await status('新计算').waitFor();
  await page.evaluate(async () => { window.heldSpectrum(); await new Promise(resolve => requestAnimationFrame(resolve)); });
  const latest = await metadata();
  assert.equal(latest.runs[0].analysis.spectrum.targetGHz, 4);
  near(latest.runs[0].metrics.find(m => m.id === 'rf-target').reading.value, dbm(reference.harmonics[2].spurW), .05);
  assert.equal(latest.stale, false);
  assert.deepEqual(errors, []);
  assert.deepEqual(requests, []);
  assert.ok(workers.length >= projects.length && workers.every(url => /^(blob|data):/.test(url)));
  writeFileSync(join(output, 'summary.json'), JSON.stringify({ chrome: browser.version(), workers: workers.length,
    requests, errors, results, faults, legacyGain, supersededReplyIgnored: true }, null, 2));
  console.log({ examples: projects.length, figures: results.length, diagnostics: faults.length, workers: workers.length, requests, errors });
} finally {
  await browser.close();
}
