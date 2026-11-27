// Piùnaise : serveur HTTP sans dépendance. Sert l'interface, l'API du jeu,
// la connexion Google et les tuiles de carte mises en cache.

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { adminOverview, createPin, removePin, updatePin } from './src/admin.js';
import {
  AuthError, createGuest, createSession, currentUser, destroySession, devProfile, forgetSession,
  googleAuthUrl, googleProfileFromCallback, isAdmin, loginWithGoogle, publicUser, purgeExpiredSessions, renameUser,
} from './src/auth.js';
import { scheduleBackups } from './src/backup.js';
import { config, googleEnabled, ROOT } from './src/config.js';
import { db, seedCatalog } from './src/db.js';
import { ensureDaily, GameError, getState, ownsPractice, purgeOldPractice, startPractice, submitGuess, todayStr } from './src/game.js';
import { invalidateLeaderboard, leaderboard } from './src/leaderboard.js';
import { getTile, initTileCache, TILE_HEADERS, tileCacheBytes, warmTileCache } from './src/tiles.js';

const MAX_BODY_BYTES = 16 * 1024;

const STATIC_ROOTS = [
  { prefix: '/vendor/maplibre/', dir: join(ROOT, 'node_modules', 'maplibre-gl', 'dist'), cache: 'public, max-age=604800' },
  { prefix: '/vendor/bricolage/', dir: join(ROOT, 'node_modules', '@fontsource-variable', 'bricolage-grotesque', 'files'), cache: 'public, max-age=604800' },
  // no-cache = revalidation par ETag : une mise à jour du jeu est vue tout de
  // suite, et un fichier inchangé coûte une réponse 304 vide.
  { prefix: '/', dir: join(ROOT, 'public'), cache: 'no-cache' },
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

// La page admin charge une carte avec étiquettes directement chez le
// fournisseur : c'est la seule origine externe autorisée.
const mapOrigin = new URL(config.tiles.adminStyleUrl).origin;
const CSP = [
  "default-src 'self'",
  `img-src 'self' data: blob: ${mapOrigin}`,
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  `connect-src 'self' ${mapOrigin}`,
  // MapLibre dessine la carte dans un worker créé depuis un blob.
  "worker-src 'self' blob:",
  "child-src blob:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

// ---- Outils HTTP ---------------------------------------------------------

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function redirect(res, location) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
  res.end();
}

async function readJson(req) {
  if (!(req.headers['content-type'] || '').includes('application/json')) throw new HttpError(415, 'JSON attendu.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Requête trop lourde.');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('objet attendu');
    return body;
  } catch {
    throw new HttpError(400, 'JSON invalide.');
  }
}

// Une requête qui modifie des données doit venir de la page du jeu.
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host || origin === new URL(config.publicUrl).origin;
  } catch {
    return false;
  }
}

function clientIp(req) {
  const forwarded = config.trustProxy ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
  return forwarded || req.socket.remoteAddress || 'inconnu';
}

const buckets = new Map();
function rateLimit(key, max, windowMs) {
  const stamp = Date.now();
  let bucket = buckets.get(key);
  if (!bucket || bucket.reset < stamp) {
    bucket = { count: 0, reset: stamp + windowMs };
    buckets.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > max) throw new HttpError(429, 'Trop de requêtes. Réessaie dans un instant.');
}

function requireUser(ctx) {
  if (!ctx.user) throw new HttpError(401, 'Choisis un pseudo pour jouer.');
  return ctx.user;
}

function requireAdmin(ctx) {
  if (!isAdmin(ctx.user)) throw new HttpError(403, 'Réservé à l\'admin.');
  return ctx.user;
}

// ---- Fichiers statiques --------------------------------------------------

async function serveStatic(req, res, pathname) {
  const wanted = pathname === '/' || pathname === '/admin' ? '/index.html' : pathname;
  const root = STATIC_ROOTS.find((r) => wanted.startsWith(r.prefix));
  const file = normalize(join(root.dir, decodeURIComponent(wanted.slice(root.prefix.length))));
  if (file !== root.dir && !file.startsWith(root.dir + sep)) throw new HttpError(404, 'Introuvable.');
  let info;
  try {
    info = await stat(file);
  } catch {
    throw new HttpError(404, 'Introuvable.');
  }
  if (!info.isFile()) throw new HttpError(404, 'Introuvable.');

  const etag = `W/"${info.size}-${Math.round(info.mtimeMs)}"`;
  const headers = {
    'Content-Type': MIME[extname(file)] || 'application/octet-stream',
    'Cache-Control': root.cache,
    ETag: etag,
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  res.writeHead(200, { ...headers, 'Content-Length': info.size });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  createReadStream(file).pipe(res);
}

// ---- Routes --------------------------------------------------------------

// Ouvre une session pour l'identité donnée. Un invité déjà en jeu garde
// son historique, d'où le classement à recalculer.
async function signIn(ctx, profile) {
  const userId = await loginWithGoogle(profile, ctx.user);
  await forgetSession(ctx.req);
  await createSession(ctx.res, userId);
  invalidateLeaderboard();
}

const routes = [
  // La version sert à vérifier, après une mise en ligne, quel code tourne.
  ['GET', /^\/healthz$/, (ctx) => sendJson(ctx.res, 200, { ok: true, version: config.version })],

  ['GET', /^\/api\/me$/, (ctx) => sendJson(ctx.res, 200, {
    user: publicUser(ctx.user),
    version: config.version,
    googleEnabled,
    devLogin: config.devLogin,
    today: todayStr(),
    attribution: config.tiles.attribution,
    adminStyleUrl: isAdmin(ctx.user) ? config.tiles.adminStyleUrl : null,
  })],

  ['POST', /^\/api\/guest$/, async (ctx) => {
    if (ctx.user) throw new HttpError(409, 'Tu es déjà connecté.');
    rateLimit(`guest:${clientIp(ctx.req)}`, 20, 3600e3);
    const body = await readJson(ctx.req);
    const guest = await createGuest(body.pseudo);
    await createSession(ctx.res, guest.id);
    sendJson(ctx.res, 201, { user: guest });
  }],

  ['POST', /^\/api\/pseudo$/, async (ctx) => {
    const user = requireUser(ctx);
    const body = await readJson(ctx.req);
    const pseudo = await renameUser(user.id, body.pseudo);
    invalidateLeaderboard();
    sendJson(ctx.res, 200, { user: { ...publicUser(user), pseudo } });
  }],

  ['POST', /^\/api\/logout$/, async (ctx) => {
    await destroySession(ctx.req, ctx.res);
    sendJson(ctx.res, 200, { ok: true });
  }],

  ['GET', /^\/auth\/google$/, (ctx) => redirect(ctx.res, googleAuthUrl(ctx.res))],

  ['GET', /^\/auth\/google\/callback$/, async (ctx) => {
    try {
      await signIn(ctx, await googleProfileFromCallback(ctx.req, ctx.res, ctx.url.searchParams));
      redirect(ctx.res, '/?connexion=google');
    } catch (err) {
      if (!(err instanceof AuthError)) console.error('connexion Google :', err);
      const message = err instanceof AuthError ? err.message : 'La connexion Google a échoué.';
      redirect(ctx.res, `/?erreur=${encodeURIComponent(message)}`);
    }
  }],

  // Connexion simulée, refusée (404) sans DEV_LOGIN=1.
  ['POST', /^\/api\/dev-login$/, async (ctx) => {
    const body = await readJson(ctx.req);
    await signIn(ctx, devProfile(body.email));
    sendJson(ctx.res, 200, { ok: true });
  }],

  ['GET', /^\/api\/daily$/, async (ctx) => {
    const user = requireUser(ctx);
    // ?partie=<clé> rouvre une partie d'essai du joueur, sinon la daily du jour.
    const key = ctx.url.searchParams.get('partie');
    sendJson(ctx.res, 200, await getState(user.id, key && ownsPractice(key, user.id) ? key : todayStr()));
  }],

  // Partie d'essai : 13 nouveaux lieux, hors classement, autant de fois qu'on veut.
  ['POST', /^\/api\/practice$/, async (ctx) => {
    const user = requireUser(ctx);
    rateLimit(`practice:${user.id}`, 40, 3600e3);
    sendJson(ctx.res, 201, await getState(user.id, await startPractice(user.id)));
  }],

  ['POST', /^\/api\/guess$/, async (ctx) => {
    const user = requireUser(ctx);
    rateLimit(`guess:${user.id}`, 60, 60e3);
    const body = await readJson(ctx.req);
    // Sans lat ni lng : le temps s'est écoulé avant qu'une punaise soit posée.
    const placed = body.lat != null && body.lng != null;
    const finished = await submitGuess(user.id, String(body.date), body.idx, placed ? Number(body.lat) : null, placed ? Number(body.lng) : null);
    if (finished) invalidateLeaderboard();
    // open: false : le pin suivant reste caché, son chrono n'a pas démarré.
    sendJson(ctx.res, 200, await getState(user.id, String(body.date), { open: false }));
  }],

  ['GET', /^\/api\/leaderboard$/, async (ctx) => {
    sendJson(ctx.res, 200, await leaderboard(ctx.url.searchParams.get('scope'), todayStr(), ctx.user?.id ?? null));
  }],

  ['GET', /^\/api\/admin\/pins$/, async (ctx) => {
    requireAdmin(ctx);
    sendJson(ctx.res, 200, { ...(await adminOverview()), tileCacheBytes: tileCacheBytes() });
  }],

  ['POST', /^\/api\/admin\/pins$/, async (ctx) => {
    const admin = requireAdmin(ctx);
    const id = await createPin(await readJson(ctx.req), admin.id);
    sendJson(ctx.res, 201, { id });
  }],

  ['PUT', /^\/api\/admin\/pins\/(\d+)$/, async (ctx, id) => {
    requireAdmin(ctx);
    await updatePin(Number(id), await readJson(ctx.req));
    sendJson(ctx.res, 200, { ok: true });
  }],

  ['DELETE', /^\/api\/admin\/pins\/(\d+)$/, async (ctx, id) => {
    requireAdmin(ctx);
    sendJson(ctx.res, 200, { outcome: await removePin(Number(id)) });
  }],

  ['GET', /^\/tiles\/(\d+)\/(\d+)\/(\d+)\.pbf$/, async (ctx, z, x, y) => {
    const tile = await getTile(Number(z), Number(x), Number(y));
    const cacheState = { 'Cache-Control': TILE_HEADERS['Cache-Control'], 'X-Tile-Cache': tile.cached ? 'hit' : 'miss' };
    // Tuile vide (pleine mer à fort zoom) : 204, que la carte dessine sans rien.
    if (tile.buffer.length === 0) {
      ctx.res.writeHead(204, cacheState);
      ctx.res.end();
      return;
    }
    ctx.res.writeHead(200, { ...TILE_HEADERS, ...cacheState, 'Content-Length': tile.buffer.length });
    ctx.res.end(tile.buffer);
  }],
];

async function handle(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', CSP);

  const url = new URL(req.url, 'http://local');
  const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  if (mutating && !sameOrigin(req)) throw new HttpError(403, 'Origine refusée.');

  for (const [method, pattern, handler] of routes) {
    const match = pattern.exec(url.pathname);
    if (!match || method !== req.method) continue;
    await handler({ req, res, url, user: await currentUser(req) }, ...match.slice(1));
    return;
  }
  const dynamic = ['/api/', '/auth/', '/tiles/'].some((p) => url.pathname.startsWith(p));
  if (dynamic || !['GET', 'HEAD'].includes(req.method)) throw new HttpError(404, 'Introuvable.');
  await serveStatic(req, res, url.pathname);
}

const server = createServer((req, res) => {
  handle(req, res).catch((err) => {
    const status = err.status || 500;
    if (status >= 500) console.error(`${req.method} ${req.url} :`, err);
    if (res.headersSent) {
      res.end();
      return;
    }
    sendJson(res, status, { error: status >= 500 && !(err instanceof GameError) ? 'Erreur du serveur.' : err.message });
  });
});

// ---- Démarrage -----------------------------------------------------------

const seeded = await seedCatalog();
if (seeded) console.log(`catalogue : ${seeded} lieux chargés`);
const daily = await ensureDaily(todayStr());
await purgeOldPractice();
await purgeExpiredSessions();
// Une purge ratée (base injoignable un instant) se retente à l'heure suivante.
setInterval(() => {
  purgeExpiredSessions().catch((err) => console.error(`purge des sessions impossible : ${err.message}`));
}, 3600e3).unref();
await scheduleBackups();
setInterval(() => buckets.clear(), 3600e3).unref();

initTileCache()
  .then((bytes) => {
    console.log(`cache de tuiles : ${(bytes / 1048576).toFixed(1)} Mo`);
    return warmTileCache();
  })
  .then((fetched) => {
    if (fetched) console.log(`cache de tuiles : ${fetched} tuiles de la vue du monde préchargées`);
  });

server.listen(config.port, config.host, () => {
  console.log(`Piùnaise ${config.version} écoute sur http://${config.host}:${config.port} (adresse publique ${config.publicUrl})`);
  console.log(`daily n°${daily.number} du ${daily.date} | Google ${googleEnabled ? 'actif' : 'non configuré'} | admins ${config.adminEmails.size}`);
  if (config.devLogin) console.log('ATTENTION : DEV_LOGIN=1, connexion simulée ouverte. À ne jamais activer en ligne.');
});

function shutdown() {
  server.close(async () => {
    await db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
