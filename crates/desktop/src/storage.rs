//! Library-folder access on Android.
//!
//! The library is scanned by `mp_core::library` with plain filesystem walks,
//! and files are opened by path (`tauri-plugin-fs`'s `readFile`). Android's
//! scoped storage only allows that with the "All files access" special
//! permission (`MANAGE_EXTERNAL_STORAGE`), which is fine for a sideloaded APK
//! (Google Play restricts it to file-manager-like apps). With it granted, a
//! folder picked through the system's document-tree picker can be turned back
//! into an ordinary `/storage/...` path, and everything downstream works as on
//! desktop.
//!
//! `tauri-plugin-dialog` has no folder picker on Android, so the Kotlin side
//! (`StoragePlugin.kt`, in the generated Android project's app module) does
//! both the permission request and the picking. On desktop these commands are
//! trivial: access is always granted, and the frontend uses the dialog plugin
//! to pick a folder instead.

#[cfg(target_os = "android")]
pub use android::*;
#[cfg(not(target_os = "android"))]
pub use other::*;

#[cfg(target_os = "android")]
mod android {
    use serde::Deserialize;
    use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
    use tauri::{AppHandle, Manager, Runtime, Wry};

    struct Storage(PluginHandle<Wry>);

    pub fn init() -> TauriPlugin<Wry> {
        Builder::new("lyrica-storage")
            .setup(|app, api| {
                let handle = api.register_android_plugin("org.hawawa.lyrica", "StoragePlugin")?;
                app.manage(Storage(handle));
                Ok(())
            })
            .build()
    }

    #[derive(Deserialize)]
    struct Granted {
        granted: bool,
    }

    #[derive(Deserialize)]
    struct Picked {
        path: Option<String>,
    }

    /// `run_mobile_plugin` blocks until the Kotlin side resolves — for the
    /// picker and the settings screen that's as long as the user takes — so
    /// it runs on the blocking pool.
    async fn run<R: Runtime, T: serde::de::DeserializeOwned + Send + 'static>(
        app: AppHandle<R>,
        command: &'static str,
        args: serde_json::Value,
    ) -> Result<T, String> {
        tauri::async_runtime::spawn_blocking(move || {
            app.state::<Storage>()
                .0
                .run_mobile_plugin::<T>(command, args)
                .map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| e.to_string())?
    }

    #[tauri::command]
    pub async fn has_all_files_access(app: AppHandle) -> Result<bool, String> {
        Ok(
            run::<_, Granted>(app, "hasAllFilesAccess", serde_json::Value::Null)
                .await?
                .granted,
        )
    }

    /// Opens the system settings page for Lyrica's "All files access" and
    /// reports whether it was granted once the user comes back.
    #[tauri::command]
    pub async fn request_all_files_access(app: AppHandle) -> Result<bool, String> {
        Ok(
            run::<_, Granted>(app, "requestAllFilesAccess", serde_json::Value::Null)
                .await?
                .granted,
        )
    }

    /// A folder picked by the user, as a filesystem path, or `None` if they
    /// cancelled. Errors for folders that have no path (e.g. a cloud provider).
    /// The picker opens at `start_path` (the current library folder) if given,
    /// else Documents.
    #[tauri::command]
    pub async fn pick_folder(
        app: AppHandle,
        start_path: Option<String>,
    ) -> Result<Option<String>, String> {
        let args = serde_json::json!({ "startPath": start_path });
        Ok(run::<_, Picked>(app, "pickFolder", args).await?.path)
    }
}

#[cfg(not(target_os = "android"))]
mod other {
    #[tauri::command]
    pub fn has_all_files_access() -> bool {
        true
    }

    #[tauri::command]
    pub fn request_all_files_access() -> bool {
        true
    }

    #[tauri::command]
    pub fn pick_folder(start_path: Option<String>) -> Result<Option<String>, String> {
        let _ = start_path;
        Err("pick_folder is Android-only; use the dialog plugin".into())
    }
}
