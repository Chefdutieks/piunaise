// Tests du contrôle des mesures envoyées par la page. Ce module ne touche ni
// à la base ni au réseau : il transforme un lot en lignes de journal.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { RUM_MAX_EVENTS, rumLines } from '../src/rum.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SESSION = 'a1b2c3d4e5f6';
const about = {
  device: 'téléphone', os: 'iOS', browser: 'Safari',
  user: { id: 7, pseudo: 'Camille' }, visitor: 'abc123def456', version: '9.9.9',
};
const batch = (events, extra = {}) => ({ s: SESSION, e: events, ...extra });
const only = (events, extra) => rumLines(batch(events, extra), about).lines;

test('chaque mesure donne une ligne typée, avec la session et l\'appareil', () => {
  const lines = only([
    { t: 'vital', n: 'lcp', v: 1234.6 },
    { t: 'api', c: '/api/guess', s: 200, ms: 181.4, v: 'partie' },
    { t: 'temps', n: 'carte_prete', ms: 902.2, v: 'partie' },
    { t: 'vue', n: 'accueil', ms: 12000 },
    { t: 'tache', n: 3, ms: 420.5, max: 210.2, v: 'partie' },
  ]);
  assert.deepEqual(lines, [
    ['rum_vital', { session: SESSION, appareil: 'téléphone', nom: 'lcp', valeur: 1235 }],
    ['rum_api', { session: SESSION, appareil: 'téléphone', chemin: '/api/guess', statut: 200, ms: 181, vue: 'partie' }],
    ['rum_temps', { session: SESSION, appareil: 'téléphone', nom: 'carte_prete', ms: 902, vue: 'partie' }],
    ['rum_vue', { session: SESSION, appareil: 'téléphone', nom: 'accueil', ms: 12000 }],
    ['rum_tache', { session: SESSION, appareil: 'téléphone', nombre: 3, ms: 421, max: 210, vue: 'partie' }],
  ]);
});

test('le premier lot d\'une visite décrit le joueur et son écran, les suivants non', () => {
  const [first, ...rest] = only([{ t: 'vital', n: 'fcp', v: 300 }], { p: 1, c: { l: 390, h: 844, r: '4g' } });
  assert.equal(first[0], 'rum_session');
  assert.deepEqual(first[1], {
    session: SESSION, appareil: 'téléphone', joueur: 7, pseudo: 'Camille', visiteur: 'abc123def456',
    systeme: 'iOS', navigateur: 'Safari', largeur: 390, hauteur: 844, reseau: '4g', version: '9.9.9',
  });
  assert.equal(rest.length, 1);
  // Seule la ligne de session porte le pseudo.
  assert.equal('pseudo' in rest[0][1], false);
  assert.equal(only([{ t: 'vital', n: 'fcp', v: 300 }], { p: 0 }).some(([type]) => type === 'rum_session'), false);
});

test('un écran ou un réseau fantaisiste est ignoré sans refuser le lot', () => {
  const [[, session]] = only([], { p: 1, c: { l: 'large', h: -4, r: '5g-ultra' } });
  assert.equal(session.largeur, undefined);
  assert.equal(session.hauteur, undefined);
  assert.equal(session.reseau, undefined);
  assert.equal(only([], { p: 1, c: 'pas un objet' }).length, 1);
});

test('le décalage de mise en page garde trois décimales', () => {
  assert.deepEqual(only([{ t: 'vital', n: 'cls', v: 0.03449 }])[0][1].valeur, '0.034');
  assert.deepEqual(only([{ t: 'vital', n: 'cls', v: 0 }])[0][1].valeur, '0.000');
});

test('un numéro dans une adresse est remplacé', () => {
  const [[, line]] = only([{ t: 'api', c: '/api/admin/pins/128', s: 200, ms: 12 }]);
  assert.equal(line.chemin, '/api/admin/pins/:id');
});

test('le statut 0 est gardé : il veut dire aucune réponse', () => {
  const [[, line]] = only([{ t: 'api', c: '/api/daily', s: 0, ms: 30000 }]);
  assert.equal(line.statut, 0);
});

test('une mesure inconnue, hors bornes ou mal formée est écartée et comptée', () => {
  const { lines, dropped } = rumLines(batch([
    { t: 'vital', n: 'inconnu', v: 10 },
    { t: 'vital', n: 'lcp', v: -1 },
    { t: 'vital', n: 'lcp', v: Number.POSITIVE_INFINITY },
    { t: 'vital', n: 'lcp', v: '1200' },
    { t: 'vital', n: 'cls', v: 250 },
    { t: 'api', c: 'https://ailleurs.test/api/x', s: 200, ms: 5 },
    { t: 'api', c: '/api/guess', s: 99, ms: 5 },
    { t: 'api', c: '/api/guess', s: 200, ms: 9e9 },
    { t: 'temps', n: 'temps_invente', ms: 5 },
    { t: 'vue', n: 'page_secrete', ms: 5 },
    { t: 'tache', n: 0, ms: 5, max: 5 },
    { t: 'constructor' },
    { t: 'toString', n: 'lcp', v: 1 },
    'pas un objet',
    null,
    { t: 'vital', n: 'ttfb', v: 80 },
  ]), about);
  assert.equal(dropped, 15);
  assert.deepEqual(lines.map(([type, fields]) => [type, fields.nom]), [['rum_vital', 'ttfb']]);
});

test('aucun texte libre de la page n\'entre dans le journal', () => {
  const evil = 'x statut=500\n2026-01-01T00:00:00.000Z erreur_serveur';
  const { lines } = rumLines(batch([
    { t: 'vital', n: evil, v: 1 },
    { t: 'api', c: `/api/${evil}`, s: 200, ms: 1 },
    { t: 'temps', n: 'carte_prete', ms: 1, v: evil },
    { t: 'vue', n: evil, ms: 1000 },
  ], { p: 1, c: { l: 390, h: 844, r: evil } }), { ...about, user: null });
  const written = JSON.stringify(lines);
  assert.equal(written.includes('erreur_serveur'), false);
  assert.equal(written.includes('statut=500'), false);
  // La mesure valide est gardée, sans son nom d'écran inventé.
  const temps = lines.find(([type]) => type === 'rum_temps');
  assert.equal(temps[1].vue, undefined);
});

test('un lot sans session valide, sans liste ou trop gros est refusé', () => {
  for (const body of [
    null,
    {},
    { s: 'COURT', e: [] },
    { s: 'avec espace 12', e: [] },
    { s: `${SESSION}\nrum_api`, e: [] },
    { s: SESSION },
    { s: SESSION, e: 'pas une liste' },
    { s: SESSION, e: Array.from({ length: RUM_MAX_EVENTS + 1 }, () => ({ t: 'vital', n: 'lcp', v: 1 })) },
  ]) {
    assert.throws(() => rumLines(body, about), RangeError);
  }
  assert.equal(rumLines(batch(Array.from({ length: RUM_MAX_EVENTS }, () => ({ t: 'vital', n: 'lcp', v: 1 }))), about).lines.length, RUM_MAX_EVENTS);
});

test('la page charge le script de mesure avant le jeu, et le jeu sait s\'en passer', () => {
  const html = readFileSync(join(ROOT, 'public', 'index.html'), 'utf8');
  assert.ok(html.indexOf('src="/rum.js"') > 0, 'index.html ne charge pas /rum.js');
  assert.ok(html.indexOf('src="/rum.js"') < html.indexOf('src="/app.js"'), '/rum.js doit venir avant /app.js');
  const app = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
  assert.match(app, /const rum = window\.rum \?\? \{/);
});

// Décision du 29 novembre 2026 : la page où l'on se connecte s'appelle la page
// de connexion, et le sas qui reçoit un joueur connu la page d'accueil.
// Jusqu'à la 0.3.1 les mesures écrivaient "accueil" pour la première et
// "depart" pour la seconde.
test('les deux premières pages portent leur nom dans les mesures', () => {
  const app = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
  assert.match(app, /welcome: 'connexion'/, 'la page de connexion ne s\'appelle pas "connexion"');
  assert.match(app, /start: 'accueil'/, 'la page d\'accueil ne s\'appelle pas "accueil"');
  // Une page restée ouverte avec l'ancien script envoie encore "depart".
  assert.equal(rumLines(batch([{ t: 'vue', n: 'depart', ms: 1000 }]), about).dropped, 0);
});

test('les noms que la page envoie sont ceux que le serveur accepte', () => {
  const sources = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8') + readFileSync(join(ROOT, 'public', 'rum.js'), 'utf8');
  const sent = (pattern) => [...sources.matchAll(pattern)].map((match) => match[1]);
  const accepted = (event) => rumLines(batch([event]), about).dropped === 0;
  for (const name of new Set([...sent(/rum\.chrono\('([a-z_]+)'/g), ...sent(/timeMap\('([a-z_]+)'\)/g), ...sent(/rum\.temps\('([a-z_]+)'/g)])) {
    assert.ok(accepted({ t: 'temps', n: name, ms: 10 }), `temps "${name}" envoyé par la page mais refusé par le serveur`);
  }
  for (const name of new Set([...sent(/rum\.vue\('([a-z_]+)'\)/g), ...sent(/(?:welcome|start|game|admin): '([a-z_]+)'/g)])) {
    assert.ok(accepted({ t: 'vue', n: name, ms: 1000 }), `écran "${name}" envoyé par la page mais refusé par le serveur`);
  }
  for (const name of new Set(sent(/t: 'vital', n: '([a-z]+)'/g))) {
    assert.ok(accepted({ t: 'vital', n: name, v: 1 }), `indicateur "${name}" envoyé par la page mais refusé par le serveur`);
  }
});
