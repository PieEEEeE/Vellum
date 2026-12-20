use std::collections::HashMap;

use lopdf::{Document, Object, ObjectId};

use crate::models::{AppError, BookContent, BookFormat, Chapter, ContentBlock, TextSpan, TocEntry};
use crate::parsers::{count_block_words, title_from_filename};

pub fn parse_pdf(id: &str, file_name: &str, bytes: &[u8]) -> Result<BookContent, AppError> {
    let mut doc = Document::load_mem(bytes)
        .map_err(|e| AppError::ParseError(format!("Invalid or corrupted PDF file: {e}")))?;

    if doc.is_encrypted() {
        if doc.decrypt("").is_err() {
            return Err(AppError::ParseError(
                "This PDF is password-protected and cannot be opened.".to_string(),
            ));
        }
    }

    let (meta_title, meta_author) = extract_pdf_metadata(&doc);
    let pages = doc.get_pages();
    if pages.is_empty() {
        return Err(AppError::ParseError(
            "This PDF contains no readable pages.".to_string(),
        ));
    }

    let page_count = pages.len();
    let page_id_to_num: HashMap<ObjectId, usize> = pages
        .iter()
        .map(|(&num, &obj_id)| (obj_id, num as usize))
        .collect();

    let mut chapters: Vec<Chapter> = Vec::with_capacity(page_count);
    let mut heading_counter = 0usize;
    let mut total_words = 0usize;

    for (&page_num_u32, &page_id) in &pages {
        let page_num = page_num_u32 as usize;
        let raw_text = extract_page_text_smart(&doc, page_id, page_num_u32);
        let blocks = structure_pdf_page_text(&raw_text, page_num, &mut heading_counter);
        let word_count: usize = blocks.iter().map(count_block_words).sum();
        total_words += word_count;

        let page_title = blocks
            .iter()
            .find_map(|b| match b {
                ContentBlock::Heading { text, .. } => Some(text.clone()),
                _ => None,
            })
            .unwrap_or_else(|| format!("Page {page_num}"));

        let idx = chapters.len();
        chapters.push(Chapter {
            index: idx,
            id: format!("ch-{idx}"),
            title: page_title,
            page_number: Some(page_num),
            blocks,
            word_count,
        });
    }

    let has_extracted_text = total_words > 0;
    let title = meta_title
        .filter(|t| !t.trim().is_empty())
        .unwrap_or_else(|| title_from_filename(file_name));
    let author = meta_author
        .filter(|a| !a.trim().is_empty())
        .unwrap_or_else(|| "Unknown Author".to_string());

    let mut toc = extract_pdf_outlines(&doc, &page_id_to_num);
    if toc.is_empty() {
        toc = build_fallback_pdf_toc(&chapters);
    }

    Ok(BookContent {
        id: id.to_string(),
        title,
        author,
        format: BookFormat::Pdf,
        has_extracted_text,
        page_count: Some(page_count),
        word_count: total_words,
        cover_image: None,
        parser_version: 2,
        duration_secs: None,
        audio_tracks: Vec::new(),
        audio_chapters: Vec::new(),
        toc,
        chapters,
    })
}

fn extract_page_text_smart(doc: &Document, page_id: ObjectId, page_num: u32) -> String {
    if let Some(smart) = try_extract_positioned_text(doc, page_id) {
        if !smart.trim().is_empty() {
            return smart;
        }
    }
    doc.extract_text(&[page_num]).unwrap_or_default()
}

fn pdf_num(obj: Option<&Object>) -> Option<f32> {
    match obj {
        Some(Object::Integer(i)) => Some(*i as f32),
        Some(Object::Real(f)) => Some(*f),
        _ => None,
    }
}

fn try_extract_positioned_text(doc: &Document, page_id: ObjectId) -> Option<String> {
    let fonts = doc.get_page_fonts(page_id).ok()?;
    let mut encodings = std::collections::BTreeMap::new();
    for (name, font) in fonts {
        if let Ok(enc) = font.get_font_encoding(doc) {
            encodings.insert(name, enc);
        }
    }
    let content_data = doc.get_page_content(page_id);
    let content = lopdf::content::Content::decode(&content_data).ok()?;

    let mut out = String::new();
    let mut current_encoding: Option<&lopdf::Encoding> = None;
    let mut current_font_size: f32 = 12.0;
    let mut last_tm_y: Option<f32> = None;

    for op in &content.operations {
        match op.operator.as_ref() {
            "BT" => {
                last_tm_y = None;
            }
            "Tf" => {
                if let Some(Ok(name)) = op.operands.first().map(|o| o.as_name()) {
                    current_encoding = encodings.get(name);
                }
                if let Some(sz) = pdf_num(op.operands.get(1)) {
                    if sz > 0.0 {
                        current_font_size = sz;
                    }
                }
            }
            "Td" | "TD" => {
                let tx = pdf_num(op.operands.first()).unwrap_or(0.0);
                let ty = pdf_num(op.operands.get(1)).unwrap_or(0.0);
                if ty.abs() > 0.5 {
                    if !out.is_empty() && !out.ends_with('\n') {
                        out.push('\n');
                    }
                    if ty.abs() > current_font_size * 1.7 && !out.ends_with("\n\n") {
                        out.push('\n');
                    }
                } else if tx > current_font_size * 0.25 && !out.ends_with([' ', '\n']) {
                    out.push(' ');
                }
            }
            "Tm" => {
                if let Some(y) = pdf_num(op.operands.get(5)) {
                    if let Some(prev_y) = last_tm_y {
                        let dy = (y - prev_y).abs();
                        if dy > 1.0 && !out.is_empty() && !out.ends_with('\n') {
                            out.push('\n');
                            if dy > current_font_size * 1.7 && !out.ends_with("\n\n") {
                                out.push('\n');
                            }
                        }
                    }
                    last_tm_y = Some(y);
                }
            }
            "T*" => {
                if !out.is_empty() && !out.ends_with('\n') {
                    out.push('\n');
                }
            }
            "Tj" => {
                if let Some(enc) = current_encoding {
                    if let Some(Object::String(bytes, _)) = op.operands.first() {
                        if let Ok(s) = Document::decode_text(enc, bytes) {
                            out.push_str(&s);
                        }
                    }
                }
            }
            "TJ" => {
                if let Some(enc) = current_encoding {
                    if let Some(Object::Array(items)) = op.operands.first() {
                        for item in items {
                            match item {
                                Object::String(bytes, _) => {
                                    if let Ok(s) = Document::decode_text(enc, bytes) {
                                        out.push_str(&s);
                                    }
                                }
                                Object::Integer(n) if *n < -120 => {
                                    if !out.ends_with([' ', '\n']) {
                                        out.push(' ');
                                    }
                                }
                                Object::Real(n) if *n < -120.0 => {
                                    if !out.ends_with([' ', '\n']) {
                                        out.push(' ');
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
            "'" => {
                if !out.is_empty() && !out.ends_with('\n') {
                    out.push('\n');
                }
                if let Some(enc) = current_encoding {
                    if let Some(Object::String(bytes, _)) = op.operands.first() {
                        if let Ok(s) = Document::decode_text(enc, bytes) {
                            out.push_str(&s);
                        }
                    }
                }
            }
            "\"" => {
                if !out.is_empty() && !out.ends_with('\n') {
                    out.push('\n');
                }
                if let Some(enc) = current_encoding {
                    if let Some(Object::String(bytes, _)) = op.operands.get(2) {
                        if let Ok(s) = Document::decode_text(enc, bytes) {
                            out.push_str(&s);
                        }
                    }
                }
            }
            "ET" => {
                if !out.is_empty() && !out.ends_with('\n') {
                    out.push('\n');
                }
                last_tm_y = None;
            }
            _ => {}
        }
    }

    Some(out)
}

fn extract_pdf_metadata(doc: &Document) -> (Option<String>, Option<String>) {
    let Ok(info_ref) = doc.trailer.get(b"Info") else {
        return (None, None);
    };
    let Ok(info_dict) = doc
        .dereference(info_ref)
        .and_then(|(_, obj)| obj.as_dict())
    else {
        return (None, None);
    };

    let title = info_dict
        .get(b"Title")
        .ok()
        .and_then(|o| decode_pdf_string(doc, o));
    let author = info_dict
        .get(b"Author")
        .ok()
        .and_then(|o| decode_pdf_string(doc, o));
    (title, author)
}

fn decode_pdf_string(doc: &Document, obj: &Object) -> Option<String> {
    let resolved = match doc.dereference(obj) {
        Ok((_, inner)) => inner,
        Err(_) => obj,
    };
    let bytes = match resolved {
        Object::String(b, _) => b.as_slice(),
        _ => return None,
    };
    if bytes.is_empty() {
        return None;
    }

    let decoded = if bytes.starts_with(&[0xFE, 0xFF]) {
        let u16s: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&u16s)
    } else if bytes.starts_with(&[0xFF, 0xFE]) {
        let u16s: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&u16s)
    } else {
        String::from_utf8(bytes.to_vec())
            .unwrap_or_else(|_| bytes.iter().map(|&b| b as char).collect())
    };

    let trimmed = decoded.trim().replace('\0', "");
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

fn extract_pdf_outlines(
    doc: &Document,
    page_id_to_num: &HashMap<ObjectId, usize>,
) -> Vec<TocEntry> {
    let Ok(catalog_ref) = doc.trailer.get(b"Root") else {
        return Vec::new();
    };
    let Ok(catalog) = doc
        .dereference(catalog_ref)
        .and_then(|(_, obj)| obj.as_dict())
    else {
        return Vec::new();
    };
    let Ok(outlines_ref) = catalog.get(b"Outlines") else {
        return Vec::new();
    };
    let Ok(outlines_dict) = doc
        .dereference(outlines_ref)
        .and_then(|(_, obj)| obj.as_dict())
    else {
        return Vec::new();
    };
    let Ok(first_ref) = outlines_dict.get(b"First") else {
        return Vec::new();
    };

    let mut entries = Vec::new();
    let mut visited = std::collections::HashSet::new();
    walk_outline_siblings(doc, first_ref, 1, page_id_to_num, &mut entries, &mut visited);
    entries
}

fn walk_outline_siblings(
    doc: &Document,
    start_ref: &Object,
    level: u8,
    page_id_to_num: &HashMap<ObjectId, usize>,
    entries: &mut Vec<TocEntry>,
    visited: &mut std::collections::HashSet<ObjectId>,
) {
    if level > 3 || entries.len() >= 500 {
        return;
    }
    let mut current_id = match start_ref.as_reference() {
        Ok(id) => Some(id),
        Err(_) => None,
    };

    while let Some(obj_id) = current_id {
        if !visited.insert(obj_id) {
            break;
        }
        let Ok(dict) = doc.get_dictionary(obj_id) else {
            break;
        };

        if let Some(title) = dict
            .get(b"Title")
            .ok()
            .and_then(|o| decode_pdf_string(doc, o))
        {
            if let Some(page_num) = resolve_outline_page(doc, dict, page_id_to_num) {
                let idx = entries.len();
                entries.push(TocEntry {
                    id: format!("toc-{idx}"),
                    title,
                    level,
                    chapter_index: page_num.saturating_sub(1),
                    page_number: Some(page_num),
                });
            }
        }

        if let Ok(child_ref) = dict.get(b"First") {
            walk_outline_siblings(doc, child_ref, level + 1, page_id_to_num, entries, visited);
        }

        current_id = dict.get(b"Next").ok().and_then(|o| o.as_reference().ok());
    }
}

fn resolve_outline_page(
    doc: &Document,
    dict: &lopdf::Dictionary,
    page_id_to_num: &HashMap<ObjectId, usize>,
) -> Option<usize> {
    if let Ok(dest) = dict.get(b"Dest") {
        if let Some(p) = resolve_dest_page(doc, dest, page_id_to_num) {
            return Some(p);
        }
    }
    if let Ok(action_obj) = dict.get(b"A") {
        if let Ok((_, action)) = doc.dereference(action_obj) {
            if let Ok(action_dict) = action.as_dict() {
                if let Ok(d) = action_dict.get(b"D") {
                    return resolve_dest_page(doc, d, page_id_to_num);
                }
            }
        }
    }
    None
}

fn resolve_dest_page(
    doc: &Document,
    dest: &Object,
    page_id_to_num: &HashMap<ObjectId, usize>,
) -> Option<usize> {
    let resolved = match doc.dereference(dest) {
        Ok((_, inner)) => inner,
        Err(_) => dest,
    };
    if let Ok(arr) = resolved.as_array() {
        if let Some(first) = arr.first() {
            if let Ok(page_id) = first.as_reference() {
                return page_id_to_num.get(&page_id).copied();
            }
        }
    }
    None
}

fn build_fallback_pdf_toc(chapters: &[Chapter]) -> Vec<TocEntry> {
    let mut toc = Vec::new();
    for ch in chapters {
        for block in &ch.blocks {
            if let ContentBlock::Heading { id, level, text } = block {
                toc.push(TocEntry {
                    id: id.clone(),
                    title: text.clone(),
                    level: *level,
                    chapter_index: ch.index,
                    page_number: ch.page_number,
                });
            }
        }
    }

    if toc.is_empty() {
        let step = if chapters.len() <= 40 {
            1
        } else {
            (chapters.len() / 25).max(1)
        };
        for ch in chapters.iter().step_by(step) {
            if let Some(page) = ch.page_number {
                toc.push(TocEntry {
                    id: ch.id.clone(),
                    title: format!("Page {page}"),
                    level: 1,
                    chapter_index: ch.index,
                    page_number: Some(page),
                });
            }
        }
    }

    toc
}

fn normalize_ligatures(input: &str) -> String {
    input
        .replace('\u{FB00}', "ff")
        .replace('\u{FB01}', "fi")
        .replace('\u{FB02}', "fl")
        .replace('\u{FB03}', "ffi")
        .replace('\u{FB04}', "ffl")
        .replace('\u{00A0}', " ")
        .replace("\r\n", "\n")
        .replace('\r', "\n")
}

fn structure_pdf_page_text(
    raw_text: &str,
    _page_num: usize,
    heading_counter: &mut usize,
) -> Vec<ContentBlock> {
    let cleaned = normalize_ligatures(raw_text);
    let lines: Vec<&str> = cleaned.lines().collect();

    let mut blocks: Vec<ContentBlock> = Vec::new();
    let mut para_lines: Vec<String> = Vec::new();

    let flush_paragraph = |para_lines: &mut Vec<String>, blocks: &mut Vec<ContentBlock>| {
        if para_lines.is_empty() {
            return;
        }
        let mut combined = String::new();
        for line in para_lines.drain(..) {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if combined.ends_with('-')
                && combined.len() > 2
                && !combined.ends_with(" -")
                && trimmed.chars().next().is_some_and(|c| c.is_ascii_lowercase())
            {
                combined.pop();
                combined.push_str(trimmed);
            } else {
                if !combined.is_empty() {
                    combined.push(' ');
                }
                combined.push_str(trimmed);
            }
        }
        let final_text = combined.split_whitespace().collect::<Vec<_>>().join(" ");
        if !final_text.is_empty() {
            blocks.push(ContentBlock::Paragraph {
                spans: vec![TextSpan::plain(final_text)],
            });
        }
    };

    for raw_line in lines {
        let line = raw_line.trim();
        if line.is_empty() {
            flush_paragraph(&mut para_lines, &mut blocks);
            continue;
        }

        // Skip standalone page number artifacts (e.g. "12" or "- 12 -")
        if is_isolated_page_number(line) && para_lines.is_empty() {
            continue;
        }

        if para_lines.is_empty() && looks_like_heading(line) {
            let id = format!("h-{heading_counter}");
            *heading_counter += 1;
            let level = if line.to_ascii_lowercase().starts_with("chapter")
                || line.to_ascii_lowercase().starts_with("part ")
            {
                1
            } else {
                2
            };
            blocks.push(ContentBlock::Heading {
                id,
                level,
                text: line.split_whitespace().collect::<Vec<_>>().join(" "),
            });
            continue;
        }

        para_lines.push(line.to_string());

        // Heuristic paragraph break if a line ends with terminal punctuation and is noticeably short
        let ends_sentence = line.ends_with('.') || line.ends_with('!') || line.ends_with('?');
        if ends_sentence && line.len() < 52 {
            flush_paragraph(&mut para_lines, &mut blocks);
        }
    }

    flush_paragraph(&mut para_lines, &mut blocks);
    blocks
}

fn is_isolated_page_number(line: &str) -> bool {
    let trimmed = line.trim_matches(|c: char| c == '-' || c == '—' || c.is_whitespace());
    !trimmed.is_empty() && trimmed.len() <= 5 && trimmed.chars().all(|c| c.is_ascii_digit())
}

fn looks_like_heading(line: &str) -> bool {
    let normalized = line.split_whitespace().collect::<Vec<_>>().join(" ");
    let word_count = normalized.split_whitespace().count();
    if normalized.len() < 3 || normalized.len() > 80 || word_count > 12 {
        return false;
    }
    let lower = normalized.to_ascii_lowercase();
    if lower.starts_with("chapter ") || lower.starts_with("part ") || lower.starts_with("section ")
    {
        return true;
    }
    let ends_with_sentence_punct =
        normalized.ends_with('.') || normalized.ends_with(',') || normalized.ends_with(';');
    if ends_with_sentence_punct {
        return false;
    }
    let alpha_chars: Vec<char> = normalized.chars().filter(|c| c.is_alphabetic()).collect();
    if alpha_chars.len() >= 4 && alpha_chars.iter().all(|c| c.is_uppercase()) {
        return true;
    }
    false
}
