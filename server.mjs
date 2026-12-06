import http from 'node:http';
import zlib from 'node:zlib';

const PORT = Number(process.env.PORT ?? 4567);
const DEFAULT_DELAY_MS = Number(process.env.DELAY_MS ?? 750);
const DEFAULT_CHUNKS = Number(process.env.CHUNKS ?? 6);

// Generate a deterministic, valid 1000x1000 RGB PNG (about 1.1 MB) with no external assets.
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createTestPng(width = 1000, height = 1000) {
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  // Deterministic PRNG for pixel grain so zlib output stays large (about 1.1 MB)
  // while keeping a bold, unmistakable visual checkerboard + border pattern.
  let seed = 0x12345678;
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter type: None
    const isBorder = y < 24 || y >= height - 24;
    const tileY = (y >> 6) & 1;
    for (let x = 0; x < width; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const noise = (seed >>> 26) & 0x1f;
      const p = rowStart + 1 + x * 3;
      if (isBorder || x < 24 || x >= width - 24) {
        raw[p] = 20;
        raw[p + 1] = 40;
        raw[p + 2] = 60;
      } else if (((x >> 6) & 1) === tileY) {
        raw[p] = 16 + noise;
        raw[p + 1] = 138 + noise;
        raw[p + 2] = 152 + noise;
      } else {
        raw[p] = 216 + (noise >> 1);
        raw[p + 1] = 132 + noise;
        raw[p + 2] = 36 + noise;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw, { level: 1 });
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG_BUFFER = createTestPng(1000, 1000);

let nextId = 1;
let requests = [];

function getStats() {
  let abortedRequests = 0;
  let completedRequests = 0;
  let inFlightRequests = 0;
  let totalBytesSent = 0;
  let rangeHeaderCount = 0;
  let conditionalHeaderCount = 0;

  for (const r of requests) {
    totalBytesSent += r.bytesSent;
    if (r.rangeHeader) rangeHeaderCount += 1;
    if (r.ifNoneMatch || r.ifModifiedSince) conditionalHeaderCount += 1;
    if (r.status === 'aborted') abortedRequests += 1;
    else if (r.status === 'completed') completedRequests += 1;
    else inFlightRequests += 1;
  }

  return {
    totalRequests: requests.length,
    inFlightRequests,
    abortedRequests,
    completedRequests,
    totalBytesSent,
    rangeHeaderCount,
    conditionalHeaderCount,
    imageByteLength: PNG_BUFFER.length,
    requests: requests.slice(-50),
  };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(body)),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);

  if (url.pathname === '/stats') {
    sendJson(res, 200, getStats());
    return;
  }

  if (url.pathname === '/reset') {
    requests = [];
    nextId = 1;
    console.log('[server] stats reset');
    sendJson(res, 200, { ok: true });
    return;
  }

  if (url.pathname === '/image.png') {
    const delayMs = Math.max(0, Number(url.searchParams.get('delayMs') ?? DEFAULT_DELAY_MS));
    const chunks = Math.max(1, Number(url.searchParams.get('chunks') ?? DEFAULT_CHUNKS));

    const entry = {
      id: nextId++,
      url: url.pathname + url.search,
      startedAtMs: Date.now(),
      endedAtMs: null,
      status: 'in-flight',
      bytesSent: 0,
      chunksSent: 0,
      rangeHeader: req.headers.range ?? null,
      ifNoneMatch: req.headers['if-none-match'] ?? null,
      ifModifiedSince: req.headers['if-modified-since'] ?? null,
    };
    requests.push(entry);

    console.log(
      `[server] #${entry.id} GET ${entry.url} range=${entry.rangeHeader ?? 'none'} (delay=${delayMs}ms)`
    );

    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': String(PNG_BUFFER.length),
      'Cache-Control': 'public, max-age=3600',
      ETag: '"repro-png-v1"',
      'Accept-Ranges': 'bytes',
    });

    const chunkSize = Math.ceil(PNG_BUFFER.length / chunks);
    const intervalMs = chunks > 1 ? Math.floor(delayMs / (chunks - 1)) : 0;
    let offset = 0;
    let timer = null;
    let closed = false;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    res.on('close', () => {
      closed = true;
      cleanup();
      if (!res.writableEnded) {
        entry.status = 'aborted';
        entry.endedAtMs = Date.now();
        console.log(
          `[server] #${entry.id} ABORTED after ${entry.endedAtMs - entry.startedAtMs}ms (${entry.bytesSent}/${PNG_BUFFER.length} bytes)`
        );
      }
    });

    const writeNextChunk = () => {
      if (closed || res.destroyed) return;
      const end = Math.min(offset + chunkSize, PNG_BUFFER.length);
      const slice = PNG_BUFFER.subarray(offset, end);
      offset = end;
      entry.bytesSent += slice.length;
      entry.chunksSent += 1;

      if (offset >= PNG_BUFFER.length) {
        res.end(slice, () => {
          entry.status = 'completed';
          entry.endedAtMs = Date.now();
          console.log(
            `[server] #${entry.id} COMPLETED in ${entry.endedAtMs - entry.startedAtMs}ms (${entry.bytesSent} bytes)`
          );
        });
      } else {
        res.write(slice);
        timer = setTimeout(writeNextChunk, intervalMs);
      }
    };

    writeNextChunk();
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(
    `[server] listening on http://127.0.0.1:${PORT} (1000x1000 PNG, ${PNG_BUFFER.length} bytes, default delay ${DEFAULT_DELAY_MS}ms)`
  );
});
