// Le script de mesure de la page, exécuté dans une fausse page. Aucun
// navigateur ne tourne : le test pilote l'horloge, la visibilité de l'onglet
// et relève les mesures que le script veut envoyer.
//
// Règle vérifiée ici : une durée n'est gardée que si l'onglet est resté
// devant le joueur du début à la fin de la mesure.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(join(ROOT, 'public', 'rum.js'), 'utf8');

// Ouvre une fausse page et y charge rum.js. hidden : la page s'ouvre dans un
// onglet d'arrière-plan.
function openPage({ hidden = false } = {}) {
  let now = 0;
  const sent = [];
  const listeners = { document: {}, window: {} };
  const on = (target) => (type, handler) => { (listeners[target][type] ??= []).push(handler); };
  const fire = (target, type) => { for (const handler of listeners[target][type] ?? []) handler(); };

  const document = { hidden, addEventListener: on('document') };
  const window = {
    document,
    performance: { now: () => now },
    crypto: { getRandomValues: (bytes) => bytes.fill(7) },
    // Le lot est relu ici, à la place du serveur.
    navigator: { sendBeacon: (url, blob) => { sent.push(...JSON.parse(blob.text).e); return true; } },
    Blob: class { constructor(parts) { this.text = parts.join(''); } },
    addEventListener: on('window'),
    setInterval: () => 0,
    setTimeout: () => 0,
    innerWidth: 390,
    innerHeight: 800,
  };
  window.window = window;
  vm.runInNewContext(source, window);

  return {
    rum: window.rum,
    wait(ms) { now += ms; },
    hide() {
      document.hidden = true;
      fire('document', 'visibilitychange');
    },
    show() {
      document.hidden = false;
      fire('document', 'visibilitychange');
    },
    // Mesures d'un type parties depuis le dernier relevé. La fermeture de
    // l'onglet vide la file sans compter comme un passage à l'arrière-plan.
    measures(type) {
      fire('window', 'pagehide');
      return sent.splice(0).filter((event) => event.t === type);
    },
  };
}

const timings = (page) => page.measures('temps').map(({ n, ms }) => ({ n, ms }));
const calls = (page) => page.measures('api').map(({ c, s, ms }) => ({ c, s, ms }));

test('un temps mesuré onglet visible est gardé', () => {
  const page = openPage();
  const stop = page.rum.chrono('lieu_pret');
  page.wait(340);
  stop();
  assert.deepEqual(timings(page), [{ n: 'lieu_pret', ms: 340 }]);
});

test('le joueur quitte le jeu pendant la mesure : elle est écartée', () => {
  const page = openPage();
  const stop = page.rum.chrono('lieu_pret');
  page.wait(200);
  page.hide();
  page.wait(60_000);
  page.show();
  page.wait(200);
  stop();
  assert.deepEqual(timings(page), []);
});

// Visite du 28 novembre 2026 : le joueur avait quitté le jeu, le compte à
// rebours a envoyé la réponse tout seul, et la révélation a été chronométrée
// à 53 415 ms. La carte attendait son retour pour se dessiner.
test('une mesure lancée onglet masqué est écartée, même si le joueur revient avant la fin', () => {
  const page = openPage();
  page.hide();
  page.wait(30_000);
  const stop = page.rum.chrono('revelation_prete');
  page.wait(53_415);
  page.show();
  stop();
  assert.deepEqual(timings(page), []);
});

test('un chronomètre ne s\'arrête qu\'une fois', () => {
  const page = openPage();
  const stop = page.rum.chrono('lieu_pret');
  page.wait(100);
  stop();
  page.wait(100);
  stop();
  assert.deepEqual(timings(page), [{ n: 'lieu_pret', ms: 100 }]);
});

test('une page ouverte dans un onglet d\'arrière-plan ne mesure pas son ouverture', () => {
  const page = openPage({ hidden: true });
  const sinceOpening = page.rum.chrono('ouverture_carte', 0);
  page.wait(4_000);
  page.show();
  page.wait(900);
  sinceOpening();
  assert.deepEqual(timings(page), []);
});

test('un appel au serveur fait onglet visible garde son adresse, son statut et sa durée', () => {
  const page = openPage();
  const done = page.rum.appel('/api/guess?x=1');
  page.wait(127);
  done(200);
  assert.deepEqual(calls(page), [{ c: '/api/guess', s: 200, ms: 127 }]);
});

// Même visite du 28 novembre : l'envoi de la réponse, parti et revenu onglet
// masqué, a été mesuré à 15 862 ms contre 105 à 138 ms quand le joueur jouait.
test('un appel au serveur fait onglet masqué est écarté', () => {
  const page = openPage();
  page.hide();
  page.wait(30_000);
  const done = page.rum.appel('/api/guess');
  page.wait(15_862);
  done(200);
  assert.deepEqual(calls(page), []);
});

test('un appel que le joueur quitte en route est écarté', () => {
  const page = openPage();
  const done = page.rum.appel('/api/guess');
  page.wait(50);
  page.hide();
  page.wait(9_000);
  page.show();
  done(200);
  assert.deepEqual(calls(page), []);
});

test('un appel sans réponse est noté avec le statut 0', () => {
  const page = openPage();
  const done = page.rum.appel('/api/daily');
  page.wait(8_000);
  done(0);
  assert.deepEqual(calls(page), [{ c: '/api/daily', s: 0, ms: 8_000 }]);
});

test('l\'envoi des mesures n\'est pas lui-même mesuré', () => {
  const page = openPage();
  page.rum.appel('/api/rum')(204);
  assert.deepEqual(calls(page), []);
});

test('auPremierPlan dit si l\'onglet est resté devant le joueur', () => {
  const page = openPage();
  const stayed = page.rum.auPremierPlan();
  assert.equal(stayed(), true);
  page.hide();
  assert.equal(stayed(), false);
  page.show();
  assert.equal(stayed(), false, 'un retour n\'efface pas le départ');

  const fromHidden = openPage({ hidden: true });
  assert.equal(fromHidden.rum.auPremierPlan()(), false, 'un témoin pris onglet masqué répond non');
});

const appSource = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');

// Le chronomètre d'un appel vit dans rum.js, qui sait si le joueur est là.
// app.js ne doit pas en tenir un second.
test('le jeu confie la durée de ses appels au serveur à rum.appel', () => {
  const start = appSource.indexOf('async function api(');
  const body = appSource.slice(start, appSource.indexOf('\n}\n', start));
  assert.match(body, /const measured = rum\.appel\(path\);/);
  assert.doesNotMatch(body, /performance\.now\(\)/, 'api() chronomètre encore lui-même');
});

// Si rum.js ne se charge pas, le jeu tourne avec des fonctions vides : il lui
// faut les mêmes noms, sinon le premier appel plante la page.
test('les fonctions vides de secours portent les mêmes noms que les vraies', () => {
  const names = (literal) => Object.keys(vm.runInNewContext(`(${literal})`)).sort();
  const real = Object.keys(openPage().rum).sort();
  const inRum = /const noop = (\{.*\});/.exec(source);
  const inApp = /const rum = window\.rum \?\? (\{.*\});/.exec(appSource);
  assert.ok(inRum, 'objet de secours introuvable dans rum.js');
  assert.ok(inApp, 'objet de secours introuvable dans app.js');
  assert.deepEqual(names(inRum[1]), real);
  assert.deepEqual(names(inApp[1]), real);
});
