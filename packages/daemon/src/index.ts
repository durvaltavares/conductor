/**
 * conductord — the daemon.
 *
 * W0 OWNS THIS FILE. Read-only for Tracks A–E.
 *
 * ROUTE AUTO-REGISTRATION. Every .ts file in src/routes/ is imported and
 * registered as a Fastify plugin. Adding an endpoint means adding a FILE, never
 * editing a shared route table — that's what keeps five parallel agents from
 * colliding here. One route file per track:
 *
 *   routes/health.ts     W0
 *   routes/session.ts    Track A
 *   routes/preview.ts    Track D
 *   routes/workspace.ts  Track C
 *
 * Each must `export default async function (app: FastifyInstance) { ... }`.
 */

import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { WS_PATH, DEFAULT_PORT } from '@conductor/shared';
import { dbPath, openDb } from './db/index.js';
import { pinProjectColors } from './session/store.js';
import { startBackups } from './db/backup.js';
import { initEventLog } from './eventlog.js';
import { initHub, hub } from './hub.js';
import { initWindows } from './session/windows.js';
import { refuseNonLocal } from './guard.js';
import { decideAtBoot, storageNow } from './storage.js';
import { updates } from './build.js';
import { askFirst } from './setup.js';

const HERE = dirname(fileURLToPath(import.meta.url));

/** Localhost only. This is the primary security boundary — see PLAN.md §10. */
const HOST = process.env.CONDUCTOR_HOST ?? '127.0.0.1';
const PORT = Number(process.env.CONDUCTOR_PORT ?? DEFAULT_PORT);

/**
 * Bearer token. Scaffolded now, enforced when CONDUCTOR_TOKEN is set.
 * Left opt-in for local development so tracks aren't blocked plumbing auth;
 * turning it on is an I5 hardening item, not a v1 feature.
 */
const TOKEN = process.env.CONDUCTOR_TOKEN ?? null;

/**
 * Whether `given` is the token, in constant time. A different length is refused
 * before comparing, which timingSafeEqual requires; it reveals only the length.
 */
function isToken(given: string | null | undefined): boolean {
  if (!TOKEN || given == null) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The two sockets a browser opens: the feed and a terminal (Amendment 137). A browser
 * cannot set Authorization on a WebSocket, so these carry the token as `?token=`.
 */
function isBrowserSocket(url: string, upgrade: string | undefined): boolean {
  if (upgrade?.toLowerCase() !== 'websocket') return false;
  const path = url.split('?', 1)[0]!;
  return path === WS_PATH || path.startsWith('/ws/term/');
}

async function registerRoutes(app: FastifyInstance): Promise<void> {
  const dir = join(HERE, 'routes');
  let files: string[];
  try {
    files = readdirSync(dir).filter(
      (f) => (f.endsWith('.ts') || f.endsWith('.js')) && !f.endsWith('.d.ts'),
    );
  } catch {
    app.log.warn('no routes/ directory found');
    return;
  }

  for (const file of files.sort()) {
    const url = pathToFileURL(join(dir, file)).href;
    const mod = (await import(url)) as { default?: unknown };
    if (typeof mod.default !== 'function') {
      app.log.warn(`routes/${file} has no default-exported plugin — skipped`);
      continue;
    }
    await app.register(mod.default as Parameters<FastifyInstance['register']>[0]);
    app.log.info(`registered routes/${file}`);
  }
}

import { migrateReleaseGrants } from './session/agent-commands.js';

declare module 'fastify' {
  interface FastifyRequest { authenticated: boolean }
}

export async function build(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? 'info' },
  });

  const db = openDb();
  // Every project without a colour bar gets the one auto gives it, kept from now on (Amendment 210).
  migrateReleaseGrants(db);
  pinProjectColors(db);
  initEventLog(db);
  initHub();
  // The models' windows kept before a restart, for the hand-off cap (Amendment 163).
  initWindows(db);

  // Before the token check, and unconditional: a token is opt-in, this is not.
  app.addHook('onRequest', async (req, reply) => {
    // Every API answer's declared type is the only one (Amendment 198): a page that names one
    // in a `<script src>` gets it refused as a script, not run as whatever it sniffs like.
    if (req.url.startsWith('/api/')) reply.header('X-Content-Type-Options', 'nosniff');
    const refused = refuseNonLocal(req.headers.host, req.headers.origin);
    if (!refused) return;
    if (req.headers.upgrade) {
      // A WebSocket upgrade arrives on a socket the HTTP server has already let go
      // of. A normal reply is written to it and nobody ever closes it, so the next
      // app.close() waits on that socket forever. Answer on the raw socket and end it.
      reply.hijack();
      req.raw.socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    await reply.code(403).send({ error: `refused: ${refused} is not local` });
  });

  // Local development may disable authentication. A local connection alone is not a signed-in request.
  app.decorateRequest('authenticated', false);
  if (TOKEN) {
    app.addHook('onRequest', async (req, reply) => {
      // The proxy path is loaded by an iframe, which cannot set headers.
      if (req.url.startsWith('/preview/')) return;
      if (isBrowserSocket(req.url, req.headers.upgrade)) {
        // The socket's credential is its ?token= (Amendment 137); verifyClient checks it again.
        const token = new URL(req.url, 'http://localhost').searchParams.get('token');
        if (isToken(token)) return;
        // As for the guard's refusal above: answer on the raw socket and end it.
        reply.hijack();
        req.raw.socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const header = req.headers.authorization;
      if (!isToken(header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : null)) {
        return reply.code(401).send({ error: 'unauthorized' });
      }
      req.authenticated = true;
    });
  }

  await app.register(websocket, {
    options: {
      // A snapshot with many agents can be large; a replay batch larger.
      maxPayload: 16 * 1024 * 1024,
      verifyClient: TOKEN
        ? (info, done) => {
            const url = new URL(info.req.url ?? '/', 'http://localhost');
            done(isToken(url.searchParams.get('token')));
          }
        : undefined,
    },
  });

  app.get(WS_PATH, { websocket: true }, (socket) => {
    hub().add(socket);
  });

  await registerRoutes(app);

  return app;
}

async function main(): Promise<void> {
  // Nothing is written under home until the user says so (Amendment 46).
  if (decideAtBoot() === 'undecided') await askFirst(HOST, PORT);
  const where = storageNow();
  console.log(where.saved ? `[storage] keeping data in ${where.dir}` : `[storage] ${where.mode}: nothing is saved`);
  // Before build() migrates, so the start's backup is of the database as it was (Amendment 176).
  const stopBackups = startBackups(dbPath());
  const app = await build();
  app.addHook('onClose', async () => updates.stop());
  try {
    await app.listen({ host: HOST, port: PORT });
    updates.start();
    app.log.info(`conductord on http://${HOST}:${PORT}  (ws ${WS_PATH})`);
    if (!TOKEN) {
      app.log.warn('CONDUCTOR_TOKEN unset — auth disabled. Localhost bind is the only guard.');
    }
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      app.log.info(`${sig} — shutting down`);
      stopBackups();
      void app.close().then(() => process.exit(0));
    });
  }
}

// Only run when executed directly, so the spike and tests can import build().
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  void main();
}
