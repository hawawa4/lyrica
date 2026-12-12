//! The single shared request/response shape both shells (desktop/Tauri and
//! server/axum) adapt. Desktop wraps these in `#[tauri::command]`, server
//! wraps them in REST routes — neither shell duplicates business logic.

use std::io::Cursor;
use std::path::Path;

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::audio::midi_events::{self, MidiStream, TempoMapEntry};
use crate::chord_symbols;
use crate::engine_compat;
use crate::library::{self, LibraryEntry, LibraryError, LibrarySettings, PinnedFile};
use crate::markers::{self, Marker, MarkerError, MarkerKind, MarkerPosition};
use crate::measure_layout;
use crate::mscz::{self, MsczError};
use crate::omr::{self, MeasureBox, OmrError, OmrProgress};
use crate::page_layout;
pub use crate::page_layout::RelayoutOptions;
use crate::pdf_calibration::{self, CalibrationPoint, PdfTempo};
use crate::pieces::{self, Piece, PiecesError};
use crate::rating::{self, KnowledgeLevel};
use crate::recent_files::{self, RecentFile, RecentFilesError};
use crate::sidecar::SidecarError;
use crate::staff_layout::{self, StaffRole};
use crate::timeline::{self, Positions, Timeline, TimelineError};
pub use cv_barline::{CvBarlineError, StaffSystem};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpenFileRequest {
    /// Raw bytes of the dropped/selected .mscz file. The desktop shell reads
    /// these via tauri-plugin-fs from a dropped path; the web/server shell
    /// reads them client-side from a File/DataTransfer object.
    pub bytes: Vec<u8>,
    pub original_filename: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpenFileResponse {
    pub file_hash: String,
    pub mscz_version: String,
    /// `mscz_version`'s major version is below MS4 — the JS layer must
    /// confirm with the user, then call `saveMsc('mscz')`, before using the
    /// score any further.
    pub needs_upgrade: bool,
}

/// MuseScore 4's own file format version, used as the upgrade threshold.
/// Mirrors the check the spike confirmed against `WebMscore.version()`
/// (engine reports "400" there; here we compare against the file's own
/// `<museScore version="...">` string, e.g. "2.00" < "4.00").
const MS4_VERSION_FLOOR: f32 = 4.0;

pub fn open_file(req: OpenFileRequest) -> Result<OpenFileResponse, MsczError> {
    let file_hash = hash_bytes(&req.bytes);
    let mscz_version = mscz::sniff_version(Cursor::new(&req.bytes))?;
    let needs_upgrade = mscz_version
        .parse::<f32>()
        .map(|v| v < MS4_VERSION_FLOOR)
        .unwrap_or(false);

    Ok(OpenFileResponse {
        file_hash,
        mscz_version,
        needs_upgrade,
    })
}

/// Stable content-hash key (blake3 of the raw bytes) for anything that needs
/// the same hash-keyed-sidecar scheme `open_file` uses for `.mscz` files but
/// isn't itself a `.mscz` — currently just PDF mode's calibration data
/// (`pdf_calibration`), which has no MuseScore-version concept to sniff.
pub fn hash_bytes(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

/// Detects piece boundaries within a single `.mscz` file (see `pieces` module
/// docs for why this needs the raw XML rather than webmscore's exposed JS
/// API). Takes the file's own bytes directly — unlike `import_timeline`,
/// this is a pure Rust zip+XML operation with nothing for the JS layer to
/// export first.
#[derive(Debug, Error)]
pub enum DetectPiecesError {
    #[error(transparent)]
    Mscz(#[from] MsczError),
    #[error(transparent)]
    Pieces(#[from] PiecesError),
}

pub fn detect_pieces(bytes: &[u8]) -> Result<Vec<Piece>, DetectPiecesError> {
    let contents = mscz::read_rootfile_contents(Cursor::new(bytes))?;
    Ok(pieces::detect_pieces(&contents)?)
}

/// The `.mscz` bytes to hand webmscore: rewritten where its MuseScore-4.0
/// engine would silently drop newer-format content (see `engine_compat`),
/// otherwise the input unchanged. Unreadable input is passed through too —
/// webmscore reports its own, better error for a genuinely broken file.
pub fn adapt_score_for_engine(bytes: Vec<u8>) -> Vec<u8> {
    match engine_compat::adapt_for_engine(&bytes) {
        Ok(Some(adapted)) => adapted,
        Ok(None) => bytes,
        Err(e) => {
            eprintln!("adapt_score_for_engine: leaving score as-is: {e}");
            bytes
        }
    }
}

/// The engine's re-save of a score, re-laid-out as `options` say before it's
/// loaded again (see `page_layout::relayout`): a wide page, a title for a
/// MusicXML import that lost its own, and always every piece on a page of
/// its own. The input comes back unchanged if that changes nothing — and,
/// like `adapt_score_for_engine`, if it can't be read.
pub fn relayout_score(bytes: Vec<u8>, options: &RelayoutOptions) -> Vec<u8> {
    match page_layout::relayout(&bytes, options) {
        Ok(Some(relaid)) => relaid,
        Ok(None) => bytes,
        Err(e) => {
            eprintln!("relayout_score: leaving score as-is: {e}");
            bytes
        }
    }
}

/// Rust never parses `.mscz`/MIDI directly — this receives already-exported
/// data from the JS layer (webmscore's `measurePositions()` JSON and
/// `saveMidi()` bytes) and builds the derived `Timeline`, so it can be
/// persisted without re-deriving it from source on every launch.
#[derive(Debug, Clone, Deserialize)]
pub struct ImportTimelineRequest {
    pub positions: Positions,
    pub midi_bytes: Vec<u8>,
    /// The `.mscz` bytes webmscore actually loaded (the upgraded re-save, if
    /// one happened), for `measure_layout` — lets the timeline match the
    /// MIDI's timing exactly, see `timeline::build_timeline`. Optional: the
    /// timeline falls back to `measurePositions()`' own times without it.
    #[serde(default)]
    pub score_bytes: Option<Vec<u8>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImportTimelineResponse {
    pub timeline: Timeline,
    /// One entry per staff, in MIDI track order; empty if the score XML
    /// couldn't be read (the staff selector is then unavailable).
    pub staff_roles: Vec<StaffRole>,
    /// The MIDI streams that play the score's chord symbols, for
    /// `set_muted_streams`; empty when the score has none (or they couldn't be
    /// located), which leaves the chord-playback toggle unavailable.
    pub chord_streams: Vec<MidiStream>,
    /// Whether chord symbols should sound until the user says otherwise: true
    /// only for a lead sheet (see `chord_symbols::chords_default_on`).
    pub chords_default_on: bool,
}

#[derive(Debug, Error)]
pub enum ImportTimelineError {
    #[error(transparent)]
    Timeline(#[from] TimelineError),
}

pub fn import_timeline(
    req: ImportTimelineRequest,
) -> Result<ImportTimelineResponse, ImportTimelineError> {
    // Unreadable/unparseable score bytes only cost timing precision, never
    // the whole timeline — build_timeline falls back without them.
    let contents = req.score_bytes.as_deref().and_then(|bytes| {
        mscz::read_rootfile_contents(Cursor::new(bytes))
            .map_err(|e| eprintln!("import_timeline: could not read score XML: {e}"))
            .ok()
    });
    let measures = contents.as_deref().and_then(|contents| {
        measure_layout::parse_measure_layout(contents)
            .map_err(|e| eprintln!("import_timeline: could not parse measure layout: {e}"))
            .ok()
    });
    let staff_roles = contents
        .as_deref()
        .and_then(|contents| {
            staff_layout::parse_staff_roles(contents)
                .map_err(|e| eprintln!("import_timeline: could not parse staff layout: {e}"))
                .ok()
        })
        .unwrap_or_default();
    let (chord_streams, chords_default_on) = chord_playback(contents.as_deref(), &req.midi_bytes);
    let timeline = timeline::build_timeline(&req.positions, &req.midi_bytes, measures.as_deref())?;
    Ok(ImportTimelineResponse {
        timeline,
        staff_roles,
        chord_streams,
        chords_default_on,
    })
}

/// Where the score's chord symbols sound in the MIDI, and whether to play them
/// by default. Like the staff layout, failures only cost the feature.
fn chord_playback(score_xml: Option<&str>, midi_bytes: &[u8]) -> (Vec<MidiStream>, bool) {
    let Some(score_xml) = score_xml else {
        return (Vec::new(), false);
    };
    let parts = match chord_symbols::parse_part_chords(score_xml) {
        Ok(parts) => parts,
        Err(e) => {
            eprintln!("import_timeline: could not parse chord symbols: {e}");
            return (Vec::new(), false);
        }
    };
    if !parts.iter().any(|p| p.has_chord_symbols) {
        return (Vec::new(), false);
    }
    let (events, _, track_count) = match midi_events::parse_midi_events(midi_bytes) {
        Ok(parsed) => parsed,
        Err(e) => {
            eprintln!("import_timeline: could not parse MIDI for chord symbols: {e}");
            return (Vec::new(), false);
        }
    };
    let streams = chord_symbols::find_chord_streams(&parts, &events, track_count);
    let default_on = chord_symbols::chords_default_on(&events, &streams);
    (streams, default_on)
}

/// Markers CRUD, all keyed by `file_hash` (from `open_file`'s response) and
/// persisted under `base_dir` (the shell's app-data directory — desktop
/// resolves this via Tauri's `app_data_dir()`; `mp-core` itself has no
/// knowledge of Tauri, see `sidecar`'s module docs).
pub fn list_markers(base_dir: &Path, file_hash: &str) -> Result<Vec<Marker>, MarkerError> {
    markers::list_markers(base_dir, file_hash)
}

pub fn add_marker(
    base_dir: &Path,
    file_hash: &str,
    kind: MarkerKind,
    position: MarkerPosition,
    text: String,
) -> Result<Vec<Marker>, MarkerError> {
    markers::add_marker(base_dir, file_hash, kind, position, text)
}

pub fn update_marker(
    base_dir: &Path,
    file_hash: &str,
    marker_id: &str,
    text: String,
    position: Option<MarkerPosition>,
) -> Result<Vec<Marker>, MarkerError> {
    markers::update_marker(base_dir, file_hash, marker_id, text, position)
}

pub fn delete_marker(
    base_dir: &Path,
    file_hash: &str,
    marker_id: &str,
) -> Result<Vec<Marker>, MarkerError> {
    markers::delete_marker(base_dir, file_hash, marker_id)
}

/// Recent-files list (desktop-only — "path" is meaningless for a future
/// web/server shell, where files arrive as uploaded bytes with no on-disk
/// location). Separate from `open_file` itself so that boundary stays
/// shell-agnostic: desktop calls this explicitly once it has the real path.
pub fn list_recent_files(base_dir: &Path) -> Result<Vec<RecentFile>, RecentFilesError> {
    recent_files::list_recent_files(base_dir)
}

/// Per-piece "knowledge level" (1-5), keyed by `file_hash` like markers.
pub fn get_knowledge_level(
    base_dir: &Path,
    file_hash: &str,
) -> Result<Option<KnowledgeLevel>, SidecarError> {
    rating::get_knowledge_level(base_dir, file_hash)
}

pub fn set_knowledge_level(
    base_dir: &Path,
    file_hash: &str,
    level: Option<KnowledgeLevel>,
) -> Result<Option<KnowledgeLevel>, SidecarError> {
    rating::set_knowledge_level(base_dir, file_hash, level)
}

/// Bulk lookup for the library view's pinned/recent lists and filter chips —
/// one IPC round-trip for every row's rating rather than one per row.
pub fn get_knowledge_levels(
    base_dir: &Path,
    file_hashes: &[String],
) -> Result<std::collections::HashMap<String, KnowledgeLevel>, SidecarError> {
    rating::get_knowledge_levels(base_dir, file_hashes)
}

pub fn record_recent_file(
    base_dir: &Path,
    path: String,
    file_hash: String,
    title: String,
) -> Result<Vec<RecentFile>, RecentFilesError> {
    recent_files::record_opened(base_dir, path, file_hash, title)
}

/// Library view: a user-chosen root folder to browse for scores (plain
/// on-demand filesystem scan, no indexing yet), plus a pinned-files list
/// (always shown, independent of recency — like pinned browser tabs). Both
/// persisted as flat JSON under `base_dir`, same scheme as `recent_files`.
pub fn get_library_settings(base_dir: &Path) -> Result<LibrarySettings, LibraryError> {
    library::get_library_settings(base_dir)
}

pub fn set_root_folder(
    base_dir: &Path,
    root_folder: Option<String>,
) -> Result<LibrarySettings, LibraryError> {
    library::set_root_folder(base_dir, root_folder)
}

pub fn scan_library(root: &Path) -> Vec<LibraryEntry> {
    library::scan_library(root)
}

pub fn list_pinned_files(base_dir: &Path) -> Result<Vec<PinnedFile>, LibraryError> {
    library::list_pinned_files(base_dir)
}

pub fn pin_file(
    base_dir: &Path,
    path: String,
    file_hash: String,
    title: String,
) -> Result<Vec<PinnedFile>, LibraryError> {
    library::pin_file(base_dir, path, file_hash, title)
}

pub fn unpin_file(base_dir: &Path, file_hash: &str) -> Result<Vec<PinnedFile>, LibraryError> {
    library::unpin_file(base_dir, file_hash)
}

/// PDF mode calibration CRUD, keyed by the PDF's own content hash
/// (same blake3-of-bytes scheme as `.mscz` files, via `open_file`/`mscz`'s
/// hashing — PDFs aren't parsed by `mscz`, but nothing stops reusing the same
/// hash function directly on the raw bytes).
pub fn list_calibration_points(
    base_dir: &Path,
    file_hash: &str,
) -> Result<Vec<CalibrationPoint>, SidecarError> {
    pdf_calibration::list_points(base_dir, file_hash)
}

pub fn save_calibration_points(
    base_dir: &Path,
    file_hash: &str,
    points: Vec<CalibrationPoint>,
) -> Result<Vec<CalibrationPoint>, SidecarError> {
    pdf_calibration::save_points(base_dir, file_hash, points)
}

/// PDF mode: the tempo/beats per measure the user practises this PDF at.
pub fn get_pdf_tempo(base_dir: &Path, file_hash: &str) -> Result<PdfTempo, SidecarError> {
    pdf_calibration::get_tempo(base_dir, file_hash)
}

/// Saves (clamped) and returns the PDF's tempo.
pub fn save_pdf_tempo(
    base_dir: &Path,
    file_hash: &str,
    tempo: PdfTempo,
) -> Result<PdfTempo, SidecarError> {
    pdf_calibration::save_tempo(base_dir, file_hash, tempo)
}

/// Derives a tempo map from calibration points for metronome-only playback
/// (see `pdf_calibration::tempo_map`'s docs and `Player::load_tempo_map`).
pub fn pdf_tempo_map(points: &[CalibrationPoint], numerator: u8) -> Vec<TempoMapEntry> {
    pdf_calibration::tempo_map(points, numerator)
}

/// Optional CV barline-detection assist for PDF mode (see `cv_barline`'s
/// module docs). Takes a page's rendered bitmap as PNG bytes (handed from
/// the JS canvas, same hand-off pattern as `import_timeline`'s MIDI/positions
/// data) and returns candidate barline x-positions per detected staff system
/// — suggestions only, never auto-applied; the JS calibration UI renders
/// them as adjustable/dismissable markers the user must confirm.
pub fn detect_barlines(png_bytes: &[u8]) -> Result<Vec<StaffSystem>, CvBarlineError> {
    cv_barline::detect_barlines(png_bytes)
}

/// True if Audiveris (optional OMR measure detection) is installed.
pub fn omr_available() -> bool {
    omr::locate_audiveris().is_some()
}

/// PDF mode: recognises the measures of the PDF at `pdf_path` with
/// Audiveris (see `omr`'s module docs). Blocks for ~5s per page. Works in
/// `{base_dir}/pdfs/{file_hash}/omr-work` (removed afterwards) and keeps the
/// exported MusicXML in `{base_dir}/pdfs/{file_hash}/omr/` for later use.
pub fn recognise_pdf_measures(
    base_dir: &Path,
    file_hash: &str,
    pdf_path: &Path,
    on_progress: &mut dyn FnMut(OmrProgress),
) -> Result<Vec<MeasureBox>, OmrError> {
    let exe = omr::locate_audiveris().ok_or(OmrError::NotInstalled)?;
    let item_dir = base_dir.join("pdfs").join(file_hash);
    let work_dir = item_dir.join("omr-work");
    let _ = std::fs::remove_dir_all(&work_dir); // leftovers of an interrupted run
    let result = omr::recognise(&exe, pdf_path, &work_dir, on_progress).and_then(|out| {
        keep_musicxml(&item_dir.join("omr"), &out.musicxml)?;
        Ok(out.boxes)
    });
    let _ = std::fs::remove_dir_all(&work_dir);
    result
}

fn keep_musicxml(dir: &Path, files: &[std::path::PathBuf]) -> std::io::Result<()> {
    let _ = std::fs::remove_dir_all(dir);
    std::fs::create_dir_all(dir)?;
    for file in files {
        if let Some(name) = file.file_name() {
            std::fs::copy(file, dir.join(name))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::Path;

    #[test]
    fn open_file_reports_hash_and_upgrade_need() {
        let path = Path::new("/home/hawa/Documents/Musescore/Dark Side Of Fate.mscz");
        if !path.exists() {
            eprintln!("skipping: sample file not present in this environment");
            return;
        }
        let bytes = fs::read(path).unwrap();
        let resp = open_file(OpenFileRequest {
            bytes,
            original_filename: "Dark Side Of Fate.mscz".to_string(),
        })
        .unwrap();

        assert_eq!(resp.mscz_version, "4.50");
        assert!(!resp.needs_upgrade);
        assert_eq!(resp.file_hash.len(), 64); // blake3 hex digest
    }

    #[test]
    fn open_file_flags_old_version_for_upgrade() {
        let path = Path::new(
            "/home/hawa/Documents/Musescore/Youkai Mountain ~ Mysterious Mountain 『2』.mscz",
        );
        if !path.exists() {
            eprintln!("skipping: sample file not present in this environment");
            return;
        }
        let bytes = fs::read(path).unwrap();
        let resp = open_file(OpenFileRequest {
            bytes,
            original_filename: "Youkai Mountain.mscz".to_string(),
        })
        .unwrap();

        assert_eq!(resp.mscz_version, "2.00");
        assert!(resp.needs_upgrade);
    }
}
