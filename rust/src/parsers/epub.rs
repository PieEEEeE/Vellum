use std::collections::HashMap;
use std::io::Read;

use quick_xml::Reader;
use quick_xml::events::Event;
use zip::ZipArchive;

use crate::models::{AppError, BookContent, BookFormat, Chapter, ContentBlock, TextSpan, TocEntry};
use crate::parsers::{count_block_words, title_from_filename};

pub const EPUB_PARSER_VERSION: u8 = 2;
const MAX_EPUB_ARCHIVE_ENTRIES: usize = 10_000;
const MAX_EPUB_TEXT_ENTRY_BYTES: u64 = 16 * 1024 * 1024;
const MAX_EPUB_ASSET_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Debug, Clone)]
struct ManifestItem {
    href: String,
    media_type: String,
    properties: String,
}

#[derive(Debug, Default)]
struct OpfPackage {
    title: Option<String>,
    author: Option<String>,
    manifest: HashMap<String, ManifestItem>,
    spine_ids: Vec<String>,
    spine_toc_id: Option<String>,
    cover_meta_id: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct InlineStyle {
    bold: bool,
    italic: bool,
    underline: bool,
    strike: bool,
    code: bool,
}

impl InlineStyle {
    fn matches(&self, other: &InlineStyle) -> bool {
        self.bold == other.bold
            && self.italic == other.italic
            && self.underline == other.underline
            && self.strike == other.strike
            && self.code == other.code
    }
}

pub fn parse_epub(id: &str, file_name: &str, bytes: &[u8]) -> Result<BookContent, AppError> {
    let cursor = std::io::Cursor::new(bytes);
    let mut archive = ZipArchive::new(cursor)
        .map_err(|e| AppError::ParseError(format!("Invalid EPUB archive: {e}")))?;
    if archive.len() > MAX_EPUB_ARCHIVE_ENTRIES {
        return Err(AppError::ParseError(
            "EPUB archive contains too many entries.".to_string(),
        ));
    }

    let opf_path = find_opf_path(&mut archive)?;
    let opf_dir = parent_dir(&opf_path);

    let opf_xml = read_zip_string(&mut archive, &opf_path)?
        .ok_or_else(|| AppError::ParseError(format!("EPUB is missing package file '{opf_path}'")))?;

    let pkg = parse_opf(&opf_xml)?;

    // Build href -> TOC label map from EPUB 3 nav or EPUB 2 NCX
    let toc_labels = load_toc_labels(&mut archive, &pkg, &opf_dir);

    let mut chapters: Vec<Chapter> = Vec::new();
    let mut toc: Vec<TocEntry> = Vec::new();
    let mut heading_counter = 0usize;

    for item_id in &pkg.spine_ids {
        let Some(item) = pkg.manifest.get(item_id) else {
            continue;
        };
        if !is_html_media_type(&item.media_type, &item.href) {
            continue;
        }
        // Skip the EPUB 3 nav document if it's purely a TOC page and we have other chapters,
        // unless it's the only content.
        let is_nav_doc = item
            .properties
            .split_whitespace()
            .any(|p| p == "nav");

        let resolved_path = resolve_href(&opf_dir, &item.href);
        let chapter_dir = parent_dir(&resolved_path);
        let Some(xhtml) = read_zip_string(&mut archive, &resolved_path)? else {
            continue;
        };

        let blocks = parse_xhtml_blocks(&xhtml, &chapter_dir, &mut heading_counter);
        let word_count: usize = blocks.iter().map(count_block_words).sum();
        let has_images = blocks
            .iter()
            .any(|b| matches!(b, ContentBlock::Image { .. }));

        if blocks.is_empty()
            || (is_nav_doc && pkg.spine_ids.len() > 1 && word_count < 80 && !has_images)
        {
            continue;
        }

        let first_heading = blocks.iter().find_map(|b| match b {
            ContentBlock::Heading { text, .. } if !text.trim().is_empty() => Some(text.clone()),
            _ => None,
        });

        let ch_index = chapters.len();
        let ch_title = toc_labels
            .get(&resolved_path.to_ascii_lowercase())
            .cloned()
            .or(first_heading)
            .unwrap_or_else(|| format!("Chapter {}", ch_index + 1));

        let ch_id = format!("ch-{ch_index}");

        let mut added_toc_for_chapter = false;
        for b in &blocks {
            if let ContentBlock::Heading { id: h_id, level, text } = b {
                if *level <= 3 {
                    added_toc_for_chapter = true;
                    toc.push(TocEntry {
                        id: h_id.clone(),
                        title: text.clone(),
                        level: *level,
                        chapter_index: ch_index,
                        page_number: None,
                    });
                }
            }
        }
        if !added_toc_for_chapter {
            toc.push(TocEntry {
                id: ch_id.clone(),
                title: ch_title.clone(),
                level: 1,
                chapter_index: ch_index,
                page_number: None,
            });
        }

        chapters.push(Chapter {
            index: ch_index,
            id: ch_id,
            title: ch_title,
            page_number: None,
            blocks,
            word_count,
        });
    }

    if chapters.is_empty() {
        return Err(AppError::ParseError(
            "No readable chapters were found in this EPUB.".to_string(),
        ));
    }

    let word_count: usize = chapters.iter().map(|c| c.word_count).sum();
    let any_images = chapters.iter().any(|c| {
        c.blocks
            .iter()
            .any(|b| matches!(b, ContentBlock::Image { .. }))
    });
    let cover_image = resolve_cover_image(&pkg, &opf_dir, &chapters);

    let title = pkg
        .title
        .filter(|t| !t.trim().is_empty())
        .unwrap_or_else(|| title_from_filename(file_name));
    let author = pkg
        .author
        .filter(|a| !a.trim().is_empty())
        .unwrap_or_else(|| "Unknown Author".to_string());

    Ok(BookContent {
        id: id.to_string(),
        title,
        author,
        format: BookFormat::Epub,
        has_extracted_text: word_count > 0 || any_images,
        page_count: None,
        word_count,
        cover_image,
        parser_version: EPUB_PARSER_VERSION,
        duration_secs: None,
        audio_tracks: Vec::new(),
        audio_chapters: Vec::new(),
        toc,
        chapters,
    })
}

fn is_image_item(item: &ManifestItem) -> bool {
    let mt = item.media_type.to_ascii_lowercase();
    if mt.starts_with("image/") {
        return true;
    }
    let h = item.href.to_ascii_lowercase();
    h.ends_with(".jpg")
        || h.ends_with(".jpeg")
        || h.ends_with(".png")
        || h.ends_with(".webp")
        || h.ends_with(".gif")
        || h.ends_with(".svg")
}

fn resolve_cover_image(pkg: &OpfPackage, opf_dir: &str, chapters: &[Chapter]) -> Option<String> {
    // 1. EPUB 3 cover-image property
    if let Some(item) = pkg
        .manifest
        .values()
        .find(|i| i.properties.split_whitespace().any(|p| p == "cover-image") && is_image_item(i))
    {
        return Some(resolve_href(opf_dir, &item.href));
    }

    // 2. EPUB 2 <meta name="cover" content="..." />
    if let Some(cover_id) = &pkg.cover_meta_id {
        if let Some(item) = pkg.manifest.get(cover_id) {
            if is_image_item(item) {
                return Some(resolve_href(opf_dir, &item.href));
            }
        }
    }

    // 3. Manifest image whose id or href mentions "cover"
    if let Some((_, item)) = pkg.manifest.iter().find(|(id, item)| {
        is_image_item(item)
            && (id.to_ascii_lowercase().contains("cover")
                || item.href.to_ascii_lowercase().contains("cover"))
    }) {
        return Some(resolve_href(opf_dir, &item.href));
    }

    // 4. First image in the opening chapter (if present)
    if let Some(first_ch) = chapters.first() {
        for b in &first_ch.blocks {
            if let ContentBlock::Image { src, .. } = b {
                if !src.is_empty() && !src.starts_with("data:") {
                    return Some(src.clone());
                }
            }
        }
    }

    None
}

pub fn read_epub_asset(epub_bytes: &[u8], asset_path: &str) -> Result<(String, Vec<u8>), AppError> {
    let clean = validate_epub_asset_path(asset_path)?;
    let cursor = std::io::Cursor::new(epub_bytes);
    let mut archive = ZipArchive::new(cursor)
        .map_err(|e| AppError::ParseError(format!("Invalid EPUB archive: {e}")))?;

    let bytes = read_zip_bytes(&mut archive, &clean)?.ok_or(AppError::NotFound)?;
    let mime = guess_image_mime(&clean).to_string();
    Ok((mime, bytes))
}

pub fn read_epub_asset_from_path(
    epub_path: &std::path::Path,
    asset_path: &str,
) -> Result<(String, Vec<u8>), AppError> {
    let clean = validate_epub_asset_path(asset_path)?;
    let file = std::fs::File::open(epub_path).map_err(|_| AppError::NotFound)?;
    let reader = std::io::BufReader::new(file);
    let mut archive = ZipArchive::new(reader)
        .map_err(|e| AppError::ParseError(format!("Invalid EPUB archive: {e}")))?;

    let bytes = read_zip_bytes(&mut archive, &clean)?.ok_or(AppError::NotFound)?;
    let mime = guess_image_mime(&clean).to_string();
    Ok((mime, bytes))
}

fn validate_epub_asset_path(asset_path: &str) -> Result<String, AppError> {
    let clean = asset_path.trim().replace('\\', "/");
    if clean.is_empty() || clean.starts_with('/') || clean.split('/').any(|s| s == "..") {
        return Err(AppError::BadRequest("Invalid EPUB asset path".to_string()));
    }
    Ok(clean)
}

fn guess_image_mime(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else if lower.ends_with(".svg") {
        "image/svg+xml"
    } else if lower.ends_with(".avif") {
        "image/avif"
    } else if lower.ends_with(".bmp") {
        "image/bmp"
    } else {
        "application/octet-stream"
    }
}

fn find_opf_path<R: Read + std::io::Seek>(archive: &mut ZipArchive<R>) -> Result<String, AppError> {
    if let Some(container_xml) = read_zip_string(archive, "META-INF/container.xml")? {
        let mut reader = Reader::from_str(&container_xml);
        reader.config_mut().trim_text(true);
        loop {
            match reader.read_event() {
                Ok(Event::Start(e)) | Ok(Event::Empty(e)) => {
                    if e.local_name().as_ref() == "rootfile" {
                        if let Some(path) = attr_val(&e, "full-path") {
                            let clean = path.trim().replace('\\', "/");
                            if !clean.is_empty() {
                                return Ok(clean);
                            }
                        }
                    }
                }
                Ok(Event::Eof) | Err(_) => break,
                _ => {}
            }
        }
    }

    // Fallback: scan archive for any .opf file
    for i in 0..archive.len() {
        if let Ok(entry) = archive.by_index(i) {
            if let Ok(name) = entry.name() {
                if name.to_ascii_lowercase().ends_with(".opf") {
                    return Ok(name.replace('\\', "/"));
                }
            }
        }
    }

    Err(AppError::ParseError(
        "EPUB is missing META-INF/container.xml and package .opf file.".to_string(),
    ))
}

fn parse_opf(xml: &str) -> Result<OpfPackage, AppError> {
    let mut pkg = OpfPackage::default();
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);

    let mut current_meta_tag: Option<String> = None;

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let local = e.local_name();
                match local.as_ref() {
                    "title" if pkg.title.is_none() => {
                        current_meta_tag = Some("title".to_string());
                    }
                    "creator" if pkg.author.is_none() => {
                        current_meta_tag = Some("creator".to_string());
                    }
                    "spine" => {
                        pkg.spine_toc_id = attr_val(&e, "toc");
                        current_meta_tag = None;
                    }
                    "meta" => {
                        if attr_val(&e, "name")
                            .map(|n| n.eq_ignore_ascii_case("cover"))
                            .unwrap_or(false)
                        {
                            if let Some(c) = attr_val(&e, "content") {
                                if !c.trim().is_empty() {
                                    pkg.cover_meta_id = Some(c.trim().to_string());
                                }
                            }
                        }
                        current_meta_tag = None;
                    }
                    "item" => {
                        record_manifest_item(&e, &mut pkg);
                        current_meta_tag = None;
                    }
                    "itemref" => {
                        if let Some(idref) = attr_val(&e, "idref") {
                            pkg.spine_ids.push(idref);
                        }
                        current_meta_tag = None;
                    }
                    _ => {
                        current_meta_tag = None;
                    }
                }
            }
            Ok(Event::Empty(e)) => {
                let local = e.local_name();
                match local.as_ref() {
                    "meta" => {
                        if attr_val(&e, "name")
                            .map(|n| n.eq_ignore_ascii_case("cover"))
                            .unwrap_or(false)
                        {
                            if let Some(c) = attr_val(&e, "content") {
                                if !c.trim().is_empty() {
                                    pkg.cover_meta_id = Some(c.trim().to_string());
                                }
                            }
                        }
                    }
                    "item" => record_manifest_item(&e, &mut pkg),
                    "itemref" => {
                        if let Some(idref) = attr_val(&e, "idref") {
                            pkg.spine_ids.push(idref);
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(e)) => {
                if let Some(tag) = &current_meta_tag {
                    let val = unescape_html_entities(&e);
                    let trimmed = val.trim().to_string();
                    if !trimmed.is_empty() {
                        match tag.as_str() {
                            "title" => pkg.title = Some(trimmed),
                            "creator" => pkg.author = Some(trimmed),
                            _ => {}
                        }
                    }
                }
            }
            Ok(Event::End(_)) => {
                current_meta_tag = None;
            }
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(AppError::ParseError(format!("Malformed EPUB OPF: {e}")));
            }
            _ => {}
        }
    }

    Ok(pkg)
}

fn record_manifest_item(e: &quick_xml::events::BytesStart<'_>, pkg: &mut OpfPackage) {
    if let (Some(id), Some(href)) = (attr_val(e, "id"), attr_val(e, "href")) {
        let media_type = attr_val(e, "media-type").unwrap_or_default();
        let properties = attr_val(e, "properties").unwrap_or_default();
        pkg.manifest.insert(
            id,
            ManifestItem {
                href,
                media_type,
                properties,
            },
        );
    }
}

fn load_toc_labels<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    pkg: &OpfPackage,
    opf_dir: &str,
) -> HashMap<String, String> {
    let mut labels = HashMap::new();

    // 1. Try EPUB 3 nav document first
    if let Some(nav_item) = pkg
        .manifest
        .values()
        .find(|item| item.properties.split_whitespace().any(|p| p == "nav"))
    {
        let nav_path = resolve_href(opf_dir, &nav_item.href);
        let nav_dir = parent_dir(&nav_path);
        if let Ok(Some(nav_xml)) = read_zip_string(archive, &nav_path) {
            parse_nav_toc(&nav_xml, &nav_dir, &mut labels);
        }
    }

    // 2. Fallback / supplement with EPUB 2 NCX
    if labels.is_empty() {
        let ncx_item = pkg
            .spine_toc_id
            .as_ref()
            .and_then(|id| pkg.manifest.get(id))
            .or_else(|| {
                pkg.manifest
                    .values()
                    .find(|item| item.media_type.eq_ignore_ascii_case("application/x-dtbncx+xml"))
            });

        if let Some(ncx) = ncx_item {
            let ncx_path = resolve_href(opf_dir, &ncx.href);
            let ncx_dir = parent_dir(&ncx_path);
            if let Ok(Some(ncx_xml)) = read_zip_string(archive, &ncx_path) {
                parse_ncx_toc(&ncx_xml, &ncx_dir, &mut labels);
            }
        }
    }

    labels
}

fn parse_nav_toc(xml: &str, base_dir: &str, out: &mut HashMap<String, String>) {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().check_end_names = false;
    reader.config_mut().trim_text(true);

    let mut in_a = false;
    let mut current_href: Option<String> = None;
    let mut current_text = String::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                if e.local_name().as_ref() == "a" {
                    in_a = true;
                    current_href = attr_val(&e, "href");
                    current_text.clear();
                }
            }
            Ok(Event::Text(e)) if in_a => {
                current_text.push_str(&unescape_html_entities(&e));
            }
            Ok(Event::GeneralRef(e)) if in_a => {
                let entity = format!("&{};", &*e);
                current_text.push_str(&unescape_html_entities(&entity));
            }
            Ok(Event::End(e)) => {
                if e.local_name().as_ref() == "a" && in_a {
                    in_a = false;
                    if let Some(href) = current_href.take() {
                        let resolved = resolve_href(base_dir, &href).to_ascii_lowercase();
                        let label = current_text.split_whitespace().collect::<Vec<_>>().join(" ");
                        if !resolved.is_empty() && !label.is_empty() {
                            out.entry(resolved).or_insert(label);
                        }
                    }
                    current_text.clear();
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
}

fn parse_ncx_toc(xml: &str, base_dir: &str, out: &mut HashMap<String, String>) {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().check_end_names = false;
    reader.config_mut().trim_text(true);

    let mut in_text = false;
    let mut current_label = String::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => match e.local_name().as_ref() {
                "navPoint" => {
                    current_label.clear();
                }
                "text" => {
                    in_text = true;
                    current_label.clear();
                }
                "content" => {
                    if let Some(src) = attr_val(&e, "src") {
                        let resolved = resolve_href(base_dir, &src).to_ascii_lowercase();
                        let label = current_label.split_whitespace().collect::<Vec<_>>().join(" ");
                        if !resolved.is_empty() && !label.is_empty() {
                            out.entry(resolved).or_insert(label);
                        }
                    }
                }
                _ => {}
            },
            Ok(Event::Empty(e)) => {
                if e.local_name().as_ref() == "content" {
                    if let Some(src) = attr_val(&e, "src") {
                        let resolved = resolve_href(base_dir, &src).to_ascii_lowercase();
                        let label = current_label.split_whitespace().collect::<Vec<_>>().join(" ");
                        if !resolved.is_empty() && !label.is_empty() {
                            out.entry(resolved).or_insert(label);
                        }
                    }
                }
            }
            Ok(Event::Text(e)) if in_text => {
                current_label.push_str(&unescape_html_entities(&e));
            }
            Ok(Event::GeneralRef(e)) if in_text => {
                let entity = format!("&{};", &*e);
                current_label.push_str(&unescape_html_entities(&entity));
            }
            Ok(Event::End(e)) => {
                if e.local_name().as_ref() == "text" {
                    in_text = false;
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ActiveContainer {
    None,
    Heading(u8),
    Paragraph,
    Blockquote,
    ListItem,
    TableCell,
    Figcaption,
}

fn extract_image_block(
    e: &quick_xml::events::BytesStart<'_>,
    tag: &str,
    chapter_dir: &str,
) -> Option<ContentBlock> {
    let raw_src = if tag == "img" {
        attr_val(e, "src")
    } else if tag == "image" {
        attr_val(e, "href")
    } else {
        None
    }?;
    let trimmed = raw_src.trim();
    if trimmed.is_empty() {
        return None;
    }
    let resolved = if trimmed.starts_with("data:image/") {
        trimmed.to_string()
    } else if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return None;
    } else {
        resolve_href(chapter_dir, trimmed)
    };
    if resolved.is_empty() {
        return None;
    }
    let alt = attr_val(e, "alt").unwrap_or_default().trim().to_string();
    Some(ContentBlock::Image {
        src: resolved,
        alt,
        caption: None,
    })
}

fn parse_xhtml_blocks(
    xhtml: &str,
    chapter_dir: &str,
    heading_counter: &mut usize,
) -> Vec<ContentBlock> {
    let mut reader = Reader::from_str(xhtml);
    reader.config_mut().check_end_names = false;
    reader.config_mut().trim_text(false);

    let mut blocks: Vec<ContentBlock> = Vec::new();
    let mut skip_depth: usize = 0;

    let mut style = InlineStyle::default();
    let mut style_stack: Vec<(&'static str, InlineStyle)> = Vec::new();

    let mut container = ActiveContainer::None;
    let mut current_spans: Vec<TextSpan> = Vec::new();

    // List state
    let mut list_stack: Vec<(bool, Vec<Vec<TextSpan>>)> = Vec::new();

    // Table state
    let mut in_table = false;
    let mut table_rows: Vec<Vec<String>> = Vec::new();
    let mut current_row: Vec<String> = Vec::new();

    let flush_current = |container: &mut ActiveContainer,
                         current_spans: &mut Vec<TextSpan>,
                         blocks: &mut Vec<ContentBlock>,
                         list_stack: &mut Vec<(bool, Vec<Vec<TextSpan>>)>,
                         current_row: &mut Vec<String>,
                         heading_counter: &mut usize| {
        let spans = normalize_spans(std::mem::take(current_spans));
        let full_text: String = spans.iter().map(|s| s.text.as_str()).collect();
        let trimmed = full_text.trim();

        match *container {
            ActiveContainer::Heading(level) => {
                if !trimmed.is_empty() {
                    let id = format!("h-{heading_counter}");
                    *heading_counter += 1;
                    blocks.push(ContentBlock::Heading {
                        id,
                        level,
                        text: trimmed.split_whitespace().collect::<Vec<_>>().join(" "),
                    });
                }
            }
            ActiveContainer::Paragraph => {
                if !trimmed.is_empty() {
                    blocks.push(ContentBlock::Paragraph { spans });
                }
            }
            ActiveContainer::Blockquote => {
                if !trimmed.is_empty() {
                    blocks.push(ContentBlock::Blockquote { spans });
                }
            }
            ActiveContainer::ListItem => {
                if !trimmed.is_empty() {
                    if let Some((_, items)) = list_stack.last_mut() {
                        items.push(spans);
                    } else {
                        blocks.push(ContentBlock::Paragraph { spans });
                    }
                }
            }
            ActiveContainer::TableCell => {
                current_row.push(trimmed.split_whitespace().collect::<Vec<_>>().join(" "));
            }
            ActiveContainer::Figcaption => {
                if !trimmed.is_empty() {
                    let cap = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
                    if let Some(ContentBlock::Image { caption, .. }) = blocks.last_mut() {
                        if caption.is_none() {
                            *caption = Some(cap);
                        } else {
                            blocks.push(ContentBlock::Paragraph { spans });
                        }
                    } else {
                        blocks.push(ContentBlock::Paragraph { spans });
                    }
                }
            }
            ActiveContainer::None => {}
        }
        *container = ActiveContainer::None;
    };

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let tag = e.local_name().as_ref().to_ascii_lowercase();
                if matches!(tag.as_str(), "head" | "script" | "style" | "title") {
                    skip_depth += 1;
                    continue;
                }
                if skip_depth > 0 {
                    continue;
                }

                if matches!(tag.as_str(), "img" | "image") {
                    if let Some(img_block) = extract_image_block(&e, &tag, chapter_dir) {
                        flush_current(
                            &mut container,
                            &mut current_spans,
                            &mut blocks,
                            &mut list_stack,
                            &mut current_row,
                            heading_counter,
                        );
                        blocks.push(img_block);
                    }
                    continue;
                }

                match tag.as_str() {
                    "figcaption" => {
                        flush_current(
                            &mut container,
                            &mut current_spans,
                            &mut blocks,
                            &mut list_stack,
                            &mut current_row,
                            heading_counter,
                        );
                        container = ActiveContainer::Figcaption;
                    }
                    "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                        flush_current(
                            &mut container,
                            &mut current_spans,
                            &mut blocks,
                            &mut list_stack,
                            &mut current_row,
                            heading_counter,
                        );
                        let lvl = tag[1..].parse::<u8>().unwrap_or(2).clamp(1, 4);
                        container = ActiveContainer::Heading(lvl);
                    }
                    "p" => {
                        if !matches!(container, ActiveContainer::Blockquote | ActiveContainer::ListItem | ActiveContainer::TableCell) {
                            flush_current(
                                &mut container,
                                &mut current_spans,
                                &mut blocks,
                                &mut list_stack,
                                &mut current_row,
                                heading_counter,
                            );
                            container = ActiveContainer::Paragraph;
                        }
                    }
                    "blockquote" => {
                        flush_current(
                            &mut container,
                            &mut current_spans,
                            &mut blocks,
                            &mut list_stack,
                            &mut current_row,
                            heading_counter,
                        );
                        container = ActiveContainer::Blockquote;
                    }
                    "ul" | "ol" => {
                        flush_current(
                            &mut container,
                            &mut current_spans,
                            &mut blocks,
                            &mut list_stack,
                            &mut current_row,
                            heading_counter,
                        );
                        list_stack.push((tag == "ol", Vec::new()));
                    }
                    "li" => {
                        flush_current(
                            &mut container,
                            &mut current_spans,
                            &mut blocks,
                            &mut list_stack,
                            &mut current_row,
                            heading_counter,
                        );
                        container = ActiveContainer::ListItem;
                    }
                    "table" if !in_table => {
                        flush_current(
                            &mut container,
                            &mut current_spans,
                            &mut blocks,
                            &mut list_stack,
                            &mut current_row,
                            heading_counter,
                        );
                        in_table = true;
                        table_rows.clear();
                    }
                    "tr" if in_table => {
                        current_row.clear();
                    }
                    "th" | "td" if in_table => {
                        container = ActiveContainer::TableCell;
                        current_spans.clear();
                    }
                    "b" | "strong" => {
                        style_stack.push(("b", style.clone()));
                        style.bold = true;
                    }
                    "i" | "em" => {
                        style_stack.push(("i", style.clone()));
                        style.italic = true;
                    }
                    "u" => {
                        style_stack.push(("u", style.clone()));
                        style.underline = true;
                    }
                    "s" | "del" | "strike" => {
                        style_stack.push(("s", style.clone()));
                        style.strike = true;
                    }
                    "code" | "tt" | "kbd" => {
                        style_stack.push(("code", style.clone()));
                        style.code = true;
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(e)) => {
                if skip_depth > 0 {
                    continue;
                }
                let tag = e.local_name().as_ref().to_ascii_lowercase();
                if matches!(tag.as_str(), "img" | "image") {
                    if let Some(img_block) = extract_image_block(&e, &tag, chapter_dir) {
                        flush_current(
                            &mut container,
                            &mut current_spans,
                            &mut blocks,
                            &mut list_stack,
                            &mut current_row,
                            heading_counter,
                        );
                        blocks.push(img_block);
                    }
                } else if tag == "hr" {
                    flush_current(
                        &mut container,
                        &mut current_spans,
                        &mut blocks,
                        &mut list_stack,
                        &mut current_row,
                        heading_counter,
                    );
                    if !matches!(blocks.last(), Some(ContentBlock::Divider)) {
                        blocks.push(ContentBlock::Divider);
                    }
                } else if tag == "br" && container != ActiveContainer::None {
                    push_inline_span(&mut current_spans, &style, "\n".to_string());
                }
            }
            Ok(Event::Text(e)) => {
                if skip_depth > 0 {
                    continue;
                }
                let text = unescape_html_entities(&e);
                if text.is_empty() {
                    continue;
                }
                if container == ActiveContainer::None {
                    if text.trim().is_empty() {
                        continue;
                    }
                    container = ActiveContainer::Paragraph;
                }
                push_inline_span(&mut current_spans, &style, text);
            }
            Ok(Event::GeneralRef(e)) => {
                if skip_depth > 0 {
                    continue;
                }
                let entity = format!("&{};", &*e);
                let text = unescape_html_entities(&entity);
                if text.is_empty() {
                    continue;
                }
                if container == ActiveContainer::None {
                    if text.trim().is_empty() {
                        continue;
                    }
                    container = ActiveContainer::Paragraph;
                }
                push_inline_span(&mut current_spans, &style, text);
            }
            Ok(Event::End(e)) => {
                let tag = e.local_name().as_ref().to_ascii_lowercase();
                if matches!(tag.as_str(), "head" | "script" | "style" | "title") {
                    skip_depth = skip_depth.saturating_sub(1);
                    continue;
                }
                if skip_depth > 0 {
                    continue;
                }

                match tag.as_str() {
                    "figcaption" if container == ActiveContainer::Figcaption => {
                        flush_current(
                            &mut container,
                            &mut current_spans,
                            &mut blocks,
                            &mut list_stack,
                            &mut current_row,
                            heading_counter,
                        );
                    }
                    "h1" | "h2" | "h3" | "h4" | "h5" | "h6"
                        if matches!(container, ActiveContainer::Heading(_)) =>
                    {
                        flush_current(
                            &mut container,
                            &mut current_spans,
                            &mut blocks,
                            &mut list_stack,
                            &mut current_row,
                            heading_counter,
                        );
                    }
                    "p" if container == ActiveContainer::Paragraph => {
                        flush_current(
                            &mut container,
                            &mut current_spans,
                            &mut blocks,
                            &mut list_stack,
                            &mut current_row,
                            heading_counter,
                        );
                    }
                    "p" if container == ActiveContainer::Blockquote => {
                        push_inline_span(&mut current_spans, &style, " ".to_string());
                    }
                    "blockquote" if container == ActiveContainer::Blockquote => {
                        flush_current(
                            &mut container,
                            &mut current_spans,
                            &mut blocks,
                            &mut list_stack,
                            &mut current_row,
                            heading_counter,
                        );
                    }
                    "li" if container == ActiveContainer::ListItem => {
                        flush_current(
                            &mut container,
                            &mut current_spans,
                            &mut blocks,
                            &mut list_stack,
                            &mut current_row,
                            heading_counter,
                        );
                    }
                    "ul" | "ol" => {
                        if let Some((ordered, items)) = list_stack.pop() {
                            if !items.is_empty() {
                                blocks.push(ContentBlock::List { ordered, items });
                            }
                        }
                    }
                    "th" | "td" if container == ActiveContainer::TableCell => {
                        flush_current(
                            &mut container,
                            &mut current_spans,
                            &mut blocks,
                            &mut list_stack,
                            &mut current_row,
                            heading_counter,
                        );
                    }
                    "tr" if in_table => {
                        if !current_row.is_empty() {
                            table_rows.push(std::mem::take(&mut current_row));
                        }
                    }
                    "table" if in_table => {
                        in_table = false;
                        if !table_rows.is_empty() {
                            blocks.push(ContentBlock::Table {
                                rows: std::mem::take(&mut table_rows),
                            });
                        }
                    }
                    "div" | "section" | "article" | "body"
                        if container == ActiveContainer::Paragraph =>
                    {
                        flush_current(
                            &mut container,
                            &mut current_spans,
                            &mut blocks,
                            &mut list_stack,
                            &mut current_row,
                            heading_counter,
                        );
                    }
                    "b" | "strong" | "i" | "em" | "u" | "s" | "del" | "strike" | "code"
                    | "tt" | "kbd" => {
                        if let Some((_, prev)) = style_stack.pop() {
                            style = prev;
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }

    flush_current(
        &mut container,
        &mut current_spans,
        &mut blocks,
        &mut list_stack,
        &mut current_row,
        heading_counter,
    );

    blocks
}

fn push_inline_span(spans: &mut Vec<TextSpan>, style: &InlineStyle, raw: String) {
    // Collapse internal HTML whitespace runs into single spaces while preserving edge spaces
    let mut collapsed = String::with_capacity(raw.len());
    let mut last_ws = false;
    for ch in raw.chars() {
        if ch == '\n' {
            collapsed.push('\n');
            last_ws = true;
        } else if ch.is_whitespace() {
            if !last_ws {
                collapsed.push(' ');
                last_ws = true;
            }
        } else {
            collapsed.push(ch);
            last_ws = false;
        }
    }

    if collapsed.is_empty() {
        return;
    }

    if let Some(last) = spans.last_mut() {
        let last_style = InlineStyle {
            bold: last.bold,
            italic: last.italic,
            underline: last.underline,
            strike: last.strike,
            code: last.code,
        };
        if last_style.matches(style) {
            if last.text.ends_with(' ') && collapsed.starts_with(' ') {
                last.text.push_str(&collapsed[1..]);
            } else {
                last.text.push_str(&collapsed);
            }
            return;
        }
    }

    spans.push(TextSpan {
        text: collapsed,
        bold: style.bold,
        italic: style.italic,
        underline: style.underline,
        strike: style.strike,
        code: style.code,
    });
}

fn normalize_spans(mut spans: Vec<TextSpan>) -> Vec<TextSpan> {
    if let Some(first) = spans.first_mut() {
        first.text = first.text.trim_start().to_string();
    }
    if let Some(last) = spans.last_mut() {
        last.text = last.text.trim_end().to_string();
    }
    spans.retain(|s| !s.text.is_empty());
    spans
}

fn is_html_media_type(media_type: &str, href: &str) -> bool {
    let mt = media_type.to_ascii_lowercase();
    if mt.contains("html") || mt.contains("xhtml") {
        return true;
    }
    if mt.is_empty() {
        let lower = href.to_ascii_lowercase();
        return lower.ends_with(".xhtml") || lower.ends_with(".html") || lower.ends_with(".htm");
    }
    false
}

fn parent_dir(path: &str) -> String {
    match path.rsplit_once('/') {
        Some((dir, _)) => dir.to_string(),
        None => String::new(),
    }
}

fn resolve_href(base_dir: &str, raw_href: &str) -> String {
    let without_frag = raw_href.split('#').next().unwrap_or(raw_href);
    let decoded = percent_decode(without_frag).replace('\\', "/");

    let combined = if decoded.starts_with('/') || base_dir.is_empty() {
        decoded.trim_start_matches('/').to_string()
    } else {
        format!("{base_dir}/{}", decoded.trim_start_matches('/'))
    };

    let mut parts: Vec<&str> = Vec::new();
    for seg in combined.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    parts.join("/")
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((h << 4) | l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn attr_val(e: &quick_xml::events::BytesStart<'_>, key_local: &str) -> Option<String> {
    for attr in e.attributes().flatten() {
        if attr.key.local_name().as_ref() == key_local {
            if let Ok(val) = attr.normalized_value(Default::default()) {
                return Some(val.into_owned());
            }
        }
    }
    None
}

fn unescape_html_entities(text: &str) -> String {
    let pre = text
        .replace("&nbsp;", "\u{00A0}")
        .replace("&mdash;", "—")
        .replace("&ndash;", "–")
        .replace("&hellip;", "…")
        .replace("&ldquo;", "“")
        .replace("&rdquo;", "”")
        .replace("&lsquo;", "‘")
        .replace("&rsquo;", "’")
        .replace("&copy;", "©");
    quick_xml::escape::unescape(&pre)
        .map(|c| c.into_owned())
        .unwrap_or(pre)
}

fn read_bounded_bytes<R: Read>(mut reader: R, limit: u64, name: &str) -> Result<Vec<u8>, AppError> {
    let mut buf = Vec::new();
    reader
        .by_ref()
        .take(limit + 1)
        .read_to_end(&mut buf)
        .map_err(|e| AppError::ParseError(format!("Failed to read {name}: {e}")))?;
    if (buf.len() as u64) > limit {
        return Err(AppError::ParseError(format!(
            "EPUB entry '{name}' exceeds safe decompressed size limit."
        )));
    }
    Ok(buf)
}

fn read_zip_string<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    name: &str,
) -> Result<Option<String>, AppError> {
    let target_norm = name.replace('\\', "/");
    match archive.by_name(&target_norm) {
        Ok(f) => {
            let bytes = read_bounded_bytes(f, MAX_EPUB_TEXT_ENTRY_BYTES, name)?;
            let content = String::from_utf8(bytes).map_err(|e| {
                AppError::ParseError(format!("Failed to read {name} as UTF-8: {e}"))
            })?;
            return Ok(Some(content));
        }
        Err(zip::result::ZipError::FileNotFound) => {}
        Err(e) => {
            return Err(AppError::ParseError(format!(
                "Failed to open {name} in EPUB: {e}"
            )));
        }
    }

    let mut matched_index = None;
    for i in 0..archive.len() {
        if let Ok(entry) = archive.by_index(i) {
            if let Ok(raw_name) = entry.name() {
                if raw_name.replace('\\', "/").eq_ignore_ascii_case(&target_norm) {
                    matched_index = Some(i);
                    break;
                }
            }
        }
    }

    let Some(idx) = matched_index else {
        return Ok(None);
    };

    let file = archive
        .by_index(idx)
        .map_err(|e| AppError::ParseError(format!("Failed to open {name} in EPUB: {e}")))?;
    let bytes = read_bounded_bytes(file, MAX_EPUB_TEXT_ENTRY_BYTES, name)?;
    let content = String::from_utf8(bytes)
        .map_err(|e| AppError::ParseError(format!("Failed to read {name} as UTF-8: {e}")))?;
    Ok(Some(content))
}

fn read_zip_bytes<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    name: &str,
) -> Result<Option<Vec<u8>>, AppError> {
    let target_norm = name.replace('\\', "/");
    match archive.by_name(&target_norm) {
        Ok(f) => {
            let buf = read_bounded_bytes(f, MAX_EPUB_ASSET_BYTES, name)?;
            return Ok(Some(buf));
        }
        Err(zip::result::ZipError::FileNotFound) => {}
        Err(e) => {
            return Err(AppError::ParseError(format!(
                "Failed to open {name} in EPUB: {e}"
            )));
        }
    }

    let mut matched_index = None;
    for i in 0..archive.len() {
        if let Ok(entry) = archive.by_index(i) {
            if let Ok(raw_name) = entry.name() {
                if raw_name.replace('\\', "/").eq_ignore_ascii_case(&target_norm) {
                    matched_index = Some(i);
                    break;
                }
            }
        }
    }

    let Some(idx) = matched_index else {
        return Ok(None);
    };

    let file = archive
        .by_index(idx)
        .map_err(|e| AppError::ParseError(format!("Failed to open {name} in EPUB: {e}")))?;
    let buf = read_bounded_bytes(file, MAX_EPUB_ASSET_BYTES, name)?;
    Ok(Some(buf))
}
