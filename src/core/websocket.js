'use strict';

const crypto = require('node:crypto');

const WS_MAGIC = '258EAFA5-E914-47DA-95AB-C5AB0DC85B11';

function encodeFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function upgradeToWebSocket(req, socket, onClose) {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return null;
  }

  const accept = crypto.createHash('sha1').update(key + WS_MAGIC).digest('base64');
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n',
    ].join('\r\n')
  );

  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    if (typeof onClose === 'function') onClose();
  };

  socket.on('data', (chunk) => {
    if (chunk.length < 2) return;
    const opcode = chunk[0] & 0x0f;
    if (opcode === 0x8) {
      // Close frame
      try {
        socket.write(encodeFrame(0x8, Buffer.alloc(0)));
      } catch {
        // ignore
      }
      socket.end();
      finish();
    } else if (opcode === 0x9) {
      // Ping -> Pong
      try {
        socket.write(encodeFrame(0xa, Buffer.alloc(0)));
      } catch {
        // ignore
      }
    }
  });

  socket.on('close', finish);
  socket.on('error', finish);
  socket.on('end', finish);

  return {
    send(text) {
      if (closed || socket.destroyed) return;
      socket.write(encodeFrame(0x1, Buffer.from(String(text), 'utf8')));
    },
    ping() {
      if (closed || socket.destroyed) return;
      socket.write(encodeFrame(0x9, Buffer.alloc(0)));
    },
    close() {
      if (closed || socket.destroyed) return;
      try {
        socket.write(encodeFrame(0x8, Buffer.alloc(0)));
      } catch {
        // ignore
      }
      socket.end();
      finish();
    },
  };
}

module.exports = { upgradeToWebSocket };
