//! Puts the `enclave` command line on the PATH when the desktop app starts.
//!
//! The CLI and the engine sidecar are the same program, so the installer already carries it. Each
//! launch makes sure `enclave` in the user's own bin folder is the copy that came with this version,
//! and (on Windows) that the folder is on the user's PATH. Nothing needs admin rights; it is skipped
//! when `ENCLAVE_NO_CLI_INSTALL` is set, and any failure is logged and ignored.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// What a call did, for the log.
#[derive(Debug, PartialEq)]
pub enum Outcome {
    Installed,
    UpToDate,
}

fn same_file(a: &Path, b: &Path) -> bool {
    match (fs::metadata(a), fs::metadata(b)) {
        (Ok(x), Ok(y)) => x.len() == y.len() && x.modified().ok() == y.modified().ok(),
        _ => false,
    }
}

/// Windows: copy the sidecar to `<bin>/enclave.exe` unless that copy is already this one.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn install_copy(sidecar: &Path, bin_dir: &Path) -> io::Result<Outcome> {
    fs::create_dir_all(bin_dir)?;
    let name = if cfg!(windows) { "enclave.exe" } else { "enclave" };
    let dest = bin_dir.join(name);
    if same_file(sidecar, &dest) {
        return Ok(Outcome::UpToDate);
    }
    // Copy beside it and rename, so a running `enclave` is replaced rather than half-written.
    let tmp = bin_dir.join(format!("{name}.new"));
    fs::copy(sidecar, &tmp)?;
    if dest.exists() {
        let old = bin_dir.join(format!("{name}.old"));
        let _ = fs::remove_file(&old);
        // A running exe cannot be overwritten on Windows but can be renamed away.
        fs::rename(&dest, &old)?;
        let _ = fs::remove_file(&old);
    }
    fs::rename(&tmp, &dest)?;
    // Keep the source's modified time so the next launch sees "same file".
    if let Ok(t) = fs::metadata(sidecar).and_then(|m| m.modified()) {
        if let Ok(f) = fs::OpenOptions::new().write(true).open(&dest) {
            let _ = f.set_modified(t);
        }
    }
    Ok(Outcome::Installed)
}

/// macOS and Linux: `<bin>/enclave` links to the sidecar, repointed when the app moves or updates.
#[cfg(unix)]
pub fn install_link(sidecar: &Path, bin_dir: &Path) -> io::Result<Outcome> {
    fs::create_dir_all(bin_dir)?;
    let dest = bin_dir.join("enclave");
    if let Ok(current) = fs::read_link(&dest) {
        if current == sidecar {
            return Ok(Outcome::UpToDate);
        }
    } else if dest.exists() {
        // A real file the person put there: never replace it.
        return Err(io::Error::new(io::ErrorKind::AlreadyExists, format!("{} already exists and is not a link", dest.display())));
    }
    let _ = fs::remove_file(&dest);
    std::os::unix::fs::symlink(sidecar, &dest)?;
    Ok(Outcome::Installed)
}

/// Where the sidecar sits: next to the app's own executable, without the target suffix.
fn sidecar_path() -> Option<PathBuf> {
    let dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let p = dir.join(if cfg!(windows) { "enclave-engine.exe" } else { "enclave-engine" });
    p.is_file().then_some(p)
}

#[cfg(windows)]
fn add_to_user_path(dir: &Path) {
    use std::os::windows::process::CommandExt;
    // Appends only when absent, and goes through .NET so other programs are told the PATH changed.
    let script = format!(
        "$d='{}'; $p=[Environment]::GetEnvironmentVariable('Path','User'); if ($null -eq $p) {{ $p='' }}; \
         if (-not (($p -split ';') -contains $d)) {{ [Environment]::SetEnvironmentVariable('Path', ($p.TrimEnd(';') + ';' + $d).TrimStart(';'), 'User') }}",
        dir.display().to_string().replace('\'', "''")
    );
    let _ = std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .creation_flags(0x0800_0000) // no console window
        .status();
}

/// Called once at startup, off the main thread.
pub fn ensure_cli() {
    if std::env::var_os("ENCLAVE_NO_CLI_INSTALL").is_some() {
        return;
    }
    let Some(sidecar) = sidecar_path() else { return };
    #[cfg(windows)]
    {
        let Some(base) = std::env::var_os("LOCALAPPDATA") else { return };
        let bin = PathBuf::from(base).join("Enclave").join("bin");
        match install_copy(&sidecar, &bin) {
            Ok(Outcome::Installed) => {
                add_to_user_path(&bin);
                eprintln!("enclave command installed in {}", bin.display());
            }
            Ok(Outcome::UpToDate) => add_to_user_path(&bin),
            Err(e) => eprintln!("enclave command not installed: {e}"),
        }
    }
    #[cfg(unix)]
    {
        let Some(home) = dirs::home_dir() else { return };
        // An AppImage runs from a mount that vanishes when the app closes, so a link into it would
        // dangle. Keep a copy of the engine in the user's data folder and link to that instead.
        let sidecar = if std::env::var_os("APPIMAGE").is_some() {
            let keep = home.join(".local").join("share").join("enclave").join("engine");
            match install_copy(&sidecar, &keep) {
                Ok(_) => keep.join("enclave"),
                Err(e) => {
                    eprintln!("enclave command not installed: {e}");
                    return;
                }
            }
        } else {
            sidecar
        };
        match install_link(&sidecar, &home.join(".local").join("bin")) {
            Ok(Outcome::Installed) => eprintln!("enclave command linked in ~/.local/bin"),
            Ok(Outcome::UpToDate) => {}
            Err(e) => eprintln!("enclave command not installed: {e}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("enclave-cli-install-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn copies_then_reports_up_to_date_then_replaces_a_newer_sidecar() {
        let d = tmp("copy");
        let sidecar = d.join("enclave-engine");
        fs::write(&sidecar, b"one").unwrap();
        let bin = d.join("bin");
        assert_eq!(install_copy(&sidecar, &bin).unwrap(), Outcome::Installed);
        let dest = bin.join(if cfg!(windows) { "enclave.exe" } else { "enclave" });
        assert_eq!(fs::read(&dest).unwrap(), b"one");
        assert_eq!(install_copy(&sidecar, &bin).unwrap(), Outcome::UpToDate);
        fs::write(&sidecar, b"two-longer").unwrap();
        assert_eq!(install_copy(&sidecar, &bin).unwrap(), Outcome::Installed);
        assert_eq!(fs::read(&dest).unwrap(), b"two-longer");
        assert!(!bin.join("enclave.new").exists() && !bin.join("enclave.exe.new").exists());
    }

    #[cfg(unix)]
    #[test]
    fn links_repoints_and_never_replaces_a_real_file() {
        let d = tmp("link");
        let a = d.join("a");
        let b = d.join("b");
        fs::write(&a, b"a").unwrap();
        fs::write(&b, b"b").unwrap();
        let bin = d.join("bin");
        assert_eq!(install_link(&a, &bin).unwrap(), Outcome::Installed);
        assert_eq!(install_link(&a, &bin).unwrap(), Outcome::UpToDate);
        assert_eq!(install_link(&b, &bin).unwrap(), Outcome::Installed);
        assert_eq!(fs::read_link(bin.join("enclave")).unwrap(), b);
        let real = tmp("real").join("bin");
        fs::create_dir_all(&real).unwrap();
        fs::write(real.join("enclave"), b"mine").unwrap();
        assert!(install_link(&a, &real).is_err());
        assert_eq!(fs::read(real.join("enclave")).unwrap(), b"mine");
    }
}
