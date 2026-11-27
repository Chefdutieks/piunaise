// Tests des adresses versionnées des fichiers de la page.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stampAssets } from '../src/assets.js';

const stampOf = async (path) => ({ '/app.js': 'aaa111', '/style.css': 'bbb222', '/favicon.svg': 'ccc333', '/vendor/maplibre/maplibre-gl.js': 'ddd444' }[path] ?? null);

test('adresses : chaque fichier local reçoit l\'empreinte de son contenu', async () => {
  const html = '<link rel="icon" href="/favicon.svg"><link rel="stylesheet" href="/style.css"><script src="/vendor/maplibre/maplibre-gl.js"></script><script type="module" src="/app.js"></script>';
  assert.equal(
    await stampAssets(html, stampOf),
    '<link rel="icon" href="/favicon.svg?v=ccc333"><link rel="stylesheet" href="/style.css?v=bbb222"><script src="/vendor/maplibre/maplibre-gl.js?v=ddd444"></script><script type="module" src="/app.js?v=aaa111"></script>',
  );
});

test('adresses : les liens de page, les adresses externes et les fichiers introuvables ne bougent pas', async () => {
  const html = '<a href="/">Accueil</a><a href="/admin">Admin</a><a href="/auth/google">Google</a><script src="https://exemple.test/x.js"></script><link href="/absent.css"><script src="/app.js?deja=1"></script>';
  assert.equal(await stampAssets(html, stampOf), html);
});

test('adresses : un fichier modifié change d\'adresse, un fichier intact la garde', async () => {
  const html = '<link href="/style.css"><script src="/app.js"></script>';
  const before = await stampAssets(html, stampOf);
  const after = await stampAssets(html, async (path) => (path === '/app.js' ? 'nouveau99' : stampOf(path)));
  assert.ok(before.includes('/app.js?v=aaa111') && after.includes('/app.js?v=nouveau99'));
  assert.ok(before.includes('/style.css?v=bbb222') && after.includes('/style.css?v=bbb222'));
});

test('adresses : la page du jeu cite bien les fichiers que le serveur doit versionner', async () => {
  const page = readFileSync(join(fileURLToPath(new URL('..', import.meta.url)), 'public', 'index.html'), 'utf8');
  const seen = [];
  await stampAssets(page, async (path) => { seen.push(path); return 'x'; });
  for (const expected of ['/app.js', '/style.css', '/favicon.svg', '/vendor/maplibre/maplibre-gl.js', '/vendor/maplibre/maplibre-gl.css']) {
    assert.ok(seen.includes(expected), `${expected} n'est pas versionné`);
  }
});
