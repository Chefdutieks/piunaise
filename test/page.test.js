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

test('une coupure de réseau donne un message en français, pas celui du navigateur', () => {
  const body = bodyOf('api');
  assert.match(body, /Connexion impossible\./);
  assert.doesNotMatch(body, /throw err;/, 'api() relance encore l\'erreur brute du navigateur');
});
