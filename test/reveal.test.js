// Le moteur du dévoilement, exécuté hors de tout navigateur. Le test découpe
// dans public/app.js le bloc "Séquences" et le pilote avec une fausse
// horloge : il vérifie l'ordre des étapes, et qu'une séquence passée ou
// lancée dans un onglet masqué arrive bien à son état final.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const app = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
const style = readFileSync(join(ROOT, 'public', 'style.css'), 'utf8');

const start = app.indexOf('// ---- Séquences');
const end = app.indexOf('// ---- Carte', start);
assert.ok(start >= 0 && end > start, 'bloc "Séquences" introuvable dans app.js');
const engine = app.slice(start, end);

// Une fausse page : une horloge que le test avance, et une file d'images.
function openPage({ hidden = false, reduced = false } = {}) {
  let now = 0;
  let frames = [];
  const context = vm.createContext({
    performance: { now: () => now },
    document: { hidden },
    window: { matchMedia: () => ({ matches: reduced }) },
    requestAnimationFrame: (run) => frames.push(run),
    cancelAnimationFrame: () => { frames = []; },
  });
  vm.runInContext(`${engine}\nglobalThis.playSequence = playSequence; globalThis.endSequence = endSequence;`, context);
  return {
    play: context.playSequence,
    end: context.endSequence,
    // Avance l'horloge de ms millisecondes, puis dessine une image.
    advance(ms) {
      now += ms;
      const due = frames;
      frames = [];
      for (const run of due) run();
    },
    pendingFrames: () => frames.length,
  };
}

// Une séquence témoin : deux étapes et une animation, qui notent leur passage.
function witness() {
  const seen = [];
  return {
    seen,
    sequence: {
      steps: [
        { at: 300, run: (final) => seen.push(['arrivee', final]) },
        { at: 100, run: (final) => seen.push(['depart', final]) },
      ],
      tweens: [{ from: 100, ms: 200, paint: (progress) => seen.push(['trait', Number(progress.toFixed(3))]) }],
    },
  };
}

test('séquence : les étapes passent dans l\'ordre de leur date, et l\'animation ralentit en arrivant', () => {
  const page = openPage();
  const { seen, sequence } = witness();
  page.play(sequence);
  page.advance(50);
  assert.deepEqual(seen, [], 'rien avant 100 ms');
  page.advance(50);
  assert.deepEqual(seen, [['depart', false], ['trait', 0]]);
  page.advance(100);
  // À mi-durée, une sortie décélérée a déjà fait 87,5 % du chemin.
  assert.deepEqual(seen.at(-1), ['trait', 0.875]);
  page.advance(100);
  assert.deepEqual(seen.slice(-2), [['arrivee', false], ['trait', 1]]);
  assert.equal(page.pendingFrames(), 0, 'plus aucune image demandée une fois la séquence finie');
});

test('séquence : la passer pose tout de suite l\'état final, une seule fois', () => {
  const page = openPage();
  const { seen, sequence } = witness();
  page.play(sequence);
  page.advance(120);
  seen.length = 0;
  page.end();
  assert.deepEqual(seen, [['arrivee', true], ['trait', 1]], 'l\'étape restante reçoit final = true, le trait finit entier');
  page.end();
  page.advance(1000);
  assert.equal(seen.length, 2, 'ni seconde fin, ni image après la fin');
});

test('séquence : onglet masqué ou mouvement réduit, l\'état final arrive sans attendre une image', () => {
  for (const options of [{ hidden: true }, { reduced: true }]) {
    const page = openPage(options);
    const { seen, sequence } = witness();
    page.play(sequence);
    assert.deepEqual(seen, [['depart', true], ['arrivee', true], ['trait', 1]], JSON.stringify(options));
    assert.equal(page.pendingFrames(), 0);
  }
});

test('séquence : en lancer une nouvelle termine celle qui tournait', () => {
  const page = openPage();
  const first = witness();
  const second = witness();
  page.play(first.sequence);
  page.advance(120);
  page.play(second.sequence);
  assert.deepEqual(first.seen.slice(-2), [['arrivee', true], ['trait', 1]]);
  page.advance(100);
  assert.deepEqual(second.seen, [['depart', false], ['trait', 0]]);
});

// ---- Garde-fous lus dans le code -------------------------------------------

const bodyOf = (name) => {
  const from = app.indexOf(`function ${name}(`);
  assert.ok(from >= 0, `fonction ${name} introuvable dans app.js`);
  return app.slice(from, app.indexOf('\n}\n', from));
};

test('dévoilement : le texte du lieu reste voilé jusqu\'à la fin, il nomme souvent le pays', () => {
  const reveal = bodyOf('renderReveal');
  assert.match(reveal, /\$\('placeInfo'\)\.classList\.toggle\('veiled', Boolean\(info\)\)/);
  assert.match(reveal, /at: end,\s+run\(\) \{\s+\$\('placeInfo'\)\.classList\.remove\('veiled'\)/);
  assert.match(style, /\.place-info\.veiled \{[^}]*opacity: 0/);
});

test('dévoilement : rien ne bloque le joueur, il peut passer l\'animation ou la couper', () => {
  // Toucher la carte, changer d'écran, masquer l'onglet ou appuyer sur
  // "Suivant" terminent la séquence au lieu de la laisser tourner.
  assert.match(app, /if \(app\.phase === 'reveal'\) endSequence\(\);/);
  assert.match(bodyOf('show'), /endSequence\(\);/);
  assert.match(bodyOf('onPrimary'), /endSequence\(\);/);
  assert.match(app, /if \(document\.hidden\) endSequence\(\);/);
  // Le bouton se débloque à l'arrivée du trait, pas à la fin du compte.
  const reveal = bodyOf('renderReveal');
  const arrivalStep = reveal.slice(reveal.indexOf('at: arrival,'), reveal.indexOf('at: arrival + REVEAL.flash'));
  assert.ok(arrivalStep.includes("$('primary').disabled = false;"), 'le bouton ne se débloque pas à l\'arrivée');
});

test('dévoilement : chaque animation a son repli pour le mouvement réduit', () => {
  const reduced = style.slice(style.lastIndexOf('@media (prefers-reduced-motion: reduce)'));
  for (const selector of ['.pin-shape.draft.stamped', '.pin-icon.drop .pin-shape', '.status .score.pop', '.dashes li.pop', '.pin-icon.ripple::before']) {
    assert.ok(reduced.includes(selector), `${selector} garde son animation en mouvement réduit`);
  }
});

test('sons : coupés par un bouton, et le choix est gardé sur l\'appareil', () => {
  assert.match(bodyOf('audio'), /if \(!feel\.on\) return null;/);
  assert.match(bodyOf('buzz'), /if \(!feel\.on \|\| /);
  assert.match(bodyOf('toggleSound'), /localStorage\.setItem\(FEEL_KEY, feel\.on \? '1' : '0'\)/);
  const page = readFileSync(join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(page, /id="soundBtn"[^>]*aria-pressed="true"[^>]*aria-label="Sons et vibrations"/);
});
