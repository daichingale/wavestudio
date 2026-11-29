(() => {
  'use strict';
  const LIMIT = 64 * 1024 ** 2;
  const CHUNK = 16 * 1024;

  function encode(description) {
    return btoa(JSON.stringify({ v: 1, type: description.type, sdp: description.sdp }));
  }

  function decode(text, type) {
    if (!text || text.length > 240_000) throw Error('接続コードの長さが不正です。');
    let value;
    try { value = JSON.parse(atob(text.trim())); } catch { throw Error('接続コードを読み取れません。'); }
    if (value?.v !== 1 || value.type !== type || typeof value.sdp !== 'string') throw Error('接続コードの種類を確認してください。');
    return { type, sdp: value.sdp };
  }

  function create({ project, receive, changed, active }) {
    let peer, channel, host, connected = false, editing = false, sending = false;
    let pending = false, handoff = false, incoming, timer, deadline;

    function close(message = 'セッションを終了しました。') {
      const previous = peer;
      peer = undefined; channel = undefined;
      connected = editing = sending = pending = handoff = false;
      incoming = undefined;
      clearTimeout(timer);
      clearTimeout(deadline);
      previous?.close();
      changed(message);
    }

    function attach(connection, transport) {
      channel = transport;
      transport.binaryType = 'arraybuffer';
      transport.onopen = () => {
        if (peer !== connection) return;
        clearTimeout(deadline);
        connected = true; editing = host;
        changed(host ? '接続しました。こちらが編集中です。' : '接続しました。相手のプロジェクトを受信します。');
        if (host) sync();
      };
      transport.onclose = () => { if (peer === connection) close('共同編集の接続が切れました。'); };
      transport.onerror = () => { if (peer === connection) close('共同編集の通信に失敗しました。'); };
      let messages = Promise.resolve();
      transport.onmessage = ({ data }) => {
        messages = messages.then(async () => {
          if (peer !== connection) return;
          if (typeof data === 'string') {
            const { type, size } = JSON.parse(data);
            if (type === 'project' && !editing && !incoming && Number.isInteger(size) && size > 0 && size <= LIMIT) {
              incoming = { size, received: 0, chunks: [] };
              changed('相手の編集を受信中…');
              return;
            }
            if (type === 'done' && incoming && incoming.received === incoming.size) {
              const blob = new Blob(incoming.chunks);
              incoming = undefined;
              await receive(blob, () => peer === connection);
              if (peer === connection) changed('相手の編集を反映しました。');
              return;
            }
            if (type === 'edit' && !editing && !incoming) {
              editing = true;
              changed('こちらが編集中です。');
              return;
            }
          } else if (incoming && data instanceof ArrayBuffer && data.byteLength && data.byteLength <= CHUNK && incoming.received + data.byteLength <= incoming.size) {
            incoming.chunks.push(data);
            incoming.received += data.byteLength;
            return;
          }
          throw Error('共同編集の受信データが不正です。');
        }).catch(() => { if (peer === connection) close('共同編集の受信データを読み込めませんでした。'); });
      };
    }

    function start(isHost) {
      if (peer) throw Error('現在のセッションを終了してください。');
      const connection = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
      peer = connection; host = isHost;
      connection.onconnectionstatechange = () => {
        if (peer === connection && ['failed', 'closed'].includes(connection.connectionState)) close('共同編集の接続に失敗しました。別のネットワークかファイル共有を試してください。');
      };
      if (host) attach(connection, connection.createDataChannel('wave-studio'));
      else connection.ondatachannel = event => {
        if (peer === connection && event.channel.label === 'wave-studio' && !channel) attach(connection, event.channel);
        else event.channel.close();
      };
      changed('接続コードを準備中…');
      return connection;
    }

    async function localCode(connection, description) {
      await connection.setLocalDescription(description);
      if (connection.iceGatheringState !== 'complete') await new Promise(resolve => {
        const finish = () => {
          clearTimeout(timeout);
          connection.removeEventListener('icegatheringstatechange', check);
          resolve();
        };
        const check = () => { if (connection.iceGatheringState === 'complete') finish(); };
        const timeout = setTimeout(finish, 7000);
        connection.addEventListener('icegatheringstatechange', check);
        check();
      });
      if (peer !== connection) throw Error('セッションが終了しました。');
      if (!/^a=candidate:/m.test(connection.localDescription.sdp)) {
        throw Error('このネットワークでは直接接続の経路が見つかりません。ファイル共有か同じブラウザ内の接続を使ってください。');
      }
      return encode(connection.localDescription);
    }

    function localConnection(id, isHost) {
      if (peer) throw Error('現在のセッションを終了してください。');
      const pipe = new BroadcastChannel(`wavestudio-${location.pathname}-${id}`);
      const me = isHost ? id : crypto.randomUUID();
      let other = isHost ? null : id;
      const transport = {
        readyState: 'connecting', bufferedAmount: 0,
        send(data) { pipe.postMessage({ from: me, to: other, type: 'data', data }); },
      };
      const connection = {
        id, local: true,
        connect(recipient) {
          if (other || typeof recipient !== 'string') throw Error('すでに接続しています。');
          other = recipient;
          pipe.postMessage({ from: me, to: other, type: 'open' });
          transport.readyState = 'open';
          transport.onopen();
        },
        close() {
          if (transport.readyState === 'open') pipe.postMessage({ from: me, to: other, type: 'close' });
          transport.readyState = 'closed';
          pipe.close();
        },
      };
      pipe.onmessage = ({ data: packet }) => {
        if (peer !== connection || packet?.to !== me || packet.from !== other) return;
        if (packet.type === 'open' && transport.readyState === 'connecting') {
          transport.readyState = 'open'; transport.onopen();
        } else if (packet.type === 'close') {
          transport.onclose();
        } else if (packet.type === 'data' && transport.readyState === 'open') {
          transport.onmessage({ data: packet.data });
        }
      };
      peer = connection; host = isHost;
      attach(connection, transport);
      changed('同じブラウザのタブとの接続を待っています。');
      return me;
    }

    async function invite(local = false) {
      if (local) {
        const id = crypto.randomUUID();
        localConnection(id, true);
        return `WS-LOCAL:${id}`;
      }
      const connection = start(true);
      return localCode(connection, await connection.createOffer());
    }

    async function join(code) {
      const local = code.trim().match(/^WS-LOCAL:([0-9a-f-]{36})$/);
      if (local) {
        const me = localConnection(local[1], false);
        return `WS-LOCAL-ANSWER:${local[1]}:${me}`;
      }
      const offer = decode(code, 'offer');
      const connection = start(false);
      await connection.setRemoteDescription(offer);
      return localCode(connection, await connection.createAnswer());
    }

    async function accept(code) {
      if (!peer || !host) throw Error('先に招待コードを作ってください。');
      if (peer.local) {
        const matching = code.trim().match(/^WS-LOCAL-ANSWER:([0-9a-f-]{36}):([0-9a-f-]{36})$/);
        if (!matching || matching[1] !== peer.id) throw Error('この招待に対応する応答コードを貼ってください。');
        peer.connect(matching[2]);
        return;
      }
      await peer.setRemoteDescription(decode(code, 'answer'));
      if (!connected) {
        clearTimeout(deadline);
        deadline = setTimeout(() => close('直接接続できませんでした。ファイル共有か別のネットワークを試してください。'), 25000);
      }
    }

    function sync() {
      if (!connected || !editing) return;
      pending = true;
      clearTimeout(timer);
      timer = setTimeout(() => void flush(), 450);
    }

    async function flush() {
      if (!pending || sending || !connected || !editing) return;
      const transport = channel;
      sending = true;
      try {
        while (channel === transport && pending) {
          pending = false;
          const blob = project();
          if (blob.size > LIMIT) throw Error('共同編集は64 MiBまでです。ファイル共有をご利用ください。');
          transport.send(JSON.stringify({ type: 'project', size: blob.size }));
          for (let offset = 0; offset < blob.size; offset += CHUNK) {
            while (transport.readyState === 'open' && transport.bufferedAmount > 512 * 1024) await new Promise(resolve => setTimeout(resolve, 25));
            if (channel !== transport || transport.readyState !== 'open') return;
            const block = await blob.slice(offset, offset + CHUNK).arrayBuffer();
            if (channel !== transport || transport.readyState !== 'open') return;
            transport.send(block);
          }
          transport.send('{"type":"done"}');
        }
        if (channel === transport && handoff) {
          transport.send('{"type":"edit"}');
          editing = handoff = false;
          changed('相手に編集権を渡しました。');
        } else if (channel === transport) changed('編集を同期しました。');
      } catch (error) {
        if (channel === transport) {
          handoff = false;
          changed(error.message || '共同編集の送信に失敗しました。');
        }
      } finally {
        if (channel === transport) {
          sending = false;
          changed();
        }
      }
    }

    function give() {
      if (!connected || !editing || handoff || active()) return;
      project();
      handoff = true;
      pending = true;
      changed('最新版を送信して編集権を渡しています…');
      void flush();
    }

    return { invite, join, accept, sync, give, close, get started() { return Boolean(peer); },
      get connected() { return connected; }, get hosting() { return host; },
      get canEdit() { return !peer || (host && !connected) || (editing && !handoff); },
      get canGive() { return connected && editing && !handoff; } };
  }

  const api = { create, LIMIT };
  globalThis.WaveCollaboration = api;
  if (typeof module !== 'undefined') module.exports = api;
})();
