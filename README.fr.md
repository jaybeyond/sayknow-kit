<div align="center">

<img src="public/sayo-logo.png" alt="Sayo, la mascotte pieuvre de SayKnow Kit" width="180" />

# SayKnow Kit

**Kit IA dans la barre de menu — traduction, chat et presse-papiers dans une seule fenêtre.**

`say` (dire) + `know` (savoir) — dites-le, il comprendra.

[한국어](README.ko.md) · [English](README.md) · [日本語](README.ja.md) · [中文](README.zh.md) · [Español](README.es.md) · **Français** · [Deutsch](README.de.md) · [Tiếng Việt](README.vi.md)

[![macOS](https://img.shields.io/badge/macOS-11.0%2B-black?logo=apple)](https://www.apple.com/macos/) · [![Windows](https://img.shields.io/badge/Windows-10%2F11-blue?logo=windows)](https://www.microsoft.com/windows/)
[![Tauri](https://img.shields.io/badge/Tauri-2-FFC131?logo=tauri&logoColor=black)](https://tauri.app)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

</div>

---

## Aperçu

SayKnow Kit fonctionne sur macOS et Windows : il apparaît dans la **barre de menu macOS** ou la **zone de notification Windows**. Un raccourci ouvre une petite fenêtre avec les trois outils du quotidien : **traduction**, **chat** et **historique du presse-papiers**.

**Plusieurs fournisseurs** dans la même fenêtre : OpenRouter, NVIDIA, Z.AI, connexion avec Claude, Codex, Gemini, Grok ou Cursor, et tout endpoint compatible OpenAI. OpenRouter seul donne déjà accès à plus de 360 modèles (GPT-4o, Claude, Gemini, Llama, ...) avec une unique clé.

## Fonctionnalités

- 🌞 **Onglet outils** — sur macOS, contrôle la luminosité (DDC/CI pour les écrans externes ; IOKit pour le rétroéclairage intégré lorsqu'il est pris en charge). Sur les Mac récents compatibles où IOKit n'est pas disponible, l'automatisation d'Accessibilité du Centre de contrôle est utilisée. IOKit et cette automatisation sont réservés à macOS ; les capacités DDC varient selon le matériel.
- 📊 **État du système** — CPU, mémoire et disque système ; sur macOS (Apple Silicon), la température du SoC est lue via des capteurs sans privilèges. Elle reste « indisponible » sous Windows et lorsqu'aucun capteur fiable n'est lisible.
- 📈 **Dernière heure et apps les plus gourmandes** — petits graphiques CPU, GPU, mémoire, température et réseau, et les cinq apps qui utilisent le plus de CPU et de mémoire. L'historique se remplit quand l'onglet Outils est ouvert, et aussi fenêtre fermée si une valeur ou une alerte est active
- 🔔 **Valeur dans la barre des menus et alertes** — une valeur (CPU, mémoire, GPU ou température) à côté de l'icône sur macOS, et des notifications pour CPU surchargé, mémoire faible, température élevée, espace disque faible et batterie faible. À activer dans Réglages → Moniteur système ; ce n'est que lorsqu'une option est active que l'app mesure toutes les 5 secondes fenêtre fermée
- 📊 **Usage (dans l'onglet Outils)** — Claude Code, Codex et SayKnow CLI lus dans les journaux de session qu'ils écrivent déjà en local. Affiche le bloc de facturation de 5 h (temps restant, rythme de consommation) et les pourcentages réels 5 h et hebdomadaires enregistrés par la CLI, avec leur heure de réinitialisation. Une fenêtre déjà réinitialisée est barrée, jamais présentée comme votre niveau actuel. Sans réseau ni connexion supplémentaire
- 🧮 **Limites de l'app Claude** — lit sans configuration les limites 5 h et hebdomadaires que l'app de bureau Claude enregistre. Seul le compte utilisé par Claude Code est pris en compte ; les heures de réinitialisation sont estimées d'après l'historique et affichées comme approximatives
- 📋 **Onglet presse-papiers** — historique capturé en arrière-plan, cherchable sur le texte et les notes, avec des mémos écrits à la main dans la même liste, épinglage, envoi vers la traduction et effacement à deux niveaux. Vides, chaînes de type OTP et blocs de clé PEM ne sont jamais stockés. Ce qu'un gestionnaire de mots de passe marque comme à ne pas enregistrer (macOS et formats de confidentialité Windows) n'est ni lu ni synchronisé
- 🖥️ **Partage d'écran et contrôle à distance LAN (Outils › Distant)** — partagez et contrôlez un Mac ou un PC Windows sur le même réseau local en TLS 1.3 (UDP 47830, TCP 47831, IPv4 uniquement, une seule session active à la fois). Le premier appairage utilise un code PIN unique à 6 chiffres (SPAKE2) avec mémorisation facultative dans `remote-trusted.json` (`0600`) pour reconnexion en 1 clic et approbation automatique optionnelle (désactivée par défaut). Inclut un bouton unique de synchronisation du presse-papiers (désactivé par défaut ; le texte reçu n'est jamais ajouté à l'historique ni à Win+V), un indicateur permanent, la déconnexion depuis la barre d'état et le raccourci d'arrêt (`Ctrl+Opt+Shift+Esc` / `Ctrl+Alt+Shift+Esc`). Le mode hôte nécessite macOS 12.3+ (Enregistrement d'écran, Accessibilité et Réseau local) ou Windows 10 1703+ (éditions N/KN : Media Feature Pack requis ; pare-feu sur réseaux privés uniquement)
- 💬 **Onglet Chat (Standard et Mode Code)** — questions-réponses légères dans la même fenêtre, barre latérale multi-conversation et actions par message ; bascule instantanément depuis Réglages ou le menu déroulant (`⚙️`) vers le mode agent local Sayknow-CLI (`skc`) avec sélection de dossier, diffs intégrés, bash, `/skill:`, approbations et installation de `skc` en 1 clic. Le sélecteur de modèles avec rail de fournisseurs permet de chercher un modèle, régler l'effort de raisonnement et se connecter à de nouveaux fournisseurs (OAuth ou clé API) directement dans la fenêtre, et de joindre fichiers et images par glisser-déposer, collage ou bouton trombone
- 🤖 **Multi-fournisseur** — OpenRouter / NVIDIA / Z.AI / connexion OAuth / tout endpoint compatible OpenAI
- 📐 **Mode compact horizontal** — 720×240 côte à côte, conçu pour rester ouvert en permanence
- 🪟 **Bascule de taille** — compact ↔ normal depuis l'en-tête
- ⚡ **Traduction automatique** — 1,5 s après l'arrêt de la frappe
- ⌨️ **Mode manuel** — seulement avec `⌘⏎` (macOS), `Ctrl+Enter` (Windows) ou le bouton (économise les tokens)
- 🪄 **Affiner** — Formel / Décontracté / Plus court / Pro / Littéral + prompt libre
- 🌐 **OpenRouter BYOK** — recherche dans 360+ modèles
- 🟩 **NVIDIA** — modèles hébergés sur build.nvidia.com (DeepSeek, Kimi, Nemotron…), clé `nvapi-`
- 🧠 **Z.AI (GLM)** — GLM via l'API à l'usage ou le GLM Coding Plan ; chaque fournisseur garde sa propre clé
- 🔁 **Modèle de secours** — OpenRouter bascule si le principal échoue
- ⏹ **Arrêter** — annule un appel en cours
- 📋 **Coller automatiquement** — `⌃⌥⌘S` (macOS) / `Ctrl+Alt+Shift+S` (Windows) remplit l'entrée depuis le presse-papiers
- 🕘 **Historique** — recherche, épingler des entrées
- 📌 **Épingler la fenêtre** — désactive l'auto-masquage
- 📚 **Glossaire** — traductions cohérentes pour les noms propres
- ✏️ **Prompt système personnalisable**
- 💰 **Suivi de l'usage** — tokens et coût quotidien/mensuel
- 🌓 **Clair / sombre / système**
- 🌍 **8 langues d'interface** — détection auto
- 🔄 **36 langues de traduction**
- 🔒 **Stockage sécurisé** — identifiants dans le stockage système (macOS Keychain / Windows Credential Manager)
- 🧹 **Nettoyage intégré (macOS)** — nécessite Mole **1.38.1**, dont le comportement non interactif et sans authentification a été vérifié. Aucun Terminal ni shell de login n'est lancé : une tâche à la fois, avec les droits de l'utilisateur, celles réservées à l'administrateur sont ignorées. Les autres versions sont refusées tant qu'elles ne sont pas vérifiées. L'aperçu ne supprime rien (Mole peut écrire son propre rapport). Le nettoyage réel modifie fichiers et réglages. En cas d'expiration ou à la fermeture, seul son propre groupe de processus est arrêté.
- 🗑️ **Suppression d'apps (macOS)** — liste les apps via Mole et affiche les données associées correspondant exactement à leur identifiant de bundle (caches, préférences, état enregistré, WebKit, Application Support). Seules l'app et les données que vous cochez vont à la Corbeille ; rien n'est coché par défaut. Les apps en cours d'exécution, système ou protégées sont refusées, et rien n'est supprimé définitivement.
- 📶 **Test de débit (macOS 12+)** — mesure le débit descendant, montant et la latence au repos vers les serveurs de test d'Apple avec `networkQuality`, intégré à macOS. Il ne se lance que sur demande, se trouve dans Outils › État, affiche en direct les débits descendant et montant sur deux cadrans pendant environ 20 secondes, consomme quelques centaines de Mo et peut être annulé.
- 🆕 **Vérification des versions** — une fois par jour, l'app interroge la dernière release GitHub, marque l'engrenage et renvoie vers sa page avec les sommes de contrôle. Rien n'est installé à votre insu : signature ad hoc sur macOS, aucune signature sur Windows — le téléchargement reste un acte délibéré.

## Prérequis

- macOS 11.0 (Big Sur) ou plus récent sur Apple Silicon (aarch64)
- Windows 10/11 x64
- Clé API OpenRouter — [openrouter.ai/keys](https://openrouter.ai/keys)

## Installation

### macOS — DMG

1. Téléchargez le DMG macOS aarch64 depuis la [version officielle GitHub Releases](https://github.com/jaybeyond/sayknow-kit/releases).
2. Ouvrez le DMG et glissez SayKnow Kit.app dans `/Applications`.
3. L’application v0.5.0 utilise uniquement une signature **ad hoc**, sans Developer ID ni notarisation ; les avertissements Gatekeeper sont attendus.
4. macOS 13+ n'accepte plus le contournement par clic droit : lancez-la une fois, puis **Réglages Système → Confidentialité et sécurité → Ouvrir quand même**. Ou lancez `xattr -dr com.apple.quarantine "/Applications/SayKnow Kit.app"`. Ouverte depuis le DMG, l'app s'exécute depuis une copie aléatoire en lecture seule où l'autorisation d'accessibilité n'est jamais conservée. Si macOS redemande l'accessibilité malgré l'autorisation, l'entrée enregistrée ne correspond plus à la signature ad hoc mise à jour : lancez `tccutil reset Accessibility com.sayknow.app` puis redémarrez l'app.
5. Vérifiez `SHA256SUMS.txt` publié avec la version.

### Windows — EXE ou MSI

1. Téléchargez l'installateur NSIS `.exe` ou l'installateur MSI `.msi` x64 depuis GitHub Releases officiel.
2. Windows SmartScreen peut avertir car v0.5.0 n'est pas signé ; c'est normal. Aucun Authenticode.
3. Vérifiez `SHA256SUMS.txt`, puis lancez l'assistant.
4. Désinstallez via **Paramètres → Applications → Applications installées → SayKnow Kit → Désinstaller**.

Sur macOS, désinstallez en supprimant SayKnow Kit.app de `/Applications` et, si nécessaire, ses données du Keychain.

Téléchargez uniquement depuis la [version officielle GitHub Releases](https://github.com/jaybeyond/sayknow-kit/releases).

### Option 2 — Build depuis les sources

```bash
git clone https://github.com/jaybeyond/sayknow-kit.git
cd sayknow-kit
pnpm install
pnpm tauri build
```

## Utilisation

1. Une icône apparaît dans la barre de menu macOS ou la zone de notification Windows ; l'application y reste accessible.
2. Cliquez sur l'icône → saisissez la clé OpenRouter → **Connecter & démarrer**. Elle est enregistrée dans le stockage d'identifiants du système.
3. Cliquez sur l'icône ou utilisez `⌃⌥⌘S` (macOS) / `Ctrl+Alt+Shift+S` (Windows) pour ouvrir la fenêtre → tapez → traduction automatique après 1,5 s. Clic droit sur l'icône pour quitter.

### Raccourcis

| Raccourci | Action |
|---|---|
| `⌃⌥⌘S` (macOS) | Ouvrir/fermer la fenêtre (global) |
| `Ctrl+Alt+Shift+S` (Windows) | Ouvrir/fermer la fenêtre (global) |
| `⌃⌥⌘1`–`⌃⌥⌘4` (macOS) / `Ctrl+Alt+Shift+1`–`4` (Windows) | Ouvrir directement sur Traduire / Chat / Presse-papiers / Outils (global) |
| `⌃⌥⌘M` (macOS) / `Ctrl+Alt+Shift+M` (Windows) | Nouveau mémo depuis n'importe où (global) |
| `⌘1`–`⌘4` (macOS) / `Ctrl+1`–`4` (Windows) | Changer d'onglet |
| `⌘/` (macOS) / `Ctrl+/` (Windows) | Tous les raccourcis — Réglages → Raccourcis |
| `⌘⏎` (macOS) / `Ctrl+Enter` (Windows) | Traduire immédiatement (mode manuel) |

### Réglages (fenêtre séparée)

⚙️ → **Réglages** ouvre une fenêtre avec barre latérale :
- **Général** — mode, presse-papiers, épinglage, thème, langue de l'app
- **Raccourcis** — tous les raccourcis, groupés par contexte ; signale les touches globales déjà prises par une autre app
- **Connexion** — modèle principal/secours, déconnexion
- **Glossaire** — paires de termes
- **Prompt système** — édition des prompts traduire/affiner
- **Usage** — tokens et coût
- **À propos**

## Sécurité

La clé API OpenRouter est une donnée facturable et est conservée uniquement dans le stockage sécurisé du système :

- macOS **Keychain** et Windows **Credential Manager**
- Jamais en clair et jamais dérivée du mot de passe de session
- Téléchargez depuis GitHub Releases officiel et vérifiez `SHA256SUMS.txt`
- L’application macOS v0.5.0 est signée ad hoc, sans Developer ID ni notarisation ; les installateurs Windows ne sont pas signés avec Authenticode. Les avertissements Gatekeeper et SmartScreen sont attendus.

## Licence

[MIT](LICENSE) — voir le [README anglais](README.md) pour plus de détails
