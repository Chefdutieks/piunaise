// Tests du cœur du jeu sur une base temporaire :  node --test test/

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

// La base de test vit dans un dossier jetable, jamais dans data/.
const dataDir = mkdtempSync(join(tmpdir(), 'punaise-test-'));
process.env.DATA_DIR = dataDir;

const { cityTier, db, seedCatalog, subtitleOf } = await import('../src/db.js');
const game = await import('../src/game.js');
const auth = await import('../src/auth.js');
const { invalidateLeaderboard, leaderboard } = await import('../src/leaderboard.js');

await seedCatalog();
const today = game.todayStr();

after(async () => {
  await db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const pinsOf = async (date) => db.prepare(`
  SELECT p.id, p.difficulty, p.lat, p.lng FROM daily_pins dp JOIN pins p ON p.id = dp.pin_id
  WHERE dp.date = ? ORDER BY dp.idx`).all(date);

// Joue toute la daily du jour en répondant à offsetDeg degrés de chaque cible.
async function playAll(userId, offsetDeg) {
  for (const [idx, pin] of (await pinsOf(today)).entries()) {
    await game.getState(userId, today);
    await game.submitGuess(userId, today, idx, Math.max(-89, Math.min(89, pin.lat + offsetDeg)), pin.lng);
  }
}

test('distance : Paris-Londres fait environ 344 km', () => {
  const km = game.haversineKm(48.8566, 2.3522, 51.5074, -0.1278);
  assert.ok(km > 340 && km < 348, `obtenu ${km}`);
});

test('score : plein dans la tolérance, puis décroissant', () => {
  assert.equal(game.scoreFor(0, 15, 1000), 100);
  assert.equal(game.scoreFor(15, 15, 1000), 100);
  assert.equal(game.scoreFor(1015, 15, 1000), 37);
  assert.ok(game.scoreFor(200, 15, 1000) > game.scoreFor(800, 15, 1000));
  assert.equal(game.scoreFor(20000, 15, 1000), 0);
});

test('vitesse : score plein la première seconde, puis baisse jusqu\'à 70 % à 30 secondes', () => {
  assert.equal(game.speedFactor(0), 1);
  assert.equal(game.speedFactor(1), 1);
  assert.ok(game.speedFactor(2) < 1);
  assert.ok(game.speedFactor(10) > 0.9, 'dix secondes coûtent moins de 10 %');
  assert.ok(Math.abs(game.speedFactor(15.5) - 0.85) < 1e-9);
  assert.equal(game.speedFactor(30), 0.7);
  assert.equal(game.speedFactor(400), 0.7);
});

test('vitesse : une réponse juste mais lente perd des points', async () => {
  const guest = await auth.createGuest('Lambin');
  await game.ensureDaily(today);
  const [first, second] = await pinsOf(today);
  await game.getState(guest.id, today);
  // Le lieu a été affiché il y a 20 secondes : il reste 80 % du score.
  await db.prepare('UPDATE progress SET shown_at = ? WHERE user_id = ? AND date = ? AND idx = 0').run(Date.now() - 20000, guest.id, today);
  await game.submitGuess(guest.id, today, 0, first.lat, first.lng);
  // Le suivant est joué tout de suite : score plein.
  await game.getState(guest.id, today);
  await game.submitGuess(guest.id, today, 1, second.lat, second.lng);
  const { done } = await game.getState(guest.id, today, { open: false });
  assert.equal(done[0].points, 80);
  assert.equal(done[0].speedPct, 80);
  assert.equal(done[1].points, 100);
  assert.equal(done[1].speedPct, 100);
});

test('temps écoulé : sans punaise le lieu vaut zéro, et une réponse hors délai aussi', async () => {
  const guest = await auth.createGuest('Rêveuse');
  const key = await game.startPractice(guest.id);
  const [first, second, third] = await pinsOf(key);

  // Premier lieu : le temps s'écoule sans punaise posée.
  await game.getState(guest.id, key);
  await game.submitGuess(guest.id, key, 0, null, null);
  // Deuxième lieu : bonne réponse, mais envoyée 40 secondes après l'affichage.
  await game.getState(guest.id, key);
  await db.prepare('UPDATE progress SET shown_at = ? WHERE user_id = ? AND date = ? AND idx = 1').run(Date.now() - 40000, guest.id, key);
  await game.submitGuess(guest.id, key, 1, second.lat, second.lng);
  // Troisième lieu : la punaise posée part à la limite, à 30 secondes.
  await game.getState(guest.id, key);
  await db.prepare('UPDATE progress SET shown_at = ? WHERE user_id = ? AND date = ? AND idx = 2').run(Date.now() - 30500, guest.id, key);
  await game.submitGuess(guest.id, key, 2, third.lat, third.lng);

  const { done, score } = await game.getState(guest.id, key, { open: false });
  assert.deepEqual([done[0].missed, done[0].points, done[0].guess], [true, 0, null]);
  assert.ok(done[0].target && done[0].zone, 'le lieu manqué est quand même révélé');
  assert.deepEqual([done[1].missed, done[1].points, done[1].guess], [true, 0, null]);
  assert.deepEqual([done[2].missed, done[2].points, done[2].speedPct], [false, 70, 70]);
  assert.equal(done[2].seconds, 30, 'le temps compté ne dépasse pas la limite');
  assert.equal(score, 70);
  await assert.rejects(game.submitGuess(guest.id, key, 3, 200, 0), /Position invalide/);
});

// La page d'accueil lit cet aperçu : il ne doit rien coûter au joueur.
test('aperçu : rien n\'est dévoilé, aucun chrono ne démarre, un lieu déjà ouvert est signalé', async () => {
  const guest = await auth.createGuest('Prudente');
  const key = await game.startPractice(guest.id);
  const [first] = await pinsOf(key);
  const shownRows = async () => (await db.prepare('SELECT idx FROM progress WHERE user_id = ? AND date = ?').all(guest.id, key)).length;

  // Avant le premier lieu : ni lieu, ni chrono, ni ligne écrite.
  const before = await game.getState(guest.id, key, { open: false });
  assert.deepEqual([before.current, before.running, before.finished, before.done.length], [null, null, false, 0]);
  assert.equal(await shownRows(), 0, 'l\'aperçu a démarré un chrono');

  // Le joueur ouvre le premier lieu : l'aperçu dit depuis quand il court.
  await game.getState(guest.id, key);
  await db.prepare('UPDATE progress SET shown_at = ? WHERE user_id = ? AND date = ? AND idx = 0').run(Date.now() - 12000, guest.id, key);
  const during = await game.getState(guest.id, key, { open: false });
  assert.equal(during.current, null, 'l\'aperçu ne renvoie jamais le lieu');
  assert.equal(during.running.idx, 0);
  assert.ok(during.running.elapsedSeconds >= 12 && during.running.elapsedSeconds < 14, `obtenu ${during.running.elapsedSeconds}`);

  // Réponse donnée : plus rien ne court, le lieu suivant attend.
  await game.submitGuess(guest.id, key, 0, first.lat, first.lng);
  const after = await game.getState(guest.id, key, { open: false });
  assert.deepEqual([after.running, after.done.length], [null, 1]);
  assert.equal(await shownRows(), 1);
});

test('zone : un contour réel note plein dedans, et compte la distance au bord dehors', () => {
  // Un L d'environ 220 km de côté, posé sur l'équateur. L'ovale qui
  // l'entoure couvre aussi le creux du L : le contour doit l'exclure.
  const ring = [[0, 0], [2, 0], [2, 1], [1, 1], [1, 2], [0, 2], [0, 0]];
  const pin = { lat: 1, lng: 1, tolerance_km: 150, zone_a_km: 160, zone_b_km: 150, zone_rot_deg: 0, zone_poly: JSON.stringify([ring]) };
  assert.equal(game.outsideZoneKm(pin, 0.5, 0.5), 0, 'dans le pied du L');
  assert.equal(game.outsideZoneKm(pin, 1.5, 0.5), 0, 'dans la tige du L');
  const notch = game.outsideZoneKm(pin, 1.5, 1.5);
  assert.ok(Math.abs(notch - 55.5) < 1.5, `creux du L : 55 km du bord, trouvé ${notch}`);
  const east = game.outsideZoneKm(pin, 0.5, 3);
  assert.ok(Math.abs(east - 111.3) < 1.5, `1° à l'est du bord : 111 km, trouvé ${east}`);
  assert.deepEqual(game.zoneOf(pin).rings, [ring]);
});

test('zone : un ovale orienté note plein sur son grand axe, pas en travers', () => {
  // Ovale de 100 km sur 20 km, couché est-ouest, centré sur l'équateur.
  const flat = { lat: 0, lng: 0, tolerance_km: 20, zone_a_km: 100, zone_b_km: 20, zone_rot_deg: 0 };
  const degKm = 111.32;
  assert.equal(game.outsideZoneKm(flat, 0, 80 / degKm), 0, '80 km à l\'est : dedans');
  assert.ok(game.outsideZoneKm(flat, 80 / 110.574, 0) > 55, '80 km au nord : 60 km dehors');
  assert.ok(Math.abs(game.outsideZoneKm(flat, 0, 150 / degKm) - 50) < 2, '150 km à l\'est : 50 km dehors');

  // Le même ovale tourné de 90° : le grand axe devient nord-sud.
  const upright = { ...flat, zone_rot_deg: 90 };
  assert.equal(game.outsideZoneKm(upright, 80 / 110.574, 0), 0);
  assert.ok(game.outsideZoneKm(upright, 0, 80 / degKm) > 55);

  // Sans ovale, la zone reste un cercle de rayon tolerance_km.
  const round = { lat: 0, lng: 0, tolerance_km: 20, zone_a_km: null, zone_b_km: null, zone_rot_deg: null };
  assert.equal(game.outsideZoneKm(round, 0, 15 / degKm), 0);
  assert.ok(Math.abs(game.outsideZoneKm(round, 0, 50 / degKm) - 30) < 1);
});

test('daily : 10 pins distincts, tirage stable', async () => {
  const first = await game.ensureDaily(today);
  const pins = await pinsOf(today);
  assert.equal(pins.length, game.MAIN_PINS + game.BONUS_PINS);
  assert.equal(new Set(pins.map((p) => p.id)).size, 10);
  // Copies par décomposition : SQLite renvoie des objets sans prototype.
  assert.deepEqual({ ...(await game.ensureDaily(today)) }, { ...first });
  assert.deepEqual(await pinsOf(today), pins);
});

test('daily : 4 lieux connus, 4 moyens, 2 difficiles', async () => {
  const tiers = await db.prepare(`
    SELECT p.difficulty AS tier, COUNT(*) AS n FROM daily_pins dp JOIN pins p ON p.id = dp.pin_id
    WHERE dp.date = ? GROUP BY p.difficulty ORDER BY p.difficulty`).all(today);
  assert.deepEqual(tiers.map((t) => [t.tier, t.n]), [[1, 4], [2, 4], [3, 2]]);
});

test('villes : capitale économique connue, ville secondaire moyenne, petite ville écartée', () => {
  const city = (links, rank, pop) => cityTier({ category: 'ville', links, rank, pop });
  assert.equal(city(102, 1, 2_768_000), 1, 'Douala, première ville du Cameroun');
  assert.equal(city(87, 2, 4_348_000), 2, 'Kano, deuxième ville du Nigeria');
  assert.equal(city(59, 2, 904_000), 2, 'Bobo-Dioulasso');
  assert.equal(city(55, 5, 349_000), 3, 'Bamenda, cinquième ville du Cameroun');
  assert.equal(city(73, 9, 23_000), null, 'Saranda, petite ville albanaise');
  assert.equal(city(80, 140, 95_000), null, 'ville moyenne d\'un grand pays');
});

test('texte du lieu : deux ou trois phrases, sans prononciation ni coupe au milieu d\'un mot', async () => {
  const { blurbOf } = await import('../scripts/build-texts.mjs');
  const intro = 'Saint-Tropez (prononcé [sɛ̃ tʁɔpe] ; en provençal : Sant Tropetz) est une commune française située dans le département du Var. '
    + 'Station balnéaire de la Côte d\'Azur, elle doit sa renommée aux artistes de la Nouvelle Vague puis aux célébrités qui y séjournent. '
    + 'Ses habitants sont appelés les Tropéziens.';
  const blurb = blurbOf(intro);
  assert.ok(blurb.startsWith('Saint-Tropez est une commune française'), blurb);
  assert.ok(blurb.includes('Station balnéaire'), 'la deuxième phrase entre');
  assert.ok(!blurb.includes('Tropéziens'), 'la troisième phrase reste dehors');
  const long = blurbOf(`Un lieu ${'très '.repeat(120)}long.`);
  assert.ok(long.length <= 380 && long.endsWith('…'));
  assert.equal(blurbOf('Trop court.'), null);
});

test('texte du lieu : envoyé avec la révélation, lien Wikipédia compris', async () => {
  const guest = await auth.createGuest('Lectrice');
  const key = await game.startPractice(guest.id);
  const [first] = await pinsOf(key);
  await db.prepare('UPDATE pins SET blurb = ?, wiki_page = ? WHERE id = ?').run('Un texte de test.', 'Lac Titicaca', first.id);
  // Une nouvelle partie d'essai relit les pins en base.
  const fresh = await game.startPractice(guest.id);
  await db.prepare('UPDATE daily_pins SET pin_id = ? WHERE date = ? AND idx = 0').run(first.id, fresh);
  await game.getState(guest.id, fresh);
  await game.submitGuess(guest.id, fresh, 0, first.lat, first.lng);
  const { done } = await game.getState(guest.id, fresh, { open: false });
  assert.deepEqual(done[0].info, { text: 'Un texte de test.', url: 'https://fr.wikipedia.org/wiki/Lac_Titicaca' });
});

// La copie par VACUUM INTO n'existe que pour SQLite.
test('sauvegarde : une copie lisible par jour, les plus anciennes retirées', { skip: db.engine !== 'sqlite' }, async () => {
  const { backupDir, backupToday } = await import('../src/backup.js');
  const { DatabaseSync } = await import('node:sqlite');
  const { existsSync, readdirSync } = await import('node:fs');
  const file = await backupToday('2030-01-20');
  assert.ok(existsSync(file));
  assert.equal(await backupToday('2030-01-20'), null, 'pas de seconde copie le même jour');
  const copy = new DatabaseSync(file, { readOnly: true });
  assert.ok(copy.prepare('SELECT COUNT(*) AS n FROM pins').get().n > 4000);
  copy.close();
  for (let day = 1; day <= 16; day++) await backupToday(`2030-02-${String(day).padStart(2, '0')}`);
  const kept = readdirSync(backupDir).sort();
  assert.equal(kept.length, 14);
  assert.equal(kept[0], 'punaise-2030-02-03.db');
});

// L'export part d'un fichier SQLite : sans objet avec un autre moteur.
test('export Postgres : toutes les tables, compteurs repris, apostrophes doublées', { skip: db.engine !== 'sqlite' }, async () => {
  const { exportPostgres } = await import('../scripts/export-postgres.mjs');
  const { backupToday } = await import('../src/backup.js');
  await auth.createGuest("L'apostrophe");
  // L'export lit un fichier : on lui donne une copie figée de la base de test.
  const { sql, counts } = exportPostgres(await backupToday('2031-03-01'));
  const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()).map((t) => t.name);
  for (const table of tables) assert.ok(sql.includes(`CREATE TABLE "${table}" (`), table);
  assert.equal(counts.pins, (await db.prepare('SELECT COUNT(*) AS n FROM pins').get()).n);
  assert.ok(sql.includes('"id" BIGINT GENERATED BY DEFAULT AS IDENTITY'));
  assert.ok(sql.includes("SELECT setval(pg_get_serial_sequence('users', 'id')"));
  assert.ok(sql.includes("'L''apostrophe'"));
  assert.ok(sql.indexOf('CREATE TABLE "users"') < sql.indexOf('CREATE TABLE "guesses"'), 'une table vient après celles qu\'elle référence');
  assert.ok(sql.includes('ALTER TABLE "guesses" ADD FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE;'));
});

test('sous-titre : la région ou l\'État précède le pays', () => {
  assert.equal(subtitleOf({ region: 'Californie', subtitle: 'États-Unis' }), 'Californie, États-Unis');
  assert.equal(subtitleOf({ region: 'oblast de Kostroma', subtitle: 'Russie' }), 'Oblast de Kostroma, Russie');
  assert.equal(subtitleOf({ subtitle: 'Venezuela' }), 'Venezuela');
  assert.equal(subtitleOf({ subtitle: null }), null);
});

test('petites villes : les lecteurs décident, pas le nombre de pages', () => {
  const town = (links, pop, views) => cityTier({ category: 'ville', links, rank: 200, pop, views });
  assert.equal(town(86, 3_582, 31_829), 2, 'Saint-Tropez, lue 31 000 fois en 60 jours');
  assert.equal(town(88, 4_531, 14_623), 3, 'Amalfi');
  assert.equal(town(237, 2_795, 716), null, 'Kurów, 237 pages écrites par des robots');
  assert.equal(town(86, 3_582, undefined), null, 'lectures non relevées');
});

test('catalogue : ni grande île, ni petite ville, mais des pays insulaires et des vallées', async () => {
  const active = async (where) => (await db.prepare(`SELECT title FROM pins WHERE source = 'catalog' AND active = 1 AND ${where}`).all()).map((r) => r.title);
  // L'Irlande reste absente comme île, et entre au catalogue comme pays.
  assert.deepEqual(await active("category <> 'etat' AND title IN ('Grande-Bretagne', 'Bornéo', 'Java', 'Irlande', 'Saqqez', 'Kurów')"), []);
  assert.deepEqual((await active("title IN ('Saint-Tropez', 'Nuuk', 'Chamonix-Mont-Blanc')")).sort(), ['Chamonix-Mont-Blanc', 'Nuuk', 'Saint-Tropez']);
  assert.ok((await active("category = 'pays'")).includes('Maurice'));
  assert.ok((await active("category = 'vallee'")).includes('Vallée de Ferghana'));
  assert.ok((await active("category = 'ville'")).includes('Bobo-Dioulasso'));
});

const country = async (title) => db.prepare("SELECT * FROM pins WHERE source = 'catalog' AND category = 'etat' AND title = ?").get(title);

test('pays : les pays du monde sont au catalogue, sans doublon avec les pays insulaires', async () => {
  const count = async (where) => (await db.prepare(`SELECT COUNT(*) AS n FROM pins WHERE source = 'catalog' AND active = 1 AND ${where}`).get()).n;
  assert.ok(await count("category = 'etat'") >= 160, 'au moins 160 pays');
  // Malte est déjà un pays insulaire, le Vatican une capitale : une seule fiche.
  assert.equal(await count("title = 'Malte'"), 1);
  assert.equal(await count("category = 'etat' AND title = 'Cité du Vatican'"), 0);
  // Territoires hors de la liste retenue.
  assert.equal(await count("category = 'etat' AND title IN ('Antarctique', 'Somaliland', 'Sahara occidental', 'Groenland')"), 0);
  // L'ovale de repli suit la règle des autres lieux : le grand demi-axe d'abord.
  assert.equal(await count('zone_a_km < zone_b_km'), 0, 'un ovale a son petit axe en premier');
  // Trois niveaux, tous garnis : le tirage en a besoin.
  const tiers = await db.prepare("SELECT difficulty AS tier, COUNT(*) AS n FROM pins WHERE category = 'etat' AND active = 1 GROUP BY difficulty ORDER BY difficulty").all();
  assert.deepEqual(tiers.map((t) => t.tier), [1, 2, 3]);
  assert.ok(tiers.every((t) => t.n >= 30), `niveaux trop maigres : ${JSON.stringify(tiers)}`);
  assert.equal((await country('France')).difficulty, 1);
  assert.equal((await country('Mongolie')).difficulty, 2);
  assert.equal((await country('Eswatini')).difficulty, 3);
});

test('pays : le texte commence à la phrase utile, sans noms étrangers ni phonétique', async () => {
  const { countryIntro } = await import('../scripts/build-countries.mjs');
  assert.equal(
    countryIntro('La Suède — en forme longue le royaume de Suède (Konungariket Sverige /ˈkːnɵŋaˌriːkɛt ˈsvrjɛ/ ) — est un pays d\'Europe du Nord.'),
    'La Suède — en forme longue le royaume de Suède — est un pays d\'Europe du Nord.',
  );
  // Parenthèse jamais refermée, comme dans l'article de l'Algérie.
  assert.equal(
    countryIntro('L\'Algérie (/al.ʒe.ʁi/; arabe : الجزائر; en tamazight ⴷⵣⴰⵢⵔ (Dzayer) est un pays d\'Afrique du Nord.'),
    'L\'Algérie est un pays d\'Afrique du Nord.',
  );
  // Reste de fiche avant la première phrase.
  assert.equal(
    countryIntro('République tchèque Česká republika La Tchéquie en Europe (l\'Union européenne en vert clair). La Tchéquie, en forme longue la République tchèque (en tchèque : Česká republika), est un pays d\'Europe centrale.'),
    'La Tchéquie, en forme longue la République tchèque, est un pays d\'Europe centrale.',
  );
  assert.equal(
    countryIntro('Le Pakistan, en forme longue la république islamique du Pakistan, en ourdou : اسلامی جمہوریۂ پاکستان, est une république d\'Asie du Sud.'),
    'Le Pakistan, en forme longue la république islamique du Pakistan, est une république d\'Asie du Sud.',
  );
  // Dans le catalogue lui-même, plus aucun texte de pays ne porte ces restes.
  const texts = await db.prepare("SELECT title, blurb FROM pins WHERE category = 'etat' AND blurb IS NOT NULL").all();
  assert.ok(texts.length >= 160);
  for (const { title, blurb } of texts) {
    assert.doesNotMatch(blurb, /[()[\]]|\s\/\S|[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u, `${title} : ${blurb.slice(0, 80)}`);
  }
});

test('pays : la liste des pays connus ne cite que des pays du catalogue', async () => {
  // Une faute de frappe dans la liste rangerait le pays au niveau moyen
  // sans rien dire : 43 pays connus sont attendus.
  const { n } = await db.prepare("SELECT COUNT(*) AS n FROM pins WHERE category = 'etat' AND active = 1 AND difficulty = 1").get();
  assert.equal(n, 43);
});

test('pays : score plein partout dans le pays, distance comptée à la frontière', async () => {
  const france = await country('France');
  assert.equal(game.outsideZoneKm(france, 43.3, 5.4), 0, 'Marseille est en France');
  assert.equal(game.outsideZoneKm(france, 42.1, 9.1), 0, 'la Corse aussi');
  const geneva = game.outsideZoneKm(france, 46.2, 6.15);
  assert.ok(geneva > 0 && geneva < 15, `Genève touche la frontière, trouvé ${geneva} km`);
  const madrid = game.outsideZoneKm(france, 40.42, -3.7);
  assert.ok(madrid > 320 && madrid < 370, `Madrid est à 345 km de la frontière basque, trouvé ${madrid}`);
  // La Guyane est écartée du contour : elle étirerait le cadrage.
  assert.ok(game.outsideZoneKm(france, 4.9, -52.3) > 5000);
  // Un pays se note deux fois plus serré qu'un autre lieu.
  assert.equal(france.scale_km, 500);
  assert.equal(game.scoreFor(madrid, 0, france.scale_km) < 60, true);
});

test('pays : la Russie passe 180° sans couture, et un point à sa latitude au Canada reste dehors', async () => {
  const russia = await country('Russie');
  assert.equal(game.outsideZoneKm(russia, 60, 100), 0, 'la Sibérie');
  assert.equal(game.outsideZoneKm(russia, 66.5, -173), 0, 'la Tchoukotka, à l\'est de 180°');
  // Vers l'est, à cette latitude, on n'atteint la Russie qu'après avoir fait
  // le demi-tour du globe : le point ne doit pas compter comme intérieur.
  const canada = game.outsideZoneKm(russia, 60, -100);
  assert.ok(canada > 2500, `le Canada est à des milliers de km, trouvé ${canada}`);
  const alaska = game.outsideZoneKm(russia, 64.5, -165.4);
  assert.ok(alaska > 50 && alaska < 400, `Nome fait face à la Tchoukotka, trouvé ${alaska} km`);
});

test('révélation : dans le mille, ou le bord le plus proche d\'un contour manqué', async () => {
  const user = await auth.createGuest('RevelationTest');
  const key = await game.startPractice(user.id);
  const [first, second] = await db.prepare('SELECT p.* FROM daily_pins dp JOIN pins p ON p.id = dp.pin_id WHERE dp.date = ? ORDER BY dp.idx').all(key);
  await game.getState(user.id, key);
  await game.submitGuess(user.id, key, 0, first.lat, first.lng);
  await game.getState(user.id, key);
  // À l'opposé du globe : loin de tout contour.
  await game.submitGuess(user.id, key, 1, -second.lat, second.lng > 0 ? second.lng - 180 : second.lng + 180);
  const { done } = await game.getState(user.id, key, { open: false });
  assert.equal(done[0].bullseye, true);
  assert.equal(done[0].edge, null);
  assert.equal(done[1].bullseye, false);
  if (second.zone_poly) {
    assert.ok(done[1].edge.km > 1000, 'le bord est loin');
    assert.ok(Math.abs(game.outsideZoneKm(second, done[1].edge.lat, done[1].edge.lng)) < 2, 'le point rendu est sur le contour');
  } else {
    assert.equal(done[1].edge, null, 'un lieu sans contour se relie à son centre');
  }
});

test('daily : 5 villes, 2 pays, 2 monuments ou sites, 1 lieu de nature', async () => {
  const { themeOf } = await import('../src/db.js');
  for (const offset of [40, 41, 42]) {
    const date = game.shiftDate(today, offset);
    await game.ensureDaily(date);
    const rows = await db.prepare('SELECT p.category FROM daily_pins dp JOIN pins p ON p.id = dp.pin_id WHERE dp.date = ?').all(date);
    const counts = {};
    for (const { category } of rows) counts[themeOf(category)] = (counts[themeOf(category)] ?? 0) + 1;
    assert.deepEqual(counts, { villes: 5, pays: 2, sites: 2, nature: 1 }, `partie du ${date}`);
  }
});

test('catalogue : un massif à cheval ne porte pas le nom d\'un micro-État', async () => {
  const subtitle = async (title) => (await db.prepare("SELECT subtitle FROM pins WHERE source = 'catalog' AND title = ?").get(title))?.subtitle;
  assert.equal(await subtitle('Apennins'), 'Italie');
  assert.equal(await subtitle('Pyrénées'), 'France et Espagne');
  assert.equal(await subtitle('Lac Titicaca'), 'Pérou et Bolivie');
  assert.equal(await subtitle('Alpes'), null, 'huit pays : aucun affiché');
});

test('daily : une partie incomplète est complétée sans changer ses premiers pins', async () => {
  const old = game.shiftDate(today, 5);
  await game.ensureDaily(old);
  const before = (await pinsOf(old)).slice(0, 4).map((p) => p.id);
  await db.prepare('DELETE FROM daily_pins WHERE date = ? AND idx >= 4').run(old);
  await game.ensureDaily(old);
  const after = await pinsOf(old);
  assert.equal(after.length, 10);
  assert.deepEqual(after.slice(0, 4).map((p) => p.id), before);
  assert.equal(new Set(after.map((p) => p.id)).size, 10);
});

test('daily : une partie de 13 lieux tirée avant le passage à 10 garde ses 10 lieux simples', async () => {
  const old = game.shiftDate(today, 9);
  await game.ensureDaily(old);
  const spare = await db.prepare("SELECT id FROM pins WHERE source = 'catalog' AND active = 1 AND id NOT IN (SELECT pin_id FROM daily_pins WHERE date = ?) LIMIT 3").all(old);
  for (const [i, pin] of spare.entries()) {
    await db.prepare('INSERT INTO daily_pins (date, idx, pin_id) VALUES (?, ?, ?)').run(old, 10 + i, pin.id);
  }
  const guest = await auth.createGuest('Ancienne');
  const state = await game.getState(guest.id, old, { open: false });
  assert.equal(state.total, 13);
  assert.equal(state.mainCount, 10);
  assert.equal(state.maxScore, 1600);
});

test('daily : le lendemain ne reprend aucun pin de la veille', async () => {
  const tomorrow = game.shiftDate(today, 1);
  await game.ensureDaily(tomorrow);
  const seen = new Set((await pinsOf(today)).map((p) => p.id));
  assert.equal((await pinsOf(tomorrow)).filter((p) => seen.has(p.id)).length, 0);
});

test('partie : aucune coordonnée avant la réponse, un seul essai, dans l\'ordre', async () => {
  const guest = await auth.createGuest('Joueur un');
  const state = await game.getState(guest.id, today);
  assert.equal(state.current.idx, 0);
  assert.equal(JSON.stringify(state).includes('"target"'), false);
  assert.equal(JSON.stringify(state).includes('"zone"'), false);
  assert.equal(JSON.stringify(state).includes('"info"'), false, 'le texte sur le lieu nomme son pays : pas avant la réponse');
  assert.equal('lat' in state.current, false);

  await assert.rejects(() => game.submitGuess(guest.id, today, 3, 0, 0), { status: 409 });
  await assert.rejects(() => game.submitGuess(guest.id, today, 0, 123, 0), /Position invalide/);
  await assert.rejects(() => game.submitGuess(guest.id, game.shiftDate(today, -1), 0, 0, 0), { status: 409 });

  const [target] = await pinsOf(today);
  assert.equal(await game.submitGuess(guest.id, today, 0, target.lat, target.lng), false);
  const after = await game.getState(guest.id, today, { open: false });
  assert.equal(after.done[0].points, 100);
  assert.ok(after.done[0].zone.aKm >= after.done[0].zone.bKm, 'la zone de score plein est révélée avec la réponse');
  assert.equal(after.current, null);
  await assert.rejects(() => game.submitGuess(guest.id, today, 0, target.lat, target.lng), { status: 409 });
});

test('bonus : les 3 derniers lieux comptent double', async () => {
  const guest = await auth.createGuest('Bonus');
  const pins = await pinsOf(today);
  for (const [idx, pin] of pins.slice(0, 7).entries()) {
    await game.getState(guest.id, today);
    assert.equal(await game.submitGuess(guest.id, today, idx, pin.lat, pin.lng), false);
  }
  const middle = await game.getState(guest.id, today);
  assert.equal(middle.finished, false);
  assert.equal(middle.score, 700);
  assert.equal(middle.current.bonus, true);
  assert.equal(middle.current.multiplier, 2);
  assert.equal(middle.done[6].bonus, false);

  await game.submitGuess(guest.id, today, 7, pins[7].lat, pins[7].lng);
  const after = await game.getState(guest.id, today, { open: false });
  assert.equal(after.done[7].points, 200);
  assert.equal(after.maxScore, 1300);
});

test('partie : la dixième réponse clôt la partie et l\'inscrit au classement', async () => {
  const precise = await auth.createGuest('Précise');
  const vague = await auth.createGuest('Vague');
  await playAll(precise.id, 0);
  await playAll(vague.id, 20);
  invalidateLeaderboard();

  const state = await game.getState(precise.id, today);
  assert.equal(state.finished, true);
  assert.equal(state.score, 1300);
  assert.equal(state.done.length, 10);

  const board = await leaderboard('day', today, vague.id);
  assert.deepEqual(board.rows.map((r) => r.pseudo), ['Précise', 'Vague']);
  assert.equal(board.rows[1].me, true);
  assert.equal('id' in board.rows[0], false);
  assert.equal((await leaderboard('all', today, null)).rows[0].streak, 1);
});

test('partie d\'essai : 10 nouveaux lieux, sans trace au classement ni dans le tirage', async () => {
  const guest = await auth.createGuest('Essayeur');
  const other = await auth.createGuest('Curieux');
  const usedBefore = (await db.prepare('SELECT COUNT(*) AS n FROM pins WHERE last_used_on IS NOT NULL').get()).n;
  const numberBefore = (await db.prepare('SELECT MAX(number) AS n FROM dailies').get()).n;

  const key = await game.startPractice(guest.id);
  assert.equal(game.ownsPractice(key, guest.id), true);
  assert.equal(game.ownsPractice(key, other.id), false);
  const pins = await pinsOf(key);
  assert.equal(pins.length, 10);
  await assert.rejects(() => game.submitGuess(other.id, key, 0, 0, 0), { status: 409 });

  for (const [idx, pin] of pins.entries()) {
    await game.getState(guest.id, key);
    await game.submitGuess(guest.id, key, idx, pin.lat, pin.lng);
  }
  const state = await game.getState(guest.id, key);
  assert.equal(state.practice, true);
  assert.equal(state.finished, true);
  assert.equal(state.score, 1300);

  invalidateLeaderboard();
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM results WHERE user_id = ?').get(guest.id)).n, 0);
  assert.equal((await leaderboard('all', today, null)).rows.some((r) => r.pseudo === 'Essayeur'), false);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM pins WHERE last_used_on IS NOT NULL').get()).n, usedBefore);
  assert.equal((await db.prepare('SELECT MAX(number) AS n FROM dailies').get()).n, numberBefore);
});

test('pseudo : format contrôlé et unicité sans tenir compte de la casse', async () => {
  assert.throws(() => auth.normalizePseudo('a'), /entre 2 et 20/);
  assert.throws(() => auth.normalizePseudo('<script>'), /lettres/);
  assert.equal(auth.normalizePseudo('  Jean   Luc ').pseudo, 'Jean Luc');
  await auth.createGuest('Capitaine');
  await assert.rejects(() => auth.createGuest('CAPITAINE'), { status: 409 });
});

test('Google : un invité garde sa fiche et son historique en se connectant', async () => {
  const guest = await auth.createGuest('Futur compte');
  await playAll(guest.id, 5);
  const session = { id: guest.id, kind: 'guest' };
  const id = await auth.loginWithProvider({ provider: 'google', sub: 'sub-1', email: 'un@exemple.test', name: 'Un' }, session);
  assert.equal(id, guest.id);
  const row = await db.prepare('SELECT kind, pseudo, email FROM users WHERE id = ?').get(id);
  assert.deepEqual({ ...row }, { kind: 'google', pseudo: 'Futur compte', email: 'un@exemple.test' });
  assert.equal((await game.getState(id, today)).finished, true);
});

test('Google : un invité qui rejoint un compte existant lui cède ses parties manquantes', async () => {
  const owner = await auth.loginWithProvider({ provider: 'google', sub: 'sub-2', email: 'deux@exemple.test', name: 'Deux' }, null);
  const guest = await auth.createGuest('De passage');
  await playAll(guest.id, 2);
  const merged = await auth.loginWithProvider({ provider: 'google', sub: 'sub-2', email: 'deux@exemple.test', name: 'Deux' }, { id: guest.id, kind: 'guest' });
  assert.equal(merged, owner);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM users WHERE id = ?').get(guest.id)).n, 0);
  assert.equal((await game.getState(owner, today)).finished, true);
});
