(function (root) {
  'use strict';
  const RATE = 48000;
  const MAX_FRAMES = RATE * 60 * 60;
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const db = value => 10 ** (value / 20);
  const end = clip => clip.at + clip.length;
  const uid = () => globalThis.crypto.randomUUID();
  const track = name => ({ id: uid(), name, gain: 0, pan: 0, mute: false, solo: false, clips: [] });
  const clip = (source, at = 0) => ({ id: uid(), source: source.id, name: source.name, at, offset: 0, length: source.channels[0].length });
  const duration = tracks => tracks.reduce((total, row) => row.clips.reduce((max, item) => Math.max(max, end(item)), total), 0);
  const audible = tracks => tracks.filter(row => !row.mute && (!tracks.some(candidate => candidate.solo) || row.solo));

  function replaceRange(row, a, b, transform, ripple = false) {
    if (b <= a) return row;
    const clips = [];
    for (const item of row.clips) {
      if (end(item) <= a) { clips.push(item); continue; }
      if (item.at >= b) { clips.push(ripple ? { ...item, at: item.at - (b - a) } : item); continue; }
      const left = Math.max(a, item.at);
      const right = Math.min(b, end(item));
      if (item.at < a) clips.push({ ...item, length: a - item.at });
      const middle = { ...item, id: uid(), at: left, offset: item.offset + left - item.at, length: right - left };
      const result = transform(middle);
      if (result) clips.push(result);
      if (right < end(item)) clips.push({ ...item, id: uid(), at: ripple ? a : right, offset: item.offset + right - item.at, length: end(item) - right });
    }
    return { ...row, clips };
  }

  function split(row, at) {
    return { ...row, clips: row.clips.flatMap(item => item.at < at && at < end(item) ? [
      { ...item, length: at - item.at },
      { ...item, id: uid(), at, offset: item.offset + at - item.at, length: end(item) - at },
    ] : [item]) };
  }

  function copy(row, a, b) {
    const clips = [];
    for (const item of row.clips) {
      const left = Math.max(item.at, a);
      const right = Math.min(end(item), b);
      if (left < right) clips.push({ ...item, at: left - a, offset: item.offset + left - item.at, length: right - left });
    }
    return { length: b - a, clips };
  }

  function trim(row, start, finish) {
    return { ...row, clips: copy(row, start, finish).clips.map(item => ({ ...item, at: item.at + start })) };
  }

  function duplicate(row, start, finish) {
    const { clips } = copy(row, start, finish);
    if (!clips.length) return null;
    return { ...track(`${row.name} の複製`), gain: row.gain, pan: row.pan,
      clips: clips.map(item => ({ ...item, id: uid(), at: item.at + start })) };
  }

  function paste(row, at, contents) {
    if (at + contents.length > MAX_FRAMES || duration([row]) + contents.length > MAX_FRAMES) throw Error('編集可能な長さは最大1時間です。');
    const clips = split(row, at).clips.map(item => item.at >= at ? { ...item, at: item.at + contents.length } : item);
    return { ...row, clips: clips.concat(contents.clips.map(item => ({ ...item, id: uid(), at: item.at + at }))) };
  }

  function gains(row) {
    const volume = db(row.gain);
    return [volume * Math.cos(Math.max(0, row.pan) * Math.PI / 2), volume * Math.cos(Math.max(0, -row.pan) * Math.PI / 2)];
  }

  function mixBlock(tracks, sources, a, b) {
    const output = [new Float32Array(b - a), new Float32Array(b - a)];
    for (const row of tracks) {
      const levels = gains(row);
      for (const item of row.clips) {
        const left = Math.max(item.at, a);
        const right = Math.min(end(item), b);
        if (left >= right) continue;
        const channels = sources.get(item.source).channels;
        for (let channel = 0; channel < 2; channel++) {
          const input = channels[channel] ?? channels[0];
          const target = output[channel];
          const gain = levels[channel];
          for (let pos = left, i = item.offset + left - item.at; pos < right; pos++, i++) target[pos - a] += input[i] * gain;
        }
      }
    }
    return output;
  }

  function wavHeader(length, channels, bits) {
    const head = new ArrayBuffer(44);
    const view = new DataView(head);
    const write = (offset, value) => [...value].forEach((char, i) => view.setUint8(offset + i, char.charCodeAt(0)));
    const step = channels * bits / 8;
    const bytes = length * step;
    if (bytes > 0xffffffff - 36) throw Error('WAVのファイルサイズ上限を超えています。');
    write(0, 'RIFF'); view.setUint32(4, bytes + 36, true); write(8, 'WAVE');
    write(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, bits === 32 ? 3 : 1, true);
    view.setUint16(22, channels, true); view.setUint32(24, RATE, true); view.setUint32(28, RATE * step, true);
    view.setUint16(32, step, true); view.setUint16(34, bits, true); write(36, 'data'); view.setUint32(40, bytes, true);
    return head;
  }

  function wavBlock(channels, bits) {
    const bytes = bits / 8;
    const length = channels[0].length;
    const buffer = new ArrayBuffer(length * channels.length * bytes);
    const view = new DataView(buffer);
    let offset = 0;
    for (let pos = 0; pos < length; pos++) {
      for (const channel of channels) {
        const value = channel[pos];
        if (bits === 32) view.setFloat32(offset, value, true);
        else {
          const scale = 2 ** (bits - 1);
          const sample = Math.round(clamp(value, -1, 1) * (value < 0 ? scale : scale - 1));
          if (bits === 16) view.setInt16(offset, sample, true);
          else for (let i = 0; i < 3; i++) view.setUint8(offset + i, (sample >> (i * 8)) & 255);
        }
        offset += bytes;
      }
    }
    return buffer;
  }

  function effect(channels, item, kind, amount, a, b) {
    if (kind === 'compress') return compress(channels, item, amount.threshold, amount.ratio);
    return channels.map(channel => {
      const samples = new Float32Array(item.length);
      const input = channel.subarray(item.offset, item.offset + item.length);
      if (kind === 'reverse') { samples.set(input); return samples.reverse(); }
      let previousIn = 0;
      let previousOut = 0;
      const alpha = Math.exp(-2 * Math.PI * amount / RATE);
      const delay = kind === 'echo' ? Math.max(1, Math.round(amount * RATE / 1000)) : 0;
      let energy = 0;
      for (let i = 0; i < samples.length; i++) {
        const phase = clamp((item.at + i - a) / Math.max(1, b - a - 1), 0, 1);
        const value = input[i];
        if (kind === 'in') samples[i] = value * phase;
        if (kind === 'out') samples[i] = value * (1 - phase);
        if (kind === 'gain') samples[i] = value * amount;
        if (kind === 'silence') samples[i] = 0;
        if (kind === 'lowpass') {
          previousOut = (1 - alpha) * value + alpha * previousOut;
          samples[i] = previousOut;
        }
        if (kind === 'echo') samples[i] = value + (i >= delay ? .35 * samples[i - delay] : 0);
        if (kind === 'gate') {
          const power = value * value;
          const coefficient = power > energy ? .996 : .9998;
          energy = coefficient * energy + (1 - coefficient) * power;
          samples[i] = value * clamp(Math.sqrt(energy) / amount, .04, 1) ** 2;
        }
        if (kind === 'highpass') {
          previousOut = alpha * (previousOut + value - previousIn);
          previousIn = value;
          samples[i] = previousOut;
        }
      }
      return samples;
    });
  }

  function compress(channels, item, threshold, ratio) {
    const output = channels.map(() => new Float32Array(item.length));
    const attack = Math.exp(-1 / (RATE * .008));
    const release = Math.exp(-1 / (RATE * .12));
    let gainDb = 0;
    for (let i = 0; i < item.length; i++) {
      const index = item.offset + i;
      let peak = 0;
      for (const samples of channels) peak = Math.max(peak, Math.abs(samples[index]));
      const above = 20 * Math.log10(Math.max(peak, 1e-8)) - threshold;
      const target = -Math.max(0, above) * (1 - 1 / ratio);
      const speed = target < gainDb ? attack : release;
      gainDb = speed * gainDb + (1 - speed) * target;
      const volume = db(gainDb);
      for (let channel = 0; channel < channels.length; channel++) output[channel][i] = channels[channel][index] * volume;
    }
    return output;
  }

  const FFT_SIZE = 2048;
  const window = Float64Array.from({ length: FFT_SIZE }, (_, i) => .5 - .5 * Math.cos(2 * Math.PI * i / (FFT_SIZE - 1)));
  const cos = Float64Array.from({ length: FFT_SIZE / 2 }, (_, i) => Math.cos(2 * Math.PI * i / FFT_SIZE));
  const sin = Float64Array.from({ length: FFT_SIZE / 2 }, (_, i) => -Math.sin(2 * Math.PI * i / FFT_SIZE));
  const indices = Uint16Array.from({ length: FFT_SIZE }, (_, index) => {
    let reversed = 0;
    for (let bit = 1; bit < FFT_SIZE; bit *= 2, index >>= 1) reversed = (reversed << 1) | (index & 1);
    return reversed;
  });

  function spectrum(real, imaginary, samples, center, start, finish) {
    for (let i = 0; i < FFT_SIZE; i++) {
      const at = center + i - FFT_SIZE / 2;
      real[indices[i]] = at >= start && at < finish ? samples[at] * window[i] : 0;
      imaginary[indices[i]] = 0;
    }
    for (let size = 2; size <= FFT_SIZE; size *= 2) {
      const half = size / 2, step = FFT_SIZE / size;
      for (let base = 0; base < FFT_SIZE; base += size) {
        for (let i = 0; i < half; i++) {
          const left = base + i, right = left + half, angle = i * step;
          const re = real[right] * cos[angle] - imaginary[right] * sin[angle];
          const im = real[right] * sin[angle] + imaginary[right] * cos[angle];
          real[right] = real[left] - re; imaginary[right] = imaginary[left] - im;
          real[left] += re; imaginary[left] += im;
        }
      }
    }
  }

  const magic = 'WSTUDIO1';
  function saveProject(tracks, sources) {
    const assets = [...new Set(tracks.flatMap(row => row.clips.map(item => item.source)))].map(id => sources.get(id));
    const header = new TextEncoder().encode(JSON.stringify({ rate: RATE, tracks, sources: assets.map(({ id, name, channels }) => ({ id, name, count: channels.length, length: channels[0].length })) }));
    const prefix = new Uint8Array(12);
    prefix.set(new TextEncoder().encode(magic));
    new DataView(prefix.buffer).setUint32(8, header.length, true);
    return new Blob([prefix, header, ...assets.flatMap(source => source.channels)], { type: 'application/octet-stream' });
  }

  async function openProject(file) {
    const prefix = await file.slice(0, 12).arrayBuffer();
    if (prefix.byteLength !== 12 || new TextDecoder().decode(prefix.slice(0, 8)) !== magic) throw Error('WaveStudioのプロジェクト形式ではありません。');
    const headerSize = new DataView(prefix).getUint32(8, true);
    if (!headerSize || headerSize > 8_000_000 || 12 + headerSize > file.size) throw Error('プロジェクトのヘッダーが不正です。');
    const data = JSON.parse(await file.slice(12, 12 + headerSize).text());
    if (data.rate !== RATE || !Array.isArray(data.tracks) || !Array.isArray(data.sources)) throw Error('このプロジェクト形式に対応していません。');
    let offset = 12 + headerSize;
    const sources = new Map();
    for (const asset of data.sources) {
      if (typeof asset.id !== 'string' || sources.has(asset.id) || typeof asset.name !== 'string' || ![1, 2].includes(asset.count) || !Number.isInteger(asset.length) || asset.length < 1 || asset.length > MAX_FRAMES || offset + asset.count * asset.length * 4 > file.size) throw Error('プロジェクトの音声データが不正です。');
      const channels = [];
      for (let i = 0; i < asset.count; i++) {
        channels.push(new Float32Array(await file.slice(offset, offset + asset.length * 4).arrayBuffer()));
        offset += asset.length * 4;
      }
      sources.set(asset.id, { id: asset.id, name: asset.name, channels });
    }
    const ids = new Set();
    for (const row of data.tracks) {
      if (typeof row?.name !== 'string' || typeof row.id !== 'string' || ids.has(row.id) || !Array.isArray(row.clips) || !Number.isFinite(row.gain) || row.gain < -60 || row.gain > 18 || !Number.isFinite(row.pan) || Math.abs(row.pan) > 1 || typeof row.mute !== 'boolean' || typeof row.solo !== 'boolean') throw Error('プロジェクトのトラックが不正です。');
      ids.add(row.id);
      for (const item of row.clips) {
        const asset = sources.get(item?.source);
        if (!asset || typeof item.name !== 'string' || typeof item.id !== 'string' || ids.has(item.id) || ![item.at, item.offset, item.length].every(Number.isInteger) || item.at < 0 || item.offset < 0 || item.length < 1 || end(item) > MAX_FRAMES || item.offset + item.length > asset.channels[0].length) throw Error('プロジェクトのクリップが不正です。');
        ids.add(item.id);
      }
    }
    if (offset !== file.size) throw Error('プロジェクトのファイルサイズが一致しません。');
    return { tracks: data.tracks, sources };
  }

  const api = { RATE, MAX_FRAMES, FFT_SIZE, clamp, db, end, uid, track, clip, duration, audible, replaceRange, split, copy, trim, duplicate, paste, gains, mixBlock, wavHeader, wavBlock, effect, spectrum, saveProject, openProject };
  root.WaveEngine = api;
  if (typeof module !== 'undefined') module.exports = api;
})(globalThis);
