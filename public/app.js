// Interface de Piùnaise. Le serveur garde les réponses : ce fichier ne
// connaît la position d'un lieu qu'après la validation du joueur.

/* global maplibregl */

const $ = (id) => document.getElementById(id);
const number = new Intl.NumberFormat('fr-FR');

// Mesures de performance, posées par rum.js. Si ce fichier n'a pas pu se
// charger, le jeu tourne quand même : les appels ne font rien.
const rum = window.rum ?? { appel: () => () => {}, temps() {}, chrono: () => () => {}, vue() {}, auPremierPlan: () => () => true };

const app = {
  me: null,
  providers: [],        // fournisseurs de connexion actifs : [{ name, label }]
  devLogin: false,
  attribution: '',
  adminStyleUrl: null,
  daily: null,
  // Mode de la partie affichée : classique, ou france. startMode est celui
  // que montre la page d'accueil. Live ouvre la page du salon, qui joue sur
  // la carte du monde.
  mode: 'classique',
  startMode: 'classique',
  // Cadre de la carte en mode France, [[ouest, sud], [est, nord]]. Vide en
  // partie Monde ou en salon, où la carte montre le monde entier.
  frame: null,
  phase: 'idle',        // idle | guess | reveal | finished
  busy: false,
  map: null,
  mapReady: null,
  markers: [],
  draft: null,
  nextAt: 0,
  // Clé de la partie d'essai ouverte, ou null pendant la daily.
  practiceKey: null,
  boardScope: 'day',
  // Thème affiché dans le classement par thème.
  boardTheme: 'villes',
  admin: { map: null, markers: [], draft: null, editing: null, data: null },
};

// ---- Outils ---------------------------------------------------------------

// Crée un élément. Le texte passe toujours par textContent : un pseudo ou un
// titre de pin perso ne peut pas injecter de HTML.
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === false || value == null) continue;
    if (key === 'class') el.className = value;
    else if (key === 'text') el.textContent = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.filter((c) => c != null));
  return el;
}

async function api(path, { method = 'GET', body } = {}) {
  // La durée de l'appel, vue d'ici. rum.js l'écarte si le joueur quitte le
  // jeu entre le départ et la réponse.
  const measured = rum.appel(path);
  let res;
  try {
    res = await fetch(path, {
      method,
      // Un appel au serveur passe devant les tuiles de carte en attente : sur
      // un réseau lent, une réponse ne doit pas patienter derrière la carte.
      priority: 'high',
      credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    // Aucune réponse : réseau coupé ou délai dépassé. Noté avec le statut 0.
    // Le message du navigateur ("Load failed", "Failed to fetch") ne dit rien
    // au joueur : il est remplacé.
    measured(0);
    throw Object.assign(new Error('Connexion impossible. Vérifie ton réseau, puis réessaie.'), { status: 0 });
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    // Réponse sans JSON : traitée comme une erreur réseau ci-dessous.
  }
  measured(res.status);
  if (!res.ok) throw Object.assign(new Error(data?.error || 'Le serveur ne répond pas.'), { status: res.status });
  return data;
}

// Envoie un formulaire une seule fois. Sur un réseau lent, la réponse peut
// mettre plusieurs secondes : sans retour visuel, le joueur appuie de nouveau
// et le formulaire part en double. Pendant l'envoi, le bouton est grisé et
// dit d'attendre, et un second envoi est ignoré.
async function sendOnce(form, action) {
  if (form.dataset.sending) return;
  const button = form.querySelector('button[type="submit"]');
  const label = button.textContent;
  form.dataset.sending = '1';
  button.disabled = true;
  button.textContent = 'Un instant…';
  try {
    await action();
  } finally {
    delete form.dataset.sending;
    button.disabled = false;
    button.textContent = label;
  }
}

let toastTimer = 0;
function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3800);
}

function fmtDist(km) {
  if (km < 1) return `${Math.round(km * 1000)} m`;
  if (km < 10) return `${km.toFixed(1).replace('.', ',')} km`;
  return `${number.format(Math.round(km))} km`;
}

function fmtDuration(seconds) {
  const total = Math.round(seconds);
  if (total < 60) return `${total} s`;
  return `${Math.floor(total / 60)} min ${String(total % 60).padStart(2, '0')} s`;
}

const fmtPoints = (points) => `${number.format(points)} ${points > 1 ? 'pts' : 'pt'}`;

const fmtDate = (iso) => new Date(iso + 'T12:00:00').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });

// Vrai quand la partie affichée est celle du mode France.
const inFrance = () => app.mode === 'france';

// ---- Paliers ---------------------------------------------------------------

// Palier de couleur d'un score de pin, de 5 (vert franc) à 1 (rouge). La
// vitesse retire un point par seconde : une punaise posée dans la zone du
// score plein en dix secondes vaut 91. Le vert commence donc à 85, et le
// palier 5 distingue une réponse à la fois juste et rapide.
const TIERS = [[95, 5], [85, 4], [70, 3], [40, 2]];
const tier = (points) => TIERS.find(([floor]) => points >= floor)?.[1] ?? 1;
// Un bonus compte double : son palier se lit sur le score avant doublement.
const tierOf = (item) => tier(item.points / item.multiplier);
// Le résultat copié. Aucun carré vert clair n'existe : le palier 5 prend la
// cible, le palier 4 le carré vert.
const SQUARES = { 5: '🎯', 4: '🟩', 3: '🟨', 2: '🟧', 1: '🟥' };

// Le mot qui accompagne le score d'un lieu. "Dans le mille" dit que la
// punaise est dans la zone du score plein, même si la lenteur a coûté des
// points. Les autres mots suivent le palier du score.
const VERDICTS = { 5: 'À un cheveu', 4: 'Tout près', 3: 'Pas loin', 2: 'Peut mieux faire', 1: 'À côté de la plaque' };
const verdictOf = (item) => (item.missed ? 'Trop tard' : item.bullseye ? 'Dans le mille' : VERDICTS[tierOf(item)]);

// Écart affiché d'une réponse. Un lieu au contour réel se mesure à son bord,
// et une punaise posée dedans n'a pas d'écart.
const hasOutline = (item) => Boolean(item.zone.rings);
const gapKm = (item) => (item.edge ? item.edge.km : item.distKm);

const ordinal = (n) => (n === 1 ? '1er' : `${n}e`);

// ---- Sons et vibrations ---------------------------------------------------

// Trois moments du jeu s'entendent : la punaise validée, l'arrivée du trait
// sur le lieu, le doublement d'un bonus. Le navigateur fabrique chaque son,
// aucun fichier n'est chargé. Un bouton les coupe, et le choix est gardé sur
// l'appareil.
const FEEL_KEY = 'piunaise.sons';
const feel = { on: true, context: null };
try {
  feel.on = localStorage.getItem(FEEL_KEY) !== '0';
} catch {
  // Stockage refusé (navigation privée) : les sons restent actifs.
}

function audio() {
  if (!feel.on) return null;
  const Context = window.AudioContext ?? window.webkitAudioContext;
  if (!Context) return null;
  feel.context ??= new Context();
  if (feel.context.state === 'suspended') feel.context.resume().catch(() => {});
  return feel.context;
}

// Une note brève : attaque de 12 ms, puis extinction. to fait glisser la
// hauteur, pour le bruit sourd d'une punaise qu'on enfonce.
function note(hertz, { at = 0, ms = 180, type = 'triangle', gain = 0.09, to = null } = {}) {
  const context = audio();
  if (!context) return;
  const start = context.currentTime + at;
  const end = start + ms / 1000;
  const oscillator = context.createOscillator();
  const volume = context.createGain();
  oscillator.type = type;
  oscillator.frequency.setValueAtTime(hertz, start);
  if (to) oscillator.frequency.exponentialRampToValueAtTime(to, end);
  volume.gain.setValueAtTime(0.0001, start);
  volume.gain.exponentialRampToValueAtTime(gain, start + 0.012);
  volume.gain.exponentialRampToValueAtTime(0.0001, end);
  oscillator.connect(volume).connect(context.destination);
  oscillator.start(start);
  oscillator.stop(end + 0.03);
}

function buzz(pattern) {
  // Le navigateur refuse de vibrer tant que le joueur n'a pas touché la page.
  if (!feel.on || navigator.userActivation?.hasBeenActive === false) return;
  try {
    navigator.vibrate?.(pattern);
  } catch {
    // Vibration refusée par le navigateur : sans importance.
  }
}

// Plus la réponse est bonne, plus le son monte. Seul "dans le mille" a droit
// à trois notes : s'il sonnait comme les autres, il ne se remarquerait plus.
const CUES = {
  stamp() {
    note(170, { ms: 90, type: 'sine', gain: 0.2, to: 70 });
    buzz(12);
  },
  bullseye() {
    note(659.25, { ms: 200 });
    note(987.77, { at: 0.09, ms: 300 });
    note(1318.51, { at: 0.18, ms: 420, gain: 0.05 });
    buzz([16, 50, 26]);
  },
  near() {
    note(587.33, { ms: 260 });
    buzz(14);
  },
  mid() {
    note(392, { ms: 240, type: 'sine', gain: 0.11 });
    buzz(14);
  },
  far() {
    note(196, { ms: 240, type: 'sine', gain: 0.14, to: 130 });
    buzz(14);
  },
  double() {
    note(880, { ms: 90 });
    note(1174.66, { at: 0.07, ms: 170 });
  },
};
const cueOf = (item) => (item.bullseye ? 'bullseye' : item.missed ? 'far' : { 5: 'near', 4: 'near', 3: 'near', 2: 'mid', 1: 'far' }[tierOf(item)]);

function paintSoundButton() {
  $('soundBtn').setAttribute('aria-pressed', String(feel.on));
  $('soundBtn').title = feel.on ? 'Couper les sons et les vibrations' : 'Remettre les sons et les vibrations';
}

function toggleSound() {
  feel.on = !feel.on;
  try {
    localStorage.setItem(FEEL_KEY, feel.on ? '1' : '0');
  } catch {
    // Le choix vaudra pour cette visite seulement.
  }
  paintSoundButton();
  if (feel.on) CUES.near();
}

// ---- Séquences ------------------------------------------------------------

// Une séquence joue des étapes datées et des animations image par image.
// endSequence() l'amène d'un coup à son état final : le joueur pressé touche
// la carte, l'onglet passe à l'arrière-plan, ou l'appareil demande moins de
// mouvement. Chaque étape reçoit alors final = true et pose son résultat
// sans effet. Une seule séquence tourne à la fois.
let sequence = null;

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
// Départ rapide, arrivée lente : le compteur ralentit avant de s'arrêter.
const easeOut = (t) => 1 - (1 - t) ** 3;

function playSequence({ steps = [], tweens = [] }) {
  endSequence();
  const origin = performance.now();
  const pending = [...steps].sort((a, b) => a.at - b.at);
  let frame = 0;
  const advance = (elapsed) => {
    const final = elapsed === Infinity;
    while (pending.length && pending[0].at <= elapsed) pending.shift().run(final);
    let moving = false;
    for (const tween of tweens) {
      if (tween.done || elapsed < tween.from) {
        moving ||= !tween.done;
        continue;
      }
      const progress = Math.min(1, (elapsed - tween.from) / tween.ms);
      tween.paint(final ? 1 : easeOut(progress));
      tween.done = progress === 1;
      moving ||= !tween.done;
    }
    return moving || pending.length > 0;
  };
  const tick = () => {
    if (!sequence) return;
    if (advance(performance.now() - origin)) frame = requestAnimationFrame(tick);
    else sequence = null;
  };
  sequence = {
    end() {
      cancelAnimationFrame(frame);
      sequence = null;
      advance(Infinity);
    },
  };
  // Un onglet masqué ne dessine aucune image : la séquence n'avancerait pas.
  if (document.hidden || reducedMotion()) sequence.end();
  else frame = requestAnimationFrame(tick);
}

function endSequence() {
  sequence?.end();
}

// ---- Carte ----------------------------------------------------------------

// Style de la carte de jeu : terres, eau, routes et frontières, sans aucun
// nom. Les tuiles viennent du cache du serveur (/tiles), au schéma OpenMapTiles.
// ---- Carte prête au plus tôt ------------------------------------------------

// Les villes et les îles de la vue du monde, construites par
// scripts/build-world.mjs.
const WORLD_FILES = ['/monde/villes.json', '/monde/iles.json'];

// Toutes les tuiles d'un zoom : 1 au zoom 0, 4 au zoom 1, 16 au zoom 2.
const tilesOfZoom = (z) => Array.from({ length: 4 ** z }, (_, i) => `/tiles/${z}/${i % 2 ** z}/${Math.floor(i / 2 ** z)}.pbf`);

// Demande au serveur ce que la carte affichera en premier, avant que la carte
// existe : dès que le joueur est reconnu, ou dès la page de connexion pour un
// visiteur. Quand elle le demande à son tour, le navigateur l'a déjà en
// cache. Les tuiles du zoom 2, celui d'un continent, suivent quand la page
// n'a plus rien d'urgent.
let mapWarmed = false;
function warmMap() {
  if (mapWarmed) return;
  mapWarmed = true;
  // La réponse est lue jusqu'au bout : sans cela le navigateur peut ne pas
  // la garder.
  const load = (path, priority) => fetch(path, { credentials: 'same-origin', priority })
    .then((res) => res.arrayBuffer())
    .catch(() => {});
  for (const path of [...WORLD_FILES, ...tilesOfZoom(0), ...tilesOfZoom(1)]) load(path, 'high');
  // Rien de plus pour un joueur qui a demandé à économiser ses données.
  if (navigator.connection?.saveData) return;
  const whenIdle = window.requestIdleCallback ?? ((run) => setTimeout(run, 1500));
  whenIdle(() => {
    for (const path of tilesOfZoom(2)) load(path, 'low');
  });
}

// Un visiteur pas encore reconnu passe par la page de connexion. La carte
// n'y était créée qu'après son inscription : sa première carte arrivait deux
// à trois fois plus tard que celle d'un joueur qui revient. Elle se prépare
// donc pendant qu'il choisit son pseudo, cachée, et le sas la trouve déjà
// dessinée. Rien ne part tant qu'il n'a pas touché au champ du pseudo : un
// visiteur qui lit la page et repart ne coûte rien.
const MAP_PREP_DELAY_MS = 300;
// Vrai dès que la page de connexion s'est affichée pendant cette visite.
let cameViaWelcome = false;
let mapPrepStarted = false;
function prepareMapForVisitor() {
  if (mapPrepStarted) return;
  mapPrepStarted = true;
  warmMap();
  // Le clavier d'un téléphone finit de monter avant ce travail.
  setTimeout(() => {
    // Inscrit entre-temps : la carte existe déjà, ou le sas va la créer.
    if (app.map || $('welcome').hidden) return;
    ensureGameMap();
  }, MAP_PREP_DELAY_MS);
}

function gameStyle() {
  const width = (...stops) => ['interpolate', ['exponential', 1.5], ['zoom'], ...stops];
  const isLine = ['==', ['geometry-type'], 'LineString'];
  const classIn = (...names) => ['in', ['get', 'class'], ['literal', names]];
  const fill = (id, layer, filter, color, extra = {}) => ({
    id, type: 'fill', source: 'omt', 'source-layer': layer, ...(filter ? { filter } : {}), paint: { 'fill-color': color }, ...extra,
  });
  const line = (id, layer, filter, color, lineWidth, extra = {}, dash = null) => ({
    id, type: 'line', source: 'omt', 'source-layer': layer, filter,
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': color, 'line-width': lineWidth, ...(dash ? { 'line-dasharray': dash } : {}) },
    ...extra,
  });
  const landBorder = (level) => ['all', ['==', ['get', 'admin_level'], level], ['!=', ['get', 'maritime'], 1]];
  // Une couche que le jeu masque puis remontre déclare sa visibilité. Sans
  // cela, le premier "visible" de setBorders passe pour un changement, et
  // MapLibre recharge toutes les tuiles déjà dessinées.
  const toggled = (layer) => ({ ...layer, layout: { ...layer.layout, visibility: 'visible' } });
  const roads = (...names) => ['all', isLine, classIn(...names)];

  // Les couleurs que la légende reprend sont définies une seule fois, dans
  // la feuille de style : la carte et sa légende ne peuvent pas diverger.
  const css = getComputedStyle(document.documentElement);
  const token = (name) => css.getPropertyValue(name).trim();
  const urban = token('--carte-urbain');
  const cityFar = token('--carte-ville-loin');
  const axis = token('--carte-axe');
  const axisEdge = token('--carte-axe-bord');
  const border = token('--carte-frontiere');

  // Palette douce : terres claires, eau bleu pâle, agglomérations en beige,
  // grands axes en ambre, frontières en gris ardoise. Aucune couleur vive ne
  // dispute l'œil aux punaises.
  return {
    version: 8,
    sources: {
      omt: { type: 'vector', tiles: [`${location.origin}/tiles/{z}/{x}/{y}.pbf`], minzoom: 0, maxzoom: 14, attribution: app.attribution },
      // Ce que la carte montre dès la vue du monde, avant tout zoom. Les
      // tuiles ne portent les aires urbaines qu'à partir du zoom 4, et une
      // petite île ne fait pas un pixel vue de loin. Deux fichiers, les
      // mêmes tous les jours, construits par scripts/build-world.mjs.
      villes: { type: 'geojson', data: `${location.origin}${WORLD_FILES[0]}`, maxzoom: 7 },
      iles: { type: 'geojson', data: `${location.origin}${WORLD_FILES[1]}`, maxzoom: 8 },
    },
    layers: [
      { id: 'fond', type: 'background', paint: { 'background-color': '#f6f4ef' } },
      fill('glace', 'landcover', classIn('ice'), '#ffffff'),
      fill('herbe', 'landcover', classIn('grass'), '#ebf1e1'),
      fill('foret', 'landcover', classIn('wood'), '#deead3'),
      fill('sable', 'landcover', classIn('sand'), '#f4edd6'),
      fill('parc', 'park', null, '#d6e7c8', { paint: { 'fill-color': '#d6e7c8', 'fill-opacity': 0.5 } }),
      // Villes vues de loin : un point par aire urbaine, plus gros pour une
      // métropole. Les petites villes entrent à mesure qu'on approche. Dès le
      // zoom 4, les tuiles dessinent la vraie forme des aires urbaines
      // par-dessus, et les points s'effacent vers le zoom 6.
      {
        id: 'villes-monde',
        type: 'circle',
        source: 'villes',
        maxzoom: CITY_DOTS.world.maxzoom,
        paint: {
          // Vu de loin, un point d'un pixel doit trancher sur la terre claire.
          'circle-color': ['interpolate', ['linear'], ['zoom'], 0, cityFar, 5, urban],
          'circle-radius': CITY_DOTS.world.radius,
          'circle-opacity': CITY_DOTS.world.opacity,
        },
      },
      // Aires urbaines, visibles dès le zoom 4 où elles forment des taches.
      fill('aires-urbaines', 'landuse', classIn('residential'), urban, { minzoom: 4 }),
      fill('eau', 'water', null, '#bddcec'),
      // Halos des îles isolées : une tache d'eau plus claire autour de chaque
      // île trop petite pour se voir de loin. La couche additionne les
      // points voisins et colore tout ce qui dépasse un seuil, donc les
      // halos d'un archipel se fondent en une seule forme. Ils s'effacent
      // quand les îles deviennent visibles par elles-mêmes.
      {
        id: 'halos-iles',
        type: 'heatmap',
        source: 'iles',
        maxzoom: 8,
        paint: {
          'heatmap-weight': 1,
          'heatmap-intensity': 1,
          // r0 est le rayon voulu en pixels au zoom 0. La couleur s'arrête à
          // 0,8 fois le rayon donné à la couche, d'où le facteur 1,25.
          'heatmap-radius': ['interpolate', ['exponential', 2], ['zoom'],
            0, ['*', 1.25, ['get', 'r0']],
            8, ['*', 320, ['get', 'r0']]],
          'heatmap-color': ['interpolate', ['linear'], ['heatmap-density'],
            0, 'rgba(255, 255, 255, 0)',
            0.016, 'rgba(255, 255, 255, 0)',
            0.03, 'rgba(255, 255, 255, 0.46)',
            1, 'rgba(255, 255, 255, 0.46)'],
          'heatmap-opacity': ['interpolate', ['linear'], ['zoom'], 4.5, 1, 7, 0],
        },
      },
      line('cours-eau', 'waterway', isLine, '#bddcec', RIVERS_WIDTH.world, { minzoom: RIVERS_MINZOOM.world }),
      fill('batiments', 'building', null, '#d5c9b8', { minzoom: 14 }),
      line('rues', 'transportation', roads('minor', 'service', 'track', 'path'), '#ffffff', width(12, 0.6, 18, 10), { minzoom: 12 }),
      line('routes-bord', 'transportation', roads('secondary', 'tertiary'), '#d2ccc0', width(9, 1, 12, 2.6, 18, 14), { minzoom: 9 }),
      line('routes', 'transportation', roads('secondary', 'tertiary'), '#ffffff', width(9, 0.5, 12, 1.8, 18, 12), { minzoom: 9 }),
      line('nationales-bord', 'transportation', roads('primary'), '#dcc78f', width(7, 1.2, 12, 3.2, 18, 15), { minzoom: 7 }),
      line('nationales', 'transportation', roads('primary'), '#f8e7b4', width(7, 0.6, 12, 2.2, 18, 12), { minzoom: 7 }),
      line('rail', 'transportation', roads('rail'), '#bcb7ad', width(9, 0.5, 16, 1.6), { minzoom: 9 }, [4, 3]),
      // Grands axes : autoroutes et voies rapides, dès le zoom 4.
      line('axes-bord', 'transportation', roads('motorway', 'trunk'), axisEdge, width(4, 1.3, 8, 2.8, 12, 5, 18, 22), { minzoom: 4 }),
      line('axes', 'transportation', roads('motorway', 'trunk'), axis, width(4, 0.7, 8, 1.7, 12, 3.4, 18, 18), { minzoom: 4 }),
      toggled(line('regions', 'boundary', landBorder(4), '#b3bac3', 0.8, { minzoom: 3 }, [3, 2])),
      toggled(line('pays', 'boundary', landBorder(2), border, width(0, 0.7, 6, 1.4, 12, 2.2))),
    ],
  };
}

// Points des villes, réglés pour la vue du monde ou pour la carte de France.
// Monde : les métropoles et les grandes villes seulement. Les villes moyennes
// entrent vers le zoom 2, les petites vers 4, et les points s'effacent vers 6
// quand les aires urbaines des tuiles prennent le relais.
// France : la carte s'ouvre vers le zoom 5, où un point de petite ville ne
// faisait qu'un pixel. Les points y sont deux fois plus gros et restent
// jusqu'au zoom 8, le temps que les aires urbaines deviennent lisibles.
const CITY_DOTS = {
  world: {
    maxzoom: 6.5,
    radius: ['interpolate', ['exponential', 1.4], ['zoom'],
      0, ['match', ['get', 'c'], 5, 1.7, 4, 1.2, 3, 0.9, 2, 0.8, 0.7],
      3, ['match', ['get', 'c'], 5, 3.4, 4, 2.3, 3, 1.6, 2, 1.2, 1],
      6, ['match', ['get', 'c'], 5, 7, 4, 4.8, 3, 3.2, 2, 2.2, 1.6]],
    opacity: ['interpolate', ['linear'], ['zoom'],
      1.4, ['match', ['get', 'c'], [4, 5], 1, 0],
      2.4, ['match', ['get', 'c'], [3, 4, 5], 1, 0],
      3.6, ['match', ['get', 'c'], 1, 0, 1],
      4.6, 1,
      5.5, 1,
      6.5, 0],
  },
  france: {
    maxzoom: 8.5,
    radius: ['interpolate', ['exponential', 1.4], ['zoom'],
      4, ['match', ['get', 'c'], 5, 6.5, 4, 4.6, 3, 3.4, 2, 2.6, 2.2],
      6, ['match', ['get', 'c'], 5, 9, 4, 6.4, 3, 4.6, 2, 3.6, 3],
      8, ['match', ['get', 'c'], 5, 12, 4, 8.5, 3, 6, 2, 4.8, 4]],
    opacity: ['interpolate', ['linear'], ['zoom'], 7.5, 1, 8.5, 0],
  },
};
// Rivières : dès le zoom 5 en mode France, où la Loire ou le Rhône aident à
// se repérer, au zoom 7 sinon.
// Sur la carte de France, un trait plus épais : à 0,6 pixel, la Loire ne se
// voyait pas.
const RIVERS_MINZOOM = { world: 7, france: 5 };
const RIVERS_WIDTH = {
  world: ['interpolate', ['exponential', 1.5], ['zoom'], 8, 0.6, 14, 2.5],
  france: ['interpolate', ['exponential', 1.5], ['zoom'], 5, 1.1, 8, 1.4, 14, 2.5],
};

// Règle la carte pour le monde ou pour la France. Rien ne change si la carte
// est déjà réglée : chaque réglage redessine la carte.
let mapDetail = 'world';
function setMapDetail(map, detail) {
  if (detail === mapDetail) return;
  mapDetail = detail;
  const dots = CITY_DOTS[detail];
  map.setLayerZoomRange('villes-monde', 0, dots.maxzoom);
  map.setPaintProperty('villes-monde', 'circle-radius', dots.radius);
  map.setPaintProperty('villes-monde', 'circle-opacity', dots.opacity);
  map.setLayerZoomRange('cours-eau', RIVERS_MINZOOM[detail], 24);
  map.setPaintProperty('cours-eau', 'line-width', RIVERS_WIDTH[detail]);
}

// Les couches de frontières, masquées pendant les lieux bonus.
const BORDER_LAYERS = ['regions', 'pays'];

function setBorders(visible) {
  for (const id of BORDER_LAYERS) app.map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
}

// La légende suit la carte : pas de frontière pendant un bonus, et la zone
// du score plein seulement une fois la réponse validée.
function setLegend({ borders, zone }) {
  $('legend').classList.toggle('no-borders', !borders);
  $('legend').classList.toggle('with-zone', zone);
}

const EMPTY_LINES = { type: 'FeatureCollection', features: [] };

// Cercle de rayon radiusKm autour d'un point, en suivant la courbure de la
// Terre : sur une carte Mercator, un cercle de 500 km n'a pas la même taille
// à l'équateur et en Norvège.
function circleRing([lng, lat], radiusKm, steps = 72) {
  const rad = Math.PI / 180;
  const angular = radiusKm / 6371.0088;
  const lat1 = lat * rad;
  const ring = [];
  for (let i = 0; i <= steps; i++) {
    const bearing = (i / steps) * 2 * Math.PI;
    const lat2 = Math.asin(Math.sin(lat1) * Math.cos(angular) + Math.cos(lat1) * Math.sin(angular) * Math.cos(bearing));
    const dLng = Math.atan2(Math.sin(bearing) * Math.sin(angular) * Math.cos(lat1), Math.cos(angular) - Math.sin(lat1) * Math.sin(lat2));
    ring.push([lng + dLng / rad, lat2 / rad]);
  }
  return ring;
}

// Ovale orienté autour d'un point, pour un lieu étendu. Mêmes constantes
// que le calcul du score côté serveur : la zone dessinée est la zone notée.
function ovalRing([lng, lat], { aKm, bKm, rotDeg }, steps = 96) {
  const kx = 111.32 * Math.cos((lat * Math.PI) / 180);
  const cos = Math.cos((rotDeg * Math.PI) / 180);
  const sin = Math.sin((rotDeg * Math.PI) / 180);
  const ring = [];
  for (let i = 0; i <= steps; i++) {
    const t = (i / steps) * 2 * Math.PI;
    const u = aKm * Math.cos(t);
    const v = bKm * Math.sin(t);
    ring.push([lng + (u * cos - v * sin) / kx, lat + (u * sin + v * cos) / 110.574]);
  }
  return ring;
}

const zoneRing = (center, zone) => (zone.aKm === zone.bKm ? circleRing(center, zone.aKm) : ovalRing(center, zone));

// Vue du monde entier. MapLibre compte ses zooms sur des tuiles de 512 px.
const worldView = () => ({ center: [10, 25], zoom: window.innerWidth < 640 ? 0.3 : 1.2 });
const resetView = (map) => map.jumpTo(worldView());

// Cadre du mode France : la carte s'y pose, puis ne peut plus en sortir ni
// dézoomer au-delà. Sans cadre, la carte redevient libre.
let frameStage = 0;
function setFrame(map, frame, duration = 0) {
  const stage = ++frameStage;
  map.setMaxBounds(null);
  map.setMinZoom(0);
  if (!frame) return;
  map.fitBounds(frame, { padding: 8, duration });
  const lock = () => {
    if (stage !== frameStage) return;
    map.setMinZoom(map.getZoom());
    map.setMaxBounds(map.getBounds());
  };
  if (duration === 0) lock();
  else map.once('moveend', lock);
}

// Vue de départ de la partie : le monde, ou la France en mode France.
function homeView(map, duration = 0) {
  setMapDetail(map, app.frame ? 'france' : 'world');
  setFrame(map, app.frame, duration);
  if (!app.frame) resetView(map);
}

// Vitesse du zoom. Les réglages d'origine de MapLibre demandent une
// quarantaine de crans de molette pour aller du monde à une ville, alors que
// le joueur n'a que 30 secondes. Chaque valeur est un zoom par pixel défilé.
// - wheel : molette d'une souris, par crans de 100 px (origine 1/450).
// - trackpad : deux doigts sur un pavé tactile, et les petits défilements
//   qu'envoie une souris sur Mac (origine 1/100).
// - pinch : pincement sur un pavé tactile, que le navigateur transmet comme
//   une molette avec la touche Ctrl. À 1/50 la carte suit les doigts, à 1/25
//   elle va deux fois plus vite.
const ZOOM_RATE = { wheel: 1 / 100, trackpad: 1 / 50, pinch: 1 / 25 };

function speedUpZoom(map) {
  map.scrollZoom.setWheelZoomRate(ZOOM_RATE.wheel);
  map.scrollZoom.setZoomRate(ZOOM_RATE.trackpad);
  // MapLibre n'a qu'un réglage pour le pavé tactile. On le change au vol, avant
  // qu'il ne traite l'événement, selon qu'il s'agit d'un pincement ou non.
  map.getContainer().addEventListener('wheel', (event) => {
    map.scrollZoom.setZoomRate(event.ctrlKey ? ZOOM_RATE.pinch : ZOOM_RATE.trackpad);
  }, { capture: true, passive: true });
}

function makeMap(elementId, style) {
  const map = new maplibregl.Map({
    container: elementId,
    style,
    ...worldView(),
    minZoom: 0,
    maxZoom: 18,
    dragRotate: false,
    pitchWithRotate: false,
    touchPitch: false,
    attributionControl: { compact: true },
  });
  // La carte reste à plat, nord en haut : pas de rotation au clavier ni au pincement.
  map.touchZoomRotate.disableRotation();
  map.keyboard.disableRotation();
  speedUpZoom(map);
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');
  // Les crédits de la carte démarrent repliés derrière leur bouton "i" :
  // dépliés, ils mangent une ligne entière sur un téléphone.
  // MapLibre les déplie lui-même à l'arrivée des premières données : on
  // guette ce moment, on replie une fois, puis on cesse d'écouter.
  const foldCredits = () => {
    const credits = map.getContainer().querySelector('.maplibregl-ctrl-attrib');
    if (!credits?.classList.contains('maplibregl-compact-show')) return;
    credits.removeAttribute('open');
    credits.classList.remove('maplibregl-compact-show');
    map.off('sourcedata', foldCredits);
  };
  map.on('sourcedata', foldCredits);
  return map;
}

function addPin(map, store, lngLat, kind, label = '', draggable = false) {
  const element = h('div', { class: `pin-icon ${draggable ? 'draggable' : 'static'}` },
    h('div', { class: `pin-shape ${kind}` }, h('span', { text: label })));
  const marker = new maplibregl.Marker({ element, anchor: 'bottom', draggable }).setLngLat(lngLat).addTo(map);
  store.push(marker);
  return marker;
}

function clearPins(store) {
  for (const marker of store) marker.remove();
  store.length = 0;
}

// Géométrie d'une réponse : les deux points, le trait qui les relie et le
// cadre qui les contient. Calcul pur, utilisable avant que la carte existe.
function pairOf(item, label = '') {
  // Pas de réponse quand le temps s'est écoulé sans punaise : seuls le lieu
  // et sa zone sont alors dessinés.
  const guess = item.guess ? [item.guess.lng, item.guess.lat] : null;
  // Ramène la cible sur la copie du monde la plus proche de la réponse,
  // sinon un trait Tokyo-Hawaï ferait le tour par l'Europe.
  let lng = item.target.lng;
  while (guess && lng - guess[0] > 180) lng -= 360;
  while (guess && lng - guess[0] < -180) lng += 360;
  const target = [lng, item.target.lat];
  // Zone du score plein : tout point posé dedans vaut le maximum. Un cercle
  // pour un lieu ponctuel, un ovale calé sur le contour pour un lieu étendu.
  // Quand le serveur envoie le contour réel du lieu, c'est lui qu'on trace,
  // décalé sur la même copie du monde que la cible.
  const shift = lng - item.target.lng;
  const rings = item.zone.rings
    ? item.zone.rings.map((points) => points.map(([x, y]) => [x + shift, y]))
    : [zoneRing(target, item.zone)];
  const lngs = [...(guess ? [guess[0]] : []), ...rings.flatMap((ring) => ring.map((p) => p[0]))];
  const lats = [...(guess ? [guess[1]] : []), ...rings.flatMap((ring) => ring.map((p) => p[1]))];
  // Le trait part de la réponse. Il rejoint le bord du lieu quand le serveur
  // l'envoie (un pays, un lac manqué), sinon son centre. Une punaise posée
  // dans un contour réel n'a pas de trait : elle est déjà sur le lieu.
  let reach = null;
  if (guess && item.edge) {
    let edgeLng = item.edge.lng;
    while (edgeLng - guess[0] > 180) edgeLng -= 360;
    while (edgeLng - guess[0] < -180) edgeLng += 360;
    reach = [edgeLng, item.edge.lat];
  } else if (guess && !(hasOutline(item) && item.bullseye)) {
    reach = target;
  }
  return {
    guess,
    target,
    reach,
    reachKm: reach ? gapKm(item) : 0,
    label,
    feature: reach ? lineOf(guess, reach) : null,
    zone: { type: 'Feature', geometry: { type: 'MultiPolygon', coordinates: rings.map((ring) => [ring]) }, properties: {} },
    // Le cadre contient la réponse et toute la zone, pas seulement son centre.
    bounds: [
      [Math.min(...lngs), Math.max(-85, Math.min(...lats))],
      [Math.max(...lngs), Math.min(85, Math.max(...lats))],
    ],
  };
}

const lineOf = (from, to) => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: [from, to] }, properties: {} });
const collection = (features) => ({ type: 'FeatureCollection', features });

// Point à la fraction t du segment a-b, tel que la carte le dessine. Une
// ligne droite sur une carte Mercator n'avance pas à pas égaux en latitude.
const mercatorY = (lat) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
const latitudeOf = (y) => (Math.atan(Math.exp(y)) * 360) / Math.PI - 90;
const along = (a, b, t) => [a[0] + (b[0] - a[0]) * t, latitudeOf(mercatorY(a[1]) + (mercatorY(b[1]) - mercatorY(a[1])) * t)];

// La zone du score plein apparaît en fondu. flash la fait briller un
// instant, quand la punaise est tombée dedans.
const ZONE_FILL = 0.16;
function setZones(visible, { flash = false } = {}) {
  app.map.setPaintProperty('zones-fond', 'fill-opacity', visible ? (flash ? 0.46 : ZONE_FILL) : 0);
  app.map.setPaintProperty('zones-bord', 'line-opacity', visible ? 1 : 0);
}

// Remplace tout ce qui est dessiné sur la carte de jeu par ces réponses.
function drawPairs(pairs) {
  clearPins(app.markers);
  for (const pair of pairs) {
    if (pair.guess) addPin(app.map, app.markers, pair.guess, 'guess', pair.label);
    addPin(app.map, app.markers, pair.target, 'target', pair.label);
  }
  app.map.getSource('traits').setData(collection(pairs.map((p) => p.feature).filter(Boolean)));
  app.map.getSource('zones').setData(collection(pairs.map((p) => p.zone)));
  setZones(pairs.length > 0);
}

// Diffère une action jusqu'à ce que la carte soit prête. Le texte de la page
// n'attend jamais la carte : un onglet en arrière-plan ne la charge pas.
const onMap = (action) => app.mapReady.then(action);

const MAX_REVEAL_ZOOM = { monde: 5.5, pays: 9.5, ville: 15 };

// Cadrage d'une réponse : la marge et le zoom maximal.
function framing(precision) {
  const size = app.map.getContainer().getBoundingClientRect();
  // Une marge plus grande que la moitié de la carte ferait échouer le cadrage.
  const padding = Math.max(20, Math.min(70, size.width / 5, size.height / 5));
  return { padding, maxZoom: MAX_REVEAL_ZOOM[precision] ?? 5.5 };
}

function focusPair(bounds, precision, duration = 700) {
  app.map.fitBounds(bounds, { ...framing(precision), duration });
}

// Longueur à l'écran, en pixels, d'un trait de km kilomètres une fois la
// carte cadrée sur bounds. MapLibre compte ses zooms sur des tuiles de 512 px.
function screenLength(km, bounds, precision) {
  const camera = app.map.cameraForBounds(bounds, framing(precision));
  if (!camera) return 0;
  const metersPerPixel = (40075016.686 * Math.cos((camera.center.lat * Math.PI) / 180)) / (512 * 2 ** camera.zoom);
  return (km * 1000) / metersPerPixel;
}

// ---- Partie ---------------------------------------------------------------

// Crée la carte au premier appel. mapReady se résout dès que le style est
// chargé, sans attendre le téléchargement des tuiles.
function ensureGameMap() {
  if (!app.map) {
    // Trois temps mesurés une fois par visite : le style chargé, la carte
    // entièrement dessinée, et ce même instant compté depuis l'ouverture de
    // la page, qui est l'attente réelle du joueur. Ce troisième temps ne vaut
    // que pour un joueur reconnu : après la page de connexion, il compterait
    // le choix du pseudo.
    const styleLoaded = rum.chrono('carte_style');
    const mapDrawn = rum.chrono('carte_prete');
    const sinceOpening = cameViaWelcome ? null : rum.chrono('ouverture_carte', 0);
    app.map = makeMap('map', gameStyle());
    // "load" est le premier dessin complet. "idle" arrive environ 300 ms plus
    // tard, le temps que MapLibre réserve à des fondus que cette carte sans
    // étiquettes n'a pas : le hublot restait vide tout ce temps.
    app.map.once('load', () => {
      mapDrawn();
      sinceOpening?.();
      // Le hublot de la page d'accueil montre la carte à partir d'ici : avant,
      // il ne verrait qu'un fond uni.
      $('game').classList.add('drawn');
    });
    watchMapLag(app.map);
    // Derrière le hublot du sas, chaque glissement fini lance le suivant.
    app.map.on('moveend', (event) => {
      if (event.drift) driftStep();
    });
    app.mapReady = new Promise((resolve) => {
      app.map.once('style.load', () => {
        styleLoaded();
        const zoneColor = getComputedStyle(document.documentElement).getPropertyValue('--carte-zone').trim();
        app.map.addSource('zones', { type: 'geojson', data: EMPTY_LINES });
        // Invisible au départ : setZones la montre en fondu à la révélation.
        const fade = { duration: 320, delay: 0 };
        app.map.addLayer({
          id: 'zones-fond', type: 'fill', source: 'zones',
          paint: { 'fill-color': zoneColor, 'fill-opacity': 0, 'fill-opacity-transition': fade },
        });
        app.map.addLayer({
          id: 'zones-bord', type: 'line', source: 'zones',
          paint: { 'line-color': zoneColor, 'line-width': 1.5, 'line-opacity': 0, 'line-opacity-transition': fade },
        });
        app.map.addSource('traits', { type: 'geojson', data: EMPTY_LINES });
        app.map.addLayer({
          id: 'traits',
          type: 'line',
          source: 'traits',
          paint: { 'line-color': '#1d2330', 'line-width': 2, 'line-dasharray': [2, 2], 'line-opacity': 0.75 },
        });
        resolve();
      });
    });
    app.map.on('click', (e) => {
      // Pendant le dévoilement, toucher la carte passe l'animation.
      if (app.phase === 'reveal') endSequence();
      if (app.phase !== 'guess' || app.busy) return;
      if (app.draft) app.draft.setLngLat(e.lngLat);
      else app.draft = addPin(app.map, app.markers, e.lngLat, 'draft', '', true);
      $('primary').disabled = false;
      $('status').textContent = 'Déplace la punaise si besoin, puis valide.';
    });
  }
  return app.mapReady;
}

// Chronomètre le temps que met la carte à finir de se dessiner après un
// changement de vue. MapLibre émet "idle" quand toutes les tuiles visibles
// sont affichées. Si la vue n'a pas bougé, "idle" ne vient pas : la mesure
// en attente est abandonnée au changement de vue suivant, au lieu de
// s'arrêter plus tard sur une durée qui ne voudrait rien dire.
let pendingMapTiming = null;
function dropMapTiming() {
  pendingMapTiming?.();
  pendingMapTiming = null;
}

function timeMap(name) {
  const stop = rum.chrono(name);
  onMap(() => {
    dropMapTiming();
    const done = () => {
      pendingMapTiming = null;
      stop();
    };
    app.map.once('idle', done);
    pendingMapTiming = () => app.map.off('idle', done);
  });
}

// Même mesure pendant le dévoilement. La carte y redessine le trait à chaque
// image : "idle" n'arriverait qu'à la fin de l'animation et mesurerait sa
// durée. On guette donc l'instant où le cadrage est posé et où toutes les
// tuiles du fond sont là.
function timeTiles(name) {
  const stop = rum.chrono(name);
  onMap(() => {
    dropMapTiming();
    const check = () => {
      if (app.map.isMoving() || !app.map.isSourceLoaded('omt')) return;
      dropMapTiming();
      stop();
    };
    app.map.on('moveend', check);
    app.map.on('sourcedata', check);
    pendingMapTiming = () => {
      app.map.off('moveend', check);
      app.map.off('sourcedata', check);
    };
  });
}

// Temps que met la carte à se remettre à jour après un geste du joueur :
// du dernier zoom ou déplacement jusqu'à l'affichage de toutes les tuiles.
// Seul le pire délai de chaque lieu est gardé, envoyé avec la réponse. Si le
// joueur valide pendant que la carte charge encore, l'attente en cours compte.
const mapLag = { byPlayer: false, since: null, stayed: null, worst: 0 };

function watchMapLag(map) {
  // Un geste du joueur se reconnaît sur la carte elle-même : molette, doigt,
  // souris, clavier. Les mouvements que le jeu déclenche seul (retour à la
  // vue du monde, cadrage de la réponse) ne passent pas par là.
  for (const type of ['wheel', 'pointerdown', 'touchstart', 'keydown']) {
    map.getContainer().addEventListener(type, () => { mapLag.byPlayer = true; }, { capture: true, passive: true });
  }
  map.on('moveend', () => {
    if (!mapLag.byPlayer) return;
    mapLag.byPlayer = false;
    if (app.phase !== 'guess') return;
    mapLag.since = performance.now();
    mapLag.stayed = rum.auPremierPlan();
  });
  map.on('idle', () => settleMapLag());
}

function settleMapLag() {
  if (mapLag.since === null) return;
  // Un passage de l'onglet à l'arrière-plan fausse la durée : écartée.
  if (mapLag.stayed()) mapLag.worst = Math.max(mapLag.worst, performance.now() - mapLag.since);
  mapLag.since = null;
}

function reportMapLag() {
  settleMapLag();
  if (mapLag.worst > 0) rum.temps('carte_a_jour', mapLag.worst);
  mapLag.worst = 0;
  // Poser la punaise est un geste sans mouvement de carte : il ne doit pas
  // faire compter le retour à la vue du monde du lieu suivant.
  mapLag.byPlayer = false;
}

// Un tiret par lieu, comme un marquage au sol. Les 3 derniers sont les bonus.
// pending : rang d'un lieu déjà répondu dont le score n'est pas encore
// dévoilé. Sa pastille reste celle du lieu en cours, et le total ne compte
// pas ses points. pop : rang de la pastille qui vient de prendre sa couleur.
function renderDots({ pending = -1, pop = -1 } = {}) {
  const { daily } = app;
  $('dots').replaceChildren(...Array.from({ length: daily.total }, (_, i) => {
    const done = i === pending ? null : daily.done[i];
    const current = pending >= 0 ? i === pending : i === daily.done.length && !daily.finished;
    const classes = [
      i >= daily.mainCount ? 'bonus' : '',
      i === daily.mainCount ? 'first-bonus' : '',
      done ? `s${tierOf(done)}` : current ? 'now' : '',
      i === pop ? 'pop' : '',
    ];
    return h('li', { class: classes.filter(Boolean).join(' ') });
  }));
  $('running').textContent = fmtPoints(daily.score - (daily.done[pending]?.points ?? 0));
}

// ---- Vitesse --------------------------------------------------------------

let speedTimer = 0;

// Part du score gardée après seconds secondes. Même règle que le serveur,
// qui en envoie les paramètres : c'est lui qui chronomètre et qui note.
function speedFactor(seconds) {
  const { graceSeconds, floorSeconds, floor } = app.daily.speed;
  if (seconds <= graceSeconds) return 1;
  if (seconds >= floorSeconds) return floor;
  return 1 - (1 - floor) * ((seconds - graceSeconds) / (floorSeconds - graceSeconds));
}

// La barre montre le temps qui reste : pleine au départ, vide à la limite.
// Les cinq dernières secondes passent en gras.
function paintGauge(seconds) {
  const { limitSeconds } = app.daily.speed;
  const left = Math.max(0, limitSeconds - seconds);
  $('speedBar').style.width = `${(left / limitSeconds) * 100}%`;
  $('speedLabel').classList.toggle('late', left <= 5);
  return left;
}

function paintSpeed(seconds) {
  const left = paintGauge(seconds);
  $('speedLabel').textContent = `Vitesse ${Math.round(speedFactor(seconds) * 100)} %, reste ${Math.ceil(left)} s`;
}

function stopSpeedGauge() {
  clearInterval(speedTimer);
  speedTimer = 0;
}

// elapsed : secondes déjà passées sur ce lieu, non nul après un rechargement.
// À la limite, la réponse part toute seule : la punaise posée si elle
// existe, sinon rien, et le lieu vaut zéro.
function startSpeedGauge(elapsed) {
  stopSpeedGauge();
  const start = performance.now() - elapsed * 1000;
  // Rend vrai tant qu'il reste du temps.
  const tick = () => {
    const seconds = (performance.now() - start) / 1000;
    paintSpeed(seconds);
    if (seconds < app.daily.speed.limitSeconds) return true;
    stopSpeedGauge();
    submitGuess({ timeUp: true });
    return false;
  };
  if (tick()) speedTimer = setInterval(tick, 250);
}

const PRECISION_NOTE = {
  pays: 'Vise à la ville près.',
  ville: 'Vise à la rue près. Zoome au maximum.',
};

function renderPrompt() {
  const { daily } = app;
  const pin = daily.current;
  endSequence();
  revealStage += 1;
  app.phase = 'guess';
  app.draft = null;
  $('status').className = 'status';
  onMap(() => {
    drawPairs([]);
    // Un bonus se joue sur une carte sans aucune frontière.
    setBorders(!pin.bonus);
    app.map.cooperativeGestures.disable();
    homeView(app.map);
  });
  timeMap('lieu_pret');
  setLegend({ borders: !pin.bonus, zone: false });
  $('speed').hidden = false;
  $('placeInfo').hidden = true;
  startSpeedGauge(pin.elapsedSeconds ?? 0);

  $('sign').classList.toggle('bonus', pin.bonus);
  $('counter').textContent = pin.bonus
    ? `Bonus ${pin.idx - daily.mainCount + 1} sur ${daily.total - daily.mainCount}, sans frontières, compte double`
    : `Lieu ${pin.idx + 1} sur ${daily.mainCount}`;
  $('category').textContent = pin.categoryLabel;
  $('placeTitle').textContent = pin.title;
  $('placeSub').textContent = pin.subtitle || '';
  const hint = [pin.hint, PRECISION_NOTE[pin.precision]].filter(Boolean).join(' ');
  $('placeHint').textContent = hint;
  $('placeHint').hidden = !hint;
  renderDots();

  $('status').textContent = 'Touche la carte pour poser ta punaise.';
  $('primary').textContent = 'Valider';
  $('primary').disabled = true;
}

// ---- Dévoilement ----------------------------------------------------------

// Le dévoilement d'une réponse se joue en quatre temps.
// 1. La carte cadre la réponse et le lieu, et un trait part de la punaise.
//    Une étiquette posée sur le trait compte les kilomètres. Plus la réponse
//    est loin, plus le trait met de temps : c'est l'attente du moment.
// 2. Le trait arrive. La punaise du lieu tombe, sa zone apparaît, un son
//    dit si c'est bon. Le bouton "Suivant" se débloque ici.
// 3. Les points montent de zéro au score, et le total de la partie suit.
//    Un bonus compte d'abord ses points simples, puis les double.
// 4. Le mot du score, la pastille du lieu et le texte sur le lieu se posent.
// Toucher la carte passe tout de suite à la fin.
const REVEAL = {
  lead: 140,          // la carte part avant le trait
  noLine: 380,        // attente avant l'arrivée quand il n'y a pas de trait
  count: 160,         // entre l'arrivée et le début du compte
  double: 200,        // entre le compte simple et le doublement d'un bonus
  doubleMs: 340,
  flash: 300,         // durée de l'éclat de la zone pour un "dans le mille"
  tagMinPx: 90,       // sous cette longueur à l'écran, le trait n'a pas d'étiquette
  tagFrom: 0.18,      // part du trait à partir de laquelle l'étiquette se montre
};
// Durée du trait : 0,45 s pour 5 km, 0,9 s pour 1 000 km, 1,3 s au plus.
const lineMs = (km) => Math.min(1300, 420 + 300 * Math.log10(1 + km / 20));
// Durée du compte des points : 0,25 s pour un petit score, 0,65 s pour 100.
const countMs = (points) => 240 + 4.1 * points;

// Avance à chaque nouveau lieu : un dessin de carte resté en attente pour le
// lieu d'avant ne doit plus rien toucher.
let revealStage = 0;

// La punaise validée s'enfonce et passe à l'encre, sans attendre le serveur :
// le joueur voit sa réponse partir.
function stampDraft() {
  if (!app.draft) return;
  app.draft.setDraggable(false);
  app.draft.getElement().classList.replace('draggable', 'static');
  app.draft.getElement().querySelector('.pin-shape').classList.add('stamped');
  CUES.stamp();
}

function renderReveal(item) {
  const { daily } = app;
  app.phase = 'reveal';
  const stamped = app.draft;
  app.draft = null;
  const stage = ++revealStage;
  const pair = pairOf(item);
  const base = item.points / item.multiplier;
  const before = daily.score - item.points;
  const slow = !item.missed && item.speedPct != null && item.speedPct < 100;

  // La jauge s'arrête sur la vitesse retenue par le serveur.
  stopSpeedGauge();
  paintGauge(item.seconds);
  $('speedLabel').textContent = item.missed ? 'Temps écoulé, aucune punaise posée'
    : item.speedPct == null ? ''
      : slow ? `Vitesse ${item.speedPct} %, réponse en ${fmtDuration(item.seconds)}`
        : `Score plein, réponse en ${fmtDuration(item.seconds)}`;

  // Quelques lignes sur le lieu, tirées de Wikipédia. Elles prennent la
  // place de la jauge, qui n'a plus rien à mesurer. Leur place est réservée
  // tout de suite, pour que la carte ne change pas de taille en pleine
  // animation, mais le texte reste voilé : il nomme souvent le pays.
  const { info } = item;
  $('speed').hidden = Boolean(info);
  $('placeInfo').hidden = !info;
  $('placeInfo').classList.toggle('veiled', Boolean(info));
  if (info) {
    $('placeInfo').replaceChildren(
      `${info.text} `,
      h('a', { href: info.url, target: '_blank', rel: 'noopener', text: 'Lire sur Wikipédia' }),
    );
  }

  // Le score du lieu : un nombre qui monte, puis un mot et le détail.
  const score = h('b', { class: 'score pending', text: fmtPoints(0) });
  const times = h('i', { class: 'times', text: `×${item.multiplier}`, hidden: '' });
  const gap = item.missed ? 'aucune punaise posée'
    : hasOutline(item) && item.bullseye ? 'dans la zone'
      : `à ${fmtDist(gapKm(item))}${item.edge ? ' du bord' : ''}`;
  const outcome = h('span', { class: 'outcome veiled' },
    h('strong', { text: verdictOf(item) }),
    h('small', { text: `${gap}${slow ? `, vitesse ${item.speedPct} %` : ''}` }));
  $('status').className = 'status result';
  $('status').replaceChildren(h('span', { class: 'tally' }, score, times), outcome);
  // En salon, le résultat attend que tout le monde ait répondu au dernier lieu.
  $('primary').textContent = daily.finished && !roomPlaying() ? 'Voir le résultat' : app.room ? 'Attends le salon' : 'Suivant';
  $('primary').disabled = true;
  setLegend({ borders: true, zone: false });
  renderDots({ pending: item.idx });
  timeTiles('revelation_prete');

  const lineTime = pair.reach ? lineMs(pair.reachKm) : 0;
  const arrival = REVEAL.lead + (pair.reach ? lineTime : REVEAL.noLine);
  const countStart = arrival + REVEAL.count;
  const countEnd = countStart + countMs(base);
  const doubleStart = countEnd + REVEAL.double;
  const end = item.bonus ? doubleStart + REVEAL.doubleMs : countEnd;

  // Ce que la carte porte pour ce lieu. Chaque geste vérifie que la carte
  // existe et que le joueur n'est pas déjà passé au lieu suivant.
  const live = () => stage === revealStage && Boolean(app.map?.getSource('traits'));
  const onStage = { target: null, tag: null };
  const drawLine = (progress) => {
    if (!pair.reach || !live()) return;
    app.map.getSource('traits').setData(collection([lineOf(pair.guess, along(pair.guess, pair.reach, progress))]));
    if (!onStage.tag) return;
    onStage.tag.setLngLat(along(pair.guess, pair.reach, progress / 2));
    onStage.tag.getElement().firstChild.textContent = fmtDist(pair.reachKm * progress);
    // Au départ le trait est trop court : l'étiquette couvrirait la punaise.
    onStage.tag.getElement().classList.toggle('early', progress < REVEAL.tagFrom);
  };
  const landTarget = (final) => {
    if (!live() || onStage.target) return;
    onStage.target = addPin(app.map, app.markers, pair.target, 'target');
    const classes = [`t${tierOf(item)}`, ...(final ? [] : ['drop', 'ripple']), ...(item.bullseye ? ['bullseye'] : [])];
    onStage.target.getElement().classList.add(...classes);
    app.map.getSource('zones').setData(collection([pair.zone]));
    setZones(true, { flash: item.bullseye && !final });
  };

  const prepare = () => {
    if (stage !== revealStage) return;
    // La punaise validée reste en place : seules les autres sont retirées.
    clearPins(app.markers.filter((marker) => marker !== stamped));
    app.markers = stamped ? [stamped] : [];
    if (stamped) stamped.setLngLat(pair.guess);
    else if (pair.guess) addPin(app.map, app.markers, pair.guess, 'guess');
    app.map.getSource('traits').setData(EMPTY_LINES);
    // Les frontières reviennent à la révélation, pour situer l'erreur.
    setBorders(true);
    // Le panneau vient de changer de hauteur : la carte reprend sa taille
    // avant de cadrer, sinon le cadrage vise l'ancienne.
    app.map.resize();
    if (pair.reach && screenLength(pair.reachKm, pair.bounds, item.precision) >= REVEAL.tagMinPx) {
      const element = h('div', { class: 'dist-tag early' }, h('span', { text: fmtDist(0) }));
      onStage.tag = new maplibregl.Marker({ element, anchor: 'center' }).setLngLat(pair.guess).addTo(app.map);
      app.markers.push(onStage.tag);
    }
    focusPair(pair.bounds, item.precision, reducedMotion() ? 0 : Math.max(750, arrival));
  };
  // Carte déjà là : elle se prépare avant la première étape. Sinon elle se
  // préparera à son arrivée, et la dernière étape la complétera.
  if (live()) prepare();
  else onMap(prepare);

  playSequence({
    tweens: [
      { from: REVEAL.lead, ms: Math.max(1, lineTime), paint: drawLine },
      {
        from: countStart,
        ms: countMs(base),
        paint(progress) {
          score.classList.remove('pending');
          score.textContent = fmtPoints(Math.round(base * progress));
          $('running').textContent = fmtPoints(before + Math.round(base * progress));
        },
      },
      ...(item.bonus ? [{
        from: doubleStart,
        ms: REVEAL.doubleMs,
        paint(progress) {
          score.textContent = fmtPoints(Math.round(base + (item.points - base) * progress));
          $('running').textContent = fmtPoints(before + Math.round(base + (item.points - base) * progress));
        },
      }] : []),
    ],
    steps: [
      {
        at: arrival,
        run(final) {
          landTarget(final);
          CUES[cueOf(item)]();
          setLegend({ borders: true, zone: true });
          // Le joueur pressé peut passer au lieu suivant dès qu'il a vu le lieu.
          // En salon, le lieu suivant s'ouvre pour tous en même temps.
          if (!app.room || (daily.finished && !roomPlaying())) $('primary').disabled = false;
        },
      },
      { at: arrival + REVEAL.flash, run: () => live() && setZones(true) },
      {
        at: countEnd,
        run(final) {
          score.classList.add(`s${tierOf(item)}`);
          if (!final) score.classList.add('pop');
          outcome.classList.remove('veiled');
          if (!item.bonus) renderDots({ pop: final ? -1 : item.idx });
        },
      },
      ...(item.bonus ? [
        {
          at: doubleStart,
          run(final) {
            times.hidden = false;
            if (!final) CUES.double();
          },
        },
        { at: end, run: (final) => renderDots({ pop: final ? -1 : item.idx }) },
      ] : []),
      {
        at: end,
        run() {
          $('placeInfo').classList.remove('veiled');
          // Carte arrivée après la fin (onglet resté masqué) : elle reçoit
          // d'un coup le trait entier, la punaise du lieu et sa zone.
          onMap(() => {
            drawLine(1);
            landTarget(true);
          });
        },
      },
    ],
  });
}

// timeUp : le temps est écoulé. La réponse part avec la punaise posée, ou
// sans position si le joueur n'en a pas posé.
async function submitGuess({ timeUp = false } = {}) {
  if (app.busy || app.phase !== 'guess' || (!app.draft && !timeUp)) return;
  app.busy = true;
  stopSpeedGauge();
  reportMapLag();
  $('primary').disabled = true;
  stampDraft();
  // wrap() ramène la longitude entre -180 et 180 si la carte a été déroulée.
  const pos = app.draft ? app.draft.getLngLat().wrap() : null;
  try {
    const body = { date: app.daily.date, idx: app.daily.done.length, ...(pos ? { lat: pos.lat, lng: pos.lng } : {}) };
    if (app.room) {
      const room = await api(`/api/live/${app.room.code}/guess`, { method: 'POST', body });
      app.room = room;
      app.daily = room.game;
      renderLiveBoard();
    } else {
      app.daily = await api(inFrance() ? '/api/france' : '/api/guess', { method: 'POST', body });
    }
    renderReveal(app.daily.done.at(-1));
  } catch (err) {
    toast(err.message);
    // Après un envoi raté, la partie se recharge sur l'état du serveur :
    // c'est lui qui tient le chrono. En salon, la relecture de chaque
    // seconde s'en charge.
    app.busy = false;
    if (!app.room) await loadDaily().catch(() => {});
  } finally {
    app.busy = false;
  }
}

async function onPrimary() {
  if (app.phase === 'guess') return submitGuess();
  if (app.phase !== 'reveal' || app.busy) return undefined;
  // Le compte des points peut encore tourner : il se termine d'un coup.
  endSequence();
  if (app.daily.finished) return renderFinished();
  if (app.room) return undefined;
  // Demander l'état ouvre le pin suivant et démarre son chrono côté serveur.
  app.busy = true;
  $('primary').disabled = true;
  try {
    await loadDaily();
  } catch (err) {
    toast(err.message);
    $('primary').disabled = false;
  } finally {
    app.busy = false;
  }
  return undefined;
}

function renderFinished() {
  const { daily } = app;
  app.phase = 'finished';
  rum.vue('resultat');
  stopSpeedGauge();
  $('game').classList.add('finished');
  $('hero').hidden = false;
  $('recap').hidden = false;

  const france = inFrance();
  $('heroLabel').textContent = app.room ? `Salon ${app.room.code}, hors classement`
    : daily.practice ? 'Partie d\'essai, hors classement'
      : `${france ? 'Piùnaise France' : 'Piùnaise'} n°${daily.number}, ${fmtDate(daily.date)}`;
  $('heroScore').textContent = number.format(daily.score);
  $('heroMax').textContent = ` / ${number.format(daily.maxScore)}`;
  $('heroMeta').textContent = `Terminée en ${fmtDuration(daily.seconds)}`;
  // Une partie d'essai ou de salon ne se partage pas et n'a pas de rang du jour.
  const aside = daily.practice || Boolean(app.room);
  $('shareBtn').hidden = aside;
  $('heroBoard').hidden = aside;
  // Le mode France n'a ni stats par thème ni partie d'essai. Chaque mode du
  // jour mène à l'autre.
  $('heroStats').hidden = france;
  $('replayBtn').hidden = france;
  $('otherModeBtn').hidden = aside;
  $('otherModeBtn').textContent = france ? 'Jouer la partie Monde' : 'Jouer la partie France';
  // Un invité vient de marquer un score qui ne vit que sur ce navigateur.
  $('heroSignin').hidden = !(app.me.kind === 'guest' && app.providers.length > 0);
  if (app.room) {
    $('heroMeta').textContent = roomRank();
    // En salon, le classement passe juste sous le score, avant la carte.
    $('hero').after($('liveBoard'));
    renderLiveBoard();
  } else if (!daily.practice) {
    api(`/api/leaderboard?scope=${france ? 'france' : 'day'}`).then((board) => {
      const mine = board.rows.find((r) => r.me);
      if (mine) $('heroMeta').textContent = `Terminée en ${fmtDuration(daily.seconds)}, ${ordinal(mine.rank)} sur ${board.rows.length} aujourd'hui`;
    }).catch(() => {});
  }

  const pairs = daily.done.map((item, i) => pairOf(item, String(i + 1)));
  if (app.room) clearPins(roomPins);
  $('recap').replaceChildren(...daily.done.map((item, i) => h('li', {
    class: item.bonus ? 'bonus' : '',
    onclick: () => {
      // En salon, le lieu choisi montre aussi la punaise de chacun.
      if (app.room) showPlacePins(i, pairs[i]);
      else focusPair(pairs[i].bounds, item.precision);
      $('map').scrollIntoView({ behavior: 'smooth', block: 'center' });
    },
  },
  h('span', { class: 't' },
    h('b', { text: `${i + 1}. ${item.title}` }),
    h('small', { text: [
      item.bonus ? 'Bonus' : null,
      item.categoryLabel,
      item.subtitle,
      !item.missed && item.speedPct != null && item.speedPct < 100 ? `vitesse ${item.speedPct} %` : null,
    ].filter(Boolean).join(', ') })),
  h('span', { class: 'd', text: item.missed ? 'Temps écoulé' : hasOutline(item) && item.bullseye ? 'Dans la zone' : fmtDist(gapKm(item)) }),
  h('span', { class: 'pts', text: fmtPoints(item.points) }))));

  // La carte change de taille en passant en mode résultat.
  onMap(() => {
    app.map.resize();
    setBorders(true);
    drawPairs(pairs);
    homeView(app.map);
    // L'écran de fin défile : la molette et le doigt font défiler la page,
    // et la carte se zoome avec Ctrl + molette ou deux doigts.
    app.map.cooperativeGestures.enable();
  });
  setLegend({ borders: true, zone: true });
  app.nextAt = Date.now() + daily.nextInSeconds * 1000;
  tickCountdown();
}

function tickCountdown() {
  // Un salon n'attend pas la partie du lendemain.
  $('countdown').hidden = Boolean(app.room);
  if (app.phase !== 'finished' || app.room) return;
  const left = Math.max(0, Math.round((app.nextAt - Date.now()) / 1000));
  if (left === 0) {
    // Minuit passé : la nouvelle daily prend la place, même en partie
    // d'essai. Elle attend sur la page d'accueil que le joueur la lance.
    enterMode(app.mode).catch(() => {});
    return;
  }
  const part = (n) => String(n).padStart(2, '0');
  $('countdown').textContent = `${inFrance() ? 'Prochaine partie France' : 'Prochaine daily'} dans ${part(Math.floor(left / 3600))}:${part(Math.floor((left % 3600) / 60))}:${part(left % 60)}`;
}

// Affiche l'état reçu du serveur : la question en cours ou l'écran de fin.
function showState(state) {
  app.daily = state;
  $('dailyNumber').textContent = app.room ? `salon ${app.room.code}` : state.practice ? 'essai' : `n°${state.number}`;
  $('liveBoard').hidden = !app.room;
  $('actionbar').after($('liveBoard'));
  $('game').classList.remove('finished', 'bare');
  $('hero').hidden = true;
  $('recap').hidden = true;
  ensureGameMap();
  onMap(() => app.map.resize());
  if (state.finished) renderFinished();
  else {
    rum.vue('partie');
    // En salon, un lieu fermé n'a plus de question : src/live.js le dévoile.
    if (state.current) renderPrompt();
  }
}

// Recharge la partie en cours : la partie d'essai ouverte, sinon la daily.
async function loadDaily() {
  if (inFrance()) {
    showState(await api('/api/france'));
    return;
  }
  const query = app.practiceKey ? `?partie=${encodeURIComponent(app.practiceKey)}` : '';
  showState(await api(`/api/daily${query}`));
}

// Ouvre une partie d'essai : 10 nouveaux lieux, hors classement. Le serveur
// dévoile le premier et lance son chrono.
async function openPractice() {
  const state = await api('/api/practice', { method: 'POST', body: {} });
  // Une relecture de l'aperçu encore en route ne doit plus rien afficher.
  dailyEntry += 1;
  app.mode = 'classique';
  app.frame = null;
  app.practiceKey = state.date;
  show('game');
  showState(state);
}

// Bouton de l'écran de résultat.
async function startPractice() {
  try {
    await openPractice();
  } catch (err) {
    toast(err.message);
  }
}

// Retour à la page d'accueil depuis un résultat. Une partie France revient
// à l'accueil France, une partie d'essai ou de salon à celui de Monde.
async function backToDaily() {
  const mode = inFrance() ? 'france' : 'classique';
  leaveLiveView();
  await enterMode(mode).catch((err) => toast(err.message));
}

// Signale au serveur un événement que seul le navigateur connaît. Un échec
// d'envoi n'a aucune importance pour le joueur : il est ignoré.
const report = (type, data = {}) => api('/api/event', { method: 'POST', body: { type, ...data } }).catch(() => {});

async function copyResult() {
  const { daily } = app;
  report('partage');
  const text = [
    `${inFrance() ? 'Piùnaise France' : 'Piùnaise'} n°${daily.number}, ${daily.score}/${daily.maxScore}`,
    // Les 10 lieux, puis les 3 bonus après un espace.
    [daily.done.slice(0, daily.mainCount), daily.done.slice(daily.mainCount)]
      .map((group) => group.map((item) => SQUARES[tierOf(item)]).join(''))
      .join(' ')
      .trim(),
    location.origin,
  ].join('\n');
  try {
    await navigator.clipboard.writeText(text);
    toast('Résultat copié.');
  } catch {
    // Presse-papiers moderne refusé (page en HTTP hors localhost) : on passe
    // par une zone de texte temporaire.
    const area = h('textarea', { style: 'position:fixed;opacity:0' });
    area.value = text;
    document.body.append(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    toast(copied ? 'Résultat copié.' : 'Copie impossible sur ce navigateur.');
  }
}

// ---- Classement -----------------------------------------------------------

const BOARD_COLUMNS = {
  day: [['Score', (r) => number.format(r.score), true], ['Temps', (r) => fmtDuration(r.seconds)]],
  week: [['Total', (r) => number.format(r.total), true], ['Parties', (r) => r.games], ['Moyenne', (r) => number.format(r.average)]],
  all: [
    ['Total', (r) => number.format(r.total), true], ['Parties', (r) => r.games], ['Moyenne', (r) => number.format(r.average)],
    ['Record', (r) => number.format(r.best)], ['Série', (r) => (r.streak ? `${r.streak} j` : '–')],
  ],
  france: [['Score', (r) => number.format(r.score), true], ['Temps', (r) => fmtDuration(r.seconds)]],
};
const BOARD_EMPTY = {
  day: 'Personne n\'a encore terminé la daily du jour.',
  week: 'Aucune partie terminée ces 7 derniers jours.',
  all: 'Aucune partie terminée pour l\'instant.',
  france: 'Personne n\'a encore terminé la partie France du jour.',
};

async function loadBoard(scope) {
  app.boardScope = scope;
  for (const tab of document.querySelectorAll('.tab[data-scope]')) tab.setAttribute('aria-selected', String(tab.dataset.scope === scope));
  $('boardTitle').textContent = scope === 'stats' ? 'Mes stats' : 'Classement';
  if (scope === 'theme' || scope === 'stats') {
    await loadStats(scope);
    return;
  }
  const host = $('board');
  let board;
  try {
    board = await api(`/api/leaderboard?scope=${scope}`);
  } catch (err) {
    host.replaceChildren(h('p', { class: 'empty', text: err.message }));
    return;
  }
  if (board.rows.length === 0) {
    host.replaceChildren(h('p', { class: 'empty', text: BOARD_EMPTY[scope] }));
    return;
  }
  const columns = BOARD_COLUMNS[scope];
  const head = h('tr', {}, h('th', { text: '#' }), h('th', { class: 'left', text: 'Joueur' }), ...columns.map(([label]) => h('th', { text: label })));
  const body = board.rows.map((row) => h('tr', { class: row.me ? 'me' : '' },
    h('td', { text: String(row.rank) }),
    h('td', { class: 'left who' }, row.pseudo, row.kind === 'guest' ? h('span', { class: 'guest', text: 'invité' }) : null),
    ...columns.map(([, value, main]) => h('td', { class: main ? 'main' : '', text: String(value(row)) }))));
  host.replaceChildren(
    h('table', {}, h('thead', {}, head), h('tbody', {}, ...body)),
    h('p', { class: 'note', text: 'À score égal, le plus rapide passe devant.' }),
  );
}

function openBoard(scope = app.boardScope) {
  $('boardDialog').showModal();
  loadBoard(scope);
}

// ---- Statistiques par thème -----------------------------------------------

const plural = (count, one, many) => `${number.format(count)} ${count > 1 ? many : one}`;

// Ligne d'un classement : le rang, le joueur, puis les colonnes demandées.
const playerRow = (row, cells) => h('tr', { class: row.me ? 'me' : '' },
  h('td', { text: String(row.rank) }),
  h('td', { class: 'left who' }, row.pseudo, row.kind === 'guest' ? h('span', { class: 'guest', text: 'invité' }) : null),
  ...cells.map(([value, main]) => h('td', { class: main ? 'main' : '', text: String(value) })));

// Classement d'un thème : la moyenne des points par lieu, sur 100. Changer
// de thème redessine le tableau sans rien redemander au serveur.
function themeBoard(stats) {
  const themes = stats.themes.filter((theme) => theme.key !== 'perso');
  if (themes.length === 0) return [h('p', { class: 'empty', text: 'Aucun lieu joué pour l\'instant.' })];
  if (!themes.some((theme) => theme.key === app.boardTheme)) app.boardTheme = themes[0].key;
  const pills = h('div', { class: 'tabs sub', role: 'tablist' }, ...themes.map((theme) => h('button', {
    class: 'tab',
    type: 'button',
    role: 'tab',
    'aria-selected': String(theme.key === app.boardTheme),
    text: theme.label,
    onclick: () => {
      app.boardTheme = theme.key;
      $('board').replaceChildren(...themeBoard(stats));
    },
  })));
  const rows = stats.boards[app.boardTheme] ?? [];
  const note = `Moyenne des points par lieu, sur 100. Un joueur est classé à partir de ${stats.minPlaces} lieux joués dans le thème.`;
  if (rows.length === 0) {
    return [pills, h('p', { class: 'empty', text: `Personne n'a encore joué ${stats.minPlaces} lieux de ce thème.` }), h('p', { class: 'note', text: note })];
  }
  const head = h('tr', {}, h('th', { text: '#' }), h('th', { class: 'left', text: 'Joueur' }),
    ...['Moyenne', 'Dans le mille', 'Lieux'].map((label) => h('th', { text: label })));
  const body = rows.map((row) => playerRow(row, [[row.average, true], [row.bullseyes], [row.places]]));
  return [pills, h('table', {}, h('thead', {}, head), h('tbody', {}, ...body)), h('p', { class: 'note', text: note })];
}

// Une barre par thème, sur une même échelle de 0 à 100 : la moyenne du
// joueur en aplat d'encre, celle de tous les joueurs en trait fin.
function themeBars(stats) {
  const bar = (theme) => {
    const fill = h('i', { class: 'bar-fill' });
    fill.style.width = `${theme.mine?.average ?? 0}%`;
    const tick = h('i', { class: 'bar-tick' });
    tick.style.left = `${theme.all.average}%`;
    const about = theme.mine
      ? `${theme.label} : ${theme.mine.average} de moyenne sur ${plural(theme.mine.places, 'lieu', 'lieux')}. Tous les joueurs : ${theme.all.average}.`
      : `${theme.label} : pas encore joué. Tous les joueurs : ${theme.all.average}.`;
    return h('li', { title: about },
      h('span', { class: 'bar-label', text: theme.label }),
      h('span', { class: 'bar-track' }, theme.mine ? fill : null, tick),
      h('b', { class: 'bar-value', text: theme.mine ? String(theme.mine.average) : '–' }),
      h('small', { class: 'bar-note', text: theme.mine
        ? `${plural(theme.mine.places, 'lieu', 'lieux')}, ${theme.mine.bullseyes} dans le mille, tous les joueurs ${theme.all.average}`
        : `Pas encore joué, tous les joueurs ${theme.all.average}` }));
  };
  return h('ul', { class: 'bars' }, ...stats.themes.map(bar));
}

// Tableau de bord du joueur : sa moyenne en grand, ses thèmes, puis le
// détail par type de lieu.
function dashboard(stats) {
  const { me } = stats;
  if (!me) return [h('p', { class: 'empty', text: 'Joue une partie du jour pour voir tes stats. Les parties d\'essai ne comptent pas.' })];
  const meta = [plural(me.places, 'lieu joué', 'lieux joués'), `${number.format(me.bullseyes)} dans le mille`, me.missed ? `${number.format(me.missed)} hors délai` : null];
  const hero = h('div', { class: 'stat-hero' },
    h('p', { class: 'stat-number', text: String(me.average) }),
    h('p', { class: 'stat-label', text: 'points sur 100 par lieu, en moyenne' }),
    h('p', { class: 'stat-meta', text: meta.filter(Boolean).join(', ') }));

  // Point fort et point faible, parmi les thèmes assez joués pour compter.
  const ranked = stats.themes.filter((theme) => theme.key !== 'perso' && theme.mine?.places >= stats.minPlaces)
    .sort((a, b) => b.mine.average - a.mine.average);
  const verdict = ranked.length >= 2 && ranked[0].mine.average > ranked.at(-1).mine.average
    ? h('p', { class: 'note', text: `Point fort : ${ranked[0].label}. À travailler : ${ranked.at(-1).label}.` })
    : null;
  const legend = h('p', { class: 'bar-legend' },
    h('span', {}, h('i', { class: 'lg-me' }), 'Toi'),
    h('span', {}, h('i', { class: 'lg-all' }), 'Tous les joueurs'));

  const played = stats.categories.filter((category) => category.mine);
  const head = h('tr', {}, h('th', { class: 'left', text: 'Type de lieu' }),
    ...['Lieux', 'Moyenne', 'Dans le mille', 'Tous les joueurs'].map((label) => h('th', { text: label })));
  const body = played.map((category) => h('tr', {},
    h('td', { class: 'left who', text: category.label }),
    h('td', { text: number.format(category.mine.places) }),
    h('td', { class: 'main', text: String(category.mine.average) }),
    h('td', { text: number.format(category.mine.bullseyes) }),
    h('td', { text: String(category.all.average) })));

  return [
    hero,
    h('h3', { text: 'Par thème' }), legend, themeBars(stats), verdict,
    h('h3', { text: 'Par type de lieu' }),
    h('table', {}, h('thead', {}, head), h('tbody', {}, ...body)),
    h('p', { class: 'note', text: 'Moyennes sur 100. Un bonus compte ici comme un lieu simple, et les parties d\'essai ne comptent pas.' }),
  ];
}

async function loadStats(scope) {
  const host = $('board');
  let stats;
  try {
    stats = await api(`/api/stats?vue=${scope === 'theme' ? 'theme' : 'joueur'}`);
  } catch (err) {
    host.replaceChildren(h('p', { class: 'empty', text: err.message }));
    return;
  }
  // Le joueur a pu changer d'onglet pendant la lecture.
  if (app.boardScope !== scope) return;
  host.replaceChildren(...(scope === 'theme' ? themeBoard(stats) : dashboard(stats)).filter(Boolean));
}

// ---- Compte ---------------------------------------------------------------

function renderAccountChip() {
  const chip = $('openAccount');
  chip.hidden = !app.me;
  if (app.me) chip.textContent = app.me.pseudo;
}

// ---- Connexion par un fournisseur -----------------------------------------

const providerLabel = (name) => app.providers.find((p) => p.name === name)?.label ?? name;

// "Google", "Google et Apple", "Google, Apple et Discord".
const listing = (words) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} et ${words.at(-1)}`);

// Bouton de connexion : le logo du fournisseur, puis "Continuer avec ...".
function providerButton({ name, label }) {
  const logo = $(`logo-${name}`)?.content.firstElementChild.cloneNode(true);
  return h('a', { class: 'btn provider', href: `/auth/${name}` }, logo, h('span', { text: `Continuer avec ${label}` }));
}

// Remplit un bloc de boutons et dit s'il en contient au moins un.
function fillProviders(containerId, providers) {
  $(containerId).replaceChildren(...providers.map(providerButton));
  return providers.length > 0;
}

// Prévient pendant la saisie si le pseudo est déjà pris, sans attendre l'envoi.
function watchPseudo(inputId, stateId) {
  const input = $(inputId);
  const state = $(stateId);
  let timer = 0;
  let asked = 0;
  const show = (text, tone) => {
    state.textContent = text;
    state.className = `pseudo-state ${tone}`;
  };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    const value = input.value.trim();
    const ticket = ++asked;
    if (value.length < 2) {
      show('', '');
      return;
    }
    timer = setTimeout(async () => {
      try {
        const answer = await api(`/api/pseudo-libre?pseudo=${encodeURIComponent(value)}`);
        // Une réponse arrivée après une nouvelle frappe ne vaut plus rien.
        if (ticket === asked) show(answer.message, answer.available ? 'free' : 'taken');
      } catch {
        if (ticket === asked) show('', '');
      }
    }, 280);
  });
  return () => {
    asked++;
    clearTimeout(timer);
    show('', '');
  };
}

function openAccount() {
  const { me } = app;
  const guest = me.kind === 'guest';
  $('accountKind').textContent = guest
    ? 'Invité, sans compte. Ta progression est liée à ce navigateur.'
    : `Connecté avec ${listing(me.providers.map(providerLabel))}.`;
  $('renameInput').value = me.pseudo;
  app.resetRenameState?.();
  // Un invité voit tous les fournisseurs, un compte ceux qu'il n'a pas encore reliés.
  const missing = app.providers.filter((p) => !me.providers.includes(p.name));
  $('accountSignin').hidden = !fillProviders('accountButtons', missing);
  $('accountSigninLead').textContent = guest
    ? 'Connecte-toi pour garder ton pseudo et tes scores sur tous tes appareils.'
    : 'Relie une autre connexion pour ouvrir ce compte avec l\'une ou l\'autre.';
  $('adminLink').hidden = !me.isAdmin;
  $('logoutNote').hidden = me.kind !== 'guest';
  $('accountDialog').showModal();
}

async function onRename(event) {
  event.preventDefault();
  await sendOnce(event.currentTarget, async () => {
    try {
      app.me = (await api('/api/pseudo', { method: 'POST', body: { pseudo: $('renameInput').value } })).user;
      renderAccountChip();
      $('accountDialog').close();
      toast('Pseudo changé.');
    } catch (err) {
      toast(err.message);
    }
  });
}

async function onLogout() {
  await api('/api/logout', { method: 'POST', body: {} }).catch(() => {});
  location.href = '/';
}

async function onGuest(event) {
  event.preventDefault();
  await sendOnce(event.currentTarget, async () => {
    try {
      app.me = (await api('/api/guest', { method: 'POST', body: { pseudo: $('pseudoInput').value } })).user;
      // Comme tout joueur qui arrive : par la page d'accueil, pas droit dans
      // un lieu. Seul le lien d'un salon mène ailleurs.
      const salon = roomInUrl();
      await (salon ? joinRoom(salon) : enterDaily());
    } catch (err) {
      toast(err.message);
    }
  });
}

async function onDevLogin(event) {
  event.preventDefault();
  try {
    await api('/api/dev-login', { method: 'POST', body: { email: $('devEmail').value } });
    location.reload();
  } catch (err) {
    toast(err.message);
  }
}

// ---- Admin ----------------------------------------------------------------

const coordText = (lngLat) => `${lngLat.lat.toFixed(5).replace('.', ',')} ; ${lngLat.lng.toFixed(5).replace('.', ',')}`;

function showAdminCoords() {
  const pos = app.admin.draft.getLngLat().wrap();
  $('pinCoords').textContent = `Pin posé en ${coordText(pos)}. Clique ailleurs ou fais-le glisser pour corriger.`;
}

function setAdminDraft(lngLat) {
  const { admin } = app;
  if (admin.draft) {
    admin.draft.setLngLat(lngLat);
  } else {
    admin.draft = addPin(admin.map, [], lngLat, 'draft', '', true);
    admin.draft.on('dragend', showAdminCoords);
  }
  showAdminCoords();
}

function resetPinForm() {
  const { admin } = app;
  admin.editing = null;
  if (admin.draft) admin.draft.remove();
  admin.draft = null;
  $('pinForm').reset();
  $('pinCategory').value = 'perso';
  $('pinPrecision').value = 'monde';
  $('pinFormTitle').textContent = 'Nouveau pin perso';
  $('pinCoords').textContent = 'Clique sur la carte pour poser le pin.';
  $('pinCancel').hidden = true;
}

function editPin(pin) {
  const { admin } = app;
  admin.editing = pin.id;
  $('pinFormTitle').textContent = 'Modifier le pin';
  $('pinTitle').value = pin.title;
  $('pinSubtitle').value = pin.subtitle || '';
  $('pinHint').value = pin.hint || '';
  $('pinCategory').value = pin.category;
  $('pinPrecision').value = pin.precision;
  $('pinActive').checked = pin.active;
  $('pinCancel').hidden = false;
  const lngLat = new maplibregl.LngLat(pin.lng, pin.lat);
  setAdminDraft(lngLat);
  admin.map.jumpTo({ center: lngLat, zoom: Math.max(admin.map.getZoom(), pin.precision === 'ville' ? 14 : 7) });
  $('pinForm').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function deletePin(pin) {
  try {
    const { outcome } = await api(`/api/admin/pins/${pin.id}`, { method: 'DELETE' });
    toast(outcome === 'deleted' ? 'Pin supprimé.' : 'Pin désactivé. Il a déjà été joué, son historique est gardé.');
    if (app.admin.editing === pin.id) resetPinForm();
    await loadAdmin();
  } catch (err) {
    toast(err.message);
  }
}

async function loadAdmin() {
  const { admin } = app;
  const data = await api('/api/admin/pins');
  admin.data = data;
  const label = (list, key) => list.find((x) => x.key === key)?.label ?? key;

  const catalogTotal = data.catalog.reduce((sum, c) => sum + c.count, 0);
  const count = (n, one, many) => `${number.format(n)} ${n > 1 ? many : one}`;
  $('adminCounts').textContent = [
    `${count(catalogTotal, 'lieu', 'lieux')} au catalogue`,
    count(data.pins.length, 'pin perso', 'pins perso'),
    count(data.counts.players, 'joueur', 'joueurs'),
    count(data.counts.games, 'partie terminée', 'parties terminées'),
    `cache de tuiles ${(data.tileCacheBytes / 1048576).toFixed(1).replace('.', ',')} Mo`,
  ].join(', ') + '.';

  if ($('pinCategory').options.length === 0) {
    $('pinCategory').replaceChildren(...data.categories.map((c) => h('option', { value: c.key, text: c.label })));
    $('pinPrecision').replaceChildren(...data.precisions.map((p) => h('option', { value: p.key, text: p.label })));
    $('pinCategory').value = 'perso';
  }

  clearPins(admin.markers);
  for (const pin of data.pins) addPin(admin.map, admin.markers, [pin.lng, pin.lat], pin.active ? 'guess' : 'target');

  $('pinList').replaceChildren(...data.pins.map((pin) => h('li', { class: pin.active ? '' : 'off' },
    h('b', { text: pin.title }),
    h('span', { class: 'meta', text: [
      label(data.categories, pin.category),
      `précision ${label(data.precisions, pin.precision).toLowerCase()}`,
      pin.uses ? `sorti ${pin.uses} fois, dernier le ${pin.lastUsedOn}` : 'jamais sorti',
      pin.active ? null : 'inactif',
    ].filter(Boolean).join(', ') }),
    h('div', { class: 'row' },
      h('button', { class: 'btn outline', type: 'button', text: 'Modifier', onclick: () => editPin(pin) }),
      h('button', { class: 'btn ghost', type: 'button', text: pin.uses ? 'Désactiver' : 'Supprimer', onclick: () => deletePin(pin) })))));
  if (data.pins.length === 0) $('pinList').replaceChildren(h('li', { class: 'meta', text: 'Aucun pin perso pour l\'instant.' }));
}

async function onPinSave(event) {
  event.preventDefault();
  const { admin } = app;
  if (!admin.draft) {
    toast('Clique d\'abord sur la carte pour poser le pin.');
    return;
  }
  const pos = admin.draft.getLngLat().wrap();
  const body = {
    title: $('pinTitle').value,
    subtitle: $('pinSubtitle').value,
    hint: $('pinHint').value,
    category: $('pinCategory').value,
    precision: $('pinPrecision').value,
    active: $('pinActive').checked,
    lat: pos.lat,
    lng: pos.lng,
  };
  try {
    if (admin.editing) await api(`/api/admin/pins/${admin.editing}`, { method: 'PUT', body });
    else await api('/api/admin/pins', { method: 'POST', body });
    toast(admin.editing ? 'Pin modifié.' : 'Pin ajouté. Il sortira dans une prochaine daily.');
    resetPinForm();
    await loadAdmin();
  } catch (err) {
    toast(err.message);
  }
}

// ---- Admin : suivi --------------------------------------------------------

// Nom lisible de chaque type d'événement, dans l'ordre du parcours d'un joueur.
const EVENT_LABELS = {
  visite: 'Visite',
  inscription: 'Inscription',
  connexion_depart: 'Départ vers un fournisseur',
  connexion: 'Connexion',
  connexion_echec: 'Connexion échouée',
  deconnexion: 'Déconnexion',
  pseudo_change: 'Changement de pseudo',
  partie_debut: 'Début de partie',
  lieu_affiche: 'Lieu affiché',
  reponse: 'Réponse',
  partie_fin: 'Fin de partie',
  classement: 'Classement ouvert',
  stats: 'Statistiques ouvertes',
  partage: 'Résultat copié',
  mise_en_ligne: 'Mise en ligne d\'une version',
  fusion: 'Fusion de deux fiches',
  erreur_page: 'Erreur de la page',
  erreur_serveur: 'Erreur du serveur',
};

const eventTime = new Intl.DateTimeFormat('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const dash = (value, suffix = '') => (value == null ? '-' : `${number.format(value)}${suffix}`);

// Tableau simple. columns : [titre, aligné à gauche ?]. rows : cellules en texte.
function trackTable(columns, rows, emptyText) {
  if (rows.length === 0) return h('p', { class: 'empty', text: emptyText });
  return h('table', {},
    h('thead', {}, h('tr', {}, ...columns.map(([title, left]) => h('th', { class: left ? 'left' : '', text: title })))),
    h('tbody', {}, ...rows.map((cells) => h('tr', {}, ...cells.map((cell, i) => h('td', { class: columns[i][1] ? 'left' : '', text: cell }))))));
}

function renderTrackDays({ days }) {
  return trackTable(
    [['Jour', true], ['Visiteurs'], ['Visites'], ['Nouveaux joueurs'], ['Parties commencées'], ['Parties finies'], ['Score moyen'], ['Temps moyen']],
    days.map((d) => [fmtDate(d.date), dash(d.visitors), dash(d.visits), dash(d.newPlayers), dash(d.started), dash(d.finished), dash(d.avgScore), d.avgSeconds == null ? '-' : fmtDuration(d.avgSeconds)]),
    'Aucune donnée.',
  );
}

function renderTrackPlaces({ places }) {
  const categories = app.admin.data?.categories ?? [];
  const labelOf = (key) => categories.find((c) => c.key === key)?.label ?? key;
  return trackTable(
    [['N°'], ['Lieu', true], ['Type', true], ['Réponses'], ['Sans punaise'], ['Écart moyen'], ['Points moyens'], ['Temps moyen']],
    places.map((p) => [String(p.idx + 1), p.title, labelOf(p.category), dash(p.answers), dash(p.missed), dash(p.distKm, ' km'), dash(p.points), dash(p.seconds, ' s')]),
    'La partie du jour n\'a pas encore de lieux.',
  );
}

function renderTrackEvents(events) {
  const details = (data) => Object.entries(data).map(([key, value]) => `${key} ${value === true ? 'oui' : value === false ? 'non' : value}`).join(', ');
  return trackTable(
    [['Heure', true], ['Événement', true], ['Joueur', true], ['Détails', true]],
    events.map((e) => [eventTime.format(new Date(e.at)), EVENT_LABELS[e.type] ?? e.type, e.pseudo ?? (e.visitor ? `visiteur ${e.visitor.slice(0, 6)}` : '-'), details(e.data)]),
    'Aucun événement pour ce filtre.',
  );
}

const describeKind = (player) => (player.kind === 'guest' ? 'invité' : `compte ${listing(player.providers.map(providerName))}`);
// Nom d'un fournisseur, même s'il n'est plus actif sur ce serveur.
const providerName = (name) => providerLabel(name).replace(/^./, (letter) => letter.toUpperCase());

function renderTrackPlayers(players) {
  const day = (iso) => new Date(iso).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' });
  return trackTable(
    [['N°'], ['Pseudo', true], ['Type', true], ['Inscrit le'], ['Vu le'], ['Parties finies'], ['Meilleur score']],
    players.map((p) => [String(p.id), p.pseudo, describeKind(p), day(p.createdAt), day(p.lastSeenAt), dash(p.finished), dash(p.best)]),
    'Aucun joueur.',
  );
}

function fillMergeSelects(players) {
  const options = (placeholder) => [
    h('option', { value: '', text: placeholder }),
    ...players.map((p) => h('option', { value: String(p.id), text: `n°${p.id} ${p.pseudo}, ${describeKind(p)}` })),
  ];
  $('mergeFrom').replaceChildren(...options('Fiche à supprimer'));
  $('mergeInto').replaceChildren(...options('Fiche à garder'));
}

// Demande au serveur ce que la fusion ferait, le montre, puis fusionne sur accord.
async function onMerge(event) {
  event.preventDefault();
  const body = { from: Number($('mergeFrom').value), into: Number($('mergeInto').value) };
  try {
    const { plan } = await api('/api/admin/fusion', { method: 'POST', body: { ...body, apercu: true } });
    if (plan.conflict) {
      toast(`Les deux fiches ont chacune une connexion ${providerName(plan.conflict)}. Fusion impossible.`);
      return;
    }
    const count = (n, one, many) => `${n} ${n > 1 ? many : one}`;
    const lines = [
      `La fiche "${plan.from.pseudo}" sera supprimée. "${plan.into.pseudo}" garde son pseudo.`,
      `Parties reprises : ${count(plan.kept.length, 'partie', 'parties')}.`,
      plan.lost.length ? `Parties perdues, car "${plan.into.pseudo}" a déjà joué ces jours-là : ${count(plan.lost.length, 'partie', 'parties')}.` : null,
      plan.providers.length ? `Connexions transmises : ${listing(plan.providers.map(providerName))}.` : null,
      'Cette fusion ne peut pas être annulée depuis cette page.',
    ].filter(Boolean);
    if (!window.confirm(lines.join('\n'))) return;
    await api('/api/admin/fusion', { method: 'POST', body });
    toast(`Fiches fusionnées dans "${plan.into.pseudo}".`);
    await showTrack('players');
  } catch (err) {
    toast(err.message);
  }
}

async function showTrack(tab) {
  app.admin.trackTab = tab;
  for (const button of document.querySelectorAll('.tab[data-track]')) button.setAttribute('aria-selected', String(button.dataset.track === tab));
  $('trackFilter').hidden = tab !== 'events';
  $('mergeForm').hidden = tab !== 'players';
  $('mergeNote').hidden = tab !== 'players';
  const body = $('trackBody');
  body.replaceChildren(h('p', { class: 'empty', text: 'Chargement.' }));
  try {
    if (tab === 'players') {
      const { players } = await api('/api/admin/joueurs');
      fillMergeSelects(players);
      body.replaceChildren(renderTrackPlayers(players));
    } else if (tab === 'events') {
      const query = new URLSearchParams();
      if ($('trackType').value) query.set('type', $('trackType').value);
      if ($('trackPseudo').value.trim()) query.set('pseudo', $('trackPseudo').value.trim());
      const { events } = await api(`/api/admin/evenements?${query}`);
      body.replaceChildren(renderTrackEvents(events), h('p', { class: 'note', text: `${events.length} événements, du plus récent au plus ancien.` }));
    } else {
      const overview = await api('/api/admin/suivi');
      body.replaceChildren(tab === 'days' ? renderTrackDays(overview) : renderTrackPlaces(overview));
    }
  } catch (err) {
    body.replaceChildren(h('p', { class: 'empty', text: err.message }));
  }
}

function openTrack() {
  if ($('trackType').options.length === 1) {
    for (const [type, text] of Object.entries(EVENT_LABELS)) $('trackType').append(h('option', { value: type, text }));
  }
  $('trackDialog').showModal();
  showTrack(app.admin.trackTab ?? 'days');
}

async function showAdmin() {
  const { admin } = app;
  show('admin');
  $('dailyNumber').textContent = 'admin';
  if (!admin.map) {
    // Carte complète avec noms de lieux, pour retrouver l'endroit à épingler.
    admin.map = makeMap('adminMap', app.adminStyleUrl);
    admin.map.on('click', (e) => setAdminDraft(e.lngLat));
  }
  admin.map.resize();
  resetPinForm();
  await loadAdmin();
}

// ---- Navigation -----------------------------------------------------------

// Nom de chaque écran dans les mesures. La page de connexion est celle où
// l'on se connecte ou choisit un pseudo. La page d'accueil est le sas qui
// reçoit un joueur connu, avec la carte derrière son hublot.
const VIEW_NAMES = { welcome: 'connexion', start: 'accueil', live: 'salon', game: 'partie', admin: 'admin' };

function show(view) {
  // Un dévoilement en cours se termine avant de changer d'écran.
  endSequence();
  // Le sas affiche aussi la partie, réduite à sa carte et découpée en rond.
  // La carte reste seule à l'écran jusqu'à l'arrivée du premier lieu.
  const airlock = view === 'start';
  for (const id of Object.keys(VIEW_NAMES)) $(id).hidden = id !== view && !(airlock && id === 'game');
  $('game').classList.toggle('windowed', airlock);
  if (airlock) $('game').classList.add('bare');
  else closeAirlock();
  rum.vue(VIEW_NAMES[view]);
}

function showWelcome() {
  show('welcome');
  const canSignIn = fillProviders('signinButtons', app.providers);
  $('signin').hidden = !canSignIn;
  $('orGuest').hidden = !canSignIn;
  $('devForm').hidden = !app.devLogin;
  // Avec des boutons de connexion au-dessus, le champ du pseudo ne prend pas
  // la main : sur un téléphone, la page sauterait par-dessus les règles.
  if (!canSignIn) $('pseudoInput').focus({ preventScroll: true });
  // La carte se prépare au premier geste du visiteur sur ce champ. Les
  // écouteurs viennent après la prise de main automatique, qui n'en est pas un.
  cameViaWelcome = true;
  for (const type of ['focus', 'input']) $('pseudoInput').addEventListener(type, prepareMapForVisitor, { once: true });
}

// Numéro de la dernière entrée demandée dans la partie. Une réponse du
// serveur arrivée après une demande plus récente est ignorée.
let dailyEntry = 0;

// Ouvre la partie : le lieu suivant est dévoilé et son chrono démarre.
async function showGame() {
  dailyEntry += 1;
  renderAccountChip();
  show('game');
  await loadDaily();
}

// ---- Mode Live : le salon entre amis ----------------------------------------

// Un salon se lit sur le serveur chaque seconde. C'est lui qui tient
// l'horloge : il ouvre chaque lieu pour tout le salon au même instant, le
// ferme quand tout le monde a répondu ou à la fin du temps, puis montre le
// classement quelques secondes avant le lieu suivant.
const LIVE_POLL_MS = 1000;
let livePoll = 0;
let liveReading = false;

// Code du salon dans l'adresse, quand le joueur arrive par un lien partagé.
const roomInUrl = () => new URLSearchParams(location.search).get('salon');

function openLiveEntry() {
  leaveLiveView();
  $('liveEntry').hidden = false;
  $('liveLobby').hidden = true;
  $('liveLeave').textContent = 'Revenir à l\'accueil';
  show('live');
  // La carte se prépare pendant que les amis arrivent.
  warmMap();
}

function leaveLiveView() {
  clearPins(roomPins);
  // Un salon se joue sur la carte du monde, même après une partie France.
  app.mode = 'classique';
  app.frame = null;
  clearInterval(livePoll);
  livePoll = 0;
  app.room = null;
  $('liveBoard').hidden = true;
  if (location.search.includes('salon=')) history.replaceState(null, '', '/');
}

function enterRoom(state) {
  renderAccountChip();
  app.mode = 'classique';
  app.frame = null;
  app.room = state;
  history.replaceState(null, '', `/?salon=${state.code}`);
  clearInterval(livePoll);
  livePoll = setInterval(readRoom, LIVE_POLL_MS);
  applyRoom(state);
}

async function createRoom() {
  try {
    enterRoom(await api('/api/live', { method: 'POST', body: {} }));
  } catch (err) {
    toast(err.message);
  }
}

async function joinRoom(value) {
  const code = String(value).trim().toUpperCase();
  try {
    if (!/^[A-Z]{4}$/.test(code)) throw new Error('Un code de salon tient en quatre lettres.');
    enterRoom(await api(`/api/live/${code}/join`, { method: 'POST', body: {} }));
  } catch (err) {
    toast(err.message);
    // Arrivé par un lien périmé : la page d'entrée du salon prend la place.
    if (!app.room || app.room.code !== code) openLiveEntry();
  }
}

async function startRoom() {
  $('liveStart').disabled = true;
  try {
    applyRoom(await api(`/api/live/${app.room.code}/start`, { method: 'POST', body: {} }));
  } catch (err) {
    toast(err.message);
  } finally {
    $('liveStart').disabled = false;
  }
}

async function leaveRoom() {
  const room = app.room;
  leaveLiveView();
  if (room?.phase === 'lobby') await api(`/api/live/${room.code}/leave`, { method: 'POST', body: {} }).catch(() => {});
  await enterDaily().catch((err) => toast(err.message));
}

async function copyRoomLink() {
  const link = `${location.origin}/?salon=${app.room.code}`;
  try {
    await navigator.clipboard.writeText(link);
    toast('Lien du salon copié.');
  } catch {
    toast(link);
  }
}

async function readRoom() {
  // Une réponse en route rendra elle-même l'état du salon.
  if (!app.room || liveReading || app.busy) return;
  liveReading = true;
  const { code } = app.room;
  try {
    const state = await api(`/api/live/${code}`);
    if (app.room?.code === code && !app.busy) applyRoom(state);
  } catch {
    // Réseau coupé un instant : la lecture suivante rattrape.
  } finally {
    liveReading = false;
  }
}

// Affiche l'état du salon. Les lieux passent par les écrans de la partie
// habituelle : même panneau, même jauge, même dévoilement.
function applyRoom(state) {
  app.room = state;
  // Un salon se joue sur la carte du monde ou sur celle de la France.
  if (state.game) {
    app.mode = state.game.mode === 'france' ? 'france' : 'classique';
    app.frame = state.game.frame ?? null;
  }
  if (state.phase === 'lobby' || state.phase === 'countdown') {
    if ($('live').hidden) show('live');
    renderLobby(state);
    return;
  }
  if (state.phase === 'end') {
    // La partie est finie pour tout le salon : plus rien à relire.
    clearInterval(livePoll);
    livePoll = 0;
  }
  const game = state.game;
  if ($('game').hidden) show('game');
  if (game.current) {
    // Un lieu vient de s'ouvrir pour tout le salon. Les punaises des autres
    // s'en vont, et la carte repart de sa vue de départ.
    if (app.phase !== 'guess' || app.daily?.current?.idx !== game.current.idx) {
      clearPins(roomPins);
      shownClosed = -1;
      showState(game);
    }
  } else if (app.phase === 'finished') {
    // Résultat déjà affiché : seul le rang bouge, au fil des derniers joueurs.
    $('heroMeta').textContent = roomRank();
  } else if (game.finished && app.phase !== 'reveal') {
    showState(game);
  } else if (app.phase !== 'reveal' && game.done.length > 0) {
    // Page rechargée, ou lieu fermé avant que la réponse ne parte : le
    // dernier lieu joué se dévoile.
    showState({ ...game, current: null, finished: false });
    renderReveal(game.done.at(-1));
    app.daily = game;
  } else {
    app.daily = { ...game, current: null };
  }
  if (app.phase === 'reveal' && !game.finished) {
    $('primary').textContent = state.phase === 'pause' ? `Suite dans ${Math.ceil(state.opensIn)} s` : 'Attends le salon';
  }
  // Après le dernier lieu, la carte montre aussi la punaise de chacun, et le
  // joueur passe au résultat quand il le veut.
  if ((state.phase === 'pause' || state.phase === 'end') && app.phase === 'reveal' && shownClosed !== state.closed) {
    showRoomPins(state);
    if (state.phase === 'end') {
      $('primary').textContent = 'Voir le résultat';
      $('primary').disabled = false;
    }
  }
  renderLiveBoard();
}

// Punaises des autres joueurs, posées pendant la pause entre deux lieux.
const roomPins = [];
let shownClosed = -1;

// La pause montre où chacun a visé : une punaise grise par joueur, avec son
// pseudo et ses points. La carte se cadre sur toutes les punaises et le lieu.
function showRoomPins(state) {
  shownClosed = state.closed;
  const mine = app.daily.done[state.closed];
  if (!mine) return;
  // Le dévoilement du joueur se termine d'un coup : la pause commence. Le
  // texte sur le lieu laisse sa place à la carte, qui montre tout le salon.
  endSequence();
  $('placeInfo').hidden = true;
  $('speed').hidden = false;
  const others = state.players.filter((p) => !p.me && p.last && !p.last.missed)
    .map((p) => ({ pseudo: p.pseudo, pin: p.last }));
  onMap(() => {
    app.map.resize();
    // Le cadre garde la réponse du joueur et toute la zone du lieu.
    drawPlayerPins(others, [...pairOf(mine).bounds]);
  });
}

// Une punaise grise par joueur, avec son pseudo et ses points. La carte se
// cadre sur ces punaises et sur les points donnés, ceux du lieu.
function drawPlayerPins(others, points) {
  clearPins(roomPins);
  for (const { pseudo, pin } of others) {
    addPin(app.map, roomPins, [pin.lng, pin.lat], 'other', pseudo.slice(0, 1).toUpperCase());
    const tag = h('div', { class: 'player-tag' }, h('span', { text: `${pseudo} ${fmtPoints(pin.points)}` }));
    roomPins.push(new maplibregl.Marker({ element: tag, anchor: 'top' }).setLngLat([pin.lng, pin.lat]).addTo(app.map));
    points.push([pin.lng, pin.lat]);
  }
  if (others.length === 0) return false;
  const lngs = points.map((p) => p[0]);
  const lats = points.map((p) => p[1]);
  app.map.fitBounds([[Math.min(...lngs), Math.max(-85, Math.min(...lats))], [Math.max(...lngs), Math.min(85, Math.max(...lats))]], {
    // En bas, la place de la légende.
    padding: { top: 70, bottom: 120, left: 50, right: 60 }, maxZoom: 9, duration: reducedMotion() ? 0 : 700,
  });
  return true;
}

// Écran de fin d'un salon : un lieu de la liste montre où chacun a visé.
// Les autres lieux s'effacent, pour que chaque punaise se lise.
function showPlacePins(idx, pair) {
  const others = app.room.players.filter((p) => !p.me && p.pins?.[idx] && !p.pins[idx].missed)
    .map((p) => ({ pseudo: p.pseudo, pin: p.pins[idx] }));
  drawPairs([pair]);
  if (!drawPlayerPins(others, [...pair.bounds])) focusPair(pair.bounds, app.daily.done[idx].precision);
}

// Vrai tant que le salon joue encore un lieu : le dernier lieu attend tout
// le monde avant le résultat.
const roomPlaying = () => Boolean(app.room) && app.room.phase !== 'end';

// Rang du joueur dans le salon, pour l'écran de fin.
function roomRank() {
  const { players } = app.room;
  return `${ordinal(players.findIndex((p) => p.me) + 1)} sur ${players.length} dans le salon`;
}

// Réglages du salon, dans l'ordre affiché. Les valeurs sont celles que le
// serveur accepte (SETTINGS dans src/live.js).
const ROOM_SETTINGS = [
  ['map', 'Carte', [['monde', 'Monde'], ['france', 'France']]],
  ['count', 'Nombre de lieux', [[5, '5'], [10, '10'], [15, '15']]],
  ['seconds', 'Temps par lieu', [[15, '15 s'], [30, '30 s'], [60, '60 s']]],
  ['level', 'Difficulté', [['mix', 'Mélange'], ['connus', 'Connus'], ['difficiles', 'Difficiles']]],
  ['theme', 'Thème', [['tous', 'Tous'], ['villes', 'Villes'], ['pays', 'Pays'], ['sites', 'Monuments et sites'], ['nature', 'Nature']]],
];

function renderRoomSettings(state) {
  const editable = state.host && state.phase === 'lobby';
  $('liveSettings').replaceChildren(...ROOM_SETTINGS.map(([key, label, choices]) => h('div', {},
    h('p', { class: 'setting-label', text: label }),
    h('div', { class: 'modes', role: 'radiogroup', 'aria-label': label }, ...choices.map(([value, text]) => {
      const button = h('button', {
        class: 'mode',
        type: 'button',
        role: 'radio',
        'aria-selected': String(state.settings[key] === value),
        'aria-checked': String(state.settings[key] === value),
        // En France, le thème des pays joue les régions et les départements.
        text: key === 'theme' && value === 'pays' && state.settings.map === 'france' ? 'Régions et départements' : text,
        onclick: () => changeRoomSetting(key, value),
      });
      button.disabled = !editable;
      return button;
    })))));
}

async function changeRoomSetting(key, value) {
  if (!app.room || app.room.settings[key] === value) return;
  try {
    applyRoom(await api(`/api/live/${app.room.code}/settings`, { method: 'POST', body: { [key]: value } }));
  } catch (err) {
    toast(err.message);
  }
}

function renderLobby(state) {
  $('liveEntry').hidden = true;
  $('liveLobby').hidden = false;
  $('liveCode').textContent = state.code;
  renderRoomSettings(state);
  $('livePlayers').replaceChildren(...state.players.map((p) => h('li', { class: p.me ? 'me' : '' },
    h('span', { text: p.pseudo }),
    h('small', { text: [p.host ? 'hôte' : null, p.me ? 'toi' : null].filter(Boolean).join(', ') }))));
  const others = state.players.length - 1;
  $('liveWait').textContent = state.phase === 'countdown' ? `Départ dans ${Math.ceil(state.opensIn)} s`
    : !state.host ? 'L\'hôte lance la partie quand tout le monde est là.'
      : others === 0 ? 'Donne le code à tes amis, puis lance la partie.'
        : `${plural(others, 'ami est là', 'amis sont là')}. Lance quand tout le monde est prêt.`;
  $('liveStart').hidden = !(state.host && state.phase === 'lobby');
  $('liveCopy').hidden = state.phase !== 'lobby';
  $('liveLeave').textContent = 'Quitter le salon';
  $('liveLeave').hidden = state.phase !== 'lobby';
  if (state.phase === 'countdown') ensureGameMap();
}

// Rang de chaque score, ex aequo compris : 120, 90, 90, 40 donnent 1, 2, 2, 4.
function ranksOf(scores) {
  return scores.map((score) => 1 + scores.filter((other) => other > score).length);
}

// Le classement du salon, sous la carte pendant la partie et sous le score à
// la fin. Pendant un lieu, une bande dit qui a répondu. Entre deux lieux et à
// la fin, une liste donne le rang, les places gagnées, les points du lieu et
// le total.
function renderLiveBoard() {
  const state = app.room;
  if (!state || !state.game) return;
  const { players, phase } = state;
  $('liveBoard').hidden = false;
  $('liveBoard').classList.toggle('list', phase !== 'play');
  const answered = players.filter((p) => p.answered).length;
  const place = state.closed + 1;
  // Le dernier lieu se dévoile encore : ses points passent avant les écarts.
  const final = phase === 'end' && app.phase === 'finished';
  $('liveBoardHead').textContent = phase === 'end' ? 'Classement final'
    : phase === 'pause' ? `Classement après le lieu ${place}, suite dans ${Math.ceil(state.opensIn)} s`
      : `${answered} sur ${players.length} ${answered > 1 ? 'ont répondu' : 'a répondu'}`;
  const ranks = ranksOf(players.map((p) => p.score));
  // Rang avant le dernier lieu fermé, pour les places gagnées ou perdues.
  const before = ranksOf(players.map((p) => p.score - (p.last?.points ?? 0)));
  const leader = players[0]?.score ?? 0;
  $('liveBoardFoot').hidden = !final;
  $('liveBoardRows').replaceChildren(...players.map((p, i) => {
    if (phase === 'play') {
      return h('li', { class: [p.me ? 'me' : '', p.answered ? 'done' : 'waiting'].join(' ') },
        h('span', { class: 'rank', text: String(ranks[i]) }),
        h('span', { class: 'who', text: p.pseudo }),
        h('b', { text: number.format(p.score) }),
        p.answered ? h('i', { class: 'answered', title: 'a répondu' }) : null);
    }
    const moved = place > 1 ? before[i] - ranks[i] : 0;
    const note = final ? (ranks[i] === 1 ? 'en tête' : `à ${fmtPoints(leader - p.score)}`)
      : p.last ? (p.last.missed ? 'temps écoulé' : `+${fmtPoints(p.last.points)}`) : '';
    return h('li', { class: [p.me ? 'me' : '', ranks[i] === 1 ? 'first' : ''].join(' ') },
      h('span', { class: 'rank', text: String(ranks[i]) }),
      h('span', { class: 'who' },
        h('span', { text: p.pseudo }),
        moved !== 0 && !final ? h('i', {
          class: `move ${moved > 0 ? 'up' : 'down'}`,
          title: moved > 0 ? `gagne ${plural(moved, 'place', 'places')}` : `perd ${plural(-moved, 'place', 'places')}`,
          text: String(Math.abs(moved)),
        }) : null),
      h('small', { text: note }),
      h('b', { text: number.format(p.score) }));
  }));
  // Le joueur se voit toujours, même au fond d'un grand salon. Seule la
  // liste défile, jamais la page.
  const list = $('liveBoardRows');
  const me = list.querySelector('.me');
  if (me) {
    const box = list.getBoundingClientRect();
    const row = me.getBoundingClientRect();
    if (row.bottom > box.bottom) list.scrollTop += row.bottom - box.bottom;
    if (row.top < box.top) list.scrollTop -= box.top - row.top;
    if (row.right > box.right) list.scrollLeft += row.right - box.right;
    if (row.left < box.left) list.scrollLeft -= box.left - row.left;
  }
}

// ---- Page d'accueil : le sas ------------------------------------------------

// La partie du jour ne commence que par un appui sur un bouton de cette
// page : le joueur y choisit son moment.

// Derrière le hublot, la carte fait un tour du monde en deux minutes.
const DRIFT_TURN_SECONDS = 120;
// Durée de l'ouverture du hublot, la même que dans la feuille de style.
const OPENING_MS = 560;
// Vrai tant que le joueur attend dans le sas. La carte ne tourne que là :
// une carte qui se chargerait après son départ ne doit pas se mettre à
// tourner sous sa punaise.
let airlockOpen = false;
let drifting = false;

// Un quart de tour à vitesse constante. Les terres glissent vers l'est,
// comme sur un globe qui tourne.
function driftStep() {
  if (!drifting) return;
  const worldPixels = 512 * 2 ** app.map.getZoom();
  app.map.panBy([-worldPixels / 4, 0], { duration: (DRIFT_TURN_SECONDS / 4) * 1000, easing: (t) => t }, { drift: true });
}

function startDrift() {
  // MapLibre saute toute animation si le joueur a demandé moins de
  // mouvement : la boucle tournerait alors à vide, sans jamais s'arrêter.
  if (!airlockOpen || drifting || reducedMotion()) return;
  drifting = true;
  // Pas avant que la carte ait tout chargé : hublot_pret s'arrête sur un
  // dessin complet, et une carte qui glisse charge sans cesse des tuiles.
  if (app.map.loaded()) driftStep();
  else app.map.once('idle', driftStep);
}

function closeAirlock() {
  airlockOpen = false;
  if (!drifting) return;
  drifting = false;
  app.map.stop();
}

// Pose le rond découpé dans la partie sur son emplacement dans le sas.
function alignPorthole() {
  if ($('start').hidden) return;
  const hole = $('startPorthole').getBoundingClientRect();
  const box = $('main').getBoundingClientRect();
  const { style } = $('game');
  style.setProperty('--hole-x', `${hole.left - box.left + hole.width / 2}px`);
  style.setProperty('--hole-y', `${hole.top - box.top + hole.height / 2}px`);
  style.setProperty('--hole-r', `${hole.width / 2}px`);
}

// Appelle run au premier dessin où la carte montre tout ce qu'elle doit
// montrer. "idle" ne convient pas : il arrive environ 300 ms après, et jamais
// si une animation démarre entre-temps.
function whenDrawn(run) {
  const check = () => {
    if (!app.map.loaded()) return;
    app.map.off('render', check);
    run();
  };
  app.map.on('render', check);
}

// La carte du jeu derrière le hublot : vue du monde, sans punaise. Elle se
// charge ici, avant que le chrono du premier lieu ne compte. hublot_pret
// mesure, une fois par visite, l'attente du joueur devant le hublot : du sas
// affiché à la carte dessinée dedans.
// En mode France, la carte se pose sur la France au centre du hublot. Le
// hublot est un rond : la France tient dans le carré inscrit, d'où la marge.
function framePorthole() {
  setMapDetail(app.map, 'france');
  setFrame(app.map, null);
  const hole = $('startPorthole').getBoundingClientRect();
  const box = app.map.getContainer().getBoundingClientRect();
  const inset = hole.width * 0.15;
  const side = (value) => Math.max(0, value + inset);
  app.map.fitBounds(app.frame, {
    padding: { left: side(hole.left - box.left), top: side(hole.top - box.top), right: side(box.right - hole.right), bottom: side(box.bottom - hole.bottom) },
    duration: 0,
  });
}

let portholeTimed = false;
function showAirlockMap() {
  airlockOpen = true;
  $('game').classList.remove('finished');
  alignPorthole();
  const inPorthole = portholeTimed ? null : rum.chrono('hublot_pret');
  portholeTimed = true;
  ensureGameMap();
  onMap(() => {
    if (!airlockOpen) return;
    app.map.resize();
    // Sas déjà affiché et relu au retour sur l'onglet : la carte continue.
    // Le passage au mode France arrête le tour du monde.
    if (drifting && !app.frame) return;
    if (drifting) {
      drifting = false;
      app.map.stop();
    }
    drawPairs([]);
    setBorders(true);
    if (app.frame) framePorthole();
    else homeView(app.map);
    // Avant startDrift : une carte qui tourne ne se repose plus.
    if (inPorthole) whenDrawn(inPorthole);
    // La France reste posée dans le hublot : son cadre ne la laisse pas glisser.
    if (!app.frame) startDrift();
  });
}

// Page d'accueil : où en est la partie du jour, et le bouton qui la lance.
function renderStart(state) {
  const limit = state.speed.limitSeconds;
  const france = state.mode === 'france';
  paintModes();
  // Le mode France n'a pas de partie d'essai.
  $('startPracticeBtn').hidden = france;
  $('startPracticeNote').hidden = france;
  const begun = state.done.length > 0 || Boolean(state.running);
  const date = fmtDate(state.date);
  // Sans cela, le compte à rebours d'une partie finie la veille tournerait
  // encore derrière cet écran.
  app.phase = 'idle';
  $('dailyNumber').textContent = '';
  $('startNumber').textContent = `n°${state.number}`;
  paintModes();
  $('startTitle').textContent = date[0].toUpperCase() + date.slice(1);
  const where = france ? 'lieux de France' : 'lieux';
  $('startLead').textContent = state.finished
    ? `Partie terminée avec ${fmtPoints(state.score)} sur ${number.format(state.maxScore)}.`
    : begun
      ? `Tu en es au lieu ${state.done.length + 1} sur ${state.total}, avec ${fmtPoints(state.score)}.`
      : `${state.total} ${where} à placer, ${limit} secondes pour chacun.`;
  $('startBtn').textContent = state.finished ? 'Voir mon résultat' : begun ? 'Reprendre la partie' : 'Commencer la partie';
  // Un lieu resté ouvert au-delà de la limite est perdu : le dire avant que
  // le joueur ne le découvre en appuyant.
  $('startNote').textContent = state.finished
    ? 'La prochaine partie arrive à minuit.'
    : state.running
        ? `Le lieu ${state.running.idx + 1} est resté ouvert plus de ${limit} secondes. Il vaut zéro.`
      : `Le chrono du ${begun ? 'lieu suivant' : 'premier lieu'} démarre quand tu appuies.`;
  $('startPracticeNote').textContent = `${state.total} autres lieux, hors classement.`;
  $('startBtn').focus({ preventScroll: true });

  // Où en sont les autres joueurs aujourd'hui.
  const { players, leader } = state.board;
  const which = france ? 'la partie France du jour' : 'la partie du jour';
  $('startBoard').textContent = players === 0
    ? `Personne n'a encore terminé ${which}.`
    : `${players} ${players > 1 ? 'joueurs ont' : 'joueur a'} terminé ${which}. ${leader.pseudo} mène avec ${fmtPoints(leader.score)}.`;
  // Après les textes : leur hauteur décide de la place du hublot.
  showAirlockMap();
}

// Entrée dans la partie du jour. Demander l'état complet dévoile un lieu et
// lance son chrono : la page regarde donc d'abord où en est le joueur, sans
// rien ouvrir. Elle ne va droit à la partie que si un lieu est déjà ouvert et
// que son chrono court encore. Une partie finie passe aussi par la page
// d'accueil, qui montre les modes et mène au résultat.
async function enterDaily() {
  warmMap();
  dailyEntry += 1;
  const entry = dailyEntry;
  renderAccountChip();
  app.practiceKey = null;
  app.mode = 'classique';
  app.startMode = 'classique';
  app.frame = null;
  const state = await api('/api/daily?apercu=1');
  // Le joueur a lancé la partie pendant l'appel : sa demande passe devant.
  if (entry !== dailyEntry) return;
  if (state.running && state.running.elapsedSeconds < state.speed.limitSeconds) {
    await showGame();
  } else {
    show('start');
    renderStart(state);
  }
}

// Entrée dans la partie France du jour, sur le même principe : l'aperçu
// d'abord, la page d'accueil tant que la partie n'est pas lancée.
async function enterFrance() {
  warmMap();
  dailyEntry += 1;
  const entry = dailyEntry;
  renderAccountChip();
  app.practiceKey = null;
  app.mode = 'france';
  app.startMode = 'france';
  const state = await api('/api/france?apercu=1');
  if (entry !== dailyEntry) return;
  app.frame = state.frame;
  if (state.running && state.running.elapsedSeconds < state.speed.limitSeconds) {
    await showGame();
  } else {
    show('start');
    renderStart(state);
  }
}

const enterMode = async (mode = app.startMode) => (mode === 'live' ? openLiveEntry() : mode === 'france' ? enterFrance() : enterDaily());

// Pastilles du choix de mode, sur la page d'accueil.
function paintModes() {
  for (const tab of document.querySelectorAll('.mode[data-mode]')) tab.setAttribute('aria-selected', String(tab.dataset.mode === app.startMode));
}

// Le joueur quitte le sas pour une partie. Le hublot s'ouvre sur toute la
// page pendant que la carte revient à la vue du monde, puis seulement open()
// appelle le serveur : les 30 secondes du lieu ne paient pas l'animation.
let leavingAirlock = false;
async function leaveAirlock(open) {
  if (leavingAirlock) return;
  leavingAirlock = true;
  const buttons = [$('startBtn'), $('startPracticeBtn')];
  for (const button of buttons) button.disabled = true;
  // Une relecture de l'aperçu encore en route ne doit plus rien afficher.
  dailyEntry += 1;
  closeAirlock();
  if (!reducedMotion()) {
    $('start').classList.add('opening');
    $('game').classList.add('opening');
    onMap(() => (app.frame ? homeView(app.map, OPENING_MS) : app.map.easeTo({ ...worldView(), duration: OPENING_MS })));
    await new Promise((resolve) => { setTimeout(resolve, OPENING_MS); });
  }
  try {
    await open();
  } catch (err) {
    toast(err.message);
    // Le sas revient, relu sur le serveur si celui-ci répond.
    show('start');
    showAirlockMap();
    enterMode().catch(() => {});
  } finally {
    $('start').classList.remove('opening');
    $('game').classList.remove('opening');
    for (const button of buttons) button.disabled = false;
    leavingAirlock = false;
  }
}

// La partie du jour, par le bouton ou par le hublot.
function onStart() {
  return leaveAirlock(() => showGame());
}

// Une partie d'essai avant la partie du jour. À la fin, "Revenir à la partie
// du jour" ramène dans le sas.
function onStartPractice() {
  return leaveAirlock(() => openPractice());
}

async function route() {
  renderAccountChip();
  if (location.pathname === '/admin') {
    if (app.me?.isAdmin) return showAdmin();
    history.replaceState(null, '', '/');
    toast('La page admin est réservée aux comptes autorisés.');
  }
  if (!app.me) return showWelcome();
  // Lien d'un salon, "/?salon=ABCD" : le joueur y entre directement.
  const salon = roomInUrl();
  if (salon) return joinRoom(salon);
  return enterDaily();
}

function wire() {
  $('primary').addEventListener('click', onPrimary);
  $('shareBtn').addEventListener('click', copyResult);
  $('heroBoard').addEventListener('click', () => openBoard(inFrance() ? 'france' : undefined));
  $('otherModeBtn').addEventListener('click', () => enterMode(inFrance() ? 'classique' : 'france').catch((err) => toast(err.message)));
  for (const tab of document.querySelectorAll('.mode[data-mode]')) {
    tab.addEventListener('click', () => {
      if (tab.dataset.mode === app.startMode || leavingAirlock) return;
      enterMode(tab.dataset.mode).catch((err) => toast(err.message));
    });
  }
  $('heroStats').addEventListener('click', () => openBoard('stats'));
  $('replayBtn').addEventListener('click', startPractice);
  $('heroSignin').addEventListener('click', openAccount);
  watchPseudo('pseudoInput', 'pseudoState');
  app.resetRenameState = watchPseudo('renameInput', 'renameState');
  $('backBtn').addEventListener('click', backToDaily);
  $('startBtn').addEventListener('click', onStart);
  $('startPorthole').addEventListener('click', onStart);
  $('startPracticeBtn').addEventListener('click', onStartPractice);
  $('liveCreate').addEventListener('click', createRoom);
  $('liveJoinForm').addEventListener('submit', (event) => {
    event.preventDefault();
    joinRoom($('liveCodeInput').value);
  });
  $('liveStart').addEventListener('click', startRoom);
  $('liveCopy').addEventListener('click', copyRoomLink);
  $('liveLeave').addEventListener('click', leaveRoom);
  // Le rond suit son emplacement quand le sas change de taille, quand la
  // police arrive et quand le joueur fait défiler la page.
  const follow = new ResizeObserver(alignPorthole);
  for (const element of [$('start'), ...$('start').children]) follow.observe(element);
  $('start').addEventListener('scroll', alignPorthole, { passive: true });
  $('openBoard').addEventListener('click', () => openBoard());
  $('openAccount').addEventListener('click', openAccount);
  $('guestForm').addEventListener('submit', onGuest);
  $('devForm').addEventListener('submit', onDevLogin);
  $('renameForm').addEventListener('submit', onRename);
  $('logoutBtn').addEventListener('click', onLogout);
  $('pinForm').addEventListener('submit', onPinSave);
  $('pinCancel').addEventListener('click', resetPinForm);
  for (const tab of document.querySelectorAll('.tab[data-scope]')) tab.addEventListener('click', () => loadBoard(tab.dataset.scope));
  for (const tab of document.querySelectorAll('.tab[data-track]')) tab.addEventListener('click', () => showTrack(tab.dataset.track));
  $('openTrack').addEventListener('click', openTrack);
  $('mergeForm').addEventListener('submit', onMerge);
  $('trackFilter').addEventListener('submit', (event) => {
    event.preventDefault();
    showTrack('events');
  });
  // Erreurs de la page, remontées au suivi. Cinq au plus par chargement :
  // une erreur qui se répète à chaque image ne doit pas noyer le journal.
  let reported = 0;
  const reportError = (message, fichier, ligne) => {
    if (reported++ < 5) report('erreur_page', { message: String(message), fichier: String(fichier ?? '').replace(location.origin, ''), ligne });
  };
  window.addEventListener('error', (event) => reportError(event.message, event.filename, event.lineno));
  window.addEventListener('unhandledrejection', (event) => reportError(event.reason?.message ?? event.reason));

  for (const dialog of document.querySelectorAll('dialog')) {
    dialog.addEventListener('click', (e) => {
      // Un clic sur le fond (l'élément dialog lui-même) ou sur la croix ferme.
      if (e.target === dialog || e.target.closest('[data-close]')) dialog.close();
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || $('game').hidden || document.querySelector('dialog[open]')) return;
    if (e.target.closest('input, select, textarea, button, a')) return;
    if (!$('primary').disabled) onPrimary();
    // Entrée pendant le début du dévoilement : l'animation passe à la fin.
    else if (app.phase === 'reveal') endSequence();
  });
  $('soundBtn').addEventListener('click', toggleSound);
  paintSoundButton();
  // Le navigateur n'autorise le son qu'après un geste : le premier appui
  // sur la page prépare la sortie audio.
  document.addEventListener('pointerdown', () => audio(), { once: true });

  setInterval(tickCountdown, 1000);

  // Retour sur l'onglet. La page d'accueil se relit : la partie a pu changer
  // à minuit ou avancer sur un autre appareil. En pleine partie, seul le
  // passage de minuit compte.
  document.addEventListener('visibilitychange', () => {
    // Un onglet masqué ne dessine plus : l'animation en cours se termine.
    if (document.hidden) endSequence();
    if (document.hidden || app.busy) return;
    if (!$('start').hidden) {
      enterMode().catch(() => {});
      return;
    }
    if ($('game').hidden || !app.daily || app.room) return;
    api('/api/me').then((me) => {
      if (!app.daily.practice && me.today !== app.daily.date) enterMode(app.mode).catch(() => {});
    }).catch(() => {});
  });
}

async function init() {
  wire();
  const params = new URLSearchParams(location.search);
  const cameFrom = params.get('connexion');
  if (params.has('erreur')) toast(params.get('erreur'));
  if (params.has('erreur') || cameFrom) history.replaceState(null, '', location.pathname);
  try {
    const me = await api('/api/me?visite=1');
    Object.assign(app, {
      me: me.user, providers: me.providers ?? [], devLogin: me.devLogin,
      attribution: me.attribution, adminStyleUrl: me.adminStyleUrl,
    });
    for (const el of document.querySelectorAll('.version')) el.textContent = `Piùnaise ${me.version}`;
    // Au retour du fournisseur, la page est la même qu'avant : le dire évite le doute.
    if (cameFrom && me.user?.providers.includes(cameFrom)) {
      toast(`Connecté avec ${providerLabel(cameFrom)} sous le pseudo ${me.user.pseudo}.`);
    }
    await route();
  } catch (err) {
    toast(err.message);
  }
}

init();
