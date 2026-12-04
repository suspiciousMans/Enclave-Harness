# Installing Enclave Harness

There are two things to install, and only two: the **desktop app** and the **CLI**. Both are on the [releases page](https://github.com/suspiciousMans/Enclave-Harness/releases) (use the newest release; each release is built from `main`). There is no web version and no VS Code extension.

## Desktop app

| System | File |
|---|---|
| Windows | `Enclave_<version>_x64-setup.exe` (or the `.msi`) |
| macOS, Apple silicon | `Enclave_<version>_aarch64.dmg` |
| macOS, Intel | `Enclave_<version>_x64.dmg` |
| Linux | `Enclave_<version>_amd64.AppImage` or `.deb` |

Windows: run the `.exe`. Builds are not code-signed yet, so Windows SmartScreen may ask you to choose "More info" then "Run anyway". It installs per user, with no admin rights, and adds a Start menu entry called **Enclave**.

## CLI

**Installing the desktop app also gives you the CLI.** The first time the app starts it puts `enclave` in your own bin folder (Windows: `%LOCALAPPDATA%\Enclave\bin`, added to your user PATH; macOS and Linux: a link at `~/.local/bin/enclave`), and refreshes it when the app updates. Open a **new** terminal afterwards, then run `enclave --version`. On macOS, add `~/.local/bin` to your PATH if it is not there already. Set `ENCLAVE_NO_CLI_INSTALL=1` to turn this off.

To install only the CLI, or if that did not work, download the file for your system from the same release and put it on your PATH as `enclave` (`enclave.exe` on Windows):

| System | File |
|---|---|
| Windows | `enclave-cli-x86_64-pc-windows-msvc.exe` |
| macOS, Apple silicon | `enclave-cli-aarch64-apple-darwin` |
| macOS, Intel | `enclave-cli-x86_64-apple-darwin` |
| Linux | `enclave-cli-x86_64-unknown-linux-gnu` |
| Linux arm64 (Jetson Nano, Raspberry Pi) | `enclave-cli-aarch64-unknown-linux-gnu` (needs glibc 2.17 or newer, so Ubuntu 18.04 works) |

On macOS and Linux also run `chmod +x enclave`. Check it with `enclave --version`.

## A model

Either one local model (install [Ollama](https://ollama.com), then `ollama pull <model>`) or an API key: `enclave config set-key ANTHROPIC_API_KEY <key>` (also `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `NVIDIA_API_KEY`). The app has the same settings in Settings.

## Building from source (developers only)

See the README: `npm install`, then `npm run build -w @enclave/core && npm run build -w @enclave/cli`. The desktop app additionally needs Rust, Bun and the Tauri prerequisites.
