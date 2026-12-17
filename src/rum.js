// Mesures prises dans le navigateur du joueur : temps d'affichage, réactivité,
// durée des appels au serveur vue du téléphone, carte prête.
//
// La page envoie ses mesures par lots à /api/rum. Ce module les contrôle et
// les réécrit en lignes de journal "clé=valeur", comme le reste du journal.
// Rien n'est écrit en base : l'outil qui lit le journal en fait des courbes.
//
// Tout ce qui vient de la page est suspect. Un nom n'est gardé que s'il est
// dans une liste fermée, un nombre que s'il tient dans ses bornes, et aucun
// texte libre n'entre dans le journal. Une mesure refusée est ignorée sans
// faire échouer le lot.

export const RUM_MAX_EVENTS = 80;

const SESSION = /^[a-z0-9]{8,16}$/;
const VITALS = new Set(['ttfb', 'fcp', 'lcp', 'cls', 'inp', 'chargement']);
const TIMINGS = new Set(['carte_style', 'carte_prete', 'ouverture_carte', 'hublot_pret', 'lieu_pret', 'revelation_prete', 'carte_a_jour']);
// "connexion" est la page où l'on se connecte, "accueil" le sas qui reçoit un
// joueur connu. Jusqu'à la 0.3.1, "accueil" désignait la page de connexion
// et "depart" la page d'accueil : "depart" reste accepté pour les pages
// encore ouvertes avec l'ancien script.
const VIEWS = new Set(['connexion', 'accueil', 'depart', 'salon', 'partie', 'resultat', 'admin']);
const NETWORKS = new Set(['slow-2g', '2g', '3g', '4g']);
const API_PATH = /^\/(api|auth)\/[a-z0-9/_-]{1,60}$/;

const MINUTE = 60_000;

// Nombre entier dans [min, max], ou null.
function whole(value, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  return rounded >= min && rounded <= max ? rounded : null;
}

const viewOf = (value) => (VIEWS.has(value) ? value : undefined);

// Un numéro dans une adresse ("/api/admin/pins/12") désigne un objet précis :
// il est remplacé, pour que toutes ces adresses se comptent ensemble.
const cleanPath = (value) => (typeof value === 'string' && API_PATH.test(value) ? value.replace(/\d+/g, ':id') : null);

const readers = {
  // Indicateur standard du navigateur. Le décalage de mise en page (cls) est
  // un score sans unité, gardé à trois décimales. Les autres sont des durées.
  vital(event) {
    if (!VITALS.has(event.n)) return null;
    if (event.n === 'cls') {
      if (typeof event.v !== 'number' || !Number.isFinite(event.v) || event.v < 0 || event.v > 100) return null;
      return ['rum_vital', { nom: 'cls', valeur: event.v.toFixed(3) }];
    }
    const valeur = whole(event.v, 0, 10 * MINUTE);
    return valeur === null ? null : ['rum_vital', { nom: event.n, valeur }];
  },

  // Un appel au serveur, vu de la page. Le statut 0 veut dire qu'aucune
  // réponse n'est arrivée : réseau coupé, délai dépassé.
  api(event) {
    const chemin = cleanPath(event.c);
    const statut = event.s === 0 ? 0 : whole(event.s, 100, 599);
    const ms = whole(event.ms, 0, 2 * MINUTE);
    if (chemin === null || statut === null || ms === null) return null;
    return ['rum_api', { chemin, statut, ms, vue: viewOf(event.v) }];
  },

  // Un temps propre au jeu : carte prête, lieu jouable.
  temps(event) {
    const ms = whole(event.ms, 0, 2 * MINUTE);
    if (!TIMINGS.has(event.n) || ms === null) return null;
    return ['rum_temps', { nom: event.n, ms, vue: viewOf(event.v) }];
  },

  // Temps passé sur un écran, onglet au premier plan.
  vue(event) {
    const ms = whole(event.ms, 0, 360 * MINUTE);
    if (!VIEWS.has(event.n) || ms === null) return null;
    return ['rum_vue', { nom: event.n, ms }];
  },

  // Blocages de la page de plus de 50 ms depuis le dernier envoi.
  tache(event) {
    const nombre = whole(event.n, 1, 10_000);
    const ms = whole(event.ms, 0, 60 * MINUTE);
    const max = whole(event.max, 0, 10 * MINUTE);
    if (nombre === null || ms === null || max === null) return null;
    return ['rum_tache', { nombre, ms, max, vue: viewOf(event.v) }];
  },
};

// Transforme un lot reçu de la page en lignes de journal.
//
// body : { s: session, p: premier lot ?, c: { l, h, r }, e: [mesures] }
// about : ce que le serveur sait lui-même de la requête
//   { device, os, browser, user, visitor, version }
//
// Renvoie { lines: [[type, champs], ...], dropped } ou lève une erreur si le
// lot n'a pas la forme attendue.
export function rumLines(body, about = {}) {
  if (!body || typeof body !== 'object' || !SESSION.test(String(body.s ?? ''))) throw new RangeError('session invalide');
  if (!Array.isArray(body.e)) throw new RangeError('mesures absentes');
  if (body.e.length > RUM_MAX_EVENTS) throw new RangeError('trop de mesures');

  const common = { session: body.s, appareil: about.device };
  const lines = [];

  // Première ligne d'une visite : qui, sur quoi, avec quel écran. Les autres
  // lignes ne portent que la session, pour rester courtes.
  if (body.p === 1) {
    const screen = body.c && typeof body.c === 'object' ? body.c : {};
    lines.push(['rum_session', {
      ...common,
      joueur: about.user?.id,
      pseudo: about.user?.pseudo,
      visiteur: about.visitor,
      systeme: about.os,
      navigateur: about.browser,
      largeur: whole(screen.l, 100, 20_000) ?? undefined,
      hauteur: whole(screen.h, 100, 20_000) ?? undefined,
      reseau: NETWORKS.has(screen.r) ? screen.r : undefined,
      version: about.version,
    }]);
  }

  let dropped = 0;
  for (const event of body.e) {
    const read = event && typeof event === 'object' && Object.hasOwn(readers, event.t) ? readers[event.t](event) : null;
    if (!read) {
      dropped += 1;
      continue;
    }
    lines.push([read[0], { ...common, ...read[1] }]);
  }
  return { lines, dropped };
}
