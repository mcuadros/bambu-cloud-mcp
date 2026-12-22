import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { printRoute, emmcPrintSupported, modelPrintsWithoutSd } from '../dist/print-route.js';
import { pythonBin } from '../dist/python.js';
import { PrintRecipes } from '../dist/print-recipes.js';
import { registerCloudTools, setStartPollMs } from '../dist/tools/cloud.js';
setStartPollMs(1);

test('a printer with an SD card keeps the local route', () => {
  assert.deepEqual(printRoute({ sdcard: true, fun2: '10000B7B77' }), { emmc: false, cloud: false });
});

test('off the LAN every job takes the cloud route', () => {
  assert.deepEqual(printRoute({ sdcard: true }, true), { emmc: false, cloud: true });
  assert.deepEqual(printRoute({ sdcard: false, fun2: '1' }, true), { emmc: true, cloud: true });
});

test('unknown SD state keeps the local route', () => {
  assert.deepEqual(printRoute({}), { emmc: false, cloud: false });
  assert.deepEqual(printRoute(undefined), { emmc: false, cloud: false });
});

test('no SD card on an eMMC printer (X2D report) goes through the cloud to eMMC', () => {
  assert.deepEqual(printRoute({ sdcard: false, fun2: '10000B7B77' }), { emmc: true, cloud: true });
});

test('no SD card and no eMMC printing goes through the cloud only when the model prints without a card', () => {
  // X1 Carbon report without a card: fun2 bit 0 clear; Studio's BL-P001.json sets support_print_without_sd
  assert.deepEqual(printRoute({ sdcard: false, fun2: '1000' }, false, true), { emmc: false, cloud: true });
  assert.ok('error' in printRoute({ sdcard: false, fun2: '1000' }, false, false));
  assert.ok('error' in printRoute({ sdcard: false, fun2: '1000' }));
});

test("support_print_without_sd is read from Studio's printer definition", () => {
  const defs = {
    '/res/printers/BL-P001.json': JSON.stringify({ '00.00.00.00': { print: { support_print_without_sd: true } } }),
    '/res/printers/N9.json': JSON.stringify({ '00.00.00.00': { print: { support_print_without_sd: false } } }),
  };
  const read = (f) => { if (!(f in defs)) throw new Error('ENOENT'); return defs[f]; };
  assert.equal(modelPrintsWithoutSd('BL-P001', '/res', read), true);
  assert.equal(modelPrintsWithoutSd('N9', '/res', read), false);
  assert.equal(modelPrintsWithoutSd('O1D', '/res', read), false);  // definition missing
  assert.equal(modelPrintsWithoutSd(null, '/res', read), false);
  assert.equal(modelPrintsWithoutSd('BL-P001', undefined, read), false);
  assert.equal(modelPrintsWithoutSd('../BL-P001', '/res', read), false);
});

test('no SD card and no eMMC support is refused before anything is sent', () => {
  for (const fun2 of ['10000B7B76', undefined, 'zz']) {
    const r = printRoute({ sdcard: false, fun2 });
    assert.ok('error' in r);
    assert.match(r.error, /Nothing was submitted/);
  }
});

test('eMMC support is fun2 bit 0', () => {
  assert.equal(emmcPrintSupported('0x1'), true);
  assert.equal(emmcPrintSupported('fe'), false);
  assert.equal(emmcPrintSupported(''), undefined);
  assert.equal(emmcPrintSupported(7), undefined);
});

// print_file with a printer in the given state; returns its outcome and what reached the agent
async function sendWith(t, status, via = 'lan') {
  const dir = await mkdtemp(join(tmpdir(), 'bambu-route-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'job.3mf');
  execFileSync(pythonBin(), ['-c', `import zipfile, sys
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    z.writestr('Metadata/plate_1.gcode', '; fixture\\n')
    z.writestr('Metadata/slice_info.config', '<config><plate><metadata key="index" value="1"/><filament id="1" type="PLA" color="#00AE42" used_g="3"/></plate></config>')
`, file]);
  const state = { _ams_age_seconds: 0, ams: { ams: [{ id: '0', tray: [{ id: '0', tray_type: 'PLA', tray_color: '00AE42FF' }] }] }, ...status };
  const tools = new Map();
  const sent = [];
  registerCloudTools({ tool: (name, _d, _s, handler) => tools.set(name, handler), registerTool: (name, _c, handler) => tools.set(name, handler) }, {
    resolvePrinters: () => [{ config: { id: 'p', name: 'P', serialNumber: 'S', host: '10.0.0.4', accessCode: '' }, mqtt: { requestStatus: async () => state, viaCloud: via === 'cloud' } }],
  }, new PrintRecipes(join(dir, 'recipes')), undefined, () => undefined,
  () => ({ setAccessCode() {}, call: async (cmd, args) => { if (cmd === 'print') sent.push(args); return { ok: true, result: 0 }; } }));
  const review = JSON.parse((await tools.get('preflight_print')({ file })).content[0].text.match(/Review these print options: (\{.*\})/)[1]);
  const result = await tools.get('print_file')({ file, ams_slot: 0, preview_id: review.preview_id });
  return { error: result.isError === true, text: result.content[0].text, sent };
}

test('print_file sends an eMMC printer without an SD card through the cloud', async (t) => {
  const r = await sendWith(t, { gcode_state: 'IDLE', sdcard: false, fun2: '10000B7B77' });
  assert.equal(r.error, false, r.text);
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0].emmc, true);
  assert.equal(r.sent[0].cloud, true);
});

test('print_file keeps the local route for an SD card on the LAN, and the cloud off it', async (t) => {
  const lan = await sendWith(t, { gcode_state: 'IDLE', sdcard: true });
  assert.deepEqual([lan.sent[0].emmc, lan.sent[0].cloud], [false, false]);
  const off = await sendWith(t, { gcode_state: 'IDLE', sdcard: true }, 'cloud');
  assert.deepEqual([off.sent[0].emmc, off.sent[0].cloud], [false, true]);
});

test('print_file sends nothing without an SD card or eMMC support, or without fresh state', async (t) => {
  const noCard = await sendWith(t, { gcode_state: 'IDLE', sdcard: false, fun2: '10000B7B76' });
  assert.equal(noCard.error, true);
  assert.match(noCard.text, /SD card/);
  assert.equal(noCard.sent.length, 0);
  const noState = await sendWith(t, {});
  assert.equal(noState.error, true);
  assert.match(noState.text, /current state/);
  assert.equal(noState.sent.length, 0);
});
