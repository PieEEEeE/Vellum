use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BookFormat {
    Pdf,
    Docx,
    Epub,
    Audio,
}

impl BookFormat {
    pub fn as_str(&self) -> &'static str {
        match self {
            BookFormat::Pdf => "pdf",
            BookFormat::Docx => "docx",
            BookFormat::Epub => "epub",
            BookFormat::Audio => "audio",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioTrack {
    pub index: usize,
    pub title: String,
    pub file_name: String,
    pub stored_name: String,
    pub mime_type: String,
    pub duration_secs: f64,
    pub file_size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioChapter {
    pub index: usize,
    pub title: String,
    pub track_index: usize,
    pub start_secs: f64,
    pub duration_secs: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TextSpan {
    pub text: String,
    #[serde(default)]
    pub bold: bool,
    #[serde(default)]
    pub italic: bool,
    #[serde(default)]
    pub underline: bool,
    #[serde(default)]
    pub strike: bool,
    #[serde(default)]
    pub code: bool,
}

impl TextSpan {
    pub fn plain(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            bold: false,
            italic: false,
            underline: false,
            strike: false,
            code: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ContentBlock {
    Heading {
        id: String,
        level: u8,
        text: String,
    },
    Paragraph {
        spans: Vec<TextSpan>,
    },
    List {
        ordered: bool,
        items: Vec<Vec<TextSpan>>,
    },
    Blockquote {
        spans: Vec<TextSpan>,
    },
    Table {
        rows: Vec<Vec<String>>,
    },
    Image {
        src: String,
        #[serde(default)]
        alt: String,
        #[serde(default)]
        caption: Option<String>,
    },
    Divider,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Chapter {
    pub index: usize,
    pub id: String,
    pub title: String,
    pub page_number: Option<usize>,
    pub blocks: Vec<ContentBlock>,
    pub word_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TocEntry {
    pub id: String,
    pub title: String,
    pub level: u8,
    pub chapter_index: usize,
    pub page_number: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Bookmark {
    pub id: String,
    pub chapter_index: usize,
    pub scroll_fraction: f64,
    pub label: String,
    pub note: Option<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ReadingProgress {
    pub chapter_index: usize,
    pub scroll_fraction: f64,
    pub percent: f64,
    #[serde(default)]
    pub view_mode: Option<String>,
    pub updated_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BookSummary {
    pub id: String,
    pub title: String,
    pub author: String,
    pub format: BookFormat,
    pub file_name: String,
    pub file_size_bytes: u64,
    pub chapter_count: usize,
    pub page_count: Option<usize>,
    pub word_count: usize,
    pub reading_minutes: usize,
    #[serde(default)]
    pub duration_secs: Option<f64>,
    pub has_extracted_text: bool,
    pub cover_theme: String,
    #[serde(default)]
    pub cover_image: Option<String>,
    pub added_at: DateTime<Utc>,
    pub last_opened_at: Option<DateTime<Utc>>,
    pub progress: ReadingProgress,
    pub bookmarks: Vec<Bookmark>,
    #[serde(default)]
    pub groups: Vec<String>,
    #[serde(default)]
    pub favorite: bool,
    #[serde(default)]
    pub meta_updated_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub deleted_bookmark_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncBookEntry {
    pub sync_key: String,
    pub local_id: String,
    pub title: String,
    pub author: String,
    pub format: BookFormat,
    pub file_name: String,
    pub file_size_bytes: u64,
    #[serde(default)]
    pub duration_secs: Option<f64>,
    pub added_at: DateTime<Utc>,
    #[serde(default)]
    pub last_opened_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub progress: ReadingProgress,
    #[serde(default)]
    pub bookmarks: Vec<Bookmark>,
    #[serde(default)]
    pub deleted_bookmark_ids: Vec<String>,
    #[serde(default)]
    pub groups: Vec<String>,
    #[serde(default)]
    pub favorite: bool,
    #[serde(default)]
    pub meta_updated_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub drive_file_id: Option<String>,
    #[serde(default)]
    pub drive_file_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncSnapshot {
    pub version: u32,
    pub updated_at: DateTime<Utc>,
    #[serde(default)]
    pub groups: Vec<String>,
    #[serde(default)]
    pub books: Vec<SyncBookEntry>,
    #[serde(default)]
    pub prefs: Option<serde_json::Value>,
    #[serde(default)]
    pub prefs_updated_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalBookFileInfo {
    pub sync_key: String,
    pub local_id: String,
    pub title: String,
    pub author: String,
    pub format: BookFormat,
    pub file_name: String,
    pub file_size_bytes: u64,
    pub relative_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncSnapshotResponse {
    pub snapshot: SyncSnapshot,
    pub local_files: Vec<LocalBookFileInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncMergeResult {
    pub snapshot: SyncSnapshot,
    pub updated_books: usize,
    pub local_files: Vec<LocalBookFileInfo>,
    pub remote_only_books: Vec<SyncBookEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BookContent {
    pub id: String,
    pub title: String,
    pub author: String,
    pub format: BookFormat,
    pub has_extracted_text: bool,
    pub page_count: Option<usize>,
    pub word_count: usize,
    #[serde(default)]
    pub cover_image: Option<String>,
    #[serde(default)]
    pub parser_version: u8,
    #[serde(default)]
    pub duration_secs: Option<f64>,
    #[serde(default)]
    pub audio_tracks: Vec<AudioTrack>,
    #[serde(default)]
    pub audio_chapters: Vec<AudioChapter>,
    pub toc: Vec<TocEntry>,
    pub chapters: Vec<Chapter>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BookDetailResponse {
    pub summary: BookSummary,
    pub content: BookContent,
}

#[derive(Debug, Error)]
pub enum AppError {
    #[error("Unsupported file type '{0}'. Please upload a .pdf, .docx, .epub, or audiobook (.m4b, .m4a, .mp3, .ogg, .opus, .flac, .wav, .aac) file.")]
    UnsupportedFormat(String),

    #[error("Invalid upload: {0}")]
    BadRequest(String),

    #[error("Failed to parse document: {0}")]
    ParseError(String),

    #[error("Book not found")]
    NotFound,

    #[error("Storage error: {0}")]
    StorageError(String),
}
