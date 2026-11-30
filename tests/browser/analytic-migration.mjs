import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const html = resolve(process.argv[2] ?? 'artifacts/v1/persona-v1.html');
const example = readFileSync(resolve(dirname(html), 'v1-analytic-migration.json'), 'utf8');
assert.equal(example, readFileSync('examples/v1-analytic-migration.json', 'utf8'));
const heritage = JSON.parse(readFileSync('tests/v1/fixtures/simulation-reference.json', 'utf8'));
const ref = (id, key) => heritage.vectors.find(v => v.id === id).expected[key].value;
const db = p => 10 * Math.log10(p);
const linear = d => 10 ** (d / 10);
const { kB: { value: k }, q: { value: q }, c: { value: c } } = heritage.constantSets.SI;
const kT = k * 290;
const addNoise = (photo, rin, temp) => (2 * q * photo + photo ** 2 * linear(rin)) * 25 ** 2 / 50 + k * temp;
const nf = (gain, extra) => db(1 + extra / (linear(gain) * kT));
const expected = new Map();
const key = (id, x, y, metric) => JSON.stringify([id, x, y ?? null, metric]);
function row(id, x, metrics, y) {
  for (const [metric, value] of Object.entries(metrics)) expected.set(key(id, x, y, metric), value);
}
const gain0 = ref('physical-mzm-parallel', 'gain'), current = ref('physical-mzm-parallel', 'dc');
const gAt = vpi => gain0 + db((5 / vpi) ** 2);
const ip3 = vpi => db(1000 * 4 * vpi ** 2 / (Math.PI ** 2 * 50));
const p1 = vpi => 13.595022665 + db((vpi / 5) ** 2);
const figure = nf(gain0, addNoise(current, -160, 300));
const sfdr = (2 / 3) * (ip3(5) - (db(kT * 1000) + figure));
for (const angle of [0, 90, 180]) {
  const valid = angle === 90;
  row('bias', angle, { gain: valid ? gain0 : 'log-zero',
    'optical-power': angle === 180 ? 'log-zero' : db(ref('physical-mzm-parallel', 'power') * 1000 * (valid ? 1 : 2)),
    'pd-current': valid ? current : angle === 0 ? 2 * current : 0, 'noise-figure': valid ? figure : 'outside-domain',
    'local-input-p1db': valid ? p1(5) : 'unsupported', 'local-input-iip3': valid ? ip3(5) : 'unsupported',
    'sfdr3-density': valid ? sfdr : 'unsupported', 'sfdr3-band': valid ? sfdr - 20 : 'unsupported' });
  for (const vpi of [4, 5, 6]) row('grid', angle, {gain: valid ? gAt(vpi) : 'log-zero'}, vpi);
}
for (const vpi of [4, 5, 6, 10]) row('vpi', vpi, { gain: gAt(vpi), 'local-input-p1db': p1(vpi), 'local-input-iip3': ip3(vpi) });
for (const bias of [.009, .01, .033, .045]) {
  const power = (bias - .01) * .15, gain = ref('physical-dml', 'gain'), photo = power * .8;
  const actual = { 'optical-power': db(power * 1000), 'pd-current': photo, 'modulation-slope': .15 * .02,
    gain, 'noise-figure': nf(gain, addNoise(photo, -150, 290)) };
  row('dml', bias, bias > .01 ? actual : Object.fromEntries(Object.keys(actual).map(key => [key, 'outside-domain'])));
}
for (const f of [1, 2]) {
  row('noise', f, { gain: -20, 'noise-added-psd': ref('physical-noise-parallel', 'added'),
    'noise-output-psd': ref('physical-noise-parallel', 'total'), 'noise-figure': ref('physical-noise-parallel', 'nf') });
  let gain = 1, noiseFactor = 1, inverseIntercept = 0;
  for (const [i, [g, n, ip]] of [[15,8,35],[-23,35,20],[20,6,35]].entries()) {
    noiseFactor += (linear(n) - 1) / gain;
    inverseIntercept += gain / linear(ip);
    gain *= linear(g);
    row('cascade' + (i + 1), f, { gain: db(gain), 'noise-figure': db(noiseFactor), 'cascade-iip3': db(1 / inverseIntercept) });
  }
}
for (const offset of [100, 1000]) {
  const ok = offset === 1000;
  row('independent', offset, {'phase-total': ok ? ref('legacy-phase-noise', 'sum') : 'outside-domain',
    'phase-added': ok ? -140 : 'outside-domain', 'phase-source': ok ? -130 : 'outside-domain', 'phase-am-pm': 'unsupported'});
}
for (const n of [0, 25]) {
  const source = kT / .001 / 2, factor = linear(n);
  row('white', n, { 'phase-total': db(factor * source), 'phase-added': n === 0 ? 'log-zero' : db((factor - 1) * source),
    'phase-source': db(source), 'phase-am-pm': db(2 * factor * source) });
}
for (const offset of [1000, 10000]) row('limited', offset, {'phase-total': 'unsupported'});
function dsb(l, nm, ghz) {
  const dl = 16e-6 * l * 1000, wavelength = nm * 1e-9;
  const amp = Math.cos(Math.PI * dl * wavelength ** 2 * (ghz * 1e9) ** 2 / c);
  return { 'dsb-amplitude': amp, 'dsb-power': amp ** 2,
    'dsb-first-null': l ? Math.sqrt(c / (2 * dl)) / wavelength / 1e9 : 'outside-domain' };
}
for (const nm of [1310, 1490, 1550]) for (const f of [0, 10, 19.747115399, 25]) row('dsb' + nm, f, dsb(10, nm, f));
for (const l of [0, 2.5, 10, 40]) {
  const response = dsb(l, 1550, 10);
  row('length', l, { 'dsb-power': response['dsb-power'], 'dsb-first-null': response['dsb-first-null'] });
}

function check(csv, id, seen) {
  const lines = csv.trim().split(/\r?\n/).map(line => [...line.matchAll(/"((?:[^"]|"")*)"(?:,|$)/g)].map(m => m[1].replaceAll('""', '"')));
  const header = lines.shift();
  for (const cells of lines) {
    const r = Object.fromEntries(header.map((v, i) => [v,cells[i]])), metric = r.metric;
    const coord = key(id, Number(r.x), r.y === undefined ? undefined : Number(r.y), metric);
    assert.ok(expected.has(coord) && !seen.has(coord), coord);
    seen.add(coord);
    const target = expected.get(coord);
    assert.equal(r.status, typeof target === 'number' ? 'ok' : target, coord);
    if (typeof target === 'number') {
      const unit = r.unit ?? r.y_unit;
      const error = unit === 'GHz' ? 1e-6 : /dB/.test(unit) ? .001 :
        metric === 'dsb-power' || metric === 'dsb-amplitude' ? 1e-10 : Math.max(Math.abs(target) * 1e-6, 1e-30);
      assert.ok(r.value !== '' && Math.abs(Number(r.value) - target) <= error, coord + ': ' + r.value + ' vs ' + target);
    } else if (target !== 'log-zero') assert.ok(r.reason, coord);
  }
}
async function contents(download) {
  const stream = await download.createReadStream();
  let data = '';
  for await (const chunk of stream) data += chunk;
  return data;
}

const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ offline: true, viewport:{width:1800,height:1050} }), errors = [], requests = [];
  page.setDefaultTimeout(10000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', r => { if (/^https?:/.test(r.url())) requests.push(r.url()); });
  page.on('dialog', d => d.accept());
  await page.goto(pathToFileURL(html).href);
  async function open(json, expanded) {
    await page.getByLabel('工程 JSON 文件').setInputFiles({ name:'migration.json', mimeType:'application/json', buffer:Buffer.from(json) });
    const depth = page.getByRole('slider', { name: '模块展开深度' });
    await depth.focus();
    await depth.press(expanded ? 'End' : 'Home');
    assert.equal(+await depth.inputValue(), +await depth.getAttribute(expanded ? 'max' : 'min'));
    assert.ok(+await depth.getAttribute('max') > +await depth.getAttribute('min'));
    await page.getByRole('button', {name:'参数计算', exact:true}).click();
    await page.getByLabel('计算类别').selectOption('figure');
  }
  const panel = page.getByRole('region', {name:'扫描与 Figure', exact:true});
  async function run(id) {
    await panel.getByLabel(/^已保存分析/).selectOption(id);
    await panel.getByRole('button', {name:'运行扫描'}).click();
    await panel.getByRole('status').filter({hasText:'新计算'}).waitFor();
    const downloaded = page.waitForEvent('download');
    await panel.getByRole('button', {name:/导出.*CSV/}).click();
    return contents(await downloaded);
  }
  let json = example;
  for (const expanded of [false, true]) {
    await open(json, expanded);
    const seen = new Set();
    for (const analysis of JSON.parse(json).project.analyses) check(await run(analysis.id), analysis.id, seen);
    assert.equal(seen.size, expected.size);
    const downloaded = page.waitForEvent('download');
    await page.getByRole('button', {name:'保存工程',exact:true}).click();
    json = await contents(await downloaded);
    assert.deepEqual(JSON.parse(json).project.analyses, JSON.parse(example).project.analyses);
  }
  await page.getByLabel('工程 JSON 文件').setInputFiles({name:'external.json',mimeType:'application/json',buffer:Buffer.from(json)});
  await page.locator('.react-flow__node[aria-label="MZM 接收"]').click();
  const properties = page.locator('button[aria-controls="workbench-properties"]');
  if (await properties.getAttribute('aria-expanded') === 'false') await properties.click();
  const receiver = page.locator('[data-effective-parameter="receiver"]');
  if (await receiver.getAttribute('open') === null) await receiver.locator('summary').click();
  await receiver.locator('[name=value]').selectOption('external50');
  const changed = page.waitForEvent('download');
  await page.getByRole('button',{name:'保存工程',exact:true}).click();
  const edited = await contents(await changed);
  assert.equal(JSON.parse(edited).project.instanceSettings.find(s=>s.instancePath[0]==='pd1').parameterOverrides.receiver,'external50');
  await open(edited, false);
  const csv = await run('vpi');
  const quadrature = csv.split(/\r?\n/).find(line=>line.includes('"5","gain","dB"'));
  assert.ok(quadrature);
  assert.ok(Math.abs(Number(quadrature.split('","')[13]) - ref('physical-mzm-external','gain')) <= .001);
  assert.deepEqual(requests, []); assert.deepEqual(errors, []);
  console.log(JSON.stringify({chrome:browser.version(), figures:JSON.parse(json).project.analyses.length,
    readingsPerPass:expected.size, collapsedAndReopenedExpanded:true, externalGainDb:Number(quadrature.split('","')[13]), requests, errors}));
} finally { await browser.close(); }
