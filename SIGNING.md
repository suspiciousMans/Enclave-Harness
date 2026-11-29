# Signing and auto-update

CI builds unsigned installers until these secrets exist. Each part switches on by itself once its secrets are added under **Settings → Secrets and variables → Actions**. Nothing in the code changes.

## Auto-update (all platforms)

1. Make an update key once: `npx tauri signer generate -w ~/.tauri/enclave.key`. Keep the private key safe. If it is lost, installed apps can no longer update.
2. Add these secrets:
   - `TAURI_SIGNING_PRIVATE_KEY`: the private key file's contents.
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: its password.
   - `UPDATER_PUBKEY`: the `.pub` file's contents.
3. Each build from main then:
   - makes signed update bundles;
   - publishes `latest.json` to the `updates` release;
   - ships an app that checks it at launch and shows an **Update** button in the top bar.

The app reads `https://github.com/<repo>/releases/download/updates/latest.json`. Clients can only reach it when **the repository is public**. For a private repository, host `latest.json` and the bundles somewhere clients can reach, and set the Actions variable `UPDATER_ENDPOINT` to its URL. Builds made before the key existed never update themselves, so install one signed build by hand first.

## macOS (signing + notarization)

You need an Apple Developer account and a **Developer ID Application** certificate.

| Secret | Value |
|---|---|
| `APPLE_CERTIFICATE` | the exported .p12, base64 (`base64 -i cert.p12 \| pbcopy`) |
| `APPLE_CERTIFICATE_PASSWORD` | the .p12 password |
| `APPLE_SIGNING_IDENTITY` | e.g. `Developer ID Application: Acme Ltd (TEAMID)` |
| `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` | Apple ID, an app-specific password, and team id, for notarization |

With these set, the "damaged app" warning and the `xattr` step go away.

## Windows (Authenticode)

You need a code-signing certificate as a .pfx file (OV or EV from a CA such as DigiCert or Sectigo).

| Secret | Value |
|---|---|
| `WINDOWS_CERTIFICATE` | the .pfx, base64 (`[Convert]::ToBase64String([IO.File]::ReadAllBytes("cert.pfx"))`) |
| `WINDOWS_CERTIFICATE_PASSWORD` | its password |

The installer, the app and the standalone CLI are signed and timestamped. EV certificates on a hardware token, or cloud HSMs such as Azure Trusted Signing, need a custom `signCommand` instead. See Tauri's Windows signing guide.

## Linux

`.deb` and `.AppImage` are not code-signed. The AppImage updates itself through the same `latest.json`.

## Checking a build

The "Release config" step in each CI job prints what is on, e.g. `version 0.1.42; auto-update, windows signing`.
