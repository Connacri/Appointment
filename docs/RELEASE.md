# Release & déploiement — Appointment PMS

Ce document décrit le pipeline réel de `.github/workflows/release-and-deploy.yml`.
Il ne contient aucun secret : uniquement des **noms** de secrets et de variables.

## 1. Principe

- Aucune release ni signature de production n'est produite en local.
  L'APK/AAB Android signé et les binaires Windows natifs **non signés** sont construits uniquement par GitHub Actions.
- La version applicative a une source unique : `package.json` → `version`. Le script de release génère aussi `src/version.ts` depuis cette valeur pour l'afficher dans « À propos » ; ce fichier ne doit jamais être incrémenté manuellement.
- Un push sur `main` touchant le code applicatif, Android, Windows natif, les assets, les scripts de build ou la configuration de release déclenche : qualité → Android signé → Rust/Win32 natif Windows non signé → GitHub Release de snapshot.
- Un tag `vX.Y.Z` déclenche une release officielle ; le tag doit être **égal** à `package.json` (vérifié par le workflow).
- `workflow_dispatch` permet de relancer manuellement le pipeline (`release_track`).
- Le site statique est déployé séparément par `.github/workflows/deploy-web.yml`. Il ne fait pas partie du pipeline de release binaire.

## 2. Jobs

| Job | Rôle | Sorties |
|---|---|---|
| Build & Update Production Website | `npm ci`, build Vite, zip Web, upload de l'artefact Pages, `actions/deploy-pages` | Site GitHub Pages |
| Build & Sign Android (APK + AAB) | build Web base relative, `cap sync`, signature release, vérification `apksigner`, upload | `app-release.apk`, `app-release.aab`, `mapping.txt` |
| Build Native Windows (non signé) | `cargo fmt`, `cargo test`, Clippy, build release, compilation Inno Setup, test d'installation/désinstallation avec TEMP volontairement invalide | EXE Rust/Win32, ZIP natif validé |
| Publish GitHub Release | récupère les artefacts Android et Windows natifs, les renomme avec la version, calcule `SHA256SUMS.txt`, publie la release | Release GitHub |

`versionCode` Android = `github.run_number` ; il ne doit jamais régresser ni être réutilisé.

## 3. Nommage des artefacts

Toujours versionnés avec la version de `package.json` :

```text
Appointment-PMS-vX.Y.Z.apk
Appointment-PMS-vX.Y.Z.aab
Appointment-PMS-Native-vX.Y.Z.exe
Appointment-PMS-Windows-Native-vX.Y.Z.zip
web-build-vX.Y.Z.zip
mapping-vX.Y.Z.txt
SHA256SUMS.txt
```

L'installateur Inno Setup est conservé **à l'intérieur** du ZIP Windows. Il n'est plus publié comme asset autonome : l'installation doit passer par `Install-Appointment.cmd`, qui redirige `TMP`/`TEMP` vers un emplacement utilisateur vérifié.

Les snapshots de `main` sont publiés sous le tag `vX.Y.Z-build.<run_number>`
(la version vient de `package.json`, le numéro de build du run). Le titre de la
release reprend la même version ; il est volontairement entre guillemets dans le
YAML car un `#` non échappé tronque la valeur.

## 4. Secrets et variables (noms uniquement)

Secrets GitHub :

```text
ANDROID_KEYSTORE_BASE64
ANDROID_KEYSTORE_PASSWORD
ANDROID_KEY_ALIAS
ANDROID_KEY_PASSWORD
PLAY_STORE_JSON_KEY          (optionnel : active l'upload Play)
Les binaires Windows natifs sont actuellement publiés non signés ; aucun certificat Authenticode Windows n'est utilisé.
```

Variables GitHub :

```text
ANDROID_PACKAGE_NAME
UPLOAD_CERT_SHA256
PLAY_STORE_JSON_KEY_PRESENT  (true pour activer l'upload Play)
PLAY_TRACK_RELEASE
PLAY_RELEASE_STATUS
```

Création : `bash scripts/bootstrap-secrets.sh` (voir `AGENTS.md`, annexes A et B).
Ne jamais committer de keystore, `.env`, JSON de service account ou mot de passe.

## 5. Vérification après un push

1. `gh run watch <run_id> --exit-status`
2. Vérifier que les jobs qualité, Android signé, Windows Rust natif non signé et publication sont verts et que la release contient les artefacts versionnés.
3. Le job Pages compare automatiquement l'asset `assets/index-*.js` servi par
   `https://connacri.github.io/Appointment/` avec celui du build (10 minutes de réessais pour la
   propagation CDN) : un site resté sur l'ancien build fait échouer le run.
4. Vérifier `/`, `/privacy/`, `/delete-account/` et leurs variantes `fr/`, `en/`, `ar/` en HTTP 200.
5. En cas d'échec : lire `gh run view <run_id> --log-failed`, corriger la cause racine, pousser un nouveau commit.

## 6. Dépannage Pages (leçon apprise)

- `deploy-pages` échoue avec `Timeout reached` / `updating_pages` : incident transitoire. Le délai
  demandé est plafonné à **10 minutes** par l'action (`timeout value is greater than the allowed
  maximum`), donc augmenter `timeout:` au-delà de `600000` ne change rien. Ne jamais masquer cet
  échec avec `continue-on-error` : c'est ainsi qu'un correctif a pu rester absent du site alors que
  le job était vert.
- Un déploiement Pages est identifié par le SHA du commit. Un déploiement bloqué peut être annulé :
  `gh api --method POST repos/<owner>/<repo>/pages/deployments/<sha>/cancel` (le `<sha>` est celui
  du commit, pas l'ID du deployment Actions). Vérifier ensuite son état avec
  `gh api repos/<owner>/<repo>/pages/deployments/<sha>` jusqu'à `deployment_cancelled`.
- Ne pas relancer **uniquement** le job Pages sans vérifier l'artefact : le re-run ré-upload
  `github-pages` dans le même run et le déploiement échoue avec
  `Multiple artifacts named "github-pages"`. Depuis l'ajout de `actions: write`, l'étape de nettoyage
  peut supprimer l'ancien artefact ; si la suppression échoue encore, pousser un **nouveau commit**.
- Solution la plus fiable : pousser un **nouveau commit** (ou lancer `workflow_dispatch` sur un
  commit différent) afin d'obtenir un nouveau SHA et un nouvel artefact Pages.
- Ne jamais supprimer ni déplacer un tag publié ; corriger en avant avec un nouveau build.


## 7. Compatibilité Windows et dépannage de l'installateur

- Le binaire natif publié est x64. L'installateur utilise `x64compatible` : Windows x64 et Windows 11 ARM64 (émulation x64) sont ciblés. Windows 32 bits et Windows ARM64 sans émulation x64 ne sont pas pris en charge.
- L'installation est par utilisateur (`PrivilegesRequired=lowest`) dans `%LOCALAPPDATA%\Programs\Appointment PMS`; aucun droit administrateur n'est requis pour ce chemin.
- **Installation recommandée et seule procédure publiée :** télécharger puis extraire le ZIP Windows Native, ensuite double-cliquer `Install-Appointment.cmd`. L'EXE Inno Setup est embarqué dans le ZIP mais n'est plus proposé comme asset autonome, afin d'éviter de contourner le lanceur de résilience.
- Le lanceur vérifie l'écriture dans plusieurs répertoires utilisateur, redirige les variables de processus `TMP` et `TEMP`, puis démarre Setup. En cas d'échec, il conserve un journal PowerShell et le journal Inno Setup dans `%LOCALAPPDATA%\Connacri\Appointment\Logs`. Ces fichiers persistent après la fermeture de l'assistant et peuvent être transmis au support.
- Si une stratégie de sécurité bloque aussi le répertoire temporaire alternatif, `Install-Portable.ps1` copie le binaire sans passer par SetupLdr. Cela contourne Inno Setup, mais ne contourne pas AppLocker, WDAC, un antivirus qui bloque le binaire, ni des ACL utilisateur défectueuses.
- Le job Windows de qualité compile l'installateur, construit et extrait le ZIP, simule un `TEMP`/`TMP` inutilisable, installe silencieusement, vérifie les journaux persistants puis désinstalle. Ce test valide le pipeline sur le runner GitHub ; il ne remplace pas une validation sur chaque configuration Windows client.
- Les binaires Windows restent non signés Authenticode. Un avertissement SmartScreen ou un blocage de politique de sécurité n'est donc pas corrigé par la redirection TEMP ; la signature Authenticode avec un certificat de confiance constitue un chantier séparé.
- Les données utilisateur restent dans `%LOCALAPPDATA%\Connacri\Appointment` et ne doivent jamais être supprimées par une mise à jour ou une désinstallation.
