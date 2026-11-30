// Prépare ce que la carte montre dès la vue du monde, sans attendre un zoom :
//   - les villes, en points classés par taille ;
//   - les îles isolées, que la carte entoure d'un halo pour qu'on les voie.
//
// Les tuiles de la carte ne portent les aires urbaines qu'à partir du zoom 4,
// et une île de quelques kilomètres ne fait pas un pixel sur une carte du
// monde. Ces deux fichiers comblent ce vide. Ils sont les mêmes tous les
// jours : ils ne disent rien des lieux de la partie.
//
//   node scripts/build-world.mjs
//
// Source : Natural Earth (naturalearthdata.com), domaine public. Les fichiers
// d'origine sont gardés dans data/natural-earth/, hors du dépôt. Résultat
// dans public/monde/villes.json et public/monde/iles.json. Le jeu ne
// contacte jamais Natural Earth : il lit ces deux fichiers.

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = join(ROOT, 'data', 'natural-earth');
const BASE = 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson';
const SOURCE = 'Natural Earth, domaine public';

const EARTH_KM = 6371.0088;
const RAD = Math.PI / 180;

// ---- Villes ----------------------------------------------------------------

// Surface minimale, en km², de chaque classe de ville. La classe décide de la
// taille du point et du zoom où il apparaît.
const CITY_CLASSES = [[5, 600], [4, 150], [3, 40], [2, 10], [1, 0]];

// ---- Îles ------------------------------------------------------------------

// Au-dessus de cette surface, une terre se voit seule sur une carte du monde.
const BIG_LAND_KM2 = 12000;
// Une île à moins de cette distance d'une grande terre n'a pas de halo : il
// déborderait sur le continent sans rien montrer de plus.
const NEAR_KM = 100;
// Aucun halo au-delà de cette latitude : la projection y étire tout.
const MAX_LAT = 72;
// Ni pour un rocher : sous cette surface, en km², l'îlot n'est pas un lieu
// que l'on cherche sur une carte.
const MIN_ISLAND_KM2 = 1.5;
// Les îles d'une même case de cette taille, en degrés, font un seul point.
const CELL_DEG = 0.4;
// Rayon du halo autour d'une île, en km.
const HALO_KM = 240;
// Les halos sont rangés par bandes de latitude de cette hauteur, en degrés :
// la carte grossit tout vers les pôles, et le rayon en pixels suit.
const BAND_DEG = 4;

// ---- Outils ----------------------------------------------------------------

async function natural(name) {
  await mkdir(CACHE, { recursive: true });
  const file = join(CACHE, `${name}.geojson`);
  try {
    await stat(file);
  } catch {
    process.stdout.write(`  téléchargement de ${name}… `);
    const res = await fetch(`${BASE}/${name}.geojson`);
    if (!res.ok) throw new Error(`${name} : réponse ${res.status}`);
    const body = Buffer.from(await res.arrayBuffer());
    await writeFile(file, body);
    console.log(`${(body.length / 1048576).toFixed(1)} Mo`);
  }
  return JSON.parse(await readFile(file, 'utf8'));
}

// Contours extérieurs de toutes les formes d'un fichier.
function* outerRings(collection) {
  for (const feature of collection.features) {
    const { type, coordinates } = feature.geometry ?? {};
    if (type === 'Polygon') yield { ring: coordinates[0], feature };
    else if (type === 'MultiPolygon') for (const polygon of coordinates) yield { ring: polygon[0], feature };
  }
}

// Surface d'un contour sur la sphère, en km².
function ringAreaKm2(ring) {
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const [lng1, lat1] = ring[i];
    const [lng2, lat2] = ring[i + 1];
    sum += (lng2 - lng1) * RAD * (2 + Math.sin(lat1 * RAD) + Math.sin(lat2 * RAD));
  }
  return Math.abs(sum) * EARTH_KM * EARTH_KM / 2;
}

// Centre du rectangle qui contient le contour.
function ringCenter(ring) {
  let west = Infinity; let east = -Infinity; let south = Infinity; let north = -Infinity;
  for (const [lng, lat] of ring) {
    if (lng < west) west = lng;
    if (lng > east) east = lng;
    if (lat < south) south = lat;
    if (lat > north) north = lat;
  }
  return [(west + east) / 2, (south + north) / 2];
}

function distanceKm(lng1, lat1, lng2, lat2) {
  const dLat = (lat2 - lat1) * RAD;
  const dLng = (lng2 - lng1) * RAD;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

const round2 = (value) => Math.round(value * 100) / 100;
const collection = (features, about) => ({ type: 'FeatureCollection', source: SOURCE, about, features });

// ---- Villes ----------------------------------------------------------------

async function buildCities() {
  const urban = await natural('ne_10m_urban_areas');
  const byClass = new Map(CITY_CLASSES.map(([id]) => [id, []]));
  for (const { ring, feature } of outerRings(urban)) {
    const area = Number(feature.properties?.area_sqkm) || ringAreaKm2(ring);
    const [lng, lat] = ringCenter(ring);
    const [id] = CITY_CLASSES.find(([, floor]) => area >= floor);
    byClass.get(id).push([round2(lng), round2(lat)]);
  }
  const features = [...byClass].map(([c, coordinates]) => ({
    type: 'Feature', properties: { c }, geometry: { type: 'MultiPoint', coordinates },
  }));
  for (const [c, points] of byClass) console.log(`  villes de classe ${c} : ${points.length}`);
  return collection(features, 'Aires urbaines réduites à un point. c : classe de taille, de 1 (petite ville) à 5 (métropole).');
}

// ---- Îles ------------------------------------------------------------------

async function buildIslands() {
  const lands = [...outerRings(await natural('ne_10m_land')), ...outerRings(await natural('ne_10m_minor_islands'))]
    .map(({ ring }) => ({ ring, area: ringAreaKm2(ring) }));
  const big = lands.filter((land) => land.area >= BIG_LAND_KM2);
  const small = lands.filter((land) => land.area < BIG_LAND_KM2);

  // Les côtes des grandes terres, rangées par cases d'un degré : chercher la
  // côte la plus proche d'une île ne lit que les cases voisines.
  const coast = new Map();
  for (const { ring } of big) {
    for (const [lng, lat] of ring) {
      const key = `${Math.floor(lng)},${Math.floor(lat)}`;
      if (!coast.has(key)) coast.set(key, []);
      coast.get(key).push(lng, lat);
    }
  }
  const nearBigLand = (lng, lat, reachKm) => {
    const dLat = Math.ceil(reachKm / 111) + 1;
    const dLng = Math.ceil(reachKm / (111 * Math.max(0.2, Math.cos(lat * RAD)))) + 1;
    for (let y = Math.floor(lat) - dLat; y <= Math.floor(lat) + dLat; y++) {
      for (let x = Math.floor(lng) - dLng; x <= Math.floor(lng) + dLng; x++) {
        // La carte se referme sur elle-même à 180° de longitude.
        const points = coast.get(`${((x + 180) % 360 + 360) % 360 - 180},${y}`);
        if (!points) continue;
        for (let i = 0; i < points.length; i += 2) {
          if (distanceKm(lng, lat, points[i], points[i + 1]) < reachKm) return true;
        }
      }
    }
    return false;
  };

  // Une île isolée par case : un atoll de cinquante îlots ne doit pas peser
  // cinquante fois dans le halo.
  const cells = new Map();
  let isolated = 0;
  for (const { ring, area } of small) {
    const [lng, lat] = ringCenter(ring);
    if (Math.abs(lat) > MAX_LAT || area < MIN_ISLAND_KM2) continue;
    if (nearBigLand(lng, lat, NEAR_KM + Math.sqrt(area / Math.PI))) continue;
    isolated += 1;
    const key = `${Math.round(lng / CELL_DEG)},${Math.round(lat / CELL_DEG)}`;
    const cell = cells.get(key);
    if (!cell || area > cell.area) cells.set(key, { lng, lat, area });
  }

  // Rayon du halo en pixels au zoom 0, sur des tuiles de 512 pixels. La carte
  // l'agrandit ensuite en doublant à chaque zoom.
  const kmPerPixel = (lat) => (2 * Math.PI * EARTH_KM * Math.cos(lat * RAD)) / 512;
  const bands = new Map();
  for (const { lng, lat } of cells.values()) {
    const band = Math.floor(lat / BAND_DEG) * BAND_DEG + BAND_DEG / 2;
    if (!bands.has(band)) bands.set(band, []);
    bands.get(band).push([round2(lng), round2(lat)]);
  }
  const features = [...bands].sort(([a], [b]) => a - b).map(([band, coordinates]) => ({
    type: 'Feature',
    properties: { r0: Math.round((HALO_KM / kmPerPixel(band)) * 100) / 100 },
    geometry: { type: 'MultiPoint', coordinates },
  }));
  console.log(`  terres : ${big.length} grandes, ${small.length} petites, dont ${isolated} isolées, ${cells.size} points de halo`);
  return collection(features, `Îles à plus de ${NEAR_KM} km d'une grande terre. r0 : rayon d'un halo de ${HALO_KM} km, en pixels au zoom 0.`);
}

// ---- Écriture --------------------------------------------------------------

async function write(name, data) {
  const dir = join(ROOT, 'public', 'monde');
  await mkdir(dir, { recursive: true });
  const body = JSON.stringify(data);
  await writeFile(join(dir, name), `${body}\n`);
  console.log(`  monde/${name} : ${(body.length / 1024).toFixed(0)} Ko`);
}

console.log('Villes');
await write('villes.json', await buildCities());
console.log('Îles');
await write('iles.json', await buildIslands());
