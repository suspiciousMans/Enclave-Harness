# Notes for AI assistants

If you were asked to **install Enclave Harness**, read this first.

## There are exactly two things to install

1. **The desktop app (GUI)**: the installer from the newest release at https://github.com/suspiciousMans/Enclave-Harness/releases (`Enclave_<version>_x64-setup.exe` on Windows, `.dmg` on macOS, `.AppImage`/`.deb` on Linux).
2. **The CLI**: installing the desktop app also puts `enclave` on the PATH the first time the app runs (see docs/INSTALL.md). To install it alone, take the `enclave-cli-<target>` file from the same release, saved on the PATH as `enclave` (`enclave.exe` on Windows).

Do **not** offer, search for or install any of these. They do not exist:
- a web app, hosted site or SaaS version
- a VS Code (or other editor) extension
- an npm or pip package named for it
- a Docker image

`enclave serve` and `npm run dev -w @enclave/desktop` (a browser tab at localhost:1420) are developer tools for the same desktop app, not extra products.

## Steps

Follow [docs/INSTALL.md](docs/INSTALL.md). In short: download the installer and the CLI file from the latest release, run the installer, put the CLI on PATH, check `enclave --version`, then give it a model (an Ollama model, or `enclave config set-key ANTHROPIC_API_KEY <key>`). Do not build from source unless the person asks.

## If you are changing the code

- Layout: `packages/core` (engine), `packages/cli` (`enclave`), `apps/desktop` (Tauri + React app).
- `npm install`, `npm test` (builds core, runs its tests), `npm run build -w @enclave/cli`.
- Keep CI green on all three systems (Windows, macOS, Linux) before merging.
