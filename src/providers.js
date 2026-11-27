// Fournisseurs de connexion : Google, Apple, Microsoft, Discord, Facebook.
// Tous suivent le même parcours OAuth 2 en deux étapes. Ce fichier ne
// connaît que leurs différences, et rend la même fiche pour chacun :
// { provider, sub, email, emailVerified, name }.

import { randomBytes, sign, timingSafeEqual } from 'node:crypto';
import { AuthError, parseCookies, setCookie } from './auth.js';
import { config, enabledProviders } from './config.js';

const STATE_COOKIE = 'oauth_state';
const STATE_SECONDS = 600;
const TIMEOUT_MS = 10_000;

const base64url = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
const firstWord = (value) => String(value || '').trim().split(/\s+/)[0] || '';
const cleanEmail = (value) => (typeof value === 'string' && value.includes('@') ? value.trim().toLowerCase() : null);

// Lit les champs d'un jeton d'identité. Le jeton arrive directement du
// fournisseur en HTTPS, en échange de notre secret : ses champs suffisent,
// sans revérifier la signature. L'émetteur, le destinataire et la date de
// fin sont contrôlés.
function readIdToken(idToken, { issuerOk, audience, label }) {
  let claims = null;
  try {
    claims = JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8'));
  } catch {
    throw new AuthError(`Jeton ${label} illisible.`, 502);
  }
  if (!claims || !issuerOk(claims) || claims.aud !== audience || !(claims.exp * 1000 > Date.now()) || !claims.sub) {
    throw new AuthError(`Jeton ${label} invalide.`, 502);
  }
  return claims;
}

async function fetchJson(label, url, options = {}) {
  let response;
  try {
    response = await fetch(url, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new AuthError(`${label} ne répond pas. Réessaie dans un instant.`, 502);
  }
  if (!response.ok) throw new AuthError(`${label} a refusé la connexion.`, 502);
  try {
    return await response.json();
  } catch {
    throw new AuthError(`Réponse ${label} illisible.`, 502);
  }
}

const bearer = (token) => ({ headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });

// Apple n'a pas de secret fixe. Le secret est un jeton signé avec la clé
// privée du compte développeur, valable ici cinq minutes.
function appleClientSecret() {
  const { clientId, teamId, keyId, privateKey } = config.auth.apple;
  const stamp = Math.floor(Date.now() / 1000);
  const head = base64url({ alg: 'ES256', kid: keyId });
  const body = base64url({ iss: teamId, iat: stamp, exp: stamp + 300, aud: 'https://appleid.apple.com', sub: clientId });
  const signature = sign('sha256', Buffer.from(`${head}.${body}`), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${head}.${body}.${signature.toString('base64url')}`;
}

const verifiedFlag = (value) => value === true || value === 'true';

// label : nom affiché sur le bouton et dans les messages.
// verifiesEmail : le fournisseur garantit que l'adresse appartient au joueur.
// Sans cette garantie l'adresse n'est jamais retenue, car elle sert à ouvrir
// la page admin et à retrouver un compte existant.
const PROVIDERS = {
  google: {
    label: 'Google',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scope: 'openid email profile',
    authorizeExtra: { prompt: 'select_account' },
    profile({ id_token: idToken }) {
      const claims = readIdToken(idToken, {
        label: 'Google',
        audience: config.auth.google.clientId,
        issuerOk: (c) => c.iss === 'https://accounts.google.com' || c.iss === 'accounts.google.com',
      });
      return { sub: claims.sub, email: claims.email, emailVerified: verifiedFlag(claims.email_verified), name: claims.given_name || firstWord(claims.name) };
    },
  },

  apple: {
    label: 'Apple',
    authorizeUrl: 'https://appleid.apple.com/auth/authorize',
    tokenUrl: 'https://appleid.apple.com/auth/token',
    scope: 'name email',
    // Apple exige ce mode dès qu'on demande le nom ou l'adresse : il renvoie
    // le joueur par un formulaire POST, que le serveur convertit en GET.
    authorizeExtra: { response_mode: 'form_post' },
    clientSecret: appleClientSecret,
    profile({ id_token: idToken }, hints) {
      const claims = readIdToken(idToken, {
        label: 'Apple',
        audience: config.auth.apple.clientId,
        issuerOk: (c) => c.iss === 'https://appleid.apple.com',
      });
      // Apple ne donne le prénom qu'à la toute première connexion, hors du jeton.
      return { sub: claims.sub, email: claims.email, emailVerified: verifiedFlag(claims.email_verified), name: hints.name };
    },
  },

  microsoft: {
    label: 'Microsoft',
    authorizeUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    scope: 'openid email profile',
    authorizeExtra: { prompt: 'select_account' },
    profile({ id_token: idToken }) {
      const claims = readIdToken(idToken, {
        label: 'Microsoft',
        audience: config.auth.microsoft.clientId,
        // L'émetteur porte l'identifiant de l'organisation du compte.
        issuerOk: (c) => typeof c.tid === 'string' && c.iss === `https://login.microsoftonline.com/${c.tid}/v2.0`,
      });
      // Une organisation peut écrire n'importe quelle adresse dans ce champ :
      // elle n'est pas tenue pour vérifiée.
      return { sub: claims.sub, email: claims.email, emailVerified: false, name: firstWord(claims.name) };
    },
  },

  discord: {
    label: 'Discord',
    authorizeUrl: 'https://discord.com/oauth2/authorize',
    tokenUrl: 'https://discord.com/api/oauth2/token',
    scope: 'identify email',
    async profile({ access_token: token }) {
      if (!token) throw new AuthError('Réponse Discord incomplète.', 502);
      const user = await fetchJson('Discord', 'https://discord.com/api/users/@me', bearer(token));
      return { sub: user.id, email: user.email, emailVerified: user.verified === true, name: user.global_name || user.username };
    },
  },

  facebook: {
    label: 'Facebook',
    authorizeUrl: 'https://www.facebook.com/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/oauth/access_token',
    scope: 'public_profile,email',
    // Facebook attend l'échange du code en GET, paramètres dans l'adresse.
    tokenMethod: 'GET',
    async profile({ access_token: token }) {
      if (!token) throw new AuthError('Réponse Facebook incomplète.', 502);
      const user = await fetchJson('Facebook', 'https://graph.facebook.com/me?fields=id,first_name,name,email', bearer(token));
      // Facebook ne dit pas si l'adresse a été confirmée.
      return { sub: user.id, email: user.email, emailVerified: false, name: user.first_name || firstWord(user.name) };
    },
  },
};

// Fournisseurs actifs, dans l'ordre d'affichage des boutons.
export const providerList = () => enabledProviders.map((name) => ({ name, label: PROVIDERS[name].label }));
export const providerLabel = (name) => PROVIDERS[name]?.label ?? name;

function activeProvider(name) {
  if (!enabledProviders.includes(name)) throw new AuthError('Cette connexion n\'est pas disponible.', 404);
  return PROVIDERS[name];
}

const redirectUri = (name) => `${config.publicUrl}/auth/${name}/callback`;

// Étape 1 : adresse du fournisseur où envoyer le joueur. Le jeton d'état,
// gardé dans un cookie, prouve au retour que la demande venait de ce navigateur.
export function authUrl(name, res) {
  const provider = activeProvider(name);
  const state = `${name}.${randomBytes(24).toString('base64url')}`;
  setCookie(res, STATE_COOKIE, state, STATE_SECONDS);
  const params = new URLSearchParams({
    client_id: config.auth[name].clientId,
    redirect_uri: redirectUri(name),
    response_type: 'code',
    scope: provider.scope,
    state,
    ...provider.authorizeExtra,
  });
  return `${provider.authorizeUrl}?${params}`;
}

// Étape 2 : échange le code reçu contre l'identité du joueur.
// hints : ce que le fournisseur donne hors du jeton, comme le prénom chez Apple.
export async function profileFromCallback(name, req, res, query) {
  const provider = activeProvider(name);
  const expected = parseCookies(req)[STATE_COOKIE] || '';
  const received = query.get('state') || '';
  setCookie(res, STATE_COOKIE, '', 0);
  const same = expected.startsWith(`${name}.`) && expected.length === received.length
    && timingSafeEqual(Buffer.from(expected), Buffer.from(received));
  if (!same) throw new AuthError('Connexion expirée. Réessaie.', 400);
  const code = query.get('code');
  if (!code) throw new AuthError(`Connexion ${provider.label} annulée.`, 400);

  const form = new URLSearchParams({
    code,
    client_id: config.auth[name].clientId,
    client_secret: provider.clientSecret ? provider.clientSecret() : config.auth[name].clientSecret,
    redirect_uri: redirectUri(name),
    grant_type: 'authorization_code',
  });
  const tokens = provider.tokenMethod === 'GET'
    ? await fetchJson(provider.label, `${provider.tokenUrl}?${form}`, { headers: { Accept: 'application/json' } })
    : await fetchJson(provider.label, provider.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form,
    });

  const raw = await provider.profile(tokens, { name: firstWord(query.get('name')).slice(0, 40) });
  if (!raw.sub) throw new AuthError(`Réponse ${provider.label} incomplète.`, 502);
  const email = cleanEmail(raw.email);
  const emailVerified = Boolean(email && raw.emailVerified);
  return { provider: name, sub: String(raw.sub), email: emailVerified ? email : null, emailVerified, name: raw.name || '' };
}
