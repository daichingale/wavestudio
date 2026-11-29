const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('./engine.js');

function fixture() {
  const source = { id: 'source', name: 'Test', channels: [Float32Array.of(0, .25, .5, .75, 1)] };
  return { source, sources: new Map([[source.id, source]]), row: { ...E.track('Track'), clips: [E.clip(source, 3)] } };
}

test('split and ripple delete preserve the source offsets and timeline samples', () => {
  const { row, sources } = fixture();
  const split = E.split(row, 5);
  assert.deepEqual(split.clips.map(item => [item.at, item.offset, item.length]), [[3, 0, 2], [5, 2, 3]]);
  const removed = E.replaceRange(split, 4, 6, () => null, true);
  assert.deepEqual([...E.mixBlock([removed], sources, 3, 6)[0]], [0, .75, 1]);
  assert.deepEqual([...E.mixBlock([row], sources, 3, 8)[0]], [0, .25, .5, .75, 1]);
});

test('paste inserts selected time including gaps and splits crossing clips', () => {
  const { row, sources } = fixture();
  const contents = E.copy(row, 2, 5);
  const pasted = E.paste(row, 5, contents);
  assert.deepEqual([...E.mixBlock([pasted], sources, 3, 11)[0]], [0, .25, 0, 0, .25, .5, .75, 1]);
});

test('mix uses mono duplication, row gain, stereo pan and solo/mute', () => {
  const { row, sources } = fixture();
  const solo = { ...row, pan: 1, gain: -6, solo: true };
  const output = E.mixBlock(E.audible([row, solo]), sources, 7, 8);
  assert.ok(Math.abs(output[0][0]) < 1e-8);
  assert.ok(Math.abs(output[1][0] - 10 ** (-6 / 20)) < 1e-7);
  assert.deepEqual(E.audible([{ ...solo, mute: true }, row]), []);
});

test('WAV header and payload represent integer and floating-point audio', () => {
  const head = new DataView(E.wavHeader(5, 2, 24));
  assert.equal(head.getUint16(20, true), 1);
  assert.equal(head.getUint32(40, true), 30);
  assert.deepEqual([...new Uint8Array(E.wavBlock([Float32Array.of(-1, 1)], 24))], [0, 0, 128, 255, 255, 127]);
  assert.equal(new DataView(E.wavBlock([Float32Array.of(1.25)], 32)).getFloat32(0, true), 1.25);
});

test('project roundtrip embeds source data and rejects truncation', async () => {
  const { row, source, sources } = fixture();
  const project = E.saveProject([row], sources);
  const loaded = await E.openProject(project);
  assert.deepEqual(loaded.tracks, [row]);
  assert.deepEqual(loaded.sources.get(source.id).channels, source.channels);
  await assert.rejects(E.openProject(project.slice(0, -1)));
});

test('fade boundaries and reverse samples match the selected window', () => {
  const { row, source } = fixture();
  assert.deepEqual([...E.effect(source.channels, row.clips[0], 'in', 1, 3, 8)[0]], [0, .0625, .25, .5625, 1]);
  assert.deepEqual([...E.effect(source.channels, row.clips[0], 'reverse', 1, 3, 8)[0]], [1, .75, .5, .25, 0]);
});

test('spectrogram FFT locates a known tone', () => {
  const bin = 48;
  const samples = Float32Array.from({ length: E.FFT_SIZE }, (_, index) => Math.sin(index * 2 * Math.PI * bin / E.FFT_SIZE));
  const real = new Float64Array(E.FFT_SIZE), imaginary = new Float64Array(E.FFT_SIZE);
  E.spectrum(real, imaginary, samples, samples.length / 2, 0, samples.length);
  const magnitudes = real.slice(0, E.FFT_SIZE / 2).map((value, i) => Math.hypot(value, imaginary[i]));
  assert.equal(magnitudes.indexOf(Math.max(...magnitudes)), bin);
});

test('trim retains the selected audio at its original time', () => {
  const { row, sources } = fixture();
  const trimmed = E.trim(row, 5, 7);
  assert.deepEqual([...E.mixBlock([trimmed], sources, 3, 8)[0]], [0, 0, .5, .75, 0]);
});

test('compressor reduces sustained peaks and preserves stereo balance', () => {
  const length = 48000;
  const channel = value => new Float32Array(length).fill(value);
  const [left, right] = E.effect([channel(1), channel(.5)], { offset: 0, length }, 'compress', { threshold: -20, ratio: 2 }, 0, length);
  assert.ok(Math.abs(left.at(-1) - 10 ** (-10 / 20)) < 1e-6);
  assert.equal(right.at(-1), left.at(-1) / 2);
  assert.ok(left[0] > left.at(-1));
});

test('duplicating a range preserves timeline and sample offsets with fresh IDs', () => {
  const { row, sources } = fixture();
  const duplicate = E.duplicate(row, 4, 6);
  assert.notEqual(duplicate.id, row.id);
  assert.notEqual(duplicate.clips[0].id, row.clips[0].id);
  assert.deepEqual([...E.mixBlock([duplicate], sources, 3, 8)[0]], [0, .25, .5, 0, 0]);
});

test('low-pass, echo and gate process samples inside the requested clip', () => {
  const impulse = new Float32Array(1500);
  impulse[10] = 1;
  const clip = { at: 0, offset: 10, length: 1000 };
  const lowpass = E.effect([impulse], clip, 'lowpass', 300, 0, 1000)[0];
  const echo = E.effect([impulse], clip, 'echo', 10, 0, 1000)[0];
  assert.ok(lowpass[0] > 0 && lowpass[0] < 1 && lowpass[1] > 0);
  assert.ok(Math.abs(echo[480] - .35) < 1e-7 && echo[0] === 1);
  const quiet = Float32Array.from({ length: 3000 }, () => .001);
  const gate = E.effect([quiet], { at: 0, offset: 0, length: 3000 }, 'gate', .01, 0, 3000)[0];
  assert.ok(gate.at(-1) < .0001);
});
