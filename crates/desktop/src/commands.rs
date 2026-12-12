use std::borrow::Cow;

use mp_core::api::{self, ImportTimelineResponse, StaffSystem};
use mp_core::audio::midi_events::{MidiStream, TempoMapEntry};
use mp_core::library::{LibraryEntry, LibrarySettings, PinnedFile};
use mp_core::markers::{Marker, MarkerKind, MarkerPosition};
use mp_core::pdf_calibration::{CalibrationPoint, PdfTempo};
use mp_core::pieces::Piece;
use mp_core::rating::KnowledgeLevel;
use mp_core::recent_files::RecentFile;
use mp_core::timeline::Positions;
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Manager, State};

use crate::audio_state::AudioState;

/// Markers are persisted under Tauri's own app-data directory (not committed
/// to git, survives app updates) — see `mp_core::sidecar`'s module docs for
/// why this is keyed by content hash rather than a path next to the file.
fn markers_base_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

/// The bytes of a command invoked with a bare `Uint8Array` as its payload
/// (`invokeBytes` in `web/src/api-client.ts`). They arrive as the raw request
/// body rather than a JSON number array, which for a PDF of tens of MB is
/// seconds of serialising on both sides. If the webview fell back to Tauri's
/// postMessage IPC, the same bytes arrive as a JSON array instead.
fn payload_bytes<'a>(request: &'a Request<'_>) -> Result<Cow<'a, [u8]>, String> {
    match request.body() {
        InvokeBody::Raw(bytes) => Ok(Cow::Borrowed(bytes)),
        InvokeBody::Json(value) => serde_json::from_value::<Vec<u8>>(value.clone())
            .map(Cow::Owned)
            .map_err(|e| format!("expected a binary payload: {e}")),
    }
}

/// Raw bytes in, raw bytes out (an `ArrayBuffer` on the JS side) — a whole
/// score is hundreds of KB.
#[tauri::command]
pub fn adapt_score_for_engine(request: Request<'_>) -> Result<tauri::ipc::Response, String> {
    let bytes = payload_bytes(&request)?.into_owned();
    Ok(tauri::ipc::Response::new(api::adapt_score_for_engine(
        bytes,
    )))
}

/// The header carrying `relayout_score`'s options: their JSON, percent-encoded
/// (`encodeURIComponent` — a header value is ASCII, a title often isn't).
const RELAYOUT_OPTIONS_HEADER: &str = "lyrica-relayout-options";

/// Same raw binary transport as `adapt_score_for_engine`; the options ride in
/// a header (`RELAYOUT_OPTIONS_HEADER`), since the body is the score. No
/// header means the defaults (no wide page, no title).
#[tauri::command]
pub fn relayout_score(request: Request<'_>) -> Result<tauri::ipc::Response, String> {
    let options = match request.headers().get(RELAYOUT_OPTIONS_HEADER) {
        Some(value) => {
            let json = percent_decode(value.to_str().map_err(|e| e.to_string())?)?;
            serde_json::from_str::<api::RelayoutOptions>(&json)
                .map_err(|e| format!("bad relayout options: {e}"))?
        }
        None => api::RelayoutOptions::default(),
    };
    let bytes = payload_bytes(&request)?.into_owned();
    Ok(tauri::ipc::Response::new(api::relayout_score(
        bytes, &options,
    )))
}

/// Undoes `encodeURIComponent`.
fn percent_decode(text: &str) -> Result<String, String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = text.get(i + 1..i + 3).ok_or("truncated percent-escape")?;
            out.push(u8::from_str_radix(hex, 16).map_err(|e| e.to_string())?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn import_timeline(
    positions: Positions,
    midi_bytes: Vec<u8>,
    score_bytes: Option<Vec<u8>>,
) -> Result<ImportTimelineResponse, String> {
    api::import_timeline(api::ImportTimelineRequest {
        positions,
        midi_bytes,
        score_bytes,
    })
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn load_midi(audio: State<AudioState>, request: Request<'_>) -> Result<(), String> {
    audio.load_midi(&payload_bytes(&request)?)
}

/// PDF mode: loads a calibration-derived tempo map for
/// metronome-only "playback" (no note data — see `AudioState::load_tempo_map`'s
/// docs for why this is safe to drive through the same `play`/`stop`/
/// `set_loop_region` commands as `.mscz` MIDI playback).
#[tauri::command]
pub fn load_tempo_map(audio: State<AudioState>, tempo_map: Vec<TempoMapEntry>, duration_ms: f64) {
    audio.load_tempo_map(tempo_map, duration_ms)
}

#[tauri::command]
pub fn play(audio: State<AudioState>, play_loop: bool) -> Result<(), String> {
    audio.play(play_loop)
}

#[tauri::command]
pub fn stop(audio: State<AudioState>) {
    audio.stop()
}

#[tauri::command]
pub fn pause(audio: State<AudioState>) {
    audio.pause()
}

#[tauri::command]
pub fn resume(audio: State<AudioState>) -> Result<(), String> {
    audio.resume()
}

#[tauri::command]
pub fn seek(audio: State<AudioState>, target_ms: f64) {
    audio.seek(target_ms)
}

#[tauri::command]
pub fn set_speed(audio: State<AudioState>, speed: f64) {
    audio.set_speed(speed)
}

/// `region` is `(loop_start_ms, loop_end_ms)`; `None` clears the loop (so
/// playback runs to the end rather than wrapping).
#[tauri::command]
pub fn set_loop_region(audio: State<AudioState>, region: Option<(f64, f64)>) {
    audio.set_loop_region(region)
}

/// `tracks[i]` says whether MIDI track `i` (one per staff) may sound notes;
/// `None` plays every track.
#[tauri::command]
pub fn set_enabled_tracks(audio: State<AudioState>, tracks: Option<Vec<bool>>) {
    audio.set_enabled_tracks(tracks)
}

/// Silences the notes of these `(track, channel)` streams — the chord-symbol
/// streams `import_timeline` reports, while chord playback is off. An empty
/// list silences nothing.
#[tauri::command]
pub fn set_muted_streams(audio: State<AudioState>, streams: Vec<MidiStream>) {
    audio.set_muted_streams(streams)
}

#[tauri::command]
pub fn set_metronome_enabled(audio: State<AudioState>, enabled: bool) {
    audio.set_metronome_enabled(enabled)
}

/// `volume` is 0.0 (silent) to 1.0.
#[tauri::command]
pub fn set_metronome_volume(audio: State<AudioState>, volume: f32) {
    audio.set_metronome_volume(volume)
}

#[tauri::command]
pub fn playback_position(audio: State<AudioState>) -> f64 {
    audio.position_secs()
}

#[tauri::command]
pub fn list_markers(app: AppHandle, file_hash: String) -> Result<Vec<Marker>, String> {
    let base_dir = markers_base_dir(&app)?;
    api::list_markers(&base_dir, &file_hash).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn add_marker(
    app: AppHandle,
    file_hash: String,
    kind: MarkerKind,
    position: MarkerPosition,
    text: String,
) -> Result<Vec<Marker>, String> {
    let base_dir = markers_base_dir(&app)?;
    api::add_marker(&base_dir, &file_hash, kind, position, text).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn update_marker(
    app: AppHandle,
    file_hash: String,
    marker_id: String,
    text: String,
    position: Option<MarkerPosition>,
) -> Result<Vec<Marker>, String> {
    let base_dir = markers_base_dir(&app)?;
    api::update_marker(&base_dir, &file_hash, &marker_id, text, position).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_marker(
    app: AppHandle,
    file_hash: String,
    marker_id: String,
) -> Result<Vec<Marker>, String> {
    let base_dir = markers_base_dir(&app)?;
    api::delete_marker(&base_dir, &file_hash, &marker_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn detect_pieces(request: Request<'_>) -> Result<Vec<Piece>, String> {
    api::detect_pieces(&payload_bytes(&request)?).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_knowledge_level(
    app: AppHandle,
    file_hash: String,
) -> Result<Option<KnowledgeLevel>, String> {
    let base_dir = markers_base_dir(&app)?;
    api::get_knowledge_level(&base_dir, &file_hash).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_knowledge_level(
    app: AppHandle,
    file_hash: String,
    level: Option<KnowledgeLevel>,
) -> Result<Option<KnowledgeLevel>, String> {
    let base_dir = markers_base_dir(&app)?;
    api::set_knowledge_level(&base_dir, &file_hash, level).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_knowledge_levels(
    app: AppHandle,
    file_hashes: Vec<String>,
) -> Result<std::collections::HashMap<String, KnowledgeLevel>, String> {
    let base_dir = markers_base_dir(&app)?;
    api::get_knowledge_levels(&base_dir, &file_hashes).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_recent_files(app: AppHandle) -> Result<Vec<RecentFile>, String> {
    let base_dir = markers_base_dir(&app)?;
    api::list_recent_files(&base_dir).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn record_recent_file(
    app: AppHandle,
    path: String,
    file_hash: String,
    title: String,
) -> Result<Vec<RecentFile>, String> {
    let base_dir = markers_base_dir(&app)?;
    api::record_recent_file(&base_dir, path, file_hash, title).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_library_settings(app: AppHandle) -> Result<LibrarySettings, String> {
    let base_dir = markers_base_dir(&app)?;
    api::get_library_settings(&base_dir).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_root_folder(
    app: AppHandle,
    root_folder: Option<String>,
) -> Result<LibrarySettings, String> {
    let base_dir = markers_base_dir(&app)?;
    api::set_root_folder(&base_dir, root_folder).map_err(|e| e.to_string())
}

/// Async + `spawn_blocking`: a sync command runs on the main thread, and the
/// library is rescanned in the background every few seconds, so a big folder
/// walk must never stall the UI.
#[tauri::command]
pub async fn scan_library(root: String) -> Result<Vec<LibraryEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || api::scan_library(std::path::Path::new(&root)))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_pinned_files(app: AppHandle) -> Result<Vec<PinnedFile>, String> {
    let base_dir = markers_base_dir(&app)?;
    api::list_pinned_files(&base_dir).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pin_file(
    app: AppHandle,
    path: String,
    file_hash: String,
    title: String,
) -> Result<Vec<PinnedFile>, String> {
    let base_dir = markers_base_dir(&app)?;
    api::pin_file(&base_dir, path, file_hash, title).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn unpin_file(app: AppHandle, file_hash: String) -> Result<Vec<PinnedFile>, String> {
    let base_dir = markers_base_dir(&app)?;
    api::unpin_file(&base_dir, &file_hash).map_err(|e| e.to_string())
}

/// The stable content-hash key (blake3) every sidecar — markers, ratings,
/// calibration, pins — is stored under, for any file kind.
#[tauri::command]
pub fn hash_bytes(request: Request<'_>) -> Result<String, String> {
    Ok(api::hash_bytes(&payload_bytes(&request)?))
}

#[tauri::command]
pub fn list_calibration_points(
    app: AppHandle,
    file_hash: String,
) -> Result<Vec<CalibrationPoint>, String> {
    let base_dir = markers_base_dir(&app)?;
    api::list_calibration_points(&base_dir, &file_hash).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_calibration_points(
    app: AppHandle,
    file_hash: String,
    points: Vec<CalibrationPoint>,
) -> Result<Vec<CalibrationPoint>, String> {
    let base_dir = markers_base_dir(&app)?;
    api::save_calibration_points(&base_dir, &file_hash, points).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_pdf_tempo(app: AppHandle, file_hash: String) -> Result<PdfTempo, String> {
    let base_dir = markers_base_dir(&app)?;
    api::get_pdf_tempo(&base_dir, &file_hash).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_pdf_tempo(
    app: AppHandle,
    file_hash: String,
    tempo: PdfTempo,
) -> Result<PdfTempo, String> {
    let base_dir = markers_base_dir(&app)?;
    api::save_pdf_tempo(&base_dir, &file_hash, tempo).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pdf_tempo_map(points: Vec<CalibrationPoint>, numerator: u8) -> Vec<TempoMapEntry> {
    api::pdf_tempo_map(&points, numerator)
}

/// Optional CV barline-detection assist (see `api::detect_barlines`'s docs).
#[tauri::command]
pub fn detect_barlines(request: Request<'_>) -> Result<Vec<StaffSystem>, String> {
    api::detect_barlines(&payload_bytes(&request)?).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::percent_decode;

    #[test]
    fn percent_decode_undoes_encode_uri_component() {
        // encodeURIComponent('{"title":"紅 & 魂"}')
        assert_eq!(
            percent_decode("%7B%22title%22%3A%22%E7%B4%85%20%26%20%E9%AD%82%22%7D").unwrap(),
            r#"{"title":"紅 & 魂"}"#
        );
        assert!(percent_decode("%E7%B4").is_err());
        assert!(percent_decode("%4").is_err());
    }
}
