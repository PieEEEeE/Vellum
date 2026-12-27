use std::collections::HashMap;
use std::io::Read;

use quick_xml::Reader;
use quick_xml::events::Event;
use zip::ZipArchive;

use crate::models::{AppError, BookContent, BookFormat, Chapter, ContentBlock, TextSpan, TocEntry};
use crate::parsers::{count_block_words, title_from_filename};

const MAX_DOCX_ARCHIVE_ENTRIES: usize = 5_000;
const MAX_DOCX_XML_BYTES: u64 = 24 * 1024 * 1024;

#[derive(Debug, Default)]
struct CoreMetadata {
    title: Option<String>,
    author: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct RunStyle {
    bold: bool,
    italic: bool,
    underline: bool,
    strike: bool,
    code: bool,
}

impl RunStyle {
    fn matches(&self, other: &RunStyle) -> bool {
        self.bold == other.bold
            && self.italic == other.italic
            && self.underline == other.underline
            && self.strike == other.strike
            && self.code == other.code
    }
}

#[derive(Debug)]
enum RawBlock {
    Heading { level: u8, text: String },
    Paragraph { spans: Vec<TextSpan> },
    ListItem { ordered: bool, spans: Vec<TextSpan> },
    Blockquote { spans: Vec<TextSpan> },
    Table { rows: Vec<Vec<String>> },
    Divider,
}

pub fn parse_docx(id: &str, file_name: &str, bytes: &[u8]) -> Result<BookContent, AppError> {
    let cursor = std::io::Cursor::new(bytes);
    let mut archive = ZipArchive::new(cursor)
        .map_err(|e| AppError::ParseError(format!("Invalid DOCX archive: {e}")))?;
    if archive.len() > MAX_DOCX_ARCHIVE_ENTRIES {
        return Err(AppError::ParseError(
            "DOCX archive contains too many entries.".to_string(),
        ));
    }

    let metadata = read_core_metadata(&mut archive);
    let numbering_map = read_numbering_map(&mut archive);

    let doc_xml = read_zip_entry_string(&mut archive, "word/document.xml")?
        .ok_or_else(|| AppError::ParseError("DOCX is missing word/document.xml".to_string()))?;

    let raw_blocks = parse_document_xml(&doc_xml, &numbering_map)?;
    let merged_blocks = merge_lists_and_clean(raw_blocks);

    let fallback_title = title_from_filename(file_name);
    let first_title_heading = merged_blocks.iter().find_map(|b| match b {
        ContentBlock::Heading { level: 1, text, .. } if !text.trim().is_empty() => {
            Some(text.trim().to_string())
        }
        _ => None,
    });

    let title = metadata
        .title
        .filter(|t| !t.trim().is_empty())
        .or(first_title_heading)
        .unwrap_or(fallback_title);

    let author = metadata
        .author
        .filter(|a| !a.trim().is_empty())
        .unwrap_or_else(|| "Unknown Author".to_string());

    let (chapters, toc) = build_chapters_and_toc(merged_blocks, &title);
    let word_count: usize = chapters.iter().map(|c| c.word_count).sum();
    let has_extracted_text = word_count > 0
        || chapters
            .iter()
            .any(|c| c.blocks.iter().any(|b| matches!(b, ContentBlock::Table { .. })));

    Ok(BookContent {
        id: id.to_string(),
        title,
        author,
        format: BookFormat::Docx,
        has_extracted_text,
        page_count: None,
        word_count,
        cover_image: None,
        parser_version: 2,
        duration_secs: None,
        audio_tracks: Vec::new(),
        audio_chapters: Vec::new(),
        toc,
        chapters,
    })
}

fn read_bounded_utf8<R: Read>(mut reader: R, limit: u64, name: &str) -> Result<String, AppError> {
    let mut buf = Vec::new();
    reader
        .by_ref()
        .take(limit + 1)
        .read_to_end(&mut buf)
        .map_err(|e| AppError::ParseError(format!("Failed to read {name}: {e}")))?;
    if (buf.len() as u64) > limit {
        return Err(AppError::ParseError(format!(
            "DOCX entry '{name}' exceeds safe decompressed size limit."
        )));
    }
    String::from_utf8(buf)
        .map_err(|e| AppError::ParseError(format!("Failed to read {name} as UTF-8: {e}")))
}

fn read_zip_entry_string<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    name: &str,
) -> Result<Option<String>, AppError> {
    let target_norm = name.replace('\\', "/");
    match archive.by_name(&target_norm) {
        Ok(f) => {
            let content = read_bounded_utf8(f, MAX_DOCX_XML_BYTES, name)?;
            return Ok(Some(content));
        }
        Err(zip::result::ZipError::FileNotFound) => {}
        Err(e) => {
            return Err(AppError::ParseError(format!(
                "Failed to open {name} in DOCX: {e}"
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

    let file = archive.by_index(idx).map_err(|e| {
        AppError::ParseError(format!("Failed to open {name} in DOCX: {e}"))
    })?;
    let content = read_bounded_utf8(file, MAX_DOCX_XML_BYTES, name)?;
    Ok(Some(content))
}

fn read_core_metadata<R: Read + std::io::Seek>(archive: &mut ZipArchive<R>) -> CoreMetadata {
    let mut meta = CoreMetadata::default();
    let Ok(Some(xml)) = read_zip_entry_string(archive, "docProps/core.xml") else {
        return meta;
    };

    let mut reader = Reader::from_str(&xml);
    reader.config_mut().trim_text(true);

    let mut current_tag: Option<String> = None;
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let local = e.local_name().as_ref().to_string();
                if local == "title" || local == "creator" {
                    current_tag = Some(local);
                } else {
                    current_tag = None;
                }
            }
            Ok(Event::Text(e)) => {
                if let Some(tag) = &current_tag {
                    let val = quick_xml::escape::unescape(&e)
                        .map(|c| c.into_owned())
                        .unwrap_or_else(|_| e.to_string());
                    let trimmed = val.trim().to_string();
                    if !trimmed.is_empty() {
                        match tag.as_str() {
                            "title" => meta.title = Some(trimmed),
                            "creator" => meta.author = Some(trimmed),
                            _ => {}
                        }
                    }
                }
            }
            Ok(Event::End(_)) => {
                current_tag = None;
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    meta
}

fn read_numbering_map<R: Read + std::io::Seek>(archive: &mut ZipArchive<R>) -> HashMap<String, bool> {
    let mut result = HashMap::new();
    let Ok(Some(xml)) = read_zip_entry_string(archive, "word/numbering.xml") else {
        return result;
    };

    let mut abstract_ordered: HashMap<String, bool> = HashMap::new();
    let mut num_to_abstract: HashMap<String, String> = HashMap::new();

    let mut reader = Reader::from_str(&xml);
    reader.config_mut().trim_text(true);

    let mut current_abstract_id: Option<String> = None;
    let mut current_num_id: Option<String> = None;

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) | Ok(Event::Empty(e)) => {
                let local = e.local_name();
                match local.as_ref() {
                    "abstractNum" => {
                        current_abstract_id = attr_val(&e, "abstractNumId");
                    }
                    "numFmt" => {
                        if let (Some(abs_id), Some(fmt)) =
                            (&current_abstract_id, attr_val(&e, "val"))
                        {
                            let is_ordered = fmt != "bullet" && fmt != "none";
                            abstract_ordered.entry(abs_id.clone()).or_insert(is_ordered);
                        }
                    }
                    "num" => {
                        current_num_id = attr_val(&e, "numId");
                    }
                    "abstractNumId" => {
                        if let (Some(num_id), Some(abs_id)) =
                            (&current_num_id, attr_val(&e, "val"))
                        {
                            num_to_abstract.insert(num_id.clone(), abs_id);
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::End(e)) => {
                let local = e.local_name();
                if local.as_ref() == "abstractNum" {
                    current_abstract_id = None;
                } else if local.as_ref() == "num" {
                    current_num_id = None;
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }

    for (num_id, abs_id) in num_to_abstract {
        if let Some(&ordered) = abstract_ordered.get(&abs_id) {
            result.insert(num_id, ordered);
        }
    }
    result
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

fn parse_document_xml(
    xml: &str,
    numbering_map: &HashMap<String, bool>,
) -> Result<Vec<RawBlock>, AppError> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);

    let mut blocks: Vec<RawBlock> = Vec::new();

    // Paragraph state
    let mut in_p = false;
    let mut in_p_pr = false;
    let mut p_style: Option<String> = None;
    let mut p_num_id: Option<String> = None;
    let mut p_spans: Vec<TextSpan> = Vec::new();

    // Run state
    let mut in_r = false;
    let mut in_r_pr = false;
    let mut in_t = false;
    let mut run_style = RunStyle::default();
    let mut run_text = String::new();

    // Table state
    let mut in_tbl = false;
    let mut tbl_rows: Vec<Vec<String>> = Vec::new();
    let mut current_row: Vec<String> = Vec::new();
    let mut current_cell_paras: Vec<String> = Vec::new();
    let mut in_tc = false;
    let mut cell_para_buf = String::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let local = e.local_name();
                match local.as_ref() {
                    "tbl" if !in_tbl => {
                        in_tbl = true;
                        tbl_rows.clear();
                    }
                    "tr" if in_tbl => {
                        current_row.clear();
                    }
                    "tc" if in_tbl => {
                        in_tc = true;
                        current_cell_paras.clear();
                    }
                    "p" => {
                        in_p = true;
                        in_p_pr = false;
                        p_style = None;
                        p_num_id = None;
                        p_spans.clear();
                        if in_tc {
                            cell_para_buf.clear();
                        }
                    }
                    "pPr" if in_p => {
                        in_p_pr = true;
                    }
                    "pStyle" if in_p_pr => {
                        p_style = attr_val(&e, "val");
                    }
                    "numId" if in_p_pr => {
                        p_num_id = attr_val(&e, "val");
                    }
                    "r" if in_p => {
                        in_r = true;
                        in_r_pr = false;
                        run_style = RunStyle::default();
                        run_text.clear();
                    }
                    "rPr" if in_r => {
                        in_r_pr = true;
                    }
                    "t" if in_r => {
                        in_t = true;
                    }
                    "b" if in_r_pr => {
                        run_style.bold = attr_bool_enabled(&e);
                    }
                    "i" if in_r_pr => {
                        run_style.italic = attr_bool_enabled(&e);
                    }
                    "u" if in_r_pr => {
                        let val = attr_val(&e, "val").unwrap_or_else(|| "single".to_string());
                        run_style.underline = val != "none";
                    }
                    "strike" if in_r_pr => {
                        run_style.strike = attr_bool_enabled(&e);
                    }
                    "rFonts" if in_r_pr => {
                        if is_monospace_font(&e) {
                            run_style.code = true;
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(e)) => {
                let local = e.local_name();
                match local.as_ref() {
                    "pStyle" if in_p_pr => {
                        p_style = attr_val(&e, "val");
                    }
                    "numId" if in_p_pr => {
                        p_num_id = attr_val(&e, "val");
                    }
                    "b" if in_r_pr => {
                        run_style.bold = attr_bool_enabled(&e);
                    }
                    "i" if in_r_pr => {
                        run_style.italic = attr_bool_enabled(&e);
                    }
                    "u" if in_r_pr => {
                        let val = attr_val(&e, "val").unwrap_or_else(|| "single".to_string());
                        run_style.underline = val != "none";
                    }
                    "strike" if in_r_pr => {
                        run_style.strike = attr_bool_enabled(&e);
                    }
                    "rFonts" if in_r_pr => {
                        if is_monospace_font(&e) {
                            run_style.code = true;
                        }
                    }
                    "tab" if in_r => {
                        run_text.push(' ');
                    }
                    "br" if in_r => {
                        if attr_val(&e, "type").as_deref() == Some("page") && !in_tc {
                            // Flush current text before page break
                            if !run_text.is_empty() {
                                push_span(&mut p_spans, &run_style, std::mem::take(&mut run_text));
                            }
                            if !p_spans.is_empty() {
                                push_paragraph_block(
                                    &mut blocks,
                                    p_style.as_deref(),
                                    p_num_id.as_deref(),
                                    numbering_map,
                                    std::mem::take(&mut p_spans),
                                );
                            }
                            blocks.push(RawBlock::Divider);
                        } else {
                            run_text.push('\n');
                        }
                    }
                    "cr" if in_r => {
                        run_text.push('\n');
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(e)) => {
                if in_t {
                    let text = quick_xml::escape::unescape(&e)
                        .map(|c| c.into_owned())
                        .unwrap_or_else(|_| e.to_string());
                    run_text.push_str(&text);
                }
            }
            Ok(Event::End(e)) => {
                let local = e.local_name();
                match local.as_ref() {
                    "t" => {
                        in_t = false;
                    }
                    "rPr" => {
                        in_r_pr = false;
                    }
                    "r" if in_r => {
                        if !run_text.is_empty() {
                            if in_tc {
                                cell_para_buf.push_str(&run_text);
                            } else {
                                push_span(&mut p_spans, &run_style, std::mem::take(&mut run_text));
                            }
                        }
                        run_text.clear();
                        in_r = false;
                    }
                    "pPr" => {
                        in_p_pr = false;
                    }
                    "p" if in_p => {
                        in_p = false;
                        if in_tc {
                            let trimmed = cell_para_buf.trim().to_string();
                            if !trimmed.is_empty() {
                                current_cell_paras.push(trimmed);
                            }
                            cell_para_buf.clear();
                        } else {
                            push_paragraph_block(
                                &mut blocks,
                                p_style.as_deref(),
                                p_num_id.as_deref(),
                                numbering_map,
                                std::mem::take(&mut p_spans),
                            );
                        }
                    }
                    "tc" if in_tc => {
                        in_tc = false;
                        current_row.push(current_cell_paras.join(" / "));
                        current_cell_paras.clear();
                    }
                    "tr" if in_tbl => {
                        if !current_row.is_empty() {
                            tbl_rows.push(std::mem::take(&mut current_row));
                        }
                    }
                    "tbl" if in_tbl => {
                        in_tbl = false;
                        if !tbl_rows.is_empty() {
                            blocks.push(RawBlock::Table {
                                rows: std::mem::take(&mut tbl_rows),
                            });
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(AppError::ParseError(format!(
                    "Malformed DOCX XML in word/document.xml: {e}"
                )));
            }
            _ => {}
        }
    }

    Ok(blocks)
}

fn attr_bool_enabled(e: &quick_xml::events::BytesStart<'_>) -> bool {
    match attr_val(e, "val").as_deref() {
        Some("0") | Some("false") | Some("off") => false,
        _ => true,
    }
}

fn is_monospace_font(e: &quick_xml::events::BytesStart<'_>) -> bool {
    for key in ["ascii", "hAnsi", "cs"] {
        if let Some(font) = attr_val(e, key) {
            let lower = font.to_ascii_lowercase();
            if lower.contains("mono")
                || lower.contains("consolas")
                || lower.contains("courier")
                || lower.contains("fira code")
                || lower.contains("jetbrains")
                || lower.contains("menlo")
            {
                return true;
            }
        }
    }
    false
}

fn push_span(spans: &mut Vec<TextSpan>, style: &RunStyle, text: String) {
    if text.is_empty() {
        return;
    }
    if let Some(last) = spans.last_mut() {
        let last_style = RunStyle {
            bold: last.bold,
            italic: last.italic,
            underline: last.underline,
            strike: last.strike,
            code: last.code,
        };
        if last_style.matches(style) {
            last.text.push_str(&text);
            return;
        }
    }
    spans.push(TextSpan {
        text,
        bold: style.bold,
        italic: style.italic,
        underline: style.underline,
        strike: style.strike,
        code: style.code,
    });
}

fn push_paragraph_block(
    blocks: &mut Vec<RawBlock>,
    p_style: Option<&str>,
    num_id: Option<&str>,
    numbering_map: &HashMap<String, bool>,
    spans: Vec<TextSpan>,
) {
    let full_text: String = spans.iter().map(|s| s.text.as_str()).collect();
    if full_text.trim().is_empty() {
        return;
    }

    if let Some(style) = p_style {
        if let Some(level) = heading_level_from_style(style) {
            blocks.push(RawBlock::Heading {
                level,
                text: full_text.trim().to_string(),
            });
            return;
        }

        let lower = style.to_ascii_lowercase();
        if lower.contains("quote") {
            blocks.push(RawBlock::Blockquote { spans });
            return;
        }
        if lower.contains("listbullet") {
            blocks.push(RawBlock::ListItem {
                ordered: false,
                spans,
            });
            return;
        }
        if lower.contains("listnumber") {
            blocks.push(RawBlock::ListItem {
                ordered: true,
                spans,
            });
            return;
        }
    }

    if let Some(nid) = num_id {
        if nid != "0" {
            let ordered = numbering_map.get(nid).copied().unwrap_or(false);
            blocks.push(RawBlock::ListItem { ordered, spans });
            return;
        }
    }

    blocks.push(RawBlock::Paragraph { spans });
}

fn heading_level_from_style(style: &str) -> Option<u8> {
    let lower = style.to_ascii_lowercase().replace(' ', "");
    if lower == "title" {
        return Some(1);
    }
    if lower == "subtitle" {
        return Some(2);
    }
    if let Some(rest) = lower.strip_prefix("heading") {
        if let Ok(lvl) = rest.parse::<u8>() {
            return Some(lvl.clamp(1, 4));
        }
    }
    None
}

fn merge_lists_and_clean(raw_blocks: Vec<RawBlock>) -> Vec<ContentBlock> {
    let mut out: Vec<ContentBlock> = Vec::new();
    let mut heading_counter = 0usize;

    for raw in raw_blocks {
        match raw {
            RawBlock::Heading { level, text } => {
                let id = format!("h-{heading_counter}");
                heading_counter += 1;
                out.push(ContentBlock::Heading { id, level, text });
            }
            RawBlock::Paragraph { spans } => {
                out.push(ContentBlock::Paragraph { spans });
            }
            RawBlock::Blockquote { spans } => {
                out.push(ContentBlock::Blockquote { spans });
            }
            RawBlock::Table { rows } => {
                out.push(ContentBlock::Table { rows });
            }
            RawBlock::Divider => {
                if !matches!(out.last(), Some(ContentBlock::Divider)) {
                    out.push(ContentBlock::Divider);
                }
            }
            RawBlock::ListItem { ordered, spans } => {
                if let Some(ContentBlock::List {
                    ordered: prev_ordered,
                    items,
                }) = out.last_mut()
                {
                    if *prev_ordered == ordered {
                        items.push(spans);
                        continue;
                    }
                }
                out.push(ContentBlock::List {
                    ordered,
                    items: vec![spans],
                });
            }
        }
    }

    out
}

fn build_chapters_and_toc(blocks: Vec<ContentBlock>, book_title: &str) -> (Vec<Chapter>, Vec<TocEntry>) {
    let has_h1 = blocks
        .iter()
        .any(|b| matches!(b, ContentBlock::Heading { level: 1, .. }));
    let split_level = if has_h1 { 1 } else { 2 };

    let mut chapters: Vec<Chapter> = Vec::new();
    let mut current_blocks: Vec<ContentBlock> = Vec::new();
    let mut current_title: Option<String> = None;

    for block in blocks {
        let is_split_heading = matches!(
            &block,
            ContentBlock::Heading { level, .. } if *level <= split_level
        );

        if is_split_heading && !current_blocks.is_empty() {
            let idx = chapters.len();
            let title = current_title
                .take()
                .unwrap_or_else(|| format!("Section {}", idx + 1));
            let wc = current_blocks.iter().map(count_block_words).sum();
            chapters.push(Chapter {
                index: idx,
                id: format!("ch-{idx}"),
                title,
                page_number: None,
                blocks: std::mem::take(&mut current_blocks),
                word_count: wc,
            });
        }

        if let ContentBlock::Heading { text, level, .. } = &block {
            if *level <= split_level && current_title.is_none() {
                current_title = Some(text.clone());
            }
        }

        current_blocks.push(block);
    }

    if !current_blocks.is_empty() || chapters.is_empty() {
        let idx = chapters.len();
        let title = current_title.unwrap_or_else(|| {
            if idx == 0 {
                book_title.to_string()
            } else {
                format!("Section {}", idx + 1)
            }
        });
        let wc = current_blocks.iter().map(count_block_words).sum();
        chapters.push(Chapter {
            index: idx,
            id: format!("ch-{idx}"),
            title,
            page_number: None,
            blocks: current_blocks,
            word_count: wc,
        });
    }

    // If a single chapter is very large (> 3500 words) and has no headings to split on,
    // split gently on paragraph boundaries so pagination and scrolling feel crisp.
    let chapters = split_oversized_chapters(chapters, 2500);

    // Build TOC from headings inside final chapters
    let mut toc: Vec<TocEntry> = Vec::new();
    for ch in &chapters {
        let mut found_heading_in_ch = false;
        for block in &ch.blocks {
            if let ContentBlock::Heading { id, level, text } = block {
                if *level <= 3 {
                    found_heading_in_ch = true;
                    toc.push(TocEntry {
                        id: id.clone(),
                        title: text.clone(),
                        level: *level,
                        chapter_index: ch.index,
                        page_number: None,
                    });
                }
            }
        }
        if !found_heading_in_ch {
            toc.push(TocEntry {
                id: ch.id.clone(),
                title: ch.title.clone(),
                level: 1,
                chapter_index: ch.index,
                page_number: None,
            });
        }
    }

    (chapters, toc)
}

fn split_oversized_chapters(chapters: Vec<Chapter>, target_words: usize) -> Vec<Chapter> {
    let mut out: Vec<Chapter> = Vec::new();
    for ch in chapters {
        if ch.word_count <= target_words * 2 || ch.blocks.len() <= 2 {
            let idx = out.len();
            out.push(Chapter {
                index: idx,
                id: format!("ch-{idx}"),
                ..ch
            });
            continue;
        }

        let mut chunk_blocks: Vec<ContentBlock> = Vec::new();
        let mut chunk_words = 0usize;
        let mut part = 1usize;

        for block in ch.blocks {
            let bw = count_block_words(&block);
            if chunk_words >= target_words && !chunk_blocks.is_empty() {
                let idx = out.len();
                let title = if part == 1 {
                    ch.title.clone()
                } else {
                    format!("{} (Part {part})", ch.title)
                };
                out.push(Chapter {
                    index: idx,
                    id: format!("ch-{idx}"),
                    title,
                    page_number: None,
                    blocks: std::mem::take(&mut chunk_blocks),
                    word_count: chunk_words,
                });
                chunk_words = 0;
                part += 1;
            }
            chunk_words += bw;
            chunk_blocks.push(block);
        }

        if !chunk_blocks.is_empty() {
            let idx = out.len();
            let title = if part == 1 {
                ch.title.clone()
            } else {
                format!("{} (Part {part})", ch.title)
            };
            out.push(Chapter {
                index: idx,
                id: format!("ch-{idx}"),
                title,
                page_number: None,
                blocks: chunk_blocks,
                word_count: chunk_words,
            });
        }
    }
    out
}
