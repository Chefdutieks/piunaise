// Lit le suivi des joueurs depuis un terminal, sans passer par la page admin.
//
//   npm run journal                      les 50 derniers événements
//   npm run journal -- --n 200           les 200 derniers
//   npm run journal -- --type reponse    un seul type d'événement
//   npm run journal -- --pseudo cam      les joueurs dont le pseudo contient "cam"
//   npm run journal -- --jours           le tableau des 14 derniers jours
//
// Sur le NUC : docker exec piunaise node scripts/journal.mjs --jours

import { config } from '../src/config.js';
import { db } from '../src/db.js';
import { overview, recentEvents } from '../src/events.js';

const args = process.argv.slice(2);
const option = (name) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] ?? '' : null);

const pad = (value, width) => String(value ?? '-').padEnd(width);
// Heure du jeu, et non celle de la machine : un conteneur Docker vit en temps universel.
const clock = new Intl.DateTimeFormat('fr-FR', { timeZone: config.timezone, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });

if (args.includes('--jours')) {
  const { days, places, today } = await overview();
  console.log(`${pad('jour', 12)}${pad('visiteurs', 11)}${pad('visites', 9)}${pad('nouveaux', 10)}${pad('commencées', 12)}${pad('finies', 8)}${pad('score moyen', 13)}temps moyen`);
  for (const d of days) {
    console.log(`${pad(d.date, 12)}${pad(d.visitors, 11)}${pad(d.visits, 9)}${pad(d.newPlayers, 10)}${pad(d.started, 12)}${pad(d.finished, 8)}${pad(d.avgScore, 13)}${d.avgSeconds == null ? '-' : `${d.avgSeconds} s`}`);
  }
  console.log(`\nLieux du ${today}`);
  console.log(`${pad('n°', 4)}${pad('lieu', 34)}${pad('réponses', 10)}${pad('sans punaise', 14)}${pad('écart moyen', 13)}points moyens`);
  for (const p of places) {
    console.log(`${pad(p.idx + 1, 4)}${pad(p.title.slice(0, 32), 34)}${pad(p.answers, 10)}${pad(p.missed, 14)}${pad(p.distKm == null ? null : `${p.distKm} km`, 13)}${p.points ?? '-'}`);
  }
} else {
  const events = await recentEvents({ type: option('type'), search: option('pseudo'), limit: option('n') ?? 50 });
  // Du plus ancien au plus récent, comme un journal qu'on lit de haut en bas.
  for (const e of events.reverse()) {
    const who = e.pseudo ?? (e.visitor ? `visiteur ${e.visitor.slice(0, 6)}` : '-');
    const details = Object.entries(e.data).map(([key, value]) => `${key}=${value === true ? 'oui' : value === false ? 'non' : value}`).join(' ');
    console.log(`${clock.format(new Date(e.at))}  ${pad(e.type, 17)}${pad(who, 22)}${details}`);
  }
  if (events.length === 0) console.log('Aucun événement pour ce filtre.');
}

await db.close();
