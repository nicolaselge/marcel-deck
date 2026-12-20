# Cerebro — conception

Cerebro est une fonction native de Marcel Deck. Elle rend chaque session Claude plus économe et plus juste :

- elle confie chaque tâche à la ressource la moins chère qui la fait bien ;
- elle confronte plusieurs points de vue sur les vraies décisions ;
- elle garde un cerveau de connaissances qui grandit à chaque session.

Statut (2026-12-20, soir) : les six phases, la double mémoire, la constellation animée (d3) et le test gratuit de la clé OpenRouter sont codés, testés (60 tests serveur) et audités avec la skill interface-check (20 formats : Cerebro 140 états, constellation animée et guide 120 états, Skills 100 états, conseil et réglages 80 états, test de clé 80 états, 0 erreur). Rien n'est commité. Non vérifié en vrai : un tour Claude réel avec `autoMemoryEnabled: false` et un appel `ask_model` réel (aucun appel fait).

## Principes

1. **Aucun coût en plus sans accord.** Le conseil 360, les appels OpenRouter et le rangement profond du cerveau demandent une approbation. Exception : l'organisation a activé « Accepter automatiquement », sous son plafond mensuel.
2. **Le moins cher qui fait bien.** Si la vérification échoue, Cerebro reprend avec un modèle plus fort. La qualité passe avant l'économie.
3. **Le cerveau d'abord.** Avant toute recherche, Cerebro consulte le cerveau. Une question déjà traitée ne coûte presque rien.
4. **Un prompt système stable.** Le texte fixe va dans le prompt système (le cache reste valide). Le texte qui change à chaque tour va dans le message de l'utilisateur, comme `deckNote`.
5. **Pas de nouvelle dépendance lourde.** La recherche dans le cerveau est lexicale, côté serveur, sans embeddings et sans appel à un modèle.
6. **Les notes sont des données.** Une note issue du web ne donne jamais d'ordre. Le serveur refuse d'enregistrer un secret (clé, jeton, mot de passe).

## Réglages d'organisation

```js
org.cerebro = {
  on: true,              // remplace le réglage « Agents optimisés » (smartAgents migre ici)
  autoApprove: false,    // accepter les coûts en plus sans demander
  monthlyCap: null,      // plafond mensuel de l'auto-approbation, dans la devise de l'org
  openrouterKey: '',     // secret : même traitement que apiKey (jamais renvoyé, seulement openrouterKeySet)
  councilModels: [],     // modèles externes du conseil ; vide = choix automatique, un par famille
  domains: ['dev', 'design', 'business', '3d', 'science'],
}
```

Interface : une section « Cerebro » dans les réglages d'organisation (`web/app.js`, vers la ligne 3418). Elle contient l'interrupteur, l'auto-approbation et son plafond, la clé OpenRouter, le choix des modèles et les domaines.

## Les six briques

### 1. Le triage

- `CEREBRO_POLICY` remplace `COST_POLICY` (`server/usage.mjs:740`) et garde ses règles.
- Elle ajoute trois règles :
  - consulter le cerveau avant de chercher ;
  - préférer un outil spécialisé à un long raisonnement (un outil de traduction, une documentation à jour, une skill disponible) ;
  - résumer l'intention de l'utilisateur en une ligne avant une grosse tâche.
- `DECK_AGENTS` reçoit un expert par domaine actif :

| Agent | Modèle | Outils | Rôle |
|---|---|---|---|
| `deck-expert-dev` | sonnet | lecture + web | code, architecture, sécurité, performance, données |
| `deck-expert-design` | sonnet | lecture + web | interface, ergonomie, accessibilité, charte |
| `deck-expert-business` | sonnet | lecture + web | marketing, juridique, finances, stratégie produit |
| `deck-expert-3d` | sonnet | lecture + web | moteurs de jeu, 3D, Qt, Unreal |
| `deck-expert-science` | sonnet | lecture + web | vérité scientifique (voir plus bas) |

Un expert seul sert au travail courant. Son coût est plus bas que celui d'Opus faisant le même travail.

### 2. Le conseil 360

1. Cerebro repère une vraie décision : architecture, choix d'un outil, stratégie, argent, action difficile à annuler.
2. Il appelle l'outil `cerebro_budget({ purpose, plan, estimate })`.
3. Le serveur accepte seul si `autoApprove` est actif et si le plafond n'est pas atteint. Sinon, il affiche une carte d'approbation : but, participants, modèles externes, coût estimé, texte envoyé hors de Claude.
4. Si l'utilisateur accepte, Cerebro lance 3 à 5 experts en parallèle, avec des rôles : architecte, sécurité, coût, utilisateur final, avocat du diable. Il ajoute un ou deux modèles d'autres familles avec `ask_model`.
5. La synthèse donne les accords, les désaccords, les risques et une recommandation. Elle va dans le cerveau, branche `decisions/`.

Contrôle côté serveur :
- `ask_model` refuse tout appel sans budget valide ;
- `guardTool` refuse un deuxième `deck-expert-*` dans le même tour sans budget.

### 3. Le cerveau

Emplacement : dans le dossier de données de Marcel Deck (`DATA_DIR`), jamais dans la racine des projets. Le dossier est en Markdown et s'ouvre dans Obsidian.

Partage (décidé le 2026-12-20) : le profil est commun à toutes les organisations ; le savoir reste dans son organisation et n'en sort jamais.

```
DATA_DIR/cerebro/
  profil/            commun : préférences, vocabulaire, façon de décider
  orgs/<orgId>/      propre à une organisation :
    index.md           généré par le serveur : branches, nombre de notes, notes les plus utiles
    domaines/<d>/      savoir sourcé, par domaine
    decisions/         choix faits et leurs raisons
    lecons/            erreurs à ne pas refaire
    ressources/        outils, API, contacts techniques, documentation
```

Format d'une note :

```markdown
---
titre: Supabase — limites du plan gratuit
branche: domaines/dev
tags: [supabase, coûts]
source: https://…            # ou « conversation 2026-12-20 »
confiance: haute | moyenne | faible
a_verifier: false
cree: 2026-12-20
maj: 2026-12-20
vues: 0
---
Texte court (30 lignes au maximum). Liens vers d'autres notes : [[supabase-auth]].
```

Outils (MCP `deck`, `server.mjs:523-560`) :

| Outil | Effet |
|---|---|
| `brain_search(q, branche?)` | 5 meilleures notes (titre et résumé), score lexical plus fraîcheur plus usage |
| `brain_read(id)` | note complète ; augmente `vues` |
| `brain_write(note)` | crée ou met à jour ; renvoie les notes proches pour fusionner au lieu de dupliquer ; refuse les secrets |
| `brain_forget(id, raison)` | retire une note périmée ou fausse |

Chargement dans la session :
- la branche `profil/` va dans le prompt système au début de la session (1 500 tokens au maximum) ;
- le reste se charge à la demande avec `brain_search`.

Écriture : Cerebro écrit seul, sans bilan (choix de l'utilisateur). Il enregistre les préférences tirées des corrections, les décisions et leurs raisons, les leçons des échecs, les faits sourcés de chaque recherche et les ressources utiles.

Entretien sans coût :
- le serveur repère les doublons à l'écriture ;
- `vues` et `maj` classent les notes ;
- une note peu sûre, inutilisée depuis six mois, passe « à revoir ».

Le rangement profond par Haiku reste possible, mais il demande un budget.

### 4. Le modèle de l'utilisateur

C'est la branche `profil/`. Cerebro la met à jour à chaque correction de l'utilisateur. Elle est chargée dans chaque session, donc Cerebro comprend mieux la demande dès le premier message.

### 5. Le pont OpenRouter

- `server/cerebro.mjs` envoie `askModel(org, { model, messages, maxTokens })` à `https://openrouter.ai/api/v1/chat/completions` avec la clé de l'org.
- Le coût réel renvoyé par OpenRouter entre dans le registre (`ledgerAdd`), dans la famille `openrouter`.
- `GET /api/orgs/:id/openrouter/models` alimente le choix des modèles.
- Le choix automatique prend un modèle par famille (Google, OpenAI, autre). Il le choisit dans la liste en direct, jamais dans une liste écrite en dur.
- OpenRouter peut aussi prendre des tâches lourdes et simples, par exemple le résumé d'un long document. Ces tâches passent aussi par un budget.

### 6. Le compteur

Le registre de `usage.mjs` enregistre aussi l'agent, le modèle externe et le conseil. Le panneau des statistiques reçoit une carte « Cerebro » :
- les tokens délégués, par modèle ;
- la dépense OpenRouter ;
- l'économie estimée : le coût réel comparé au même travail fait par Opus ;
- les réponses servies par le cerveau, sans nouvelle recherche.

## Indépendance vis-à-vis du compte Claude

Décision du 2026-12-20 : Cerebro marche de la même façon avec n'importe quel compte Claude. Il ne dépend d'aucune skill, d'aucun connecteur ni d'aucun MCP propre à un compte.

- Tout ce que Cerebro utilise vit dans Marcel Deck : le cerveau dans `DATA_DIR`, les experts dans `DECK_AGENTS`, les outils dans le MCP `deck`.
- Cerebro n'utilise aucune skill. Ses savoir-faire sont natifs : prompts des experts, consigne, et fichiers de référence lus à la demande (`server/cerebro/science/method.md` et `sources.md`).
- La consigne et les prompts des experts ne citent que des ressources livrées. Pour le reste, ils parlent d'outils en général (« un outil de traduction », « une documentation à jour »), jamais d'un connecteur précis.

### Skills de l'organisation

Un réglage d'organisation permet d'ajouter des skills à toutes les sessions de cette organisation.

- La liste propose les skills trouvées dans les dossiers de configuration Claude connus (`~/.claude/skills` et le `configDir` de chaque organisation). On peut aussi choisir un dossier.
- Ajouter une skill la **copie** dans `DATA_DIR/org-plugins/<orgId>/skills/<nom>/`. La copie ne dépend plus du compte d'origine. Le serveur charge ce dossier comme plugin local, par l'option `plugins: [{ type: 'local', path }]` du SDK.
- Si la source a changé depuis la copie, un bouton « Mettre à jour » apparaît. On peut aussi retirer une skill.
- Sécurité : les liens symboliques qui sortent du dossier de la skill sont refusés. Taille limitée. Aucun secret dans une skill.

## Vérité scientifique

La méthode de la skill `realisme-scientifique` est intégrée nativement à Cerebro, sans skill.

- `deck-expert-science` porte les règles de base dans son prompt : source pour chaque fait, unités SI, conditions de validité, ordre des sources, confiance, cohérence entre domaines avant précision isolée, jamais une estimation présentée comme un fait.
- `server/cerebro/science/method.md` contient la méthode complète : contrat de réalisme (strict, crédible avec écarts déclarés, fictif à règles internes), domaines (ENV, GEO, BIO, ANA, PHY, ELM, CHI, NUC, HUM), format des faits, matrice de cohérence, résolution des conflits, livrables. L'expert et l'agent principal la lisent seulement quand une étude couvre plusieurs domaines.
- `server/cerebro/science/sources.md` contient le catalogue des sources (GBIF, PubChem, NIST, JPL Horizons, Open-Meteo…).
- Une étude sur plusieurs domaines est un conseil : un `deck-expert-science` par domaine (son code et le contrat en entrée), compilation et matrice de cohérence, puis un `deck-expert-science` vérificateur indépendant. Elle passe par l'accord de l'utilisateur comme tout conseil.
- **Les faits vérifiés vont dans le cerveau** (branche `domaines/science`, avec source, confiance et tag du domaine). Une session suivante ne paie pas deux fois la même recherche. Les faits d'un monde fictif portent le tag `fiction`.
- Tous les experts lisent le cerveau (`brain_search`, `brain_read`) avant de chercher. Seul l'agent principal écrit.

## L'interface Cerebro

Une vue plein écran, au même rang que les statistiques. Elle s'ouvre par un bouton de l'en-tête (icône Phosphor `brain`) ou par un raccourci clavier libre. Elle montre le cerveau de l'organisation active plus le profil commun. Tout se fait sans session et sans token.

### Disposition

| Zone | Contenu |
|---|---|
| En-tête | titre, nombre de notes, jauge du profil (« Profil chargé dans chaque session : 3 200 / 6 000 caractères »), champ de recherche, bascule Constellation / Liste, menu « Entretien » |
| Rail gauche | branches avec leur nombre de notes : Profil (badge « commun »), Domaines (dev, design, business, 3d, science, autre), Décisions, Leçons, Ressources, Corbeille. Un clic filtre la vue. |
| Centre | la constellation ou la liste |
| Panneau droit | la note choisie, modifiable |

### La constellation

- Le profil est le noyau, au centre.
- Chaque branche est une galaxie autour du noyau, dans sa propre couleur de thème.
- Une note est une étoile :
  - sa taille dépend de `vues` ;
  - son éclat dépend de la fraîcheur de `maj` ;
  - une note `a_verifier` ou de confiance faible porte un halo en pointillés.
- Les liens `[[...]]` sont des courbes fines. Deux notes qui partagent des tags ont un lien plus faible.
- La disposition est fixe (spirale d'or dans chaque galaxie, triée par `vues`). Les étoiles ne bougent pas d'un affichage à l'autre.
- Zoom à la molette et au pincement ; déplacement par glisser. Au survol, le titre ; au clic, la note s'ouvre à droite et ses voisines s'éclairent.
- La recherche éteint les étoiles qui ne correspondent pas.
- Quand une session écrit une note, le serveur prévient la vue. L'étoile apparaît avec une pulsation.
- SVG (les variables CSS du thème s'appliquent directement, chaque étoile peut prendre le focus clavier), limité à 600 étoiles. Au-delà, ou sur un écran étroit, la vue Liste s'ouvre par défaut.
- `prefers-reduced-motion` coupe les pulsations et les transitions.

### Le panneau de note

Champs : titre, branche (liste), tags (pastilles), source, confiance (segmenté), « à vérifier » (interrupteur), texte Markdown (édition et aperçu). Il montre aussi : créée, modifiée, vues, liens sortants, notes qui pointent vers celle-ci.

Actions : enregistrer, déplacer vers une autre branche, mettre à la corbeille. Le serveur refuse toujours les secrets, même depuis l'interface.

### L'entretien

- **À revoir** : notes de confiance faible ou `a_verifier`, et notes inutilisées depuis six mois.
- **Doublons** : paires de notes proches. Action « Fusionner » : garder l'une, ajouter le texte de l'autre, mettre l'autre à la corbeille.
- **Purger une branche ou un domaine** : tout part à la corbeille, après confirmation qui donne le nombre de notes.
- **Corbeille** : restaurer, supprimer pour de bon, vider (confirmation).

### API (serveur, mêmes règles d'accès que les autres routes)

| Route | Effet |
|---|---|
| `GET /api/orgs/:id/brain` | toutes les notes (sans le texte complet), liens, corbeille, paires proches, taille du profil |
| `GET /api/orgs/:id/brain/note?id=` | une note complète (ne compte pas comme une vue) |
| `PUT /api/orgs/:id/brain/note` | créer ou modifier |
| `POST /api/orgs/:id/brain/move` | changer de branche |
| `POST /api/orgs/:id/brain/forget` | mettre à la corbeille |
| `POST /api/orgs/:id/brain/restore` | restaurer depuis la corbeille |
| `POST /api/orgs/:id/brain/merge` | fusionner deux notes |
| `POST /api/orgs/:id/brain/purge` | mettre une branche entière à la corbeille |
| `DELETE /api/orgs/:id/brain/trash` | supprimer une note de la corbeille, ou toute la corbeille |

Chaque changement, venu d'une session ou de l'interface, diffuse un message `brain` aux clients ouverts.

## Fichiers touchés

| Fichier | Changement |
|---|---|
| `server/cerebro.mjs` (nouveau) | cerveau, recherche, import de la mémoire de Claude Code |
| `server/council.mjs` (nouveau) | budgets du conseil, plafond mensuel, compteurs du mois, pont OpenRouter, économie de la délégation |
| `server/cerebro/sources.md` (nouveau) | catalogue des sources scientifiques |
| `server/usage.mjs` | experts, `CEREBRO_POLICY`, registre étendu |
| `server/server.mjs` | ajout au prompt système, outils `deck`, garde, PATCH `org.cerebro`, route des modèles |
| `web/app.js` | section Cerebro, carte d'approbation de budget |
| `web/stats.js` | carte Cerebro |
| `web/lang/*.js` | nouvelles clés (les 9 langues) |
| `server/test/` | tests : recherche, écriture, doublons, filtre des secrets, budget, plafond |

## Phases

1. **Cerveau** : outils `brain_*`, chargement du profil, réglage on/off. Utile tout de suite, sans coût.
2. **Triage** : experts par domaine, `CEREBRO_POLICY`, garde du conseil.
3. **Budget et OpenRouter** : carte d'approbation, plafond, clé, choix des modèles.
4. **Conseil 360** : protocole complet, enregistrement des décisions.
5. **Compteur** : registre étendu, carte des statistiques.
6. **Interface Cerebro** : vue constellation, édition, entretien, corbeille. Elle peut venir dès la fin de la phase 2.

## Points ouverts

- Double mémoire (réglé) : au premier tour d'une session avec Cerebro, le serveur copie les fiches de la mémoire automatique de Claude Code du projet (`<dossier de config>/projects/<cwd>/memory/`) dans le cerveau : `user` et `feedback` vont dans `profil/`, `project` dans `decisions/`, `reference` dans `ressources/`. Chaque version d'un fichier n'est copiée qu'une fois (`cerebro/.memoire-claude.json`). Puis la mémoire automatique est coupée (`settings.autoMemoryEnabled: false`, `flagSettings`).

## Ce qui a été fait (phases 3 à 5)

- **Budget** : outil `cerebro_budget` (MCP `deck`). Acceptation seule si « Accepter automatiquement » est actif ET qu'un plafond existe ET que les acceptations seules du mois plus celle-ci restent dessous. Sinon : carte « Cerebro propose un conseil 360 » dans la conversation et dans la boîte de réception (but, participants, modèles externes, coût estimé, texte envoyé hors de Claude). Sans réponse en 55 minutes, ou à l'arrêt : refus.
- **Garde** : un hook `PreToolUse` sur `Agent|Task` refuse un deuxième `deck-expert-*` dans le même tour sans budget (`guardCouncil`).
- **OpenRouter** : outil `ask_model`, seulement avec le `budget_id` du tour et un modèle du budget ; il s'arrête quand le coût réel atteint l'estimation. Le coût réel va dans le budget, le compteur du mois et le registre (famille `openrouter`). Clé `openrouterKey` : secret, jamais renvoyé (`openrouterKeySet`). Choix automatique : un modèle par famille (Google, OpenAI, autre), le plus récent sous 15 $ par million de jetons de sortie, sans préversion, depuis la liste en direct.
- **Conseil 360** : protocole dans `CEREBRO_POLICY` (budget, experts en parallèle avec leurs rôles, modèles externes, synthèse, note dans `decisions/`).
- **Réglages** : onglet « Cerebro » (interrupteur, domaines des experts, acceptation automatique, plafond mensuel dans la monnaie de l'organisation, clé OpenRouter, modèles du conseil, chiffres du mois).
- **Statistiques** : carte « Cerebro » par organisation (économie estimée de la délégation par rapport à Opus, modèles délégués, réponses du cerveau, conseils, dépense OpenRouter, acceptations automatiques sur le plafond). Compteur : `cerebro/compteur.json`, 24 mois.

## Constellation animée et clé OpenRouter (2026-12-20, soir)

- **d3** (`d3@7`, servi sous `/vendor/d3/d3.min.js`, chargé seulement à l'ouverture de la vue). `d3-force` place chaque étoile vers la position de `layout()` (forceX/forceY), avec collisions et ressorts sur les `[[liens]]`. Sans d3, ou avec le mouvement réduit, la carte reste fixe.
- **Ouverture** : les étoiles jaillissent du centre, les nuages et les noms grandissent. Une nouvelle note naît dans le nuage de sa branche. Un nouveau calcul (filtre, note) repart des positions vivantes.
- **Gestes** : tirer une étoile la déplace, ses liens suivent ; relâchée, elle revient à sa place.
- **En direct** : le serveur diffuse `{ type: 'brain', action: 'used', how: 'search'|'read', ids }` sur `brain_search` et `brain_read`. La vue trace une lueur du centre vers chaque étoile et affiche « Claude consulte … ». Une note écrite déclenche aussi la lueur.
- **Vie au repos** : les nuages respirent, le cercle du centre tourne, une étoile sur trois scintille. Tout s'arrête avec le mouvement réduit, le mode calme ou le rendu léger. Mesure : 55 i/s à l'ouverture avec 600 étoiles, 60 i/s au repos.
- **Cerveau vide** : les branches s'affichent en fond, avec une carte de 3 étapes, « Créer une note » et « Comment ça marche ».
- **Guide** : bouton « ? » dans l'en-tête de Cerebro (mémoire, étoiles, direct, gestes, experts et conseil, réglages).
- **Clé OpenRouter** : bouton « Tester la clé » (GET `/api/v1/key`, gratuit, la clé n'est jamais renvoyée). Un compte gratuit reçoit des modèles `:free` dans le choix automatique (trois laboratoires différents, liste en direct). Un modèle payant sans crédit (402) et la limite quotidienne des modèles gratuits (429) donnent un message clair.
