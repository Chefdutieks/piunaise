// Les paliers de couleur d'un score, exécutés hors de tout navigateur. Le
// test découpe dans public/app.js le bloc "Paliers" et vérifie les seuils,
// les carrés du résultat copié et leur accord avec la règle de vitesse.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const dataDir = mkdtempSync(join(tmpdir(), 'punaise-paliers-'));
process.env.DATA_DIR = dataDir;
const { db } = await import('../src/db.js');
const game = await import('../src/game.js');

after(async () => {
  await db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const app = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
const style = readFileSync(join(ROOT, 'public', 'style.css'), 'utf8');

const start = app.indexOf('// ---- Paliers');
const end = app.indexOf('// ---- Sons et vibrations', start);
assert.ok(start >= 0 && end > start, 'bloc "Paliers" introuvable dans app.js');
const context = vm.createContext({});
vm.runInContext(`${app.slice(start, end)}\nglobalThis.api = { tier, tierOf, SQUARES, VERDICTS, verdictOf };`, context);
const { tier, tierOf, SQUARES, VERDICTS, verdictOf } = context.api;

const place = (points) => ({ points, multiplier: 1 });
const bonus = (points) => ({ points, multiplier: game.BONUS_MULTIPLIER });
const square = (item) => SQUARES[tierOf(item)];

test('paliers : cinq niveaux, aux seuils 95, 85, 70 et 40', () => {
  const expected = [[100, 5], [95, 5], [94, 4], [85, 4], [84, 3], [70, 3], [69, 2], [40, 2], [39, 1], [0, 1]];
  for (const [points, level] of expected) assert.equal(tier(points), level, `${points} points`);
});

test('paliers : chaque niveau a son carré, son mot et ses couleurs', () => {
  assert.equal(new Set(Object.values(SQUARES)).size, 5, 'cinq carrés distincts');
  for (const level of [1, 2, 3, 4, 5]) {
    assert.ok(SQUARES[level], `carré du palier ${level}`);
    assert.ok(VERDICTS[level], `mot du palier ${level}`);
    for (const selector of [`.dashes li.s${level}`, `.status .s${level}`, `.pin-icon.t${level}`]) {
      assert.ok(style.includes(`${selector} {`), `${selector} absent de style.css`);
    }
  }
});

test('paliers : 86 points et un bonus à 180 sont verts, plus jaunes', () => {
  assert.equal(square(place(86)), '🟩');
  assert.equal(square(bonus(180)), '🟩', 'un bonus se lit avant doublement : 90');
  assert.equal(square(bonus(190)), '🎯');
  assert.equal(square(bonus(150)), '🟨');
  assert.equal(square(place(55)), '🟧');
  assert.equal(square(place(12)), '🟥');
});

test('paliers : une punaise dans la zone reste verte 15 secondes, et ne descend jamais sous le jaune', () => {
  const inZone = (seconds) => place(Math.round(game.scoreFor(0, 0, 500) * game.speedFactor(seconds)));
  assert.equal(tierOf(inZone(1)), 5);
  assert.equal(tierOf(inZone(5)), 5);
  assert.equal(tierOf(inZone(10)), 4);
  assert.equal(tierOf(inZone(15)), 4);
  assert.equal(tierOf(inZone(16)), 3);
  assert.equal(tierOf(inZone(game.SPEED.limitSeconds)), 3, 'le plancher de vitesse laisse 70 points');
});

test('paliers : le mot du score suit le palier, sauf dans la zone et sans punaise', () => {
  assert.equal(verdictOf({ ...place(96), bullseye: false, missed: false }), 'À un cheveu');
  assert.equal(verdictOf({ ...place(88), bullseye: false, missed: false }), 'Tout près');
  assert.equal(verdictOf({ ...place(75), bullseye: false, missed: false }), 'Pas loin');
  assert.equal(verdictOf({ ...place(88), bullseye: true, missed: false }), 'Dans le mille');
  assert.equal(verdictOf({ ...place(0), bullseye: false, missed: true }), 'Trop tard');
});
