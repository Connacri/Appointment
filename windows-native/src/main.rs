#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

#[cfg(not(target_os = "windows"))]
compile_error!("Appointment Native is a Windows-only application.");

pub mod booking_mapper;
pub mod credential_vault;
pub mod database;
pub mod domain;
pub mod membership_event_builder;
pub mod membership_keys;
pub mod p2p;
pub mod p2p_discovery;
pub mod p2p_pake_session;
pub mod p2p_pake_wire;
pub mod p2p_server;
pub mod p2p_transport;
pub mod pake_enrollment;
pub mod supabase_auth;
pub mod supabase_sync;
mod win32;
mod winhttp;

fn main() {
    let data_dir = match application_data_dir() {
        Ok(path) => path,
        Err(error) => fail_startup("Local data directory initialization failed:", &error),
    };
    let database = match initialize_local_database(&data_dir) {
        Ok(database) => database,
        Err(error) => fail_startup("Local database initialization failed:", &error),
    };
    let node_id = match initialize_node_identity(&data_dir) {
        Ok(node_id) => node_id,
        Err(error) => fail_startup("LAN node identity initialization failed:", &error),
    };
    if let Err(error) = win32::run(database, node_id) {
        win32::show_error(&error);
        std::process::exit(1);
    }
}

const ACCESS_DENIED_HINT: &str = "Windows denied file or folder creation to this executable.\n\
Observed workaround: copy the .exe to a folder you control (for example C:\\Apps\\Appointment or %LOCALAPPDATA%\\Programs\\Appointment PMS), run Unblock-File on it, and start it from there instead of the Downloads folder.\n\
If it still fails, check Windows Security > Protection history, Controlled Folder Access and any endpoint-protection policy.";

fn is_access_denied(error: &str) -> bool {
    error.contains("(os error 5)") || error.contains("OS error code: Some(5)")
}

fn startup_diagnostics() -> String {
    let env = |name: &str| std::env::var(name).unwrap_or_else(|_| "<unset>".to_string());
    let executable = std::env::current_exe()
        .map(|path| path.display().to_string())
        .unwrap_or_else(|error| format!("<unavailable: {error}>"));
    let working_directory = std::env::current_dir()
        .map(|path| path.display().to_string())
        .unwrap_or_else(|error| format!("<unavailable: {error}>"));
    format!(
        "Executable: {executable}\nWorking directory: {working_directory}\nLOCALAPPDATA: {}\nTEMP: {}\nUser: {}\\{}\nVersion: {}",
        env("LOCALAPPDATA"),
        env("TEMP"),
        env("USERDOMAIN"),
        env("USERNAME"),
        env!("CARGO_PKG_VERSION"),
    )
}

fn write_startup_log(report: &str) -> Option<std::path::PathBuf> {
    use std::io::Write as _;

    let mut candidates = vec![std::env::temp_dir()];
    if let Ok(executable) = std::env::current_exe() {
        if let Some(parent) = executable.parent() {
            candidates.push(parent.to_path_buf());
        }
    }
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or(0);
    for directory in candidates {
        let path = directory.join("appointment-pms-startup.log");
        let written = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .and_then(|mut file| {
                writeln!(file, "--- unix time {timestamp} ---\n{report}\n")?;
                file.sync_all()
            });
        if written.is_ok() {
            return Some(path);
        }
    }
    None
}

fn fail_startup(stage: &str, error: &str) -> ! {
    let report = format!("{stage}\n{error}\n\n{}", startup_diagnostics());
    let log_path = write_startup_log(&report);
    let mut message = report;
    if is_access_denied(error) {
        message.push_str("\n\n");
        message.push_str(ACCESS_DENIED_HINT);
    }
    if let Some(path) = log_path {
        message.push_str(&format!("\n\nDiagnostic log: {}", path.display()));
    }
    win32::show_error(&message);
    std::process::exit(1);
}

fn describe_io_error(operation: &str, path: &std::path::Path, error: &std::io::Error) -> String {
    format!(
        "{operation}\nPath: {}\nError kind: {:?}\nOS error code: {:?}\nDetails: {error}",
        path.display(),
        error.kind(),
        error.raw_os_error()
    )
}

fn application_data_dir() -> Result<std::path::PathBuf, String> {
    let local_app_data = std::env::var_os("LOCALAPPDATA")
        .ok_or_else(|| "Windows LOCALAPPDATA environment variable is unavailable".to_string())?;
    let data_dir = std::path::PathBuf::from(local_app_data)
        .join("Connacri")
        .join("Appointment");
    std::fs::create_dir_all(&data_dir).map_err(|error| {
        describe_io_error("Cannot create local data directory.", &data_dir, &error)
    })?;
    let metadata = std::fs::metadata(&data_dir).map_err(|error| {
        describe_io_error("Cannot inspect local data directory.", &data_dir, &error)
    })?;
    if !metadata.is_dir() {
        return Err(format!(
            "Local data path exists but is not a directory: {}",
            data_dir.display()
        ));
    }
    Ok(data_dir)
}

/// Verify the actual filesystem operations SQLite needs without modifying an existing
/// database. In particular, never truncate, replace, delete, or silently relocate it.
fn verify_sqlite_filesystem_access(database_path: &std::path::Path) -> Result<(), String> {
    use std::fs::OpenOptions;

    let parent = database_path.parent().ok_or_else(|| {
        format!(
            "SQLite database path has no parent directory: {}",
            database_path.display()
        )
    })?;

    let parent_metadata = std::fs::metadata(parent).map_err(|error| {
        describe_io_error("Cannot inspect SQLite parent directory.", parent, &error)
    })?;
    if !parent_metadata.is_dir() {
        return Err(format!(
            "SQLite parent path is not a directory: {}",
            parent.display()
        ));
    }

    // Probe create/write/flush/delete in the exact directory. A successful PowerShell
    // probe in another directory is not evidence that SQLite's directory is writable.
    let probe_path = parent.join(format!(
        ".appointment-sqlite-probe-{}.tmp",
        uuid::Uuid::new_v4()
    ));
    let probe_result = (|| -> std::io::Result<()> {
        let mut probe = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&probe_path)?;
        use std::io::Write as _;
        probe.write_all(b"appointment-sqlite-access-check")?;
        probe.sync_all()?;
        drop(probe);
        std::fs::remove_file(&probe_path)?;
        Ok(())
    })();
    if let Err(error) = probe_result {
        let _ = std::fs::remove_file(&probe_path);
        return Err(describe_io_error(
            "SQLite parent directory does not allow create/write/flush/delete.",
            &probe_path,
            &error,
        ));
    }

    // Open/create without truncation. This detects ACL/read-only/invalid-file problems
    // before SQLite reports the less actionable SQLITE_CANTOPEN error.
    let database_file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(database_path)
        .map_err(|error| {
            describe_io_error(
                "Cannot open SQLite database file for read/write.",
                database_path,
                &error,
            )
        })?;
    let metadata = database_file.metadata().map_err(|error| {
        describe_io_error(
            "Cannot inspect SQLite database file.",
            database_path,
            &error,
        )
    })?;
    if !metadata.is_file() {
        return Err(format!(
            "SQLite database path is not a regular file: {}",
            database_path.display()
        ));
    }
    if metadata.permissions().readonly() {
        return Err(format!(
            "SQLite database file is marked read-only. No permissions were changed and no data was modified.\nPath: {}",
            database_path.display()
        ));
    }
    drop(database_file);

    // Existing WAL/SHM files must also be accessible. Missing sidecars are normal;
    // SQLite creates them itself when WAL mode is enabled.
    for suffix in ["-wal", "-shm"] {
        let mut sidecar_name = database_path.as_os_str().to_os_string();
        sidecar_name.push(suffix);
        let sidecar = std::path::PathBuf::from(sidecar_name);
        match std::fs::symlink_metadata(&sidecar) {
            Ok(_) => {
                OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(&sidecar)
                    .map_err(|error| {
                        describe_io_error(
                            "Cannot open existing SQLite sidecar for read/write.",
                            &sidecar,
                            &error,
                        )
                    })?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(describe_io_error(
                    "Cannot inspect existing SQLite sidecar.",
                    &sidecar,
                    &error,
                ));
            }
        }
    }

    Ok(())
}

fn initialize_local_database(data_dir: &std::path::Path) -> Result<database::PmsDatabase, String> {
    let database_path = data_dir.join("appointment.sqlite3");
    verify_sqlite_filesystem_access(&database_path)?;
    database::PmsDatabase::open(&database_path).map_err(|error| {
        format!(
            "SQLite opened the filesystem preflight successfully but database initialization failed.\nDatabase: {}\nSQLite error: {error}\nCheck Windows ACLs and access to the database -wal/-shm files. The existing database was not deleted or relocated.",
            database_path.display()
        )
    })
}

/// Persist an installation identity; it is public discovery metadata, not a credential.
fn initialize_node_identity(data_dir: &std::path::Path) -> Result<String, String> {
    use std::io::Write as _;

    let identity_path = data_dir.join("p2p-node-id");
    match std::fs::read_to_string(&identity_path) {
        Ok(value) => {
            let normalized = uuid::Uuid::parse_str(value.trim())
                .map_err(|_| "Stored P2P node identity is not a valid UUID.".to_string())?;
            return Ok(normalized.hyphenated().to_string());
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(describe_io_error(
                "Cannot read P2P node identity.",
                &identity_path,
                &error,
            ))
        }
    }

    let identity = uuid::Uuid::new_v4().hyphenated().to_string();
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&identity_path)
    {
        Ok(mut file) => {
            file.write_all(identity.as_bytes()).map_err(|error| {
                describe_io_error("Cannot persist P2P node identity.", &identity_path, &error)
            })?;
            file.sync_all().map_err(|error| {
                describe_io_error("Cannot flush P2P node identity.", &identity_path, &error)
            })?;
            Ok(identity)
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            let value = std::fs::read_to_string(&identity_path).map_err(|read_error| {
                describe_io_error(
                    "Cannot read concurrently created P2P identity.",
                    &identity_path,
                    &read_error,
                )
            })?;
            let normalized = uuid::Uuid::parse_str(value.trim())
                .map_err(|_| "Concurrently created P2P node identity is invalid.".to_string())?;
            Ok(normalized.hyphenated().to_string())
        }
        Err(error) => Err(describe_io_error(
            "Cannot create P2P node identity.",
            &identity_path,
            &error,
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sqlite_filesystem_preflight_creates_missing_database_without_truncating_existing_data() {
        let directory = tempfile::tempdir().unwrap();
        let database_path = directory.path().join("appointment.sqlite3");

        verify_sqlite_filesystem_access(&database_path).unwrap();
        assert!(database_path.is_file());

        std::fs::write(&database_path, b"existing database bytes").unwrap();
        verify_sqlite_filesystem_access(&database_path).unwrap();
        assert_eq!(
            std::fs::read(&database_path).unwrap(),
            b"existing database bytes"
        );
    }

    #[test]
    fn sqlite_filesystem_preflight_rejects_directory_as_database_file() {
        let directory = tempfile::tempdir().unwrap();
        let database_path = directory.path().join("appointment.sqlite3");
        std::fs::create_dir(&database_path).unwrap();

        let error = verify_sqlite_filesystem_access(&database_path).unwrap_err();
        assert!(error.contains("Cannot open SQLite database file"));
        assert!(error.contains("appointment.sqlite3"));
    }

    #[test]
    fn sqlite_filesystem_preflight_rejects_unopenable_existing_sidecar() {
        let directory = tempfile::tempdir().unwrap();
        let database_path = directory.path().join("appointment.sqlite3");
        std::fs::write(&database_path, b"existing database").unwrap();
        let wal_path = directory.path().join("appointment.sqlite3-wal");
        std::fs::create_dir(&wal_path).unwrap();

        let error = verify_sqlite_filesystem_access(&database_path).unwrap_err();
        assert!(error.contains("Cannot open existing SQLite sidecar"));
        assert!(error.contains("appointment.sqlite3-wal"));
    }

    #[test]
    fn p2p_installation_identity_is_stable_across_initializations() {
        let directory = tempfile::tempdir().unwrap();
        let first = initialize_node_identity(directory.path()).unwrap();
        let second = initialize_node_identity(directory.path()).unwrap();

        assert_eq!(first, second);
        assert_eq!(
            uuid::Uuid::parse_str(&first)
                .unwrap()
                .hyphenated()
                .to_string(),
            first
        );
    }

    #[test]
    fn access_denied_is_detected_in_both_error_formats() {
        assert!(is_access_denied(
            "Cannot create local data directory: Access denied. (os error 5)"
        ));
        assert!(is_access_denied(
            "Error kind: PermissionDenied\nOS error code: Some(5)"
        ));
        assert!(!is_access_denied("unable to open database file"));
        assert!(!is_access_denied("os error 50"));
    }

    #[test]
    fn startup_diagnostics_reports_executable_and_version() {
        let diagnostics = startup_diagnostics();
        assert!(diagnostics.contains("Executable:"));
        assert!(diagnostics.contains("LOCALAPPDATA:"));
        assert!(diagnostics.contains(env!("CARGO_PKG_VERSION")));
    }

    #[test]
    fn local_database_initialization_reports_path_when_file_cannot_be_opened() {
        let directory = tempfile::tempdir().unwrap();
        let database_path = directory.path().join("appointment.sqlite3");
        std::fs::create_dir(&database_path).unwrap();

        let error = match initialize_local_database(directory.path()) {
            Ok(_) => panic!("a directory cannot be used as the SQLite database file"),
            Err(error) => error,
        };
        assert!(error.contains("appointment.sqlite3"));
        assert!(error.contains("Cannot open SQLite database file"));
    }

    #[test]
    fn database_open_uses_wal_mode_on_a_writable_directory() {
        let directory = tempfile::tempdir().unwrap();
        let database_path = directory.path().join("appointment.sqlite3");
        let _database = database::PmsDatabase::open(&database_path).unwrap();

        let connection = rusqlite::Connection::open(&database_path).unwrap();
        let journal_mode: String = connection
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        assert_eq!(journal_mode.to_ascii_lowercase(), "wal");
    }
}
