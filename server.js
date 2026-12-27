import http from 'http';
import https from 'https';
import { execFile } from 'child_process';
import { URL } from 'url';

const PORT = process.env.PORT || 3001;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_BATCH_HOSTS = 25;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQ = 60;
const rateBuckets = new Map();

const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS || 'http://localhost:5173,http://127.0.0.1:5173,http://localhost:3000,http://127.0.0.1:3000')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);

function setSecurityAndCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  } else if (!origin) {
    res.setHeader('Access-Control-Allow-Origin', 'http://localhost:5173');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function checkRateLimit(ip) {
  const now = Date.now();
  const recent = (rateBuckets.get(ip) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX_REQ) {
    rateBuckets.set(ip, recent);
    return false;
  }
  recent.push(now);
  rateBuckets.set(ip, recent);
  return true;
}

export function sanitizePingHost(rawTarget) {
  if (typeof rawTarget !== 'string') return null;
  const trimmed = rawTarget.trim();
  if (!trimmed || trimmed.length > 253) return null;
  const cleanHost = trimmed.replace(/^https?:\/\//i, '').split('/')[0].split(':')[0];
  if (!cleanHost || cleanHost.length > 253) return null;
  if (cleanHost.startsWith('-') || cleanHost.startsWith('.') || cleanHost.includes('..')) return null;
  if (!/^[a-zA-Z0-9.-]+$/.test(cleanHost)) return null;
  return cleanHost;
}

export function sanitizePublicHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 512) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '[::1]' ||
    host.endsWith('.local') ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    return null;
  }
  return parsed.toString();
}

function realPingHost(target) {
  return new Promise((resolve) => {
    const cleanHost = sanitizePingHost(target);
    if (!cleanHost) {
      return resolve({
        target: String(target || '').slice(0, 64),
        status: 'invalid',
        ping: 0,
        packetLoss: 100,
        error: 'Invalid or unsafe hostname/IP'
      });
    }

    const isWin = process.platform === 'win32';
    const args = isWin ? ['-n', '1', '-w', '2000', cleanHost] : ['-c', '1', '-W', '2', cleanHost];
    const startTime = Date.now();

    execFile('ping', args, { timeout: 3500, windowsHide: true }, (error, stdout) => {
      const duration = Date.now() - startTime;
      if (error || !stdout) {
        return resolve({
          target: cleanHost,
          status: 'offline',
          ping: 0,
          packetLoss: 100,
          rawOutput: 'Hôte non joignable'
        });
      }

      let pingMs = duration;
      const msMatch = stdout.match(/time[=<](\d+)ms/i) || stdout.match(/temps[=<](\d+)ms/i) || stdout.match(/=\s*(\d+)ms/i);
      if (msMatch && msMatch[1]) {
        pingMs = parseInt(msMatch[1], 10);
      }

      let packetLoss = 0;
      const lossMatch = stdout.match(/(\d+)%\s*(loss|perte)/i);
      if (lossMatch && lossMatch[1]) {
        packetLoss = parseFloat(lossMatch[1]);
      }

      const status = packetLoss >= 100 ? 'offline' : (pingMs > 150 || packetLoss > 0 ? 'degraded' : 'online');
      resolve({
        target: cleanHost,
        status,
        ping: pingMs,
        packetLoss,
        rawOutput: stdout.trim().slice(0, 500)
      });
    });
  });
}

function realHttpCheck(url) {
  return new Promise((resolve) => {
    const safeUrl = sanitizePublicHttpUrl(url);
    if (!safeUrl) {
      return resolve({
        target: String(url || '').slice(0, 64),
        status: 'blocked',
        ping: 0,
        httpStatus: 400,
        packetLoss: 100,
        sslValid: false,
        error: 'Invalid or private/internal URL blocked by SSRF policy'
      });
    }

    const client = safeUrl.startsWith('https://') ? https : http;
    const startTime = Date.now();

    const req = client.get(safeUrl, { timeout: 3000 }, (res) => {
      res.resume();
      const duration = Date.now() - startTime;
      const statusCode = res.statusCode || 200;
      const isOk = statusCode >= 200 && statusCode < 400;

      resolve({
        target: safeUrl,
        status: isOk ? (duration > 300 ? 'degraded' : 'online') : 'degraded',
        ping: duration,
        httpStatus: statusCode,
        packetLoss: isOk ? 0 : 50,
        sslValid: safeUrl.startsWith('https://')
      });
    });

    req.on('error', () => {
      const duration = Date.now() - startTime;
      resolve({
        target: safeUrl,
        status: 'offline',
        ping: duration,
        httpStatus: 504,
        packetLoss: 100,
        sslValid: false
      });
    });

    req.on('timeout', () => {
      req.destroy();
      resolve({
        target: safeUrl,
        status: 'offline',
        ping: 0,
        httpStatus: 504,
        packetLoss: 100,
        sslValid: false
      });
    });
  });
}

const server = http.createServer(async (req, res) => {
  setSecurityAndCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const clientIp = req.socket.remoteAddress || 'unknown';
  if (!checkRateLimit(clientIp)) {
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' });
    res.end(JSON.stringify({ error: 'Too Many Requests. Please slow down.' }));
    return;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(req.url || '/', `http://localhost:${PORT}`);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Malformed URL' }));
    return;
  }

  const pathname = parsedUrl.pathname;

  if (pathname === '/api/health' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'active', nodeVersion: process.version, time: new Date().toISOString() }));
    return;
  }

  if (pathname === '/api/ping' && req.method === 'GET') {
    const rawTarget = parsedUrl.searchParams.get('target');
    if (rawTarget !== null && rawTarget.trim() === '') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Target parameter cannot be empty.' }));
      return;
    }
    const target = rawTarget || '8.8.8.8';
    const type = parsedUrl.searchParams.get('type') || 'icmp';

    if (type === 'http' || /^https?:\/\//i.test(target)) {
      const safeUrl = sanitizePublicHttpUrl(target);
      if (!safeUrl) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid or disallowed HTTP target.' }));
        return;
      }
      const result = await realHttpCheck(safeUrl);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }

    const cleanHost = sanitizePingHost(target);
    if (!cleanHost) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid hostname or IPv4 format.' }));
      return;
    }
    const result = await realPingHost(cleanHost);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

  if (pathname === '/api/ping-batch' && req.method === 'POST') {
    let body = '';
    let aborted = false;
    req.on('data', (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) {
        aborted = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Payload exceeds 64 KB safety limit.' }));
        req.destroy();
      }
    });
    req.on('end', async () => {
      if (aborted) return;
      try {
        const parsed = JSON.parse(body || '{}');
        const { hosts } = parsed;
        if (!Array.isArray(hosts) || hosts.length === 0 || hosts.length > MAX_BATCH_HOSTS) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `hosts must be a non-empty array of at most ${MAX_BATCH_HOSTS} items.` }));
          return;
        }

        const results = await Promise.all(
          hosts.map(async (host) => {
            if (!host || typeof host.target !== 'string' || !host.target.trim()) {
              return { status: 'invalid', error: 'Missing target' };
            }
            if (/^https?:\/\//i.test(host.target) || host.type === 'API Service' || host.type === 'Web Server') {
              const httpRes = await realHttpCheck(host.target);
              return { ...host, ...httpRes };
            }
            const pingRes = await realPingHost(host.target);
            return { ...host, ...pingRes };
          })
        );

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ timestamp: new Date().toISOString(), hosts: results }));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON payload.' }));
      }
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not Found', status: 404 }));
});

if (process.env.NODE_ENV !== 'test') {
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`\n🚀 NetPulse Hardened Monitoring Agent running on http://127.0.0.1:${PORT}\n`);
  });
}

export { server };
