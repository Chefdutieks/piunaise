// Garde-fous lus dans le code de la page. Ces tests ne lancent pas de
// navigateur : ils vérifient qu'une protection reste branchée là où un
// défaut a déjà été observé chez un joueur.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const app = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');

// Corps d'une fonction déclarée au premier niveau du fichier.
function bodyOf(name) {
  const start = app.indexOf(`async function ${name}(`);
  assert.ok(start >= 0, `fonction ${name} introuvable dans app.js`);
  const end = app.indexOf('\n}\n', start);
  return app.slice(start, end);
}

// Le 28 novembre 2026, sur un réseau lent, un joueur a appuyé deux fois sur
// "Jouer" : le serveur a reçu deux inscriptions à 20 ms d'écart.
test('les deux formulaires de pseudo ne partent qu\'une fois', () => {
  for (const handler of ['onGuest', 'onRename']) {
    assert.match(bodyOf(handler), /await sendOnce\(event\.currentTarget,/, `${handler} n'utilise pas sendOnce`);
  }
  const guard = bodyOf('sendOnce');
  assert.match(guard, /if \(form\.dataset\.sending\) return;/, 'sendOnce ne refuse pas un second envoi');
  assert.match(guard, /button\.disabled = true;/, 'sendOnce ne grise pas le bouton');
  assert.match(guard, /finally \{[^}]*delete form\.dataset\.sending;[^}]*button\.disabled = false;/s, 'sendOnce ne libère pas le formulaire après un échec');
});

// Demander l'état complet de la partie dévoile un lieu et lance ses 30
// secondes. Seul un geste du joueur doit y mener : le bouton de la page
// d'accueil, ou "Suivant" entre deux lieux. Un invité qui vient de choisir
// son pseudo passe par la page d'accueil comme les autres : en 0.3.0 sa
// partie démarrait dès l'appui sur "Jouer", et le joueur ne s'y attendait pas.
test('la partie du jour ne s\'ouvre pas sans que le joueur l\'ait demandé', () => {
  const functions = new Map();
  const starts = [...app.matchAll(/^(?:async )?function (\w+)\(/gm)];
  for (const [i, match] of starts.entries()) functions.set(match[1], app.slice(match.index, starts[i + 1]?.index));
  // Fonctions qui appellent target, sans compter sa propre déclaration.
  const callers = (target) => [...functions]
    .filter(([name, body]) => name !== target && body.includes(`${target}(`))
    .map(([name]) => name).sort();

  assert.deepEqual(callers('loadDaily'), ['onPrimary', 'showGame', 'submitGuess']);
  assert.deepEqual(callers('showGame'), ['enterDaily', 'enterFrance', 'onStart']);
  // Une partie d'essai dévoile aussi son premier lieu : deux boutons y mènent,
  // celui de la page d'accueil et celui de l'écran de résultat.
  assert.deepEqual(callers('openPractice'), ['onStartPractice', 'startPractice']);
  // Arrivée sur le site, pseudo choisi, minuit qui passe, retour d'une partie d'essai,
  // retour sur l'onglet : tout passe par l'aperçu, de la partie Classique ou
  // du mode France (enterMode choisit entre les deux).
  for (const name of ['route', 'onGuest', 'tickCountdown', 'backToDaily', 'wire']) {
    assert.match(functions.get(name), /enterDaily\(\)|enterMode\(/, `${name} n'entre pas dans la partie par l'aperçu`);
  }
  assert.match(functions.get('enterDaily'), /api\('\/api\/daily\?apercu=1'\)/);
  assert.match(functions.get('enterFrance'), /api\('\/api\/france\?apercu=1'\)/);
  // Une partie finie passe aussi par la page d'accueil, où sont les modes.
  for (const name of ['enterDaily', 'enterFrance']) {
    assert.doesNotMatch(functions.get(name), /showState\(/, `${name} saute la page d'accueil`);
  }
  assert.match(functions.get('renderStart'), /'Voir mon résultat'/);
  assert.match(app, /const enterMode = async \(mode = app\.startMode\) => \(mode === 'live' \? openLiveEntry\(\) : mode === 'france' \? enterFrance\(\) : enterDaily\(\)\);/);
});

test('une coupure de réseau donne un message en français, pas celui du navigateur', () => {
  const body = bodyOf('api');
  assert.match(body, /Connexion impossible\./);
  assert.doesNotMatch(body, /throw err;/, 'api() relance encore l\'erreur brute du navigateur');
});
