pub mod audio;
pub mod docx;
pub mod epub;
pub mod pdf;

use crate::models::{AppError, BookContent, BookFormat, ContentBlock, TextSpan};

const COVER_THEMES: &[&str] = &[
    "terracotta",
    "sage",
    "indigo",
    "amber",
    "plum",
    "teal",
    "slate",
    "burgundy",
];

pub fn pick_cover_theme(seed: &str) -> String {
    let hash = seed
        .bytes()
        .fold(0usize, |acc, b| acc.wrapping_mul(31).wrapping_add(b as usize));
    COVER_THEMES[hash % COVER_THEMES.len()].to_string()
}

pub fn title_from_filename(file_name: &str) -> String {
    let stem = std::path::Path::new(file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Untitled Book");

    let cleaned = stem.replace(['_', '-'], " ");
    let trimmed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if trimmed.is_empty() {
        "Untitled Book".to_string()
    } else {
        trimmed
    }
}

pub fn estimate_reading_minutes(word_count: usize) -> usize {
    if word_count == 0 {
        return 1;
    }
    (word_count as f64 / 225.0).ceil().max(1.0) as usize
}

pub fn count_spans_words(spans: &[TextSpan]) -> usize {
    spans
        .iter()
        .map(|s| s.text.split_whitespace().count())
        .sum()
}

pub fn count_block_words(block: &ContentBlock) -> usize {
    match block {
        ContentBlock::Heading { text, .. } => text.split_whitespace().count(),
        ContentBlock::Paragraph { spans } | ContentBlock::Blockquote { spans } => {
            count_spans_words(spans)
        }
        ContentBlock::List { items, .. } => items.iter().map(|i| count_spans_words(i)).sum(),
        ContentBlock::Table { rows } => rows
            .iter()
            .flat_map(|r| r.iter())
            .map(|c| c.split_whitespace().count())
            .sum(),
        ContentBlock::Image { .. } | ContentBlock::Divider => 0,
    }
}

pub fn detect_format(file_name: &str) -> Result<BookFormat, AppError> {
    let ext = std::path::Path::new(file_name)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    match ext.as_str() {
        "pdf" => Ok(BookFormat::Pdf),
        "docx" => Ok(BookFormat::Docx),
        "epub" => Ok(BookFormat::Epub),
        other if audio::is_audio_extension(other) => Ok(BookFormat::Audio),
        other => Err(AppError::UnsupportedFormat(if other.is_empty() {
            "unknown".to_string()
        } else {
            format!(".{other}")
        })),
    }
}

pub fn detect_format_with_bytes(file_name: &str, bytes: &[u8]) -> Result<BookFormat, AppError> {
    if let Ok(fmt) = detect_format(file_name) {
        return Ok(fmt);
    }

    // Fallback: inspect magic bytes / ZIP structure (helpful for Android SAF content URIs)
    if bytes.starts_with(b"%PDF-") {
        return Ok(BookFormat::Pdf);
    }
    if audio::detect_audio_magic(bytes).is_some() {
        return Ok(BookFormat::Audio);
    }
    if bytes.starts_with(b"PK\x03\x04") || bytes.starts_with(b"PK\x05\x06") {
        let cursor = std::io::Cursor::new(bytes);
        if let Ok(mut archive) = zip::ZipArchive::new(cursor) {
            let mut has_word_doc = false;
            let mut has_epub_marker = false;
            for i in 0..archive.len() {
                if let Ok(entry) = archive.by_index(i) {
                    if let Ok(raw_name) = entry.name() {
                        let norm = raw_name.replace('\\', "/").to_ascii_lowercase();
                        if norm == "word/document.xml" {
                            has_word_doc = true;
                            break;
                        }
                        if norm == "meta-inf/container.xml"
                            || norm == "mimetype"
                            || norm.ends_with(".opf")
                        {
                            has_epub_marker = true;
                        }
                    }
                }
            }
            if has_word_doc {
                return Ok(BookFormat::Docx);
            }
            if has_epub_marker {
                return Ok(BookFormat::Epub);
            }
        }
    }

    detect_format(file_name)
}

pub fn parse_document(
    id: &str,
    file_name: &str,
    format: BookFormat,
    bytes: &[u8],
) -> Result<BookContent, AppError> {
    match format {
        BookFormat::Docx => docx::parse_docx(id, file_name, bytes),
        BookFormat::Pdf => pdf::parse_pdf(id, file_name, bytes),
        BookFormat::Epub => epub::parse_epub(id, file_name, bytes),
        BookFormat::Audio => Err(AppError::BadRequest(
            "Audio books are imported via disk streaming.".to_string(),
        )),
    }
}
