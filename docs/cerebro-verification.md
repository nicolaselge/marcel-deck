# Cerebro — plan de vérification de l'interface

Ce plan applique la skill `interface-check`, étape 1 (cadrage). Il sert de plan de test et de colonnes au rapport final. Il est écrit avant le code : le builder le reçoit avec son cahier.

## Écrans et états

| Écran | États à vérifier |
|---|---|
| Réglages d'organisation | section Cerebro : interrupteur actif, inactif ; libellé long sur téléphone |
| Vue Cerebro, en-tête | jauge du profil vide, à moitié, pleine (6 000 / 6 000) ; recherche vide, avec résultats, sans résultat ; menu « Entretien » ouvert |
| Rail des branches | toutes les branches ; une branche vide ; une branche choisie ; Corbeille vide et pleine |
| Constellation | cerveau vide (0 note) ; 1 note ; 40 notes ; 600 notes (plafond) ; recherche qui éteint des étoiles ; étoile survolée ; étoile choisie et voisines éclairées ; notes à vérifier (halo) ; arrivée d'une note en direct (pulsation) ; zoom maximal et minimal |
| Liste | les mêmes jeux de données ; titres très longs ; tags nombreux |
| Panneau de note | lecture ; édition ; aperçu Markdown ; texte de 4 000 caractères ; titre très long ; secret refusé (message d'erreur) ; enregistrement réussi ; note sans lien et note très liée |
| Entretien | « À revoir » vide et rempli ; doublons vide et rempli ; confirmation de fusion ; confirmation de purge avec le nombre de notes ; corbeille : restaurer, supprimer pour de bon, vider |
| Erreurs | serveur injoignable ; note supprimée entre-temps par une session |

## Formats

Les 20 formats de `skills/interface-check/scripts/viewports.json`, de 360×800 à 5120×1440. Aucun n'est retiré : l'app a une version mobile et une version iPad.

## Modes d'entrée

- Souris et pavé tactile (bureau).
- Tactile (téléphone, iPad, portable tactile, borne) : cibles de 44 px, aucune action seulement au survol. Le survol d'une étoile a un équivalent à l'appui.
- Clavier seul : chaque étoile prend le focus ; les flèches passent d'une étoile voisine à l'autre ; Entrée ouvre la note ; Échap ferme seulement la couche du dessus.

## Exigences du projet

- `customUI: true` : aucun widget natif (règle de `CONTRIBUTING.md`). Les listes, interrupteurs, segmentés, dialogues et confirmations réutilisent les aides de `web/app.js` : `toggle`, `segmented`, `dropdown`, `confirmBox`, `dialog`, `toast`.
- Langue : les clés sont en français. Vérifier aussi l'anglais (texte plus long ou plus court) et le japonais (autre écriture). Aucun mot d'une autre langue dans une interface.
- DA : variables du thème uniquement (`--accent`, `--accent2`, `--run`, `--done`, `--wait`, `--err`, `--muted`…). Vérifier au moins deux thèmes et une ambiance claire.
- Polices : `--font-display` pour les titres, `--font-ui` pour le texte, `--font-code` pour les identifiants de note ; chiffres tabulaires dans les compteurs.
- Mouvement : `transform` et `opacity` seulement ; ressorts (`--spring`) ; `prefers-reduced-motion` coupe les pulsations.
- Préférences : mouvement réduit, transparence réduite, contraste élevé, `forced-colors`.

## Outils

- Une instance jetable du serveur, avec un `DATA_DIR` temporaire, un autre port et des notes de test. Ne jamais toucher à l'instance de l'utilisateur.
- Claude in Chrome : `resize_window` pour les formats, l'audit chargé depuis `/dev/ui-audit.js`.
- Playwright n'est pas installé : le lanceur `run-playwright.mjs` n'est pas utilisable sans installation.
