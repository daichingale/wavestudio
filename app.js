(() => {
  'use strict';
  const E = WaveEngine;
  const { RATE, MAX_FRAMES, clamp } = E;
  const $ = id => document.getElementById(id);
  const ui = Object.fromEntries([...document.querySelectorAll('[id]')].map(node => [node.id, node]));
  const sources = new Map();
  const waveform = new WeakMap();
  const undo = [], redo = [];
  let tracks = [], selected = null, a = 0, b = 0, cursor = 0, clipboard = null;
  let scale = 115, origin = 0, moving = false, loop = false, spectral = false, gesture = null;
  let context, playback, recorder, paused = false, busy = false, requestingMic = false, frame = 0;
  let recoveryReady = false, checkpoint = null, recoveryTimer = 0, revision = 0, savedRevision = 0, recoveryWriting = false;
  const width = () => Math.max(1, ui.ruler.clientWidth);
  const maxOrigin = () => Math.max(0, Math.min(MAX_FRAMES, E.duration(tracks) + RATE * 2) - width() * RATE / scale);
  const current = () => tracks.find(row => row.id === selected);
  const note = message => { ui.status.textContent = message; };
  const time = position => `${String(Math.floor(position / RATE / 60)).padStart(2, '0')}:${(position / RATE % 60).toFixed(3).padStart(6, '0')}`;
  const formatDb = value => value > 0 ? `${(20 * Math.log10(value)).toFixed(2)} dBFS` : '−∞ dBFS';

  const session = WaveCollaboration.create({
    active: () => busy || Boolean(recorder) || requestingMic || Boolean(gesture),
    project: () => {
      const blob = E.saveProject(tracks, sources);
      if (blob.size > WaveCollaboration.LIMIT) throw Error('共同編集は64 MiBまでです。ファイル共有をご利用ください。');
      return blob;
    },
    async receive(blob, stillConnected) {
      const loaded = await E.openProject(blob);
      if (!stillConnected()) return;
      const wasEmpty = !tracks.length;
      stop();
      sessionProject(loaded);
      if (wasEmpty) fit();
      else { origin = clamp(origin, 0, maxOrigin()); update(); }
      queueRecovery();
    },
    changed(message) {
      if (message) {
        ui['session-state'].textContent = message;
        ui['peer-message'].textContent = message;
      }
      if (!session.started && message) note(message);
      update();
    },
  });

  function sessionProject(loaded) {
    gesture = null;
    sources.clear();
    for (const [id, source] of loaded.sources) sources.set(id, source);
    undo.length = redo.length = 0;
    clipboard = null;
    tracks = loaded.tracks;
    if (!current()) selected = tracks[0]?.id ?? null;
    const length = E.duration(tracks);
    a = Math.min(a, length); b = Math.min(b, length); cursor = Math.min(cursor, length);
    renderRows();
  }

  function queueRecovery(changed = true) {
    if (changed) revision++;
    if (!recoveryReady || checkpoint || savedRevision === revision) return;
    clearTimeout(recoveryTimer);
    ui.autosave.textContent = '自動保存待ち';
    recoveryTimer = setTimeout(flushRecovery, 500);
  }

  async function flushRecovery() {
    if (!recoveryReady || checkpoint || recoveryWriting || savedRevision === revision) return;
    const writing = revision;
    recoveryWriting = true;
    try {
      if (tracks.length) await WaveRecovery.write(E.saveProject(tracks, sources), Date.now());
      else await WaveRecovery.clear();
      savedRevision = writing;
      ui.autosave.textContent = tracks.length ? 'この端末に自動保存済み' : '自動保存オン';
    } catch {
      ui.autosave.textContent = '自動保存に失敗。プロジェクトを保存してください。';
    } finally {
      recoveryWriting = false;
      if (revision !== writing) queueRecovery(false);
    }
  }

  async function initializeRecovery() {
    try {
      checkpoint = await WaveRecovery.read();
      recoveryReady = true;
      if (checkpoint?.project) {
        ui['recovery-banner'].hidden = false;
        ui['recovery-message'].textContent = `${new Date(checkpoint.updated).toLocaleString('ja-JP')} の編集が残っています。`;
        ui.autosave.textContent = '復元の選択待ち';
      } else {
        checkpoint = null;
        ui.autosave.textContent = '自動保存オン';
        queueRecovery(false);
      }
    } catch { ui.autosave.textContent = '自動保存を利用できません'; }
  }
  const spectralCanvas = document.createElement('canvas');
  const spectralCache = new WeakMap();
  const real = new Float64Array(E.FFT_SIZE), imaginary = new Float64Array(E.FFT_SIZE);
  const spectralColors = Array.from({ length: 256 }, (_, i) => {
    const level = i / 255;
    return [Math.round(20 + 225 * level ** 2), Math.round(25 + 210 * level ** .9), Math.round(40 + 135 * level), 255];
  });

  function pruneSources() {
    const keep = new Set(clipboard?.clips.map(item => item.source));
    for (const rows of [tracks, ...undo, ...redo]) for (const row of rows) for (const item of row.clips) keep.add(item.source);
    for (const id of sources.keys()) if (!keep.has(id)) sources.delete(id);
  }

  function commit(next, message, refresh = true) {
    if (!session.canEdit) return;
    stop();
    undo.push(tracks);
    if (undo.length > 40) undo.shift();
    tracks = next;
    redo.length = 0;
    pruneSources();
    if (!current()) selected = tracks[0]?.id ?? null;
    origin = clamp(origin, 0, maxOrigin());
    if (refresh) renderRows();
    update();
    queueRecovery();
    session.sync();
    if (message) note(message);
  }

  function restore(from, to, message) {
    if (!from.length || !session.canEdit) return;
    stop();
    to.push(tracks);
    tracks = from.pop();
    selected = current()?.id ?? tracks[0]?.id ?? null;
    origin = clamp(origin, 0, maxOrigin());
    renderRows(); update(); queueRecovery(); session.sync(); note(message);
  }

  function edit(transform, message) {
    const row = current();
    if (!row || !session.canEdit) return;
    const changed = transform(row);
    commit(tracks.map(item => item.id === row.id ? changed : item), message);
  }

  function update() {
    const position = playback ? playPosition() : cursor;
    ui.clock.textContent = time(position);
    ui.from.value = (a / RATE).toFixed(3);
    ui.to.value = (b / RATE).toFixed(3);
    ui.range.textContent = `長さ ${((b - a) / RATE).toFixed(3)} 秒`;
    ui.scroll.max = String(Math.ceil(maxOrigin()));
    ui.scroll.value = String(Math.round(origin));
    ui.scroll.disabled = Number(ui.scroll.max) === 0;
    ui.play.textContent = playback ? '❚❚' : '▶';
    ui.play.setAttribute('aria-label', playback ? '一時停止' : '再生');
    ui.play.disabled = !E.duration(tracks) || Boolean(recorder) || busy;
    ui.undo.disabled = !undo.length;
    ui.redo.disabled = !redo.length;
    for (const id of ['cut', 'copy', 'delete', 'ripple', 'trim', 'effect', 'inspect']) ui[id].disabled = !current() || a === b || busy;
    ui.effect.disabled ||= Boolean(recorder);
    for (const id of ['split', 'all']) ui[id].disabled = !current() || busy;
    ui.paste.disabled = !current() || !clipboard || busy;
    ui.export.disabled = !E.duration(tracks) || busy || Boolean(recorder) || requestingMic;
    ui.save.disabled = !tracks.length || busy;
    ui.rows.inert = busy;
    ui.open.disabled = busy || Boolean(recorder) || requestingMic;
    ui.import.disabled = busy || Boolean(recorder) || requestingMic;
    ui.record.disabled = busy || requestingMic;
    ui.empty.hidden = Boolean(tracks.length);
    ui['zoom-level'].value = Math.log2(scale);
    ui['visible-time'].textContent = `${(width() / scale).toPrecision(3)} 秒表示`;
    ui['zoom-range'].disabled = a === b;
    ui.duplicate.disabled = !current() || a === b || busy;
    if (!session.canEdit) {
      for (const id of ['cut', 'paste', 'split', 'delete', 'ripple', 'trim', 'effect', 'duplicate',
        'undo', 'redo', 'open', 'import', 'add', 'record', 'demo', 'recover', 'dismiss-recovery']) ui[id].disabled = true;
    } else {
      ui.add.disabled = ui.demo.disabled = busy;
      ui.recover.disabled = ui['dismiss-recovery'].disabled = busy;
    }
    for (const control of ui.rows.querySelectorAll('.track input, .track button')) control.disabled = !session.canEdit;
    ui['session-bar'].hidden = !session.started;
    ui.move.disabled = !session.canEdit;
    ui['give-edit'].disabled = !session.canGive || busy || Boolean(recorder) || requestingMic;
    ui['share-file'].disabled = !tracks.length || busy;
    const idle = !busy && !recorder && !requestingMic;
    const localOnly = typeof RTCPeerConnection === 'undefined';
    ui['local-mode-label'].hidden = typeof BroadcastChannel === 'undefined';
    if (localOnly && !ui['local-mode-label'].hidden) ui['local-mode'].checked = true;
    ui['local-mode'].disabled = session.started || localOnly;
    ui['invite-peer'].disabled = session.started || !idle || (localOnly && ui['local-mode-label'].hidden);
    ui['join-peer'].disabled = session.started || !idle || (localOnly && ui['local-mode-label'].hidden);
    for (const row of ui.rows.children) row.classList.toggle('current', row.dataset.id === selected);
    playhead(position);
    invalidate();
  }

  function choose(start, finish = start) {
    paused = false;
    a = clamp(Math.min(start, finish), 0, MAX_FRAMES);
    b = clamp(Math.max(start, finish), 0, MAX_FRAMES);
    cursor = a;
    update();
  }

  function renderRows() {
    ui.rows.replaceChildren();
    for (const row of tracks) {
      const element = document.createElement('div');
      element.className = 'row';
      element.dataset.id = row.id;
      element.innerHTML = `<section class="track"><div class="track-head"><input aria-label="トラック名" maxlength="96"><button type="button" data-action="remove" aria-label="トラックを削除" title="トラックを削除">×</button></div><label>音量<input type="range" data-prop="gain" min="-60" max="18" step="0.5"><output></output></label><label>パン<input type="range" data-prop="pan" min="-1" max="1" step="0.05"><output></output></label><div class="track-actions"><button data-action="mute">ミュート</button><button data-action="solo">ソロ</button></div></section><canvas></canvas>`;
      const name = element.querySelector('.track-head input');
      name.value = row.name;
      name.addEventListener('change', () => {
        const next = name.value.trim() || row.name;
        name.value = next;
        changeTrack(row.id, { name: next }, 'トラック名を変更');
        element.querySelector('canvas').setAttribute('aria-label', `${next}の波形`);
      });
      for (const input of element.querySelectorAll('[data-prop]')) {
        const property = input.dataset.prop;
        input.value = row[property];
        const label = () => {
          const value = Number(input.value);
          input.nextElementSibling.textContent = property === 'gain' ? `${value} dB` : value === 0 ? '中央' : `${value < 0 ? 'L' : 'R'} ${Math.round(Math.abs(value) * 100)}`;
        };
        input.addEventListener('input', label);
        input.addEventListener('change', () => changeTrack(row.id, { [property]: Number(input.value) }, 'ミキサー設定を変更'));
        label();
      }
      for (const button of element.querySelectorAll('.track-actions button')) {
        const property = button.dataset.action;
        button.setAttribute('aria-pressed', row[property]);
        button.addEventListener('click', () => {
          const value = button.getAttribute('aria-pressed') !== 'true';
          button.setAttribute('aria-pressed', value);
          changeTrack(row.id, { [property]: value }, 'ミキサー設定を変更');
        });
      }
      element.querySelector('[data-action=remove]').onclick = () => commit(tracks.filter(item => item.id !== row.id), 'トラックを削除しました。元に戻すことができます。');
      element.querySelector('.track').addEventListener('focusin', () => { selected = row.id; update(); });
      const canvas = element.querySelector('canvas');
      canvas.setAttribute('aria-label', `${row.name}の波形`);
      canvas.addEventListener('pointerdown', event => startGesture(event, row.id));
      canvas.addEventListener('pointermove', moveGesture);
      canvas.addEventListener('pointerup', endGesture);
      canvas.addEventListener('pointercancel', () => { gesture = null; invalidate(); });
      canvas.addEventListener('dblclick', event => {
        if (moving) return;
        const position = frameAt(event, canvas);
        const hit = tracks.find(item => item.id === row.id).clips.findLast(item => item.at <= position && position < E.end(item));
        if (hit) choose(hit.at, E.end(hit));
      });
      ui.rows.append(element);
    }
  }

  function changeTrack(id, fields, message) {
    commit(tracks.map(row => row.id === id ? { ...row, ...fields } : row), message, false);
  }

  const xAt = position => (position - origin) * scale / RATE;
  function playhead(position) {
    const x = xAt(position);
    ui.editor.style.setProperty('--playhead', `${x >= 0 && x < width() ? x : -5}px`);
  }
  const frameAt = (event, canvas) => clamp(Math.round(origin + (event.clientX - canvas.getBoundingClientRect().left) * RATE / scale), 0, MAX_FRAMES);

  function startGesture(event, id) {
    if (event.button !== 0 || !event.isPrimary || busy) return;
    stop();
    selected = id;
    const canvas = event.currentTarget;
    const at = frameAt(event, canvas);
    const hit = moving && session.canEdit && current().clips.findLast(item => item.at <= at && at < E.end(item));
    gesture = { canvas, start: event.shiftKey && !moving ? a : at, hit, at: hit?.at };
    canvas.setPointerCapture(event.pointerId);
    if (!moving || !session.canEdit) choose(gesture.start, at);
    else update();
  }

  function moveGesture(event) {
    if (gesture?.canvas !== event.currentTarget) return;
    const at = frameAt(event, gesture.canvas);
    if (gesture.hit) {
      gesture.at = clamp(gesture.hit.at + at - gesture.start, 0, MAX_FRAMES - gesture.hit.length);
      invalidate();
    } else if (!moving || !session.canEdit) choose(gesture.start, at);
  }

  function endGesture(event) {
    if (gesture?.canvas !== event.currentTarget) return;
    moveGesture(event);
    const { hit, at } = gesture;
    gesture = null;
    if (hit && hit.at !== at) {
      choose(at, at + hit.length);
      edit(row => ({ ...row, clips: row.clips.map(item => item.id === hit.id ? { ...item, at } : item) }), 'クリップを移動');
    } else invalidate();
  }

  function drawing(canvas) {
    const w = canvas.clientWidth, h = canvas.clientHeight, ratio = Math.min(devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
      canvas.width = Math.round(w * ratio); canvas.height = Math.round(h * ratio);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return { ctx, w, h };
  }

  function ticks(w) {
    const goal = 94 / scale;
    const base = 10 ** Math.floor(Math.log10(goal));
    const step = [1, 2, 5, 10].map(n => n * base).find(n => n >= goal);
    const list = [];
    for (let i = Math.ceil(origin / RATE / step); xAt(i * step * RATE) < w; i++) list.push([xAt(i * step * RATE), i * step, step]);
    return list;
  }

  function peaks(samples, start, finish) {
    let min = 1, max = -1;
    const size = 256;
    if (finish - start >= size * 2 && !waveform.has(samples)) {
      const blocks = new Float32Array(Math.ceil(samples.length / size) * 2);
      for (let block = 0; block < blocks.length / 2; block++) {
        const [lo, hi] = peaks(samples, block * size, Math.min((block + 1) * size, samples.length));
        blocks[2 * block] = lo; blocks[2 * block + 1] = hi;
      }
      waveform.set(samples, blocks);
    }
    const cached = waveform.get(samples);
    for (let i = start; i < finish;) {
      if (cached && i % size === 0 && i + size <= finish) {
        min = Math.min(min, cached[i / size * 2]); max = Math.max(max, cached[i / size * 2 + 1]); i += size;
      } else { min = Math.min(min, samples[i]); max = Math.max(max, samples[i]); i++; }
    }
    return [min, max];
  }

  function drawClip(ctx, w, h, item, row) {
    const left = xAt(item.at), right = xAt(E.end(item));
    if (right <= 0 || left >= w) return;
    const startX = Math.max(0, left), finishX = Math.min(w, right);
    ctx.fillStyle = row.id === selected ? '#243e38' : '#22343a';
    ctx.fillRect(startX, 2, finishX - startX, h - 4);
    ctx.fillStyle = '#36534d'; ctx.fillRect(startX, 2, finishX - startX, 19);
    if (finishX - startX > 10) {
      ctx.fillStyle = '#d0e6dd'; ctx.font = '11px system-ui';
      ctx.fillText(item.name, startX + 6, 16, finishX - startX - 8);
    }
    const channels = sources.get(item.source).channels;
    if (spectral) { drawSpectrum(ctx, channels[0], item, left, startX, finishX, h); return; }
    const lane = (h - 22) / channels.length;
    ctx.strokeStyle = row.mute ? '#839690' : '#83f0bc';
    ctx.lineWidth = 1;
    channels.forEach((samples, index) => {
      const middle = 21 + (index + .5) * lane;
      ctx.beginPath();
      for (let x = Math.floor(startX); x < finishX; x++) {
        const from = clamp(Math.floor((x - left) * RATE / scale), 0, item.length - 1);
        const to = clamp(Math.ceil((x + 1 - left) * RATE / scale), from + 1, item.length);
        const [lo, hi] = peaks(samples, item.offset + from, item.offset + to);
        ctx.moveTo(x + .5, middle - clamp(hi, -1, 1) * lane * .46);
        ctx.lineTo(x + .5, middle - clamp(lo, -1, 1) * lane * .46 + 1);
      }
      ctx.stroke();
    });
  }

  function drawSpectrum(ctx, samples, item, left, startX, finishX, h) {
    const columns = Math.max(1, Math.ceil((finishX - startX) / 4));
    const height = Math.max(1, Math.floor(h - 23));
    const key = `${item.offset}/${item.length}/${columns}/${height}/${scale}/${startX - left}/${finishX - left}`;
    let cache = spectralCache.get(samples);
    if (!cache) { cache = new Map(); spectralCache.set(samples, cache); }
    let image = cache.get(key);
    spectralCanvas.width = columns; spectralCanvas.height = height;
    const imageContext = spectralCanvas.getContext('2d');
    if (!image) {
      image = imageContext.createImageData(columns, height);
      const bins = Array.from({ length: height }, (_, y) => Math.round(50 * 400 ** (1 - y / Math.max(1, height - 1)) * E.FFT_SIZE / RATE));
      for (let x = 0; x < columns; x++) {
        const pixel = startX + (x + .5) * (finishX - startX) / columns;
        const center = item.offset + Math.floor((pixel - left) * RATE / scale);
        E.spectrum(real, imaginary, samples, center, item.offset, item.offset + item.length);
        for (let y = 0; y < height; y++) {
          const bin = bins[y];
          const magnitude = Math.hypot(real[bin], imaginary[bin]) * 4 / E.FFT_SIZE;
          const db = 20 * Math.log10(Math.max(magnitude, 1e-5));
          const color = spectralColors[Math.round(clamp((db + 85) / 85, 0, 1) * 255)];
          image.data.set(color, (y * columns + x) * 4);
        }
      }
      if (cache.size >= 6) cache.delete(cache.keys().next().value);
      cache.set(key, image);
    }
    imageContext.putImageData(image, 0, 0);
    ctx.drawImage(spectralCanvas, startX, 21, finishX - startX, height);
    if (finishX - startX > 65) {
      ctx.font = '9px Consolas, monospace';
      ctx.fillStyle = '#f5efdf';
      for (const frequency of [100, 1000, 10000]) {
        const y = 21 + height * (1 - Math.log(frequency / 50) / Math.log(400));
        ctx.strokeStyle = '#cec9cb55'; ctx.beginPath(); ctx.moveTo(startX, y); ctx.lineTo(finishX, y); ctx.stroke();
        ctx.fillText(frequency >= 1000 ? `${frequency / 1000} kHz` : `${frequency} Hz`, startX + 5, y - 2);
      }
    }
  }

  function draw() {
    frame = 0;
    const ruler = drawing(ui.ruler);
    const marks = ticks(ruler.w);
    ruler.ctx.font = '10px Consolas, monospace'; ruler.ctx.fillStyle = '#b3c2c1';
    for (const [x, seconds, step] of marks) {
      ruler.ctx.fillRect(x, 23, 1, 10);
      ruler.ctx.fillText(step < 1 ? `${Number(seconds.toFixed(3))}s` : `${Math.round(seconds)}s`, x + 4, 17);
    }
    for (const element of ui.rows.children) {
      const row = tracks.find(item => item.id === element.dataset.id);
      const { ctx, w, h } = drawing(element.querySelector('canvas'));
      ctx.fillStyle = '#29363b';
      for (const [x] of marks) ctx.fillRect(x, 0, 1, h);
      for (const item of row.clips) drawClip(ctx, w, h, gesture?.hit?.id === item.id ? { ...item, at: gesture.at } : item, row);
      if (row.id === selected && b > a) {
        ctx.fillStyle = '#86bdf13b'; ctx.fillRect(xAt(a), 0, xAt(b) - xAt(a), h);
        ctx.fillStyle = '#9ac8ed'; ctx.fillRect(xAt(a), 0, 1, h); ctx.fillRect(xAt(b), 0, 1, h);
      }
    }
  }

  function invalidate() { if (!frame) frame = requestAnimationFrame(draw); }

  function fit() {
    scale = clamp(width() / Math.max(2, E.duration(tracks) / RATE * 1.05), .05, 48_000);
    origin = 0; update();
  }

  function zoom(factor, position = xAt(cursor) >= 0 && xAt(cursor) <= width() ? xAt(cursor) : width() / 2) {
    const middle = origin + position * RATE / scale;
    scale = clamp(scale * factor, .05, 48_000);
    origin = clamp(middle - position * RATE / scale, 0, maxOrigin()); update();
  }

  function asset(name, channels) {
    if (!channels[0]?.length || channels[0].length > MAX_FRAMES) throw Error('1時間以内の音声を指定してください。');
    const source = { id: E.uid(), name, channels };
    sources.set(source.id, source);
    return source;
  }

  function addSources(items, message, at = 0) {
    if (!items.length) return;
    const additions = items.map(source => ({ ...E.track(source.name), clips: [E.clip(source, at)] }));
    selected = additions[0].id;
    commit([...tracks, ...additions], message);
    if (tracks.length === additions.length) fit();
  }

  async function decode(file) {
    const decoder = new OfflineAudioContext(2, 1, RATE);
    let buffer;
    try { buffer = await decoder.decodeAudioData(await file.arrayBuffer()); }
    catch (error) {
      if (typeof WaveBridge === 'undefined') throw error;
      const converted = await WaveBridge.convert(file, 'decode');
      buffer = await decoder.decodeAudioData(await converted.arrayBuffer());
    }
    const channels = Array.from({ length: Math.min(2, buffer.numberOfChannels) }, (_, i) => buffer.getChannelData(i));
    if (buffer.numberOfChannels > 2) {
      const mixed = new OfflineAudioContext(2, buffer.length, RATE);
      const node = mixed.createBufferSource(); node.buffer = buffer; node.connect(mixed.destination); node.start();
      const stereo = await mixed.startRendering();
      return [stereo.getChannelData(0), stereo.getChannelData(1)];
    }
    return channels;
  }

  async function doing(task) {
    if (busy || recorder) return;
    busy = true; stop(); update();
    try { await task(); } catch (error) { note(error.message || String(error)); }
    finally { busy = false; update(); }
  }

  function imports(files) {
    if (!files.length || recorder || requestingMic || !session.canEdit) return;
    void doing(async () => {
      const items = [], failed = [];
      for (const file of files) {
        note(`${file.name} を読み込み中…`);
        try { items.push(asset(file.name, await decode(file))); }
        catch { failed.push(file.name); }
      }
      addSources(items, `${items.length} 件の音声を追加`);
      if (failed.length) note(`${items.length} 件を追加。読み込めなかったファイル ${failed.join('、')}`);
    });
  }

  function demo() {
    if (busy) return;
    const left = new Float32Array(RATE * 8), right = new Float32Array(left.length);
    const melody = [220, 261.63, 329.63, 293.66, 196, 261.63, 349.23, 329.63];
    for (let i = 0; i < left.length; i++) {
      const t = i / RATE, beat = Math.floor(t * 2), phase = t % .5;
      const envelope = Math.min(1, phase * 90) * Math.exp(-phase * 8);
      const tone = Math.PI * 2 * melody[beat % melody.length] * phase;
      const bass = Math.sin(Math.PI * 2 * (58 * phase + 3 * (1 - Math.exp(-phase * 35)))) * Math.exp(-phase * 16) * Math.min(1, phase * 1000);
      left[i] = .32 * Math.sin(tone) * envelope + .25 * bass + .08 * Math.sin(tone * 2) * envelope;
      right[i] = .29 * Math.sin(tone) * envelope + .25 * bass + .11 * Math.sin(tone * 3) * envelope;
    }
    addSources([asset('サンプル · 8秒', [left, right])], 'サンプル波形を追加');
  }

  function playPosition() {
    const elapsed = Math.max(0, (context.currentTime - playback.when) * RATE);
    return Math.floor(playback.a + (playback.loop ? elapsed % (playback.b - playback.a) : Math.min(elapsed, playback.b - playback.a)));
  }

  function stop(keep = true) {
    paused = false;
    if (!playback) return;
    if (keep) cursor = playPosition();
    for (const node of playback.nodes) { try { node.stop(); } catch {} node.disconnect(); }
    playback.output.disconnect();
    playback.split.disconnect();
    playback = null;
    $('meterL').value = 0; $('meterR').value = 0;
    update();
  }

  // FrameForge's preview uses one scheduled source per clip. Preserve that timing model here,
  // with separate stereo gains and no intermediate mix buffer during ordinary playback.
  async function play() {
    if (playback) { stop(); paused = true; return; }
    if (busy || recorder) return;
    const start = b > a ? (paused && !loop ? cursor : a) : cursor;
    const finish = Math.min(b > a ? b : E.duration(tracks), E.duration(tracks));
    if (finish <= start) { note('カーソルを音声のある位置に移動してください。'); return; }
    try {
      context ??= new AudioContext({ sampleRate: RATE });
      await context.resume();
      if (playback || busy || recorder) return;
      const mixer = context.createChannelMerger(2);
      const split = context.createChannelSplitter(2);
      const meters = [context.createAnalyser(), context.createAnalyser()];
      mixer.connect(context.destination); mixer.connect(split);
      meters.forEach((meter, i) => { meter.fftSize = 512; split.connect(meter, i); });
      const meterData = new Float32Array(512);
      const shouldLoop = loop && b > a;
      const audible = E.audible(tracks);
      const nodes = [], buffers = new Map(), events = [];
      function bufferFor(channels, id) {
        if (!buffers.has(id)) {
          const buffer = context.createBuffer(channels.length, channels[0].length, RATE);
          channels.forEach((channel, i) => buffer.copyToChannel(channel, i));
          buffers.set(id, buffer);
        }
        return buffers.get(id);
      }
      if (shouldLoop) events.push({ buffer: bufferFor(E.mixBlock(audible, sources, start, finish), 'loop'), offset: 0, from: start, to: finish, levels: [1, 1] });
      else for (const row of audible) for (const item of row.clips) {
        const from = Math.max(start, item.at), to = Math.min(finish, E.end(item));
        if (from < to) events.push({ buffer: bufferFor(sources.get(item.source).channels, item.source), offset: item.offset + from - item.at, from, to, levels: E.gains(row) });
      }
      const when = context.currentTime + .05;
      playback = { a: start, b: finish, when, loop: shouldLoop, nodes, output: mixer, split };
      for (const { buffer, offset, from, to, levels } of events) {
        const at = when + (from - start) / RATE;
        const source = context.createBufferSource(); source.buffer = buffer;
        const routes = context.createChannelSplitter(buffer.numberOfChannels); source.connect(routes);
        levels.forEach((value, index) => {
          const gain = context.createGain(); gain.gain.value = value;
          routes.connect(gain, index % buffer.numberOfChannels); gain.connect(mixer, 0, index);
        });
        source.loop = shouldLoop;
        if (shouldLoop) source.start(at);
        else source.start(at, offset / RATE, (to - from) / RATE);
        nodes.push(source);
      }
      const instance = playback;
      update();
      function tick() {
        if (playback !== instance) return;
        const position = playPosition();
        if (position >= finish) { stop(); return; }
        ui.clock.textContent = time(position);
        meters.forEach((meter, i) => { meter.getFloatTimeDomainData(meterData); let peak = 0; for (const value of meterData) peak = Math.max(peak, Math.abs(value)); $(i ? 'meterR' : 'meterL').value = peak; });
        playhead(position); requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    } catch (error) { stop(); note(error.message); }
  }

  async function record() {
    if (recorder) { if (recorder.state === 'recording') recorder.stop(); return; }
    if (busy || requestingMic) return;
    requestingMic = true;
    stop(); update();
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: { ideal: 2 }, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
      const at = cursor;
      const active = new MediaRecorder(stream);
      const pieces = [];
      recorder = active;
      const reset = () => {
        stream.getTracks().forEach(input => input.stop());
        recorder = null; ui.record.setAttribute('aria-pressed', 'false'); ui.record.setAttribute('aria-label', '録音開始'); update();
      };
      active.ondataavailable = event => { if (event.data.size) pieces.push(event.data); };
      active.onerror = () => { reset(); note('録音中にエラーが発生しました。'); };
      active.onstop = () => {
        if (recorder !== active) return;
        reset();
        void doing(async () => {
          const channels = await decode(new Blob(pieces, { type: active.mimeType }));
          if (at + channels[0].length > MAX_FRAMES) throw Error('録音位置と長さの合計が1時間を超えています。');
          addSources([asset('マイク録音', channels)], '録音を追加', at);
        });
      };
      active.start(1000); ui.record.setAttribute('aria-pressed', 'true'); ui.record.setAttribute('aria-label', '録音停止');
      note('録音中。赤いボタンか停止ボタンで終了します。');
    } catch {
      stream?.getTracks().forEach(input => input.stop()); recorder = null;
      note('マイクを開けませんでした。ブラウザのマイク許可を確認してください。');
    } finally { requestingMic = false; update(); }
  }

  function panel(title, html, action) {
    ui['panel-title'].textContent = title;
    ui['panel-body'].innerHTML = html;
    ui['panel-submit'].hidden = !action;
    ui['panel-form'].onsubmit = event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      ui.panel.close(); action?.(fields);
    };
    ui.panel.showModal();
  }

  function removeRange(ripple, message) {
    if (!current() || a === b || busy) return;
    const start = a;
    edit(row => E.replaceRange(row, a, b, () => null, ripple), message);
    choose(start);
  }

  function copyRange(cut) {
    if (!current() || a === b || busy) return;
    clipboard = E.copy(current(), a, b);
    pruneSources();
    if (cut) removeRange(true, '切り取り');
    else { update(); note('範囲をコピー'); }
  }

  function pasteRange() {
    if (!current() || !clipboard || busy) return;
    const position = a;
    try {
      edit(row => E.paste(row, position, clipboard), '貼り付け'); choose(position, position + clipboard.length);
    } catch (error) { note(error.message); }
  }

  function readLevels(row, start = a, finish = b) {
    let peak = 0, sum = 0, samples = 0, clipped = 0;
    for (let i = start; i < finish; i += RATE) {
      const block = E.mixBlock([row], sources, i, Math.min(i + RATE, finish));
      for (const channel of block) for (const value of channel) {
        const size = Math.abs(value);
        peak = Math.max(peak, size); sum += value * value; samples++;
        if (size >= 1) clipped++;
      }
    }
    return { peak, rms: Math.sqrt(sum / samples), clipped };
  }

  function applyEffect(kind, value, ratio) {
    if (!current() || a === b || busy) return;
    const start = a, finish = b;
    void doing(async () => {
      note('エフェクトを処理中…');
      await new Promise(resolve => setTimeout(resolve, 0));
      const row = current();
      if (kind === 'reverse') {
        const original = E.copy(row, start, finish);
        const reversed = original.clips.map(item => {
          const source = asset(item.name, E.effect(sources.get(item.source).channels, item, 'reverse', 1, start, finish));
          return E.clip(source, finish - item.at - item.length);
        });
        edit(item => { const remaining = E.replaceRange(item, start, finish, () => null); return { ...remaining, clips: remaining.clips.concat(reversed) }; }, '選択範囲を逆再生に変換');
        return;
      }
      let amount = kind === 'gain' ? E.db(clamp(value, -60, 36)) : clamp(value || 80, 20, 5000);
      if (kind === 'lowpass') amount = clamp(value, 20, 18000);
      if (kind === 'echo') amount = clamp(value, 10, 2000);
      if (kind === 'gate') amount = E.db(clamp(value, -80, -10));
      if (kind === 'compress') amount = { threshold: clamp(value, -60, 0), ratio: clamp(ratio, 1, 20) };
      if (kind === 'normalize') {
        const peak = readLevels({ ...row, gain: 0, pan: 0 }, start, finish).peak;
        if (!peak) { note('選択範囲は無音です。'); return; }
        amount = E.db(clamp(value, -60, 0)) / peak;
        kind = 'gain';
      }
      edit(item => E.replaceRange(item, start, finish, clip => {
        const channels = E.effect(sources.get(clip.source).channels, clip, kind, amount, start, finish);
        return E.clip(asset(clip.name, channels), clip.at);
      }), 'エフェクトを適用');
    });
  }

  function download(blob, filename) {
    const url = URL.createObjectURL(blob), anchor = document.createElement('a');
    anchor.href = url; anchor.download = filename; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  function exportAudio(fields) {
    const start = fields.get('range') === 'selection' ? a : 0;
    const finish = fields.get('range') === 'selection' ? Math.min(b, E.duration(tracks)) : E.duration(tracks);
    if (finish <= start) { note('書き出す範囲に音声がありません。'); return; }
    const format = fields.get('format');
    const mixTracks = E.audible(tracks), mixSources = new Map(sources);
    const bits = format === 'wav16' ? 16 : format === 'wav32' ? 32 : 24;
    void doing(async () => {
      const portions = [E.wavHeader(finish - start, 2, bits)];
      let peaks = 0;
      for (let position = start; position < finish; position += RATE * 4) {
        const block = E.mixBlock(mixTracks, mixSources, position, Math.min(finish, position + RATE * 4));
        for (const channel of block) for (const value of channel) if (Math.abs(value) > 1) peaks++;
        portions.push(E.wavBlock(block, bits));
        note(`書き出し中 ${Math.min(100, Math.round((position + RATE * 4 - start) / (finish - start) * 100))}%`);
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      const wav = new Blob(portions, { type: 'audio/wav' });
      const suffix = format.startsWith('wav') ? 'wav' : format;
      const blob = suffix === 'wav' ? wav : await WaveBridge.convert(wav, suffix);
      download(blob, `WaveStudio-mix.${suffix}`);
      note(peaks ? `書き出し完了。0 dBFSを超えたサンプル ${peaks.toLocaleString()} 件。` : '書き出し完了');
    });
  }

  async function open(file, recovering = false) {
    if (!file || !session.canEdit) return;
    await doing(async () => {
      note('プロジェクトを読み込み中…');
      const loaded = await E.openProject(file);
      sources.clear(); for (const [id, source] of loaded.sources) sources.set(id, source);
      undo.length = redo.length = 0; clipboard = null;
      tracks = loaded.tracks; selected = tracks[0]?.id ?? null;
      a = b = cursor = 0; renderRows(); fit();
      if (recovering) {
        checkpoint = null;
        ui['recovery-banner'].hidden = true;
        note('前回の編集を復元しました。');
      } else note('プロジェクトを開きました。');
      queueRecovery(); session.sync();
    });
  }

  const share = ui['share-dialog'];
  let negotiating = false;
  const peerFields = ui['peer-fields'], peerResult = ui['peer-result'];
  const peerMessage = message => { ui['peer-message'].textContent = message; };

  async function preparePeer(action) {
    if (negotiating) return;
    negotiating = true;
    ui['peer-confirm'].disabled = true;
    try { await action(); }
    catch (error) { peerMessage(error.message || '接続の準備に失敗しました。'); }
    finally { negotiating = false; ui['peer-confirm'].disabled = false; update(); }
  }

  ui.share.onclick = () => {
    if (!session.started) {
      peerFields.hidden = peerResult.hidden = true;
      ui['peer-input'].value = ui['peer-code'].value = '';
      peerMessage('');
    }
    update();
    share.showModal();
  };
  ui['share-close'].onclick = () => share.close();
  ui['share-file'].onclick = async () => {
    if (!tracks.length) return;
    const project = E.saveProject(tracks, sources);
    const file = new File([project], 'WaveStudio-project.wstudio', { type: project.type });
    try {
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: 'WaveStudio プロジェクト' });
        peerMessage('プロジェクトを共有しました。');
      } else {
        download(project, file.name);
        peerMessage('保存した .wstudio ファイルを相手に送ってください。');
      }
    } catch (error) {
      if (error.name !== 'AbortError') {
        download(project, file.name);
        peerMessage('保存した .wstudio ファイルを相手に送ってください。');
      }
    }
  };
  function showCode(code, text) {
    ui['peer-code'].value = code;
    ui['peer-code-label'].textContent = text;
    peerResult.hidden = false;
  }

  ui['invite-peer'].onclick = () => void preparePeer(async () => {
    if (session.started) return;
    sessionProjectSize();
    peerFields.hidden = peerResult.hidden = true;
    let code;
    try { code = await session.invite(ui['local-mode'].checked); }
    catch (error) { if (session.started) session.close(); throw error; }
    showCode(code, '相手に送る招待コード');
    peerFields.hidden = false;
    ui['peer-instructions'].textContent = '招待コードを相手に送り、相手から届いた応答コードをここに貼ります。';
    ui['peer-label'].textContent = '相手から届いた応答コード';
    ui['peer-confirm'].textContent = '接続';
    ui['peer-confirm'].onclick = () => void preparePeer(async () => {
      await session.accept(ui['peer-input'].value);
      peerFields.hidden = true;
      if (!session.connected) peerMessage('接続を待っています…');
    });
    peerMessage('');
  });

  function sessionProjectSize() {
    if (E.saveProject(tracks, sources).size > WaveCollaboration.LIMIT) throw Error('共同編集は64 MiBまでです。ファイル共有をご利用ください。');
  }

  ui['join-peer'].onclick = () => {
    if (session.started || negotiating) return;
    peerFields.hidden = false; peerResult.hidden = true;
    ui['peer-input'].value = '';
    ui['peer-instructions'].textContent = '招待コードを貼って応答コードを作り、招待した相手に送り返します。';
    ui['peer-label'].textContent = '受け取った招待コード';
    ui['peer-confirm'].textContent = '応答コードを作る';
    ui['peer-confirm'].onclick = () => void preparePeer(async () => {
      if (tracks.length && !confirm('接続すると今の編集は相手のプロジェクトに置き換わります。参加しますか？')) return;
      let code;
      try { code = await session.join(ui['peer-input'].value); }
      catch (error) { if (session.started) session.close(); throw error; }
      showCode(code, '相手に送り返す応答コード');
      peerFields.hidden = true;
      peerMessage('招待した相手が応答コードを入力するまで待ちます。');
    });
    ui['peer-input'].focus();
  };

  ui['copy-code'].onclick = async () => {
    try {
      await navigator.clipboard.writeText(ui['peer-code'].value);
      peerMessage('コードをコピーしました。');
    } catch {
      ui['peer-code'].select();
      peerMessage('選択したコードをコピーしてください。');
    }
  };
  ui['give-edit'].onclick = () => {
    try { session.give(); } catch (error) { note(error.message); }
  };
  ui['session-end'].onclick = () => { session.close(); peerFields.hidden = peerResult.hidden = true; };
  window.addEventListener('pagehide', () => { if (session.started) session.close(); });

  ui.import.onclick = () => ui['audio-file'].click();
  ui['audio-file'].onchange = event => { imports([...event.target.files]); event.target.value = ''; };
  ui.open.onclick = () => {
    if (tracks.length && !confirm('現在の編集内容を閉じて別のプロジェクトを開きますか？')) return;
    ui['project-file'].click();
  };
  ui['project-file'].onchange = event => { void open(event.target.files[0]); event.target.value = ''; };
  ui.recover.onclick = () => {
    if (!checkpoint) return;
    if (tracks.length && !confirm('現在の編集を閉じて、自動保存から復元しますか？')) return;
    void open(checkpoint.project, true);
  };
  ui['dismiss-recovery'].onclick = async () => {
    if (!checkpoint || busy || recorder) return;
    ui['dismiss-recovery'].disabled = ui.recover.disabled = true;
    try {
      if (!tracks.length) await WaveRecovery.clear();
      checkpoint = null;
      ui['recovery-banner'].hidden = true;
      ui.autosave.textContent = '自動保存オン';
      queueRecovery(false);
    } catch { note('前回の自動保存を削除できませんでした。'); }
    finally { ui['dismiss-recovery'].disabled = ui.recover.disabled = false; }
  };
  ui.save.onclick = () => {
    try { download(E.saveProject(tracks, sources), 'WaveStudio-project.wstudio'); note('音源を含むプロジェクトを保存しました。'); }
    catch (error) { note(error.message); }
  };
  ui.export.onclick = () => panel('ミックスを書き出す', `<label>形式<select name="format"><option value="wav24">WAV 24-bit</option><option value="wav16">WAV 16-bit</option><option value="wav32">WAV 32-bit float</option>${typeof WaveBridge !== 'undefined' ? '<option value="flac">FLAC 24-bit</option><option value="mp3">MP3 VBR</option>' : ''}</select></label><label>範囲<select name="range"><option value="all">全体</option>${b > a ? '<option value="selection">選択範囲</option>' : ''}</select></label><p>ミュート・ソロ・音量・パンを反映して、48 kHzのステレオにミックスします。</p>`, exportAudio);
  ui.add.onclick = () => { if (busy) return; const row = E.track(`トラック ${tracks.length + 1}`); selected = row.id; commit([...tracks, row], '空のトラックを追加'); };
  ui.demo.onclick = demo;
  ui.rewind.onclick = () => { stop(); choose(0); origin = 0; update(); };
  ui.play.onclick = () => void play();
  ui.stop.onclick = () => { if (recorder?.state === 'recording') recorder.stop(); else { stop(false); cursor = a; update(); } };
  ui.record.onclick = () => void record();
  ui.loop.onclick = () => { stop(); loop = !loop; ui.loop.setAttribute('aria-pressed', loop); note(loop ? '選択範囲のループを有効化' : 'ループを解除'); };
  ui.move.onclick = () => { moving = !moving; ui.move.setAttribute('aria-pressed', moving); ui.editor.classList.toggle('moving', moving); note(moving ? 'クリップを左右にドラッグして移動できます。' : '波形をドラッグして範囲を選択できます。'); };
  ui.spectrum.onclick = () => {
    spectral = !spectral;
    ui.spectrum.setAttribute('aria-pressed', spectral);
    note(spectral ? 'スペクトログラム（50 Hz～20 kHz、ステレオ音源はLチャンネル）' : '波形表示');
    invalidate();
  };
  ui.undo.onclick = () => { if (!busy) restore(undo, redo, '元に戻しました。'); };
  ui.redo.onclick = () => { if (!busy) restore(redo, undo, 'やり直しました。'); };
  ui.cut.onclick = () => copyRange(true);
  ui.copy.onclick = () => copyRange(false);
  ui.paste.onclick = pasteRange;
  ui.delete.onclick = () => removeRange(false, '範囲を削除');
  ui.ripple.onclick = () => removeRange(true, '範囲を削除して後続を詰めました。');
  ui.trim.onclick = () => {
    if (current() && a < b && !busy) edit(row => E.trim(row, a, b), '選択した時間帯だけを残しました。');
  };
  ui.split.onclick = () => { if (!busy) edit(row => E.split(E.split(row, a), b), '選択の境界で分割'); };
  ui.duplicate.onclick = () => {
    if (!session.canEdit || busy || !current() || a === b) return;
    const row = E.duplicate(current(), a, b);
    if (!row) { note('選択範囲に複製するクリップがありません。'); return; }
    stop();
    selected = row.id;
    commit([...tracks, row], '選択範囲を新しいトラックに複製しました。');
  };
  ui['zoom-range'].onclick = () => {
    if (a === b) return;
    scale = clamp(width() * .92 * RATE / (b - a), .05, 48_000);
    origin = clamp(a - width() * .04 * RATE / scale, 0, maxOrigin());
    update();
  };
  ui['zoom-level'].oninput = event => zoom(2 ** Number(event.target.value) / scale);
  ui.editor.addEventListener('wheel', event => {
    if (!(event.ctrlKey || event.metaKey) || !(event.target instanceof HTMLCanvasElement)) return;
    event.preventDefault();
    const position = event.clientX - event.target.getBoundingClientRect().left;
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : 1);
    zoom(Math.exp(-clamp(delta, -200, 200) / 250), position);
  }, { passive: false });
  let pinch = null;
  function touchZoom(event) {
    if (event.touches.length !== 2 || !(event.target instanceof HTMLCanvasElement)) {
      pinch = null;
      return;
    }
    const [first, second] = Array.from(event.touches);
    const distance = Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY);
    if (distance < 5) return;
    event.preventDefault();
    gesture = null;
    const middle = (first.clientX + second.clientX) / 2 - ui.ruler.getBoundingClientRect().left;
    if (pinch) zoom(distance / pinch, middle);
    pinch = distance;
  }
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) ui.editor.addEventListener(type, touchZoom, { passive: false });
  ui.in.onclick = () => zoom(1.6); ui.out.onclick = () => zoom(1 / 1.6); ui.fit.onclick = fit;
  ui.scroll.oninput = () => { origin = Number(ui.scroll.value); playhead(playback ? playPosition() : cursor); invalidate(); };
  ui.from.onchange = () => { stop(); choose(Math.round((Number(ui.from.value) || 0) * RATE), b); };
  ui.to.onchange = () => { stop(); choose(a, Math.round((Number(ui.to.value) || 0) * RATE)); };
  ui.all.onclick = () => { if (current() && !busy) { stop(); choose(0, E.duration([current()])); } };
  ui.inspect.onclick = () => {
    if (!current() || a === b || busy) return;
    const { peak, rms, clipped } = readLevels(current());
    panel('選択範囲のレベル', `<dl><dt>ピーク</dt><dd>${formatDb(peak)}</dd><dt>RMS</dt><dd>${formatDb(rms)}</dd><dt>フルスケール到達</dt><dd>${clipped.toLocaleString()} サンプル</dd></dl><p>選択トラックの音量とパンを反映した値です。</p>`);
  };
  ui.effect.onclick = () => {
    if (!current() || a === b || busy) return;
    panel('選択範囲にエフェクト', '<label>種類<select id="effect-kind" name="kind"><option value="gain">増幅</option><option value="normalize">ピーク正規化</option><option value="compress">コンプレッサー</option><option value="in">フェードイン</option><option value="out">フェードアウト</option><option value="silence">無音化</option><option value="reverse">逆再生</option><option value="highpass">ハイパスフィルター</option><option value="lowpass">ローパスフィルター</option><option value="echo">エコー</option><option value="gate">ノイズゲート</option></select></label><label id="effect-amount-label"><span>増幅量（dB）</span><input id="effect-amount" type="number" name="amount" min="-60" max="36" step="0.1" value="3" required></label><label id="effect-ratio-label" style="display:none">圧縮比（:1）<input id="effect-ratio" type="number" name="ratio" min="1" max="20" step="0.1" value="3" disabled required></label>', fields => applyEffect(fields.get('kind'), Number(fields.get('amount')), Number(fields.get('ratio'))));
    $('effect-kind').onchange = () => {
      const kind = $('effect-kind').value;
      const input = $('effect-amount');
      const options = { gain: ['増幅量（dB）', -60, 36, 3], normalize: ['目標ピーク（dBFS）', -60, 0, -1], highpass: ['カットオフ（Hz）', 20, 5000, 80], lowpass: ['カットオフ（Hz）', 20, 18000, 3000], echo: ['遅延（ミリ秒）', 10, 2000, 250], gate: ['しきい値（dBFS）', -80, -10, -42], compress: ['しきい値（dBFS）', -60, 0, -18] }[kind];
      $('effect-ratio').disabled = kind !== 'compress';
      $('effect-ratio-label').style.display = kind === 'compress' ? '' : 'none';
      input.disabled = !options; $('effect-amount-label').style.display = options ? '' : 'none';
      if (options) { const [label, min, max, value] = options; input.previousElementSibling.textContent = label; Object.assign(input, { min, max, value }); }
    };
  };
  ui.help.onclick = () => panel('ショートカット', '<dl><dt>再生・一時停止</dt><dd>Space</dd><dt>先頭へ</dt><dd>Home</dd><dt>コピー・切り取り・貼り付け</dt><dd>Ctrl/⌘ + C / X / V</dd><dt>元に戻す・やり直す</dt><dd>Ctrl/⌘ + Z / Shift + Z</dd><dt>トラック全選択</dt><dd>Ctrl/⌘ + A</dd><dt>拡大・縮小・全体</dt><dd>＋ / − / 0</dd><dt>選択範囲を拡大</dt><dd>Z</dd><dt>タイムライン上でズーム</dt><dd>Ctrl/⌘ + ホイール</dd><dt>別トラックに複製</dt><dd>Ctrl/⌘ + D</dd><dt>分割</dt><dd>S</dd><dt>範囲を削除</dt><dd>Delete</dd><dt>後続を詰めて削除</dt><dd>Shift + Delete</dd><dt>クリップ移動モード</dt><dd>M</dd><dt>選択範囲をループ</dt><dd>L</dd></dl><p>クリップをダブルクリックすると、クリップ全体を選択できます。</p>');
  ui['panel-close'].onclick = () => ui.panel.close();
  ui.editor.ondragover = event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); ui.editor.classList.add('dragging'); } };
  ui.editor.ondragleave = event => { if (!ui.editor.contains(event.relatedTarget)) ui.editor.classList.remove('dragging'); };
  ui.editor.ondrop = event => { event.preventDefault(); ui.editor.classList.remove('dragging'); imports([...event.dataTransfer.files]); };
  ui.ruler.onpointerdown = event => { stop(); choose(frameAt(event, ui.ruler)); };
  document.addEventListener('keydown', event => {
    if (ui.panel.open || ui['share-dialog'].open || event.target.matches('input,select,textarea,[contenteditable]') || (event.code === 'Space' && event.target.matches('button'))) return;
    const key = event.key.toLowerCase();
    const modifier = event.ctrlKey || event.metaKey;
    const id = modifier ? ({ z: event.shiftKey ? 'redo' : 'undo', y: 'redo', x: 'cut', c: 'copy', v: 'paste', a: 'all', d: 'duplicate' })[key]
      : ({ ' ': 'play', home: 'rewind', delete: event.shiftKey ? 'ripple' : 'delete', s: 'split', m: 'move', l: 'loop', z: 'zoom-range', '+': 'in', '=': 'in', '-': 'out', '0': 'fit' })[key];
    if (id) { event.preventDefault(); ui[id].click(); }
  });
  new ResizeObserver(() => { origin = clamp(origin, 0, maxOrigin()); update(); }).observe(ui.ruler);
  document.addEventListener('visibilitychange', () => { if (document.hidden) void flushRecovery(); });
  renderRows(); update();
  void initializeRecovery();
})();
