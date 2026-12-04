package org.hawawa.lyrica

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.Settings
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

/**
 * Library-folder access for the Rust side (`crates/desktop/src/storage.rs`):
 * the "All files access" permission, so the library can be scanned and read
 * by plain filesystem paths, and a folder picker that returns such a path.
 */
private const val EXTERNAL_STORAGE_AUTHORITY = "com.android.externalstorage.documents"

@TauriPlugin
class StoragePlugin(private val activity: Activity) : Plugin(activity) {

  private fun granted(): Boolean =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      Environment.isExternalStorageManager()
    } else {
      activity.checkSelfPermission(Manifest.permission.READ_EXTERNAL_STORAGE) ==
        PackageManager.PERMISSION_GRANTED
    }

  private fun resolveGranted(invoke: Invoke) {
    val ret = JSObject()
    ret.put("granted", granted())
    invoke.resolve(ret)
  }

  @Command
  fun hasAllFilesAccess(invoke: Invoke) = resolveGranted(invoke)

  @Command
  fun requestAllFilesAccess(invoke: Invoke) {
    if (granted()) return resolveGranted(invoke)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      val intent = Intent(
        Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
        Uri.parse("package:${activity.packageName}")
      )
      startActivityForResult(invoke, intent, "allFilesAccessResult")
    } else {
      // Pre-Android 11: the ordinary runtime permission. The answer arrives
      // asynchronously; report the current state and let the caller retry.
      activity.requestPermissions(arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE), 0)
      resolveGranted(invoke)
    }
  }

  @ActivityCallback
  fun allFilesAccessResult(invoke: Invoke, result: ActivityResult) = resolveGranted(invoke)

  @InvokeArg
  class PickFolderArgs {
    var startPath: String? = null
  }

  @Command
  fun pickFolder(invoke: Invoke) {
    val args = invoke.parseArgs(PickFolderArgs::class.java)
    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
    // The picker otherwise opens at the storage root, which Android won't let
    // apps pick ("Can't use this folder"). Start in the current library folder
    // if there is one, else Documents.
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val docId = args.startPath?.let { pathToDocId(it) } ?: "primary:${Environment.DIRECTORY_DOCUMENTS}"
      intent.putExtra(
        DocumentsContract.EXTRA_INITIAL_URI,
        DocumentsContract.buildDocumentUri(EXTERNAL_STORAGE_AUTHORITY, docId)
      )
    }
    startActivityForResult(invoke, intent, "pickFolderResult")
  }

  /** Inverse of [treeUriToPath]: `/storage/emulated/0/Music` -> `primary:Music`. */
  private fun pathToDocId(path: String): String? {
    val primary = Environment.getExternalStorageDirectory().absolutePath
    if (path == primary || path.startsWith("$primary/")) {
      return "primary:" + path.removePrefix(primary).trimStart('/')
    }
    val m = Regex("^/storage/([^/]+)(?:/(.*))?$").find(path) ?: return null
    return m.groupValues[1] + ":" + m.groupValues[2]
  }

  @ActivityCallback
  fun pickFolderResult(invoke: Invoke, result: ActivityResult) {
    val uri = result.data?.data
    val ret = JSObject()
    if (result.resultCode != Activity.RESULT_OK || uri == null) {
      ret.put("path", null)
      invoke.resolve(ret)
      return
    }
    val path = treeUriToPath(uri)
    if (path == null) {
      invoke.reject("This folder isn't on the device's storage; pick a folder on internal storage or an SD card.")
      return
    }
    ret.put("path", path)
    invoke.resolve(ret)
  }

  /**
   * `content://com.android.externalstorage.documents/tree/primary:Music/Sheets`
   * -> `/storage/emulated/0/Music/Sheets`; an SD card's volume id
   * (`1234-ABCD:Sheets`) maps to `/storage/1234-ABCD/Sheets`. Other providers
   * (Drive, Downloads' virtual roots, ...) have no path.
   */
  private fun treeUriToPath(uri: Uri): String? {
    if (uri.authority != EXTERNAL_STORAGE_AUTHORITY) return null
    val docId = DocumentsContract.getTreeDocumentId(uri)
    val volume = docId.substringBefore(':')
    val rel = docId.substringAfter(':', "")
    val root = if (volume.equals("primary", ignoreCase = true)) {
      Environment.getExternalStorageDirectory().absolutePath
    } else {
      "/storage/$volume"
    }
    return if (rel.isEmpty()) root else "$root/$rel"
  }
}
