// Comptes : invités avec pseudo, comptes Google, sessions par cookie.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { config, googleEnabled } from './config.js';
import { db, now, tx } from './db.js';

const SESSION_DAYS = 365;
const SESSION_COOKIE = 'sid';
const STATE_COOKIE = 'oauth_state';

export class AuthError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// ---- Cookies -------------------------------------------------------------

export function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

function cookie(name, value, maxAgeSeconds) {
  const attrs = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSeconds}`];
  if (config.secureCookies) attrs.push('Secure');
  return attrs.join('; ');
}

function addCookie(res, value) {
  const existing = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', existing ? [].concat(existing, value) : [value]);
}

// ---- Sessions ------------------------------------------------------------

// Seule l'empreinte du jeton est stockée : une copie de la base ne permet
// pas de reprendre la session de quelqu'un.
const hashToken = (token) => createHash('sha256').update(token).digest('hex');

const insertSessionStmt = db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)');
const deleteSessionStmt = db.prepare('DELETE FROM sessions WHERE token_hash = ?');
const purgeSessionsStmt = db.prepare('DELETE FROM sessions WHERE expires_at < ?');
const sessionUserStmt = db.prepare(`
  SELECT u.id, u.kind, u.email, u.pseudo, u.last_seen_at
  FROM sessions s JOIN users u ON u.id = s.user_id
  WHERE s.token_hash = ? AND s.expires_at > ?`);
const touchUserStmt = db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?');

export async function createSession(res, userId) {
  const token = randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + SESSION_DAYS * 86400e3).toISOString();
  await insertSessionStmt.run(hashToken(token), userId, now(), expires);
  addCookie(res, cookie(SESSION_COOKIE, token, SESSION_DAYS * 86400));
}

// Efface la session en base, sans toucher au cookie : utile juste avant
// d'en créer une nouvelle pour le même navigateur.
export async function forgetSession(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (token) await deleteSessionStmt.run(hashToken(token));
}

export async function destroySession(req, res) {
  await forgetSession(req);
  addCookie(res, cookie(SESSION_COOKIE, '', 0));
}

export async function currentUser(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return null;
  const user = await sessionUserStmt.get(hashToken(token), now());
  if (!user) return null;
  const stamp = now();
  if (user.last_seen_at.slice(0, 13) !== stamp.slice(0, 13)) await touchUserStmt.run(stamp, user.id);
  return user;
}

export const purgeExpiredSessions = async () => purgeSessionsStmt.run(now());

export const isAdmin = (user) => Boolean(user && user.kind === 'google' && user.email && config.adminEmails.has(user.email.toLowerCase()));

export const publicUser = (user) => (user ? { id: user.id, pseudo: user.pseudo, kind: user.kind, isAdmin: isAdmin(user) } : null);

// ---- Pseudos -------------------------------------------------------------

// Renvoie le pseudo nettoyé et sa clé d'unicité (insensible à la casse).
export function normalizePseudo(raw) {
  const pseudo = String(raw ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (pseudo.length < 2 || pseudo.length > 20) throw new AuthError('Le pseudo doit faire entre 2 et 20 caractères.');
  if (!/^[\p{L}\p{N} ._'-]+$/u.test(pseudo)) throw new AuthError('Le pseudo accepte les lettres, chiffres, espaces et . _ \' -');
  return { pseudo, key: pseudo.toLocaleLowerCase('fr') };
}

const pseudoOwnerStmt = db.prepare('SELECT id FROM users WHERE pseudo_key = ?');
const insertUserStmt = db.prepare(`
  INSERT INTO users (kind, google_sub, email, pseudo, pseudo_key, created_at, last_seen_at)
  VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`);
const renameStmt = db.prepare('UPDATE users SET pseudo = ?, pseudo_key = ? WHERE id = ?');

export async function createGuest(rawPseudo) {
  const { pseudo, key } = normalizePseudo(rawPseudo);
  // Vérifier puis écrire dans une même transaction : deux inscriptions du
  // même pseudo à la même seconde donnent un refus clair, pas une erreur 500.
  return tx(async () => {
    if (await pseudoOwnerStmt.get(key)) throw new AuthError('Ce pseudo est déjà pris.', 409);
    const stamp = now();
    const { id } = await insertUserStmt.get('guest', null, null, pseudo, key, stamp, stamp);
    return { id, pseudo, kind: 'guest', isAdmin: false };
  });
}

export async function renameUser(userId, rawPseudo) {
  const { pseudo, key } = normalizePseudo(rawPseudo);
  return tx(async () => {
    const owner = await pseudoOwnerStmt.get(key);
    if (owner && owner.id !== userId) throw new AuthError('Ce pseudo est déjà pris.', 409);
    await renameStmt.run(pseudo, key, userId);
    return pseudo;
  });
}

// Pseudo libre dérivé d'un nom : "Camille", puis "Camille 2", "Camille 3"...
async function freePseudo(name) {
  const base = String(name || 'Joueur').normalize('NFKC').replace(/[^\p{L}\p{N} ._'-]/gu, '').trim().slice(0, 16) || 'Joueur';
  const root = base.length < 2 ? 'Joueur' : base;
  for (let n = 1; ; n++) {
    const pseudo = n === 1 ? root : `${root} ${n}`;
    const key = pseudo.toLocaleLowerCase('fr');
    if (!(await pseudoOwnerStmt.get(key))) return { pseudo, key };
  }
}

// ---- Connexion Google ----------------------------------------------------

const userBySubStmt = db.prepare('SELECT id FROM users WHERE google_sub = ?');
const promoteGuestStmt = db.prepare("UPDATE users SET kind = 'google', google_sub = ?, email = ? WHERE id = ? AND kind = 'guest'");
const updateEmailStmt = db.prepare('UPDATE users SET email = ? WHERE id = ?');
const deleteUserStmt = db.prepare('DELETE FROM users WHERE id = ?');
const guestDatesStmt = db.prepare(`
  SELECT DISTINCT date FROM guesses WHERE user_id = ?
  AND date NOT IN (SELECT date FROM guesses WHERE user_id = ?)`);
const moveStmts = ['guesses', 'results', 'progress'].map((table) => db.prepare(`UPDATE ${table} SET user_id = ? WHERE user_id = ? AND date = ?`));
const clearProgressStmt = db.prepare('DELETE FROM progress WHERE user_id = ? AND date = ?');

// Rattache l'identité Google à un joueur et renvoie son id.
// Un invité qui se connecte garde son historique : soit sa fiche devient le
// compte Google, soit ses parties rejoignent le compte Google existant.
export async function loginWithGoogle(profile, sessionUser) {
  return tx(async () => {
    const guest = sessionUser?.kind === 'guest' ? sessionUser : null;
    const existing = await userBySubStmt.get(profile.sub);
    if (existing) {
      await updateEmailStmt.run(profile.email, existing.id);
      if (guest) {
        // Seules les dates que le compte Google n'a pas jouées sont reprises.
        for (const { date } of await guestDatesStmt.all(guest.id, existing.id)) {
          await clearProgressStmt.run(existing.id, date);
          for (const stmt of moveStmts) await stmt.run(existing.id, guest.id, date);
        }
        await deleteUserStmt.run(guest.id);
      }
      return existing.id;
    }
    if (guest) {
      await promoteGuestStmt.run(profile.sub, profile.email, guest.id);
      return guest.id;
    }
    const { pseudo, key } = await freePseudo(profile.name);
    const stamp = now();
    return (await insertUserStmt.get('google', profile.sub, profile.email, pseudo, key, stamp, stamp)).id;
  });
}

const redirectUri = () => `${config.publicUrl}/auth/google/callback`;

// Étape 1 : envoie le joueur chez Google avec un jeton anti-CSRF.
export function googleAuthUrl(res) {
  if (!googleEnabled) throw new AuthError('La connexion Google n\'est pas configurée.', 404);
  const state = randomBytes(24).toString('base64url');
  addCookie(res, cookie(STATE_COOKIE, state, 600));
  const params = new URLSearchParams({
    client_id: config.google.clientId,
    redirect_uri: redirectUri(),
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account',
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

// Étape 2 : échange le code contre l'identité du joueur.
export async function googleProfileFromCallback(req, res, query) {
  if (!googleEnabled) throw new AuthError('La connexion Google n\'est pas configurée.', 404);
  const expected = parseCookies(req)[STATE_COOKIE] || '';
  const received = query.get('state') || '';
  addCookie(res, cookie(STATE_COOKIE, '', 0));
  const same = expected.length > 0 && expected.length === received.length
    && timingSafeEqual(Buffer.from(expected), Buffer.from(received));
  if (!same) throw new AuthError('Connexion expirée. Réessaie.', 400);
  const code = query.get('code');
  if (!code) throw new AuthError('Connexion Google annulée.', 400);

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: config.google.clientId,
      client_secret: config.google.clientSecret,
      redirect_uri: redirectUri(),
      grant_type: 'authorization_code',
    }),
    signal: AbortSignal.timeout(10000),
  });
  if (!tokenRes.ok) throw new AuthError('Google a refusé la connexion.', 502);
  const { id_token: idToken } = await tokenRes.json();
  if (!idToken) throw new AuthError('Réponse Google incomplète.', 502);

  // Le jeton arrive directement de Google en HTTPS, en échange de notre
  // secret client : ses champs suffisent, sans revérifier la signature.
  const claims = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8'));
  const issuerOk = claims.iss === 'https://accounts.google.com' || claims.iss === 'accounts.google.com';
  if (!issuerOk || claims.aud !== config.google.clientId || claims.exp * 1000 < Date.now()) {
    throw new AuthError('Jeton Google invalide.', 502);
  }
  // Google envoie true, parfois la chaîne "true". Toute autre valeur, absence
  // comprise, est refusée : l'adresse sert à ouvrir la page admin.
  const verified = claims.email_verified === true || claims.email_verified === 'true';
  if (!claims.sub || !claims.email || !verified) {
    throw new AuthError('Ce compte Google n\'a pas d\'adresse vérifiée.', 400);
  }
  return { sub: claims.sub, email: claims.email, name: claims.given_name || claims.name };
}

// Identité simulée pour tester en local, active seulement avec DEV_LOGIN=1.
export function devProfile(email) {
  if (!config.devLogin) throw new AuthError('Introuvable.', 404);
  const clean = String(email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean)) throw new AuthError('Adresse invalide.');
  return { sub: `dev:${clean}`, email: clean, name: clean.split('@')[0] };
}
