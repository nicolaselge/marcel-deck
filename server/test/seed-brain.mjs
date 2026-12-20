// Writes fake notes into a throwaway data folder, to look at the Cerebro interface.
//   node seed-brain.mjs <dataDir> <orgId> <count>
// Refuses anything that is not a temporary folder (so never the real app data folder).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { write, forget, formatNote, parseNote } from '../cerebro.mjs';

const [dir, orgId = 'org', countArg = '40'] = process.argv.slice(2);
if (!dir) { console.error('usage: node seed-brain.mjs <dataDir> <orgId> <count>'); process.exit(1); }
const abs = path.resolve(dir);
const real = p => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const tmpRoots = [...new Set([os.tmpdir(), '/tmp', '/var/tmp'].flatMap(p => [path.resolve(p), real(p)]))];
const under = (p, root) => p.startsWith(root + path.sep);
// The folder may not exist yet: check its closest existing parent too.
let parent = abs; while (!fs.existsSync(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent);
const ok = [abs, path.join(real(parent), path.relative(parent, abs))].every(p => tmpRoots.some(t => under(p, t)));
if (!ok) { console.error(`Refused: ${abs} is not a temporary folder. Give a folder under ${os.tmpdir()}.`); process.exit(1); }
const count = Math.max(0, Math.min(2000, parseInt(countArg, 10) || 0));

// Deterministic pseudo-random: the same arguments give the same brain.
let seed = 20261220;
const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
const pick = a => a[Math.floor(rnd() * a.length)];
const day = n => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
const slugOf = t => t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

const SUBJECTS = {
  'domaines/dev': [['Supabase — limites du plan gratuit', 'supabase', 'coûts'], ['Déploiement Vercel et variables d’environnement', 'vercel', 'déploiement'], ['Express 5 : gestion des erreurs asynchrones', 'express', 'node'], ['Index PostgreSQL partiels', 'postgres', 'performance'], ['Tests Node avec node:test', 'node', 'tests'], ['WebSocket : reconnexion avec délai exponentiel', 'websocket', 'réseau'], ['Migration SQLite vers Postgres', 'sqlite', 'postgres'], ['CSP stricte pour une SPA sans build', 'sécurité', 'csp']],
  'domaines/design': [['Contraste minimal AA pour le texte secondaire', 'accessibilité', 'contraste'], ['Cibles tactiles de 44 px', 'tactile', 'ergonomie'], ['Échelle typographique fluide avec clamp()', 'typographie', 'css'], ['Ressorts CSS : raideur et amortissement', 'motion', 'css'], ['États de focus visibles au clavier', 'accessibilité', 'clavier'], ['Thèmes clairs : éviter le noir pur', 'thèmes', 'couleur']],
  'domaines/business': [['Tarification par paliers : ancrage', 'prix', 'stratégie'], ['Mentions légales d’un site d’artisans', 'juridique', 'rgpd'], ['TVA sur les services numériques', 'finances', 'tva'], ['Positionnement face à Notion', 'marché', 'stratégie']],
  'domaines/3d': [['Unreal : Nanite et matériaux translucides', 'unreal', 'rendu'], ['Qt Quick : modèles C++ exposés à QML', 'qt', 'qml'], ['glTF : compression Draco', 'gltf', 'web']],
  'domaines/science': [['Vitesse du son dans l’air selon la température', 'physique', 'acoustique'], ['Constante de Planck : valeur CODATA 2018', 'physique', 'constantes'], ['Période orbitale de Mars', 'astronomie', 'orbites']],
  'domaines/autre': [['Recette de la pâte à pizza napolitaine', 'cuisine', 'pizza'], ['Itinéraire Lyon – Annecy en train', 'voyage', 'transport']],
  decisions: [['Choix de Postgres plutôt que SQLite', 'base', 'postgres'], ['Pas de framework côté web', 'web', 'architecture'], ['Authentification par appareil appairé', 'auth', 'sécurité'], ['Hébergement : un seul serveur', 'infra', 'coûts'], ['Licence AGPL pour le serveur', 'licence', 'juridique']],
  lecons: [['Ne jamais redémarrer le serveur depuis une session', 'serveur', 'erreur'], ['Un test sans environnement propre ment', 'tests', 'erreur'], ['Le cache du prompt système casse si le texte change', 'cache', 'coûts'], ['Corriger à la racine, pas au symptôme', 'méthode', 'css']],
  ressources: [['Documentation Context7 : mode d’emploi', 'documentation', 'outils'], ['API OpenRouter : liste des modèles', 'openrouter', 'api'], ['Phosphor Icons : recherche d’icônes', 'icônes', 'ui'], ['Skill interface-check', 'interface', 'outils']],
  profil: [['Préfère des réponses courtes et directes', 'style', 'réponse'], ['Écrit en français, code en anglais', 'langue', 'style'], ['Veut de l’autonomie, pas de questions inutiles', 'méthode', 'autonomie'], ['Aime les interfaces soignées et sobres', 'design', 'goût']],
};
const BODIES = [
  'Point à retenir : vérifier la limite avant de choisir. Voir aussi [[LINK]].',
  'Contexte : constaté sur le projet courant. La règle tient sur toutes les tailles d’écran.\n\n- premier cas\n- deuxième cas\n\nÀ lire avec [[LINK]] et [[LINK2]].',
  'Résumé court. **Important** : ne pas oublier `la vérification`. *Source* : voir la note.',
  '## Détail\n\nLe texte dépasse une ligne pour tester le retour à la ligne dans le panneau. Une phrase un peu longue permet de vérifier que le texte reste lisible, avec des césures propres et un interligne confortable. [[LINK]]',
  'Court.',
];
const CONF = ['haute', 'haute', 'moyenne', 'moyenne', 'moyenne', 'faible'];
const FILLER = ['Cache', 'Mobile', 'Latence', 'Sécurité', 'Clavier', 'Thème', 'Export', 'Import', 'Facture', 'Moteur', 'Rendu', 'Réseau'];

const branches = Object.keys(SUBJECTS), entries = [];
for (let i = 0; i < count; i++) {
  const br = i < 14 ? branches[i % branches.length] : branches[Math.floor(rnd() ** 1.6 * branches.length)];
  const list = SUBJECTS[br], base = list[i % list.length], round = Math.floor(i / list.length);
  const titre = round === 0 ? base[0] : `${base[0].split(' ').slice(0, 4).join(' ')} (${pick(FILLER)} ${round})`;
  entries.push({ br, titre, tags: [base[1], base[2], ...(rnd() < 0.3 ? [pick(['url', 'v2', 'outil', 'bug'])] : [])] });
}
const written = [];
entries.forEach((e, i) => {
  let body = pick(BODIES).replace('LINK2', slugOf(pick(entries).titre)).replace('LINK', slugOf(pick(entries).titre));
  if (i === 5) body = Array.from({ length: 80 }, (_, k) => `Ligne ${k + 1} : texte de remplissage pour un long corps.`).join('\n').slice(0, 3900);
  const titre = i === 7 ? e.titre + ' — un titre vraiment très long pour vérifier la coupure et le retour à la ligne dans le panneau et la liste' : e.titre;
  try {
    written.push(write(dir, orgId, {
      titre: titre.slice(0, 120), branche: e.br, body, tags: e.tags, confiance: pick(CONF), a_verifier: rnd() < 0.12,
      source: rnd() < 0.5 ? 'https://example.com/' + slugOf(e.titre) : 'conversation ' + day(Math.floor(rnd() * 90)),
    }).id);
  } catch (err) { console.error('skipped:', err.message); }
});
// Near-duplicates: same words and tags.
for (const n of [0, 3, 8].filter(n => n < count)) {
  const e = entries[n];
  write(dir, orgId, { titre: e.titre + ' (bis)', branche: e.br, body: 'Doublon volontaire de la note précédente.', tags: e.tags });
}
// Dates and views: rewrite those frontmatter fields on disk.
const root = path.join(dir, 'cerebro');
for (const f of fs.readdirSync(root, { recursive: true }).filter(f => f.endsWith('.md') && !/(^|\/)index\.md$|\.corbeille/.test(f))) {
  const file = path.join(root, f), n = parseNote(fs.readFileSync(file, 'utf8'));
  const age = Math.floor(rnd() ** 2 * 400), views = rnd() < 0.3 ? 0 : Math.floor(rnd() ** 3 * 40);
  fs.writeFileSync(file, formatNote({ ...n, cree: day(age + Math.floor(rnd() * 30)), maj: day(age), vues: views }));
}
// A few notes in the trash.
let trashed = 0;
for (const id of written.slice(-3)) { try { forget(dir, orgId, id, pick(['périmée', 'fausse', 'doublon'])); trashed++; } catch { /* gone */ } }
console.log(JSON.stringify({ dataDir: abs, orgId, written: written.length, trashed }));
