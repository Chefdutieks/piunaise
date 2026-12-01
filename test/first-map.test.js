// La première carte d'une visite. Un visiteur pas encore inscrit la voit
// préparée pendant qu'il choisit son pseudo, et le hublot de la page d'accueil
// la montre dès son premier dessin complet. Les deux fonctions qui portent
// cette règle sont découpées dans public/app.js et exécutées hors de tout
// navigateur ; le reste se lit dans la source.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const app = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');

// Le texte d'une fonction déclarée au premier niveau du script.
function bodyOf(name) {
  const start = app.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `fonction ${name} introuvable dans app.js`);
  return app.slice(start, app.indexOf('\n}\n', start) + 3);
}

// ---- Préparation pendant la page de connexion -----------------------------

const prepStart = app.indexOf('const MAP_PREP_DELAY_MS');
const prepEnd = app.indexOf('function gameStyle()', prepStart);
assert.ok(prepStart >= 0 && prepEnd > prepStart, 'bloc de préparation introuvable dans app.js');

// Une fausse page de connexion : ce que la préparation appelle, et un
// minuteur que le test déclenche lui-même.
function openWelcome({ mapExists = false, welcomeHidden = false } = {}) {
  const calls = [];
  const timers = [];
  const page = { map: mapExists ? {} : null, welcomeHidden };
  const context = vm.createContext({
    app: page,
    $: (id) => ({ hidden: id === 'welcome' ? page.welcomeHidden : false }),
    warmMap: () => calls.push('fichiers'),
    ensureGameMap: () => calls.push('carte'),
    setTimeout: (run, ms) => timers.push({ run, ms }),
  });
  vm.runInContext(`${app.slice(prepStart, prepEnd)}\nglobalThis.prepare = prepareMapForVisitor;`, context);
  return { calls, timers, page, prepare: context.prepare };
}

test('première carte : les fichiers partent au premier geste, la carte se crée peu après', () => {
  const page = openWelcome();
  assert.deepEqual(page.calls, [], 'rien ne part avant un geste du visiteur');
  page.prepare();
  assert.deepEqual(page.calls, ['fichiers']);
  assert.equal(page.timers.length, 1);
  assert.ok(page.timers[0].ms >= 200 && page.timers[0].ms <= 600, 'le délai laisse monter le clavier sans faire attendre');
  page.timers[0].run();
  assert.deepEqual(page.calls, ['fichiers', 'carte']);
});

test('première carte : un second geste ne relance rien', () => {
  const page = openWelcome();
  page.prepare();
  page.prepare();
  assert.deepEqual(page.calls, ['fichiers']);
  assert.equal(page.timers.length, 1);
});

test('première carte : rien n\'est créé si le visiteur s\'est inscrit avant la fin du délai', () => {
  const signedUp = openWelcome();
  signedUp.prepare();
  signedUp.page.welcomeHidden = true;
  signedUp.timers[0].run();
  assert.deepEqual(signedUp.calls, ['fichiers'], 'la page de connexion a disparu : le sas crée la carte lui-même');

  const already = openWelcome();
  already.prepare();
  already.page.map = {};
  already.timers[0].run();
  assert.deepEqual(already.calls, ['fichiers'], 'la carte existe déjà');
});

test('première carte : la page de connexion ne charge rien d\'elle-même', () => {
  const welcome = bodyOf('showWelcome');
  assert.doesNotMatch(welcome, /warmMap\(\)|ensureGameMap\(\)/, 'un visiteur qui lit la page et repart ne doit rien coûter');
  assert.match(welcome, /for \(const type of \['focus', 'input'\]\) \$\('pseudoInput'\)\.addEventListener\(type, prepareMapForVisitor, \{ once: true \}\)/);
  // La prise de main automatique du champ n'est pas un geste du visiteur.
  assert.ok(welcome.indexOf('.focus(') < welcome.indexOf('addEventListener'), 'les écouteurs doivent venir après la prise de main automatique');
});

// ---- Premier dessin complet -----------------------------------------------

// Une fausse carte : le test décide quand elle a tout chargé et quand elle
// se dessine.
function fakeMap() {
  const listeners = new Set();
  const map = {
    ready: false,
    loaded: () => map.ready,
    on: (type, run) => type === 'render' && listeners.add(run),
    off: (type, run) => type === 'render' && listeners.delete(run),
    draw: () => [...listeners].forEach((run) => run()),
    listening: () => listeners.size,
  };
  return map;
}

test('premier dessin complet : attend que la carte ait tout chargé, puis n\'écoute plus', () => {
  const map = fakeMap();
  const context = vm.createContext({ app: { map } });
  vm.runInContext(`${bodyOf('whenDrawn')}\nglobalThis.whenDrawn = whenDrawn;`, context);
  let seen = 0;
  context.whenDrawn(() => { seen += 1; });
  map.draw();
  map.draw();
  assert.equal(seen, 0, 'un dessin incomplet ne compte pas');
  map.ready = true;
  map.draw();
  assert.equal(seen, 1);
  map.draw();
  assert.equal(seen, 1, 'un seul appel');
  assert.equal(map.listening(), 0, 'l\'écouteur est retiré');
});

test('premier dessin complet : le hublot s\'ouvre sur "load", pas sur le repos de la carte', () => {
  const create = bodyOf('ensureGameMap');
  const shown = create.indexOf('.classList.add(\'drawn\')');
  assert.ok(shown > 0, 'la classe drawn n\'est plus posée par ensureGameMap');
  const handler = create.lastIndexOf('app.map.once(', shown);
  assert.match(create.slice(handler, shown), /^app\.map\.once\('load'/, 'MapLibre retient "idle" environ 300 ms après le dernier chargement');
});

test('premier dessin complet : l\'attente depuis l\'ouverture ne compte pas le choix du pseudo', () => {
  assert.match(bodyOf('ensureGameMap'), /const sinceOpening = cameViaWelcome \? null : rum\.chrono\('ouverture_carte', 0\);/);
  assert.match(bodyOf('showWelcome'), /cameViaWelcome = true;/);
});

test('premier dessin complet : le sas mesure l\'attente devant le hublot avant de faire glisser la carte', () => {
  const airlock = bodyOf('showAirlockMap');
  assert.match(airlock, /rum\.chrono\('hublot_pret'\)/);
  assert.ok(airlock.indexOf('whenDrawn(inPorthole)') > 0, 'la mesure ne s\'arrête plus sur un dessin complet');
  assert.ok(airlock.indexOf('whenDrawn(inPorthole)') < airlock.indexOf('startDrift()'), 'une carte qui glisse charge sans cesse des tuiles');
});

// ---- Frontières ------------------------------------------------------------

test('frontières : chaque couche masquable déclare sa visibilité dans le style', () => {
  const ids = [...app.match(/const BORDER_LAYERS = \[([^\]]+)\]/)[1].matchAll(/'([\w-]+)'/g)].map((match) => match[1]);
  assert.ok(ids.length >= 2, 'liste BORDER_LAYERS illisible');
  for (const id of ids) {
    assert.ok(app.includes(`toggled(line('${id}',`), `la couche "${id}" recharge toutes les tuiles au premier setBorders(true)`);
  }
  // La fonction elle-même, exécutée : elle ajoute la visibilité sans rien perdre.
  const source = app.match(/const toggled = [^\n]+/)[0];
  const toggled = vm.runInNewContext(`${source}\ntoggled`);
  assert.deepEqual(
    JSON.parse(JSON.stringify(toggled({ id: 'pays', layout: { 'line-cap': 'round' }, paint: { 'line-width': 1 } }))),
    { id: 'pays', layout: { 'line-cap': 'round', visibility: 'visible' }, paint: { 'line-width': 1 } },
  );
});
