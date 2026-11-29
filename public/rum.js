// Mesures prises dans le navigateur du joueur, envoyées au serveur du jeu.
//
// Ce que la page mesure :
//   - les indicateurs standard du navigateur : premier octet (ttfb), premier
//     affichage (fcp), plus grand élément (lcp), décalages de mise en page
//     (cls), réactivité aux clics (inp), page chargée (chargement) ;
//   - la durée de chaque appel au serveur, vue d'ici ;
//   - les temps propres au jeu, que app.js chronomètre : carte prête, lieu
//     jouable ;
//   - le temps passé sur chaque écran, onglet au premier plan ;
//   - les blocages de la page de plus de 50 ms.
//
// Rien ne part vers un autre site. Les mesures s'accumulent, puis partent en
// un lot vers /api/rum quand l'onglet passe à l'arrière-plan, et toutes les
// 30 secondes d'ici là. La visite porte un identifiant tiré au hasard, gardé
// en mémoire seulement : il disparaît à la fermeture de l'onglet.
//
// Un navigateur qui ne sait pas mesurer un indicateur ne l'envoie pas. Sur
// iPhone, tous les navigateurs partagent le moteur de Safari, qui n'en
// fournit qu'une partie : les temps propres au jeu, eux, marchent partout.

(() => {
  const ENDPOINT = '/api/rum';
  const BATCH = 60;            // le serveur accepte 80 mesures par lot
  const QUEUE_MAX = 240;       // au-delà, les mesures les plus anciennes restent, les nouvelles sont perdues
  const FLUSH_EVERY_MS = 30_000;

  const noop = { appel: () => () => {}, temps() {}, chrono: () => () => {}, vue() {}, auPremierPlan: () => () => true };
  window.rum = noop;
  if (!window.performance?.now || !window.crypto?.getRandomValues) return;

  const session = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const queue = [];
  let first = true;

  // ---- Temps passé au premier plan ---------------------------------------

  // Un onglet masqué ne dessine plus rien, et le téléphone le ralentit : une
  // durée qui touche un passage à l'arrière-plan ne mesure pas le jeu, elle
  // est écartée.
  let hiddenAt = document.hidden ? 0 : null;
  let hiddenTotal = 0;
  let hiddenCount = document.hidden ? 1 : 0;
  const everHidden = () => hiddenCount > 0;
  const visibleNow = () => performance.now() - hiddenTotal - (hiddenAt === null ? 0 : performance.now() - hiddenAt);

  // Rend une fonction qui dit si l'onglet est resté au premier plan depuis
  // cet appel. Le compteur seul ne suffit pas : il ne bouge pas quand la
  // mesure démarre onglet déjà masqué, ce que fait le compte à rebours d'un
  // lieu en envoyant la réponse d'un joueur parti.
  function foreground() {
    const hiddenAtStart = document.hidden;
    const before = hiddenCount;
    return () => !hiddenAtStart && hiddenCount === before;
  }

  // ---- File d'attente ----------------------------------------------------

  let view = null;
  let viewSince = 0;

  function push(event) {
    if (queue.length < QUEUE_MAX) queue.push(event);
  }

  function send(final) {
    collect(final);
    while (queue.length) {
      const payload = JSON.stringify({
        s: session,
        p: first ? 1 : 0,
        c: first ? { l: window.innerWidth, h: window.innerHeight, r: navigator.connection?.effectiveType } : undefined,
        e: queue.splice(0, BATCH),
      });
      first = false;
      // sendBeacon : le navigateur garantit l'envoi même si la page se ferme.
      const queued = navigator.sendBeacon?.(ENDPOINT, new Blob([payload], { type: 'application/json' }));
      if (!queued) {
        fetch(ENDPOINT, {
          method: 'POST', body: payload, keepalive: true, credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
        }).catch(() => {});
      }
    }
  }

  // ---- Indicateurs standard ----------------------------------------------

  const supported = (type) => window.PerformanceObserver?.supportedEntryTypes?.includes(type) ?? false;

  function observe(type, onEntry, options = {}) {
    if (!supported(type)) return;
    try {
      new PerformanceObserver((list) => list.getEntries().forEach(onEntry)).observe({ type, buffered: true, ...options });
    } catch {
      // Navigateur qui annonce le type sans accepter ses options : pas de mesure.
    }
  }

  // Une page ouverte dans un onglet d'arrière-plan n'a pas d'affichage à
  // mesurer : ses temps d'affichage seraient faux.
  const startedVisible = !document.hidden;

  let fcpSent = false;
  observe('paint', (entry) => {
    if (entry.name !== 'first-contentful-paint' || fcpSent || !startedVisible) return;
    fcpSent = true;
    push({ t: 'vital', n: 'fcp', v: entry.startTime });
  });

  // Le plus grand élément peut changer tant que la page se construit : la
  // dernière valeur connue part au premier passage à l'arrière-plan.
  let lcp = null;
  let lcpSent = false;
  observe('largest-contentful-paint', (entry) => { lcp = entry.startTime; });

  // Décalages de mise en page, par rafales : des décalages séparés de moins
  // d'une seconde, sur cinq secondes au plus, forment une rafale. Le score
  // est celui de la pire rafale.
  const cls = { worst: 0, burst: 0, burstStart: 0, last: 0, sent: null, seen: supported('layout-shift') };
  observe('layout-shift', (entry) => {
    if (entry.hadRecentInput) return;
    const sameBurst = cls.burst > 0 && entry.startTime - cls.last < 1000 && entry.startTime - cls.burstStart < 5000;
    if (sameBurst) cls.burst += entry.value;
    else {
      cls.burst = entry.value;
      cls.burstStart = entry.startTime;
    }
    cls.last = entry.startTime;
    if (cls.burst > cls.worst) cls.worst = cls.burst;
  });

  // Réactivité : délai entre un geste du joueur et l'affichage qui suit. Le
  // score est le pire délai, en écartant un geste sur cinquante pour qu'un
  // accident isolé ne décide pas de tout.
  const interactions = new Map();
  let inpSent = null;
  const onInteraction = (entry) => {
    if (!entry.interactionId) return;
    interactions.set(entry.interactionId, Math.max(interactions.get(entry.interactionId) ?? 0, entry.duration));
    if (interactions.size > 300) {
      // Ne garder que les plus lentes : ce sont les seules qui comptent.
      const kept = [...interactions.entries()].sort((a, b) => b[1] - a[1]).slice(0, 50);
      interactions.clear();
      for (const [id, duration] of kept) interactions.set(id, duration);
    }
  };
  observe('event', onInteraction, { durationThreshold: 40 });
  observe('first-input', onInteraction);

  function inpValue() {
    if (!interactions.size) return null;
    const durations = [...interactions.values()].sort((a, b) => b - a);
    const total = performance.interactionCount ?? durations.length;
    return durations[Math.min(durations.length - 1, Math.floor(total / 50))];
  }

  // Blocages de plus de 50 ms, cumulés entre deux envois.
  const tasks = { n: 0, ms: 0, max: 0 };
  observe('longtask', (entry) => {
    tasks.n += 1;
    tasks.ms += entry.duration;
    tasks.max = Math.max(tasks.max, entry.duration);
  });

  // Premier octet et page chargée, lus une fois le chargement terminé.
  window.addEventListener('load', () => setTimeout(() => {
    const [nav] = performance.getEntriesByType?.('navigation') ?? [];
    if (!nav || !startedVisible) return;
    const origin = nav.activationStart || 0;
    if (nav.responseStart > 0) push({ t: 'vital', n: 'ttfb', v: Math.max(0, nav.responseStart - origin) });
    if (nav.loadEventEnd > 0) push({ t: 'vital', n: 'chargement', v: Math.max(0, nav.loadEventEnd - origin) });
  }, 0), { once: true });

  // Ajoute à la file ce qui se mesure en continu. final : l'onglet passe à
  // l'arrière-plan, c'est le moment de figer les indicateurs.
  function collect(final) {
    if (tasks.n) {
      push({ t: 'tache', n: tasks.n, ms: tasks.ms, max: tasks.max, v: view });
      tasks.n = 0;
      tasks.ms = 0;
      tasks.max = 0;
    }
    if (!final) return;
    if (lcp !== null && !lcpSent && startedVisible) {
      lcpSent = true;
      push({ t: 'vital', n: 'lcp', v: lcp });
    }
    // Ces deux scores peuvent encore monter : ils repartent s'ils ont changé.
    // À la lecture, c'est la valeur la plus haute d'une visite qui compte.
    if (cls.seen && cls.worst !== cls.sent) {
      cls.sent = cls.worst;
      push({ t: 'vital', n: 'cls', v: cls.worst });
    }
    const inp = inpValue();
    if (inp !== null && inp !== inpSent) {
      inpSent = inp;
      push({ t: 'vital', n: 'inp', v: inp });
    }
    closeView();
  }

  // Écrit le temps passé sur l'écran courant, puis repart de zéro : les
  // morceaux d'un même écran s'additionnent à la lecture.
  function closeView() {
    if (!view) return;
    const spent = visibleNow() - viewSince;
    if (spent >= 500) push({ t: 'vue', n: view, ms: spent });
    viewSince = visibleNow();
  }

  // ---- Ce que app.js appelle ----------------------------------------------

  window.rum = {
    // Un appel au serveur part. Renvoie la fonction à appeler quand il finit,
    // avec son statut : 0 si aucune réponse n'est venue. L'appel n'est pas
    // noté si l'onglet a été masqué entre-temps.
    appel(path) {
      const clean = String(path).split('?')[0];
      const since = performance.now();
      const stayed = foreground();
      return (status) => {
        if (clean !== ENDPOINT && stayed()) push({ t: 'api', c: clean, s: status, ms: performance.now() - since, v: view });
      };
    },

    // Un temps propre au jeu, déjà mesuré.
    temps(name, ms) {
      push({ t: 'temps', n: name, ms, v: view });
    },

    // Lance un chronomètre et renvoie la fonction qui l'arrête. La durée est
    // écartée si l'onglet a été masqué entre-temps.
    // origin : 0 pour compter depuis l'ouverture de la page.
    chrono(name, origin) {
      const since = origin ?? performance.now();
      const stayed = foreground();
      let done = false;
      return () => {
        if (done) return;
        done = true;
        if (!stayed() || (origin === 0 && everHidden())) return;
        window.rum.temps(name, performance.now() - since);
      };
    },

    // Pour une durée que app.js chronomètre lui-même : rend une fonction qui
    // dit si l'onglet est resté au premier plan depuis cet appel.
    auPremierPlan: foreground,

    // Le joueur change d'écran.
    vue(name) {
      if (name === view) return;
      closeView();
      view = name;
      viewSince = visibleNow();
    },
  };

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      // Le lot part avant de noter le passage à l'arrière-plan, pour que le
      // temps de l'écran courant soit compté jusqu'ici.
      send(true);
      hiddenAt = performance.now();
      hiddenCount += 1;
    } else if (hiddenAt !== null) {
      hiddenTotal += performance.now() - hiddenAt;
      hiddenAt = null;
    }
  });
  // Fermeture de l'onglet : certains navigateurs ne signalent que celle-ci.
  window.addEventListener('pagehide', () => send(true));
  setInterval(() => {
    if (!document.hidden) send(false);
  }, FLUSH_EVERY_MS);
})();
