import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandHome, loadConfig, resolveVaultDir } from '../config.mjs';
import { listSessions, readSession, searchSessions } from '../vault/store.mjs';
import { syncVault } from '../vault/sync.mjs';

const UI_HTML_PATH = fileURLToPath(new URL('./ui.html', import.meta.url));
const VALID_MODES = new Set(['full', 'compact', 'resume_pack']);
const MAX_BODY_BYTES = 1024 * 1024;

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendHtml(res, statusCode, html) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(html);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let rejected = false;

    req.on('data', (chunk) => {
      if (rejected) {
        return;
      }
      total += chunk.length;
      if (total > maxBytes) {
        rejected = true;
        const err = new Error('Request body exceeds 1 MB limit.');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (rejected) {
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('JSON body must be an object.');
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch (err) {
        const parseErr = new Error(`Invalid JSON body: ${err?.message || err}`);
        parseErr.statusCode = 400;
        reject(parseErr);
      }
    });

    req.on('error', (err) => {
      if (!rejected) {
        reject(err);
      }
    });
  });
}

function parseSessionIdParam(pathname) {
  const rawSegment = pathname.slice('/api/sessions/'.length);
  if (!rawSegment || rawSegment.includes('/')) {
    return null;
  }
  let decoded;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    return null;
  }
  if (
    !decoded ||
    decoded.includes('/') ||
    decoded.includes('\\') ||
    decoded.includes('\0') ||
    decoded === '.' ||
    decoded === '..' ||
    decoded.includes('..')
  ) {
    return null;
  }
  return decoded;
}

function parseLimitParam(rawLimit, defaultValue = 100) {
  if (rawLimit === null || rawLimit === undefined || rawLimit === '') {
    return defaultValue;
  }
  if (!/^\d+$/.test(rawLimit)) {
    const err = new Error(`Invalid limit "${rawLimit}". Expected a positive integer.`);
    err.statusCode = 400;
    throw err;
  }
  const parsed = Number.parseInt(rawLimit, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    const err = new Error(`Invalid limit "${rawLimit}". Expected a positive integer.`);
    err.statusCode = 400;
    throw err;
  }
  return Math.min(parsed, 1000);
}

/**
 * Create an HTTP server serving the Agent Vault viewer UI and JSON API.
 */
export function createViewerServer({ vaultDir, configOverrides } = {}) {
  const effectiveOverrides = {
    ...(configOverrides || {}),
    ...(vaultDir ? { vaultDir: expandHome(vaultDir) } : {}),
  };

  async function getVaultDir() {
    if (vaultDir) {
      return path.resolve(expandHome(vaultDir));
    }
    return path.resolve(await resolveVaultDir(effectiveOverrides));
  }

  return http.createServer(async (req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase();
      const rawUrl = req.url || '/';
      const rawPathname = rawUrl.split('?')[0];
      const urlObj = new URL(rawUrl, 'http://127.0.0.1');
      const pathname = urlObj.pathname;

      if (pathname === '/' || pathname === '/index.html') {
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(res, 405, { error: 'Method not allowed' });
          return;
        }
        const html = await fs.promises.readFile(UI_HTML_PATH, 'utf8');
        if (method === 'HEAD') {
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end();
          return;
        }
        sendHtml(res, 200, html);
        return;
      }

      if (pathname === '/api/sessions') {
        if (method !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed' });
          return;
        }
        const currentVaultDir = await getVaultDir();
        const agent = urlObj.searchParams.get('agent')?.trim() || undefined;
        const machine = urlObj.searchParams.get('machine')?.trim() || undefined;
        const project = urlObj.searchParams.get('project')?.trim() || undefined;
        const query = urlObj.searchParams.get('q')?.trim() || '';
        const limit = parseLimitParam(urlObj.searchParams.get('limit'), 100);

        if (!fs.existsSync(currentVaultDir)) {
          sendJson(res, 200, {
            sessions: [],
            total: 0,
            vaultDir: currentVaultDir,
          });
          return;
        }

        const allMatches = query
          ? await searchSessions(currentVaultDir, {
              query,
              agent,
              machine,
              project,
              limit: 100000,
            })
          : await listSessions(currentVaultDir, {
              agent,
              machine,
              project,
              limit: 100000,
            });

        const list = Array.isArray(allMatches) ? allMatches : [];
        sendJson(res, 200, {
          sessions: list.slice(0, limit),
          total: list.length,
          vaultDir: currentVaultDir,
        });
        return;
      }

      if (rawPathname.startsWith('/api/sessions/')) {
        if (method !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed' });
          return;
        }
        const sessionId = parseSessionIdParam(rawPathname);
        if (!sessionId) {
          sendJson(res, 400, { error: 'Invalid session ID.' });
          return;
        }
        const mode = urlObj.searchParams.get('mode')?.trim() || 'full';
        if (!VALID_MODES.has(mode)) {
          sendJson(res, 400, {
            error: `Invalid mode "${mode}". Expected one of: full, compact, resume_pack.`,
          });
          return;
        }

        const currentVaultDir = await getVaultDir();
        let result;
        try {
          result = await readSession(currentVaultDir, sessionId, { mode });
        } catch (err) {
          const msg = err?.message || 'Failed to read session';
          if (/ambiguous/i.test(msg)) {
            sendJson(res, 409, { error: msg });
          } else if (/not found|no session|enoent|missing/i.test(msg)) {
            sendJson(res, 404, { error: msg });
          } else {
            sendJson(res, 500, { error: msg });
          }
          return;
        }

        const meta = result.meta || result.parsed?.meta || {};
        const turns = result.parsed?.turns ?? result.turns ?? [];
        const artifacts = result.parsed?.artifacts ?? result.artifacts ?? [];

        sendJson(res, 200, {
          session: {
            ...meta,
            relPath: result.relPath,
            mode: result.mode || mode,
            content: result.content,
            turns,
            artifacts,
          },
        });
        return;
      }

      if (pathname === '/api/sync') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed' });
          return;
        }
        const body = await readJsonBody(req);
        for (const flag of ['pull', 'exportLocal', 'push']) {
          if (body[flag] !== undefined && typeof body[flag] !== 'boolean') {
            sendJson(res, 400, { error: `Field "${flag}" must be a boolean.` });
            return;
          }
        }
        if (
          body.agents !== undefined &&
          (!Array.isArray(body.agents) ||
            body.agents.some((a) => typeof a !== 'string' || !a.trim()))
        ) {
          sendJson(res, 400, {
            error: 'Field "agents" must be an array of non-empty agent strings.',
          });
          return;
        }

        const config = await loadConfig(effectiveOverrides);
        const summary = await syncVault(config, {
          pull: body.pull ?? true,
          exportLocal: body.exportLocal ?? true,
          push: body.push ?? false,
          agents: body.agents,
        });
        sendJson(res, 200, summary);
        return;
      }

      sendJson(res, 404, { error: `Route not found: ${pathname}` });
    } catch (err) {
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      sendJson(res, status, { error: err?.message || 'Internal server error' });
    }
  });
}

/**
 * Start the Agent Vault HTTP viewer server and resolve once listening.
 */
export function startViewerServer({
  port = 4789,
  host = '127.0.0.1',
  vaultDir,
  configOverrides,
} = {}) {
  const server = createViewerServer({ vaultDir, configOverrides });

  return new Promise((resolve, reject) => {
    function onStartupError(err) {
      server.removeListener('listening', onListening);
      reject(err);
    }

    function onListening() {
      server.removeListener('error', onStartupError);
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
      const formattedHost = displayHost.includes(':') ? `[${displayHost}]` : displayHost;
      const url = `http://${formattedHost}:${actualPort}`;
      resolve({ server, url, port: actualPort });
    }

    server.once('error', onStartupError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}
