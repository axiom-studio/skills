// The call engine's one WebSocket (call-engine design §4, PROTOCOL in
// README.md): JSON control frames both ways, and binary audio frames of a
// 5-byte header (kind u8, seq u32 little-endian) followed by s16le mono PCM.
// This is the edge's EngineConnection port; nothing here knows about
// meetings, pages or replies.

export const CALL_PROTOCOL_VERSION = 1;
export const FRAME_MIC = 0x01;
export const FRAME_SPEECH = 0x02;
const HEADER_BYTES = 5;
// Audio waiting in the socket beyond this (about 8 s of mic audio) is dropped
// frame by frame: a live call is better served by a gap the engine sees in
// the seq than by audio that arrives late.
const MAX_BUFFERED_BYTES = 256 * 1024;
const MAX_JSON_BYTES = 64 * 1024;

export function encodeAudioFrame(kind, seq, pcm) {
  if (!Number.isInteger(seq) || seq < 0 || seq > 0xffffffff) throw new Error('invalid audio frame seq');
  const frame = Buffer.allocUnsafe(HEADER_BYTES + pcm.length);
  frame.writeUInt8(kind, 0);
  frame.writeUInt32LE(seq, 1);
  pcm.copy(frame, HEADER_BYTES);
  return frame;
}

export function decodeAudioFrame(bytes) {
  const frame = Buffer.from(bytes);
  if (frame.length < HEADER_BYTES || (frame.length - HEADER_BYTES) % 2 !== 0) throw new Error('invalid audio frame');
  return { kind: frame.readUInt8(0), seq: frame.readUInt32LE(1), pcm: frame.subarray(HEADER_BYTES) };
}

// The engine endpoint as a ws(s) URL; configured as http(s) like the other
// core service URLs the runtime is given.
export function callEngineURL(value) {
  const url = new URL(value);
  if (url.username || url.password) throw new Error('Call engine URL is invalid');
  if (url.protocol === 'http:') url.protocol = 'ws:';
  else if (url.protocol === 'https:') url.protocol = 'wss:';
  if (!['ws:', 'wss:'].includes(url.protocol)) throw new Error('Call engine URL is invalid');
  return url.toString();
}

function parse(data) {
  try {
    if (typeof data === 'string') {
      if (data.length > MAX_JSON_BYTES) return null;
      const message = JSON.parse(data);
      return message && typeof message === 'object' && typeof message.type === 'string' ? { message } : null;
    }
    const frame = decodeAudioFrame(data);
    return frame.kind === FRAME_SPEECH ? frame : null;
  } catch { return null; }
}

// EngineConnection: open(handlers) dials once and resolves with a link when
// the socket is open. handlers.message(object), handlers.audio(seq, pcm) for
// speech frames, handlers.closed() exactly once after the link opened.
export function engineSocket({ url, WebSocketImpl = globalThis.WebSocket, connectTimeoutMs = 10000 }) {
  const target = callEngineURL(url);
  return {
    open(handlers) {
      return new Promise((resolve, reject) => {
        let socket;
        try { socket = new WebSocketImpl(target); } catch { reject(new Error('The call service is unavailable')); return; }
        socket.binaryType = 'arraybuffer';
        let opened = false, done = false;
        const timer = setTimeout(() => fail(), connectTimeoutMs);
        timer.unref?.();
        const fail = () => {
          if (opened) return;
          clearTimeout(timer);
          try { socket.close(); } catch { /* not open */ }
          reject(new Error('The call service is unavailable'));
        };
        const closed = () => {
          if (!opened || done) return;
          done = true;
          handlers.closed();
        };
        const link = {
          send(message) {
            const text = JSON.stringify(message);
            if (socket.readyState === 1) socket.send(text);
          },
          sendAudio(seq, pcm) {
            if (socket.readyState !== 1 || socket.bufferedAmount > MAX_BUFFERED_BYTES) return;
            socket.send(encodeAudioFrame(FRAME_MIC, seq, pcm));
          },
          close(code = 1000) {
            try { socket.close(code); } catch { /* already closing */ }
            closed();
          },
        };
        socket.addEventListener('open', () => {
          opened = true;
          clearTimeout(timer);
          resolve(link);
        });
        socket.addEventListener('error', () => { if (!opened) fail(); });
        socket.addEventListener('close', () => { if (!opened) fail(); else closed(); });
        socket.addEventListener('message', event => {
          if (done) return;
          const frame = parse(event.data);
          // A frame outside the protocol ends the link; the edge resumes.
          if (!frame) link.close(1002);
          else if (frame.message) handlers.message(frame.message);
          else handlers.audio(frame.seq, frame.pcm);
        });
      });
    },
  };
}
