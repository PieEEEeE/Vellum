use std::cmp::Ordering;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

#[derive(Debug, Default)]
pub struct ParsedAudioFile {
    pub title: Option<String>,
    pub album: Option<String>,
    pub artist: Option<String>,
    pub track_number: Option<u32>,
    pub duration_secs: f64,
    pub cover: Option<(String, Vec<u8>)>,
    pub chapters: Vec<(String, f64)>,
}

pub fn is_audio_extension(ext: &str) -> bool {
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "m4b" | "m4a" | "mp3" | "ogg" | "opus" | "flac" | "wav" | "aac" | "mp4" | "webm"
    )
}

pub fn audio_mime_for_extension(ext: &str) -> &'static str {
    match ext.to_ascii_lowercase().as_str() {
        "mp3" => "audio/mpeg",
        "m4b" | "m4a" | "mp4" => "audio/mp4",
        "ogg" | "opus" => "audio/ogg",
        "flac" => "audio/flac",
        "wav" => "audio/wav",
        "aac" => "audio/aac",
        "webm" => "audio/webm",
        _ => "application/octet-stream",
    }
}

pub fn detect_audio_magic(header: &[u8]) -> Option<&'static str> {
    if header.len() >= 3 && &header[..3] == b"ID3" {
        return Some("mp3");
    }
    if header.len() >= 12 && &header[4..8] == b"ftyp" {
        let brand = &header[8..12];
        if brand == b"M4B " {
            return Some("m4b");
        }
        return Some("m4a");
    }
    if header.len() >= 4 && &header[..4] == b"OggS" {
        return Some("ogg");
    }
    if header.len() >= 4 && &header[..4] == b"fLaC" {
        return Some("flac");
    }
    if header.len() >= 12 && &header[..4] == b"RIFF" && &header[8..12] == b"WAVE" {
        return Some("wav");
    }
    if header.len() >= 4 && &header[..4] == b"\x1A\x45\xDF\xA3" {
        return Some("webm");
    }
    // Raw MP3 frame sync without ID3 header
    if header.len() >= 4 && parse_mp3_frame_header(&header[..4]).is_some() {
        return Some("mp3");
    }
    None
}

pub fn parse_audio_file(path: &Path, ext: &str) -> ParsedAudioFile {
    let Ok(mut file) = File::open(path) else {
        return ParsedAudioFile::default();
    };
    let file_len = file.metadata().map(|m| m.len()).unwrap_or(0);
    if file_len == 0 {
        return ParsedAudioFile::default();
    }

    let mut head = [0u8; 16];
    let n = file.read(&mut head).unwrap_or(0);
    let _ = file.seek(SeekFrom::Start(0));

    let effective_ext = if is_audio_extension(ext) {
        ext.to_ascii_lowercase()
    } else {
        detect_audio_magic(&head[..n])
            .unwrap_or("mp3")
            .to_string()
    };

    match effective_ext.as_str() {
        "mp3" => parse_mp3(&mut file, file_len),
        "m4b" | "m4a" | "mp4" => parse_mp4(&mut file, file_len),
        "flac" => parse_flac(&mut file, file_len),
        "wav" => parse_wav(&mut file, file_len),
        "ogg" | "opus" => parse_ogg(&mut file, file_len),
        _ => ParsedAudioFile::default(),
    }
}

pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    let mut ia = a.chars().peekable();
    let mut ib = b.chars().peekable();

    loop {
        match (ia.peek(), ib.peek()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(&ca), Some(&cb)) if ca.is_ascii_digit() && cb.is_ascii_digit() => {
                let mut na = String::new();
                while let Some(&c) = ia.peek() {
                    if c.is_ascii_digit() {
                        na.push(c);
                        ia.next();
                    } else {
                        break;
                    }
                }
                let mut nb = String::new();
                while let Some(&c) = ib.peek() {
                    if c.is_ascii_digit() {
                        nb.push(c);
                        ib.next();
                    } else {
                        break;
                    }
                }
                let va = na.trim_start_matches('0');
                let vb = nb.trim_start_matches('0');
                let ord = va.len().cmp(&vb.len()).then_with(|| va.cmp(vb));
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            (Some(_), Some(_)) => {
                let ca = ia.next().unwrap().to_ascii_lowercase();
                let cb = ib.next().unwrap().to_ascii_lowercase();
                if ca != cb {
                    return ca.cmp(&cb);
                }
            }
        }
    }
}

/* ============================================================================
   MP3 (ID3v2 + ID3v1 + Xing/VBRI/CBR Duration)
   ============================================================================ */

fn parse_mp3(file: &mut File, file_len: u64) -> ParsedAudioFile {
    let mut out = ParsedAudioFile::default();
    let mut audio_start: u64 = 0;

    let mut header = [0u8; 10];
    if file.read_exact(&mut header).is_ok() && &header[..3] == b"ID3" {
        let ver_major = header[3];
        let tag_size = syncsafe_u32(&header[6..10]) as u64;
        audio_start = 10 + tag_size;
        let read_len = tag_size.min(12 * 1024 * 1024) as usize;
        let mut buf = vec![0u8; read_len];
        if file.read_exact(&mut buf).is_ok() {
            parse_id3v2_frames(&buf, ver_major, &mut out);
        }
    }

    // Fallback to ID3v1 (last 128 bytes)
    let mut audio_end = file_len;
    if file_len >= 128 && file.seek(SeekFrom::End(-128)).is_ok() {
        let mut tail = [0u8; 128];
        if file.read_exact(&mut tail).is_ok() && &tail[..3] == b"TAG" {
            audio_end = file_len.saturating_sub(128);
            if out.title.is_none() {
                out.title = decode_latin1_trimmed(&tail[3..33]);
            }
            if out.artist.is_none() {
                out.artist = decode_latin1_trimmed(&tail[33..63]);
            }
            if out.album.is_none() {
                out.album = decode_latin1_trimmed(&tail[63..93]);
            }
            if out.track_number.is_none() && tail[125] == 0 && tail[126] > 0 {
                out.track_number = Some(tail[126] as u32);
            }
        }
    }

    // Estimate or extract exact MP3 duration
    if audio_start < audio_end && file.seek(SeekFrom::Start(audio_start)).is_ok() {
        let probe_len = (audio_end - audio_start).min(64 * 1024) as usize;
        let mut probe = vec![0u8; probe_len];
        let n = file.read(&mut probe).unwrap_or(0);
        let slice = &probe[..n];
        for i in 0..slice.len().saturating_sub(4) {
            if let Some(frame) = parse_mp3_frame_header(&slice[i..i + 4]) {
                // Verify next frame or check Xing/Info/VBRI header inside this frame
                let frame_slice = &slice[i..];
                if let Some(vbr_frames) = find_xing_or_vbri_frames(frame_slice, &frame) {
                    if frame.sample_rate > 0 {
                        out.duration_secs = (vbr_frames as f64 * frame.samples_per_frame as f64)
                            / frame.sample_rate as f64;
                        break;
                    }
                }
                // Confirm a second valid sync at frame_len if available to avoid false positives
                let confirmed = if frame.frame_len > 4 && i + frame.frame_len + 4 <= slice.len() {
                    parse_mp3_frame_header(&slice[i + frame.frame_len..i + frame.frame_len + 4])
                        .is_some()
                } else {
                    true
                };
                if confirmed && frame.bitrate_kbps > 0 {
                    let audio_bytes = audio_end.saturating_sub(audio_start + i as u64) as f64;
                    out.duration_secs = (audio_bytes * 8.0) / (frame.bitrate_kbps as f64 * 1000.0);
                    break;
                }
            }
        }
    }

    out
}

fn syncsafe_u32(b: &[u8]) -> u32 {
    ((b[0] as u32 & 0x7F) << 21)
        | ((b[1] as u32 & 0x7F) << 14)
        | ((b[2] as u32 & 0x7F) << 7)
        | (b[3] as u32 & 0x7F)
}

fn parse_id3v2_frames(buf: &[u8], ver_major: u8, out: &mut ParsedAudioFile) {
    let mut pos = 0usize;
    if ver_major == 2 {
        // ID3v2.2: 3-byte ID + 3-byte size
        while pos + 6 <= buf.len() {
            let id = &buf[pos..pos + 3];
            if id[0] == 0 {
                break;
            }
            let size = ((buf[pos + 3] as usize) << 16)
                | ((buf[pos + 4] as usize) << 8)
                | (buf[pos + 5] as usize);
            pos += 6;
            if size == 0 || pos + size > buf.len() {
                break;
            }
            let payload = &buf[pos..pos + size];
            match id {
                b"TT2" => out.title = decode_id3_text(payload),
                b"TAL" => out.album = decode_id3_text(payload),
                b"TP1" | b"TP2" if out.artist.is_none() => out.artist = decode_id3_text(payload),
                b"TRK" => out.track_number = decode_id3_text(payload).and_then(|s| parse_track_num(&s)),
                _ => {}
            }
            pos += size;
        }
        return;
    }

    // ID3v2.3 / ID3v2.4: 4-byte ID + 4-byte size + 2-byte flags
    while pos + 10 <= buf.len() {
        let id = &buf[pos..pos + 4];
        if id[0] == 0 {
            break;
        }
        let size = if ver_major >= 4 {
            syncsafe_u32(&buf[pos + 4..pos + 8]) as usize
        } else {
            u32::from_be_bytes([buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]]) as usize
        };
        pos += 10;
        if size == 0 || pos + size > buf.len() {
            break;
        }
        let payload = &buf[pos..pos + size];
        match id {
            b"TIT2" => out.title = decode_id3_text(payload),
            b"TALB" => out.album = decode_id3_text(payload),
            b"TPE1" => out.artist = decode_id3_text(payload),
            b"TPE2" if out.artist.is_none() => out.artist = decode_id3_text(payload),
            b"TRCK" => out.track_number = decode_id3_text(payload).and_then(|s| parse_track_num(&s)),
            b"APIC" if out.cover.is_none() => {
                out.cover = parse_id3_apic(payload);
            }
            _ => {}
        }
        pos += size;
    }
}

fn decode_id3_text(payload: &[u8]) -> Option<String> {
    if payload.is_empty() {
        return None;
    }
    let encoding = payload[0];
    let data = &payload[1..];
    let raw = match encoding {
        0 => data.iter().map(|&b| b as char).collect::<String>(),
        1 => decode_utf16_with_bom(data),
        2 => {
            let u16s: Vec<u16> = data
                .chunks_exact(2)
                .map(|c| u16::from_be_bytes([c[0], c[1]]))
                .collect();
            String::from_utf16_lossy(&u16s)
        }
        3 => String::from_utf8_lossy(data).to_string(),
        _ => String::from_utf8_lossy(data).to_string(),
    };
    let cleaned = raw.trim_matches(|c: char| c == '\0' || c.is_whitespace()).to_string();
    if cleaned.is_empty() { None } else { Some(cleaned) }
}

fn decode_utf16_with_bom(data: &[u8]) -> String {
    if data.len() >= 2 && data[0] == 0xFF && data[1] == 0xFE {
        let u16s: Vec<u16> = data[2..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&u16s)
    } else if data.len() >= 2 && data[0] == 0xFE && data[1] == 0xFF {
        let u16s: Vec<u16> = data[2..]
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&u16s)
    } else {
        let u16s: Vec<u16> = data
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&u16s)
    }
}

fn decode_latin1_trimmed(data: &[u8]) -> Option<String> {
    let s: String = data
        .iter()
        .take_while(|&&b| b != 0)
        .map(|&b| b as char)
        .collect();
    let trimmed = s.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn parse_track_num(s: &str) -> Option<u32> {
    s.split('/').next()?.trim().parse::<u32>().ok()
}

fn parse_id3_apic(payload: &[u8]) -> Option<(String, Vec<u8>)> {
    if payload.len() < 8 {
        return None;
    }
    let encoding = payload[0];
    let rest = &payload[1..];
    let mime_end = rest.iter().position(|&b| b == 0)?;
    let mime = String::from_utf8_lossy(&rest[..mime_end]).to_ascii_lowercase();
    let mut pos = mime_end + 1;
    if pos >= rest.len() {
        return None;
    }
    // Skip picture type byte
    pos += 1;
    // Skip null-terminated description
    if encoding == 1 || encoding == 2 {
        while pos + 1 < rest.len() {
            if rest[pos] == 0 && rest[pos + 1] == 0 {
                pos += 2;
                break;
            }
            pos += 2;
        }
    } else {
        let rel = rest.get(pos..)?.iter().position(|&b| b == 0)?;
        pos += rel + 1;
    }
    let img = rest.get(pos..)?;
    if img.len() < 16 {
        return None;
    }
    let ext = sniff_image_ext(img, &mime)?;
    Some((ext.to_string(), img.to_vec()))
}

fn sniff_image_ext(bytes: &[u8], mime_hint: &str) -> Option<&'static str> {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("jpg");
    }
    if bytes.starts_with(b"\x89PNG\r\n\x1A\n") {
        return Some("png");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("webp");
    }
    if mime_hint.contains("png") {
        return Some("png");
    }
    if mime_hint.contains("jpeg") || mime_hint.contains("jpg") {
        return Some("jpg");
    }
    None
}

struct Mp3FrameInfo {
    version_is_mpeg1: bool,
    is_mono: bool,
    bitrate_kbps: u32,
    sample_rate: u32,
    samples_per_frame: u32,
    frame_len: usize,
}

fn parse_mp3_frame_header(h: &[u8]) -> Option<Mp3FrameInfo> {
    if h.len() < 4 || h[0] != 0xFF || (h[1] & 0xE0) != 0xE0 {
        return None;
    }
    let version_bits = (h[1] >> 3) & 0x03;
    let layer_bits = (h[1] >> 1) & 0x03;
    if version_bits == 1 || layer_bits != 1 {
        // Require Layer III (MP3)
        return None;
    }
    let bitrate_idx = ((h[2] >> 4) & 0x0F) as usize;
    let sr_idx = ((h[2] >> 2) & 0x03) as usize;
    let padding = ((h[2] >> 1) & 0x01) as usize;
    if bitrate_idx == 0 || bitrate_idx == 15 || sr_idx == 3 {
        return None;
    }

    let version_is_mpeg1 = version_bits == 3;
    let bitrates_v1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
    let bitrates_v2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
    let bitrate_kbps = if version_is_mpeg1 {
        bitrates_v1[bitrate_idx]
    } else {
        bitrates_v2[bitrate_idx]
    };

    let sample_rate = match version_bits {
        3 => [44100, 48000, 32000][sr_idx],
        2 => [22050, 24000, 16000][sr_idx],
        0 => [11025, 12000, 8000][sr_idx],
        _ => return None,
    };

    let samples_per_frame = if version_is_mpeg1 { 1152 } else { 576 };
    let coef = if version_is_mpeg1 { 144 } else { 72 };
    let frame_len = (coef * bitrate_kbps as usize * 1000) / sample_rate as usize + padding;
    let channel_mode = (h[3] >> 6) & 0x03;

    Some(Mp3FrameInfo {
        version_is_mpeg1,
        is_mono: channel_mode == 3,
        bitrate_kbps,
        sample_rate,
        samples_per_frame,
        frame_len,
    })
}

fn find_xing_or_vbri_frames(frame_slice: &[u8], info: &Mp3FrameInfo) -> Option<u32> {
    let side_info = match (info.version_is_mpeg1, info.is_mono) {
        (true, true) => 17,
        (true, false) => 32,
        (false, true) => 9,
        (false, false) => 17,
    };
    let xing_off = 4 + side_info;
    if xing_off + 12 <= frame_slice.len() {
        let tag = &frame_slice[xing_off..xing_off + 4];
        if tag == b"Xing" || tag == b"Info" {
            let flags = u32::from_be_bytes([
                frame_slice[xing_off + 4],
                frame_slice[xing_off + 5],
                frame_slice[xing_off + 6],
                frame_slice[xing_off + 7],
            ]);
            if (flags & 0x01) != 0 {
                let frames = u32::from_be_bytes([
                    frame_slice[xing_off + 8],
                    frame_slice[xing_off + 9],
                    frame_slice[xing_off + 10],
                    frame_slice[xing_off + 11],
                ]);
                if frames > 0 {
                    return Some(frames);
                }
            }
        }
    }
    // VBRI header sits at fixed offset 36 from frame start
    if frame_slice.len() >= 54 && &frame_slice[36..40] == b"VBRI" {
        let frames = u32::from_be_bytes([
            frame_slice[50],
            frame_slice[51],
            frame_slice[52],
            frame_slice[53],
        ]);
        if frames > 0 {
            return Some(frames);
        }
    }
    None
}

/* ============================================================================
   MP4 / M4B / M4A (ISO-BMFF Atoms: mvhd duration, ilst tags, covr, chpl chapters)
   ============================================================================ */

fn parse_mp4(file: &mut File, file_len: u64) -> ParsedAudioFile {
    let mut out = ParsedAudioFile::default();
    walk_mp4_boxes(file, 0, file_len, 0, &mut out);
    out
}

fn walk_mp4_boxes(
    file: &mut File,
    mut pos: u64,
    end: u64,
    depth: u8,
    out: &mut ParsedAudioFile,
) {
    if depth > 6 {
        return;
    }
    let mut hdr = [0u8; 8];
    while pos + 8 <= end {
        if file.seek(SeekFrom::Start(pos)).is_err() || file.read_exact(&mut hdr).is_err() {
            break;
        }
        let size32 = u32::from_be_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as u64;
        let kind = [hdr[4], hdr[5], hdr[6], hdr[7]];
        let (box_size, header_len) = if size32 == 1 {
            let mut ext = [0u8; 8];
            if pos + 16 > end || file.read_exact(&mut ext).is_err() {
                break;
            }
            (u64::from_be_bytes(ext), 16u64)
        } else if size32 == 0 {
            (end - pos, 8u64)
        } else {
            (size32, 8u64)
        };

        if box_size < header_len || pos + box_size > end {
            break;
        }
        let body_start = pos + header_len;
        let box_end = pos + box_size;

        match &kind {
            b"moov" | b"udta" => {
                walk_mp4_boxes(file, body_start, box_end, depth + 1, out);
            }
            b"meta" => {
                // FullBox has 4-byte version+flags before children
                if body_start + 4 <= box_end {
                    walk_mp4_boxes(file, body_start + 4, box_end, depth + 1, out);
                }
            }
            b"ilst" => {
                parse_mp4_ilst(file, body_start, box_end, out);
            }
            b"mvhd" => {
                if let Some(secs) = parse_mp4_mvhd(file, body_start, box_end) {
                    if secs > 0.0 {
                        out.duration_secs = secs;
                    }
                }
            }
            b"chpl" => {
                parse_mp4_chpl(file, body_start, box_end, out);
            }
            _ => {
                // Skip mdat and other large boxes immediately without reading!
            }
        }

        pos = box_end;
    }
}

fn parse_mp4_mvhd(file: &mut File, start: u64, end: u64) -> Option<f64> {
    let len = (end - start).min(64) as usize;
    if len < 20 {
        return None;
    }
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = vec![0u8; len];
    file.read_exact(&mut buf).ok()?;
    let version = buf[0];
    if version == 0 && len >= 20 {
        let timescale = u32::from_be_bytes([buf[12], buf[13], buf[14], buf[15]]) as f64;
        let duration = u32::from_be_bytes([buf[16], buf[17], buf[18], buf[19]]) as f64;
        if timescale > 0.0 {
            return Some(duration / timescale);
        }
    } else if version == 1 && len >= 32 {
        let timescale = u32::from_be_bytes([buf[20], buf[21], buf[22], buf[23]]) as f64;
        let duration = u64::from_be_bytes([
            buf[24], buf[25], buf[26], buf[27], buf[28], buf[29], buf[30], buf[31],
        ]) as f64;
        if timescale > 0.0 {
            return Some(duration / timescale);
        }
    }
    None
}

fn parse_mp4_ilst(file: &mut File, mut pos: u64, end: u64, out: &mut ParsedAudioFile) {
    let mut hdr = [0u8; 8];
    while pos + 8 <= end {
        if file.seek(SeekFrom::Start(pos)).is_err() || file.read_exact(&mut hdr).is_err() {
            break;
        }
        let size = u32::from_be_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as u64;
        let kind = [hdr[4], hdr[5], hdr[6], hdr[7]];
        if size < 8 || pos + size > end {
            break;
        }
        let item_end = pos + size;
        if let Some((data_type, payload)) = read_mp4_data_atom(file, pos + 8, item_end) {
            match &kind {
                b"\xA9nam" => {
                    let s = String::from_utf8_lossy(&payload).trim().to_string();
                    if !s.is_empty() {
                        out.title = Some(s);
                    }
                }
                b"\xA9alb" => {
                    let s = String::from_utf8_lossy(&payload).trim().to_string();
                    if !s.is_empty() {
                        out.album = Some(s);
                    }
                }
                b"\xA9ART" => {
                    let s = String::from_utf8_lossy(&payload).trim().to_string();
                    if !s.is_empty() {
                        out.artist = Some(s);
                    }
                }
                b"aART" if out.artist.is_none() => {
                    let s = String::from_utf8_lossy(&payload).trim().to_string();
                    if !s.is_empty() {
                        out.artist = Some(s);
                    }
                }
                b"trkn" if payload.len() >= 4 => {
                    let n = u16::from_be_bytes([payload[2], payload[3]]) as u32;
                    if n > 0 {
                        out.track_number = Some(n);
                    }
                }
                b"covr" if out.cover.is_none() && payload.len() >= 16 => {
                    let hint = match data_type {
                        13 => "image/jpeg",
                        14 => "image/png",
                        _ => "",
                    };
                    if let Some(ext) = sniff_image_ext(&payload, hint) {
                        out.cover = Some((ext.to_string(), payload));
                    }
                }
                _ => {}
            }
        }
        pos = item_end;
    }
}

fn read_mp4_data_atom(file: &mut File, mut pos: u64, end: u64) -> Option<(u32, Vec<u8>)> {
    let mut hdr = [0u8; 8];
    while pos + 16 <= end {
        file.seek(SeekFrom::Start(pos)).ok()?;
        file.read_exact(&mut hdr).ok()?;
        let size = u32::from_be_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as u64;
        if size < 16 || pos + size > end {
            return None;
        }
        if &hdr[4..8] == b"data" {
            let mut meta = [0u8; 8];
            file.read_exact(&mut meta).ok()?;
            let data_type = u32::from_be_bytes([meta[0], meta[1], meta[2], meta[3]]);
            let payload_len = (size - 16).min(8 * 1024 * 1024) as usize;
            let mut payload = vec![0u8; payload_len];
            file.read_exact(&mut payload).ok()?;
            return Some((data_type, payload));
        }
        pos += size;
    }
    None
}

fn parse_mp4_chpl(file: &mut File, start: u64, end: u64, out: &mut ParsedAudioFile) {
    let len = (end - start).min(512 * 1024) as usize;
    if len < 10 {
        return;
    }
    if file.seek(SeekFrom::Start(start)).is_err() {
        return;
    }
    let mut buf = vec![0u8; len];
    if file.read_exact(&mut buf).is_err() {
        return;
    }
    let version = buf[0];
    let (count, mut pos) = if version == 1 && len >= 9 {
        (buf[8] as usize, 9usize)
    } else if len >= 5 {
        (buf[4] as usize, 5usize)
    } else {
        return;
    };

    let mut chapters = Vec::with_capacity(count);
    for _ in 0..count {
        if pos + 9 > buf.len() {
            break;
        }
        let start_100ns = u64::from_be_bytes([
            buf[pos],
            buf[pos + 1],
            buf[pos + 2],
            buf[pos + 3],
            buf[pos + 4],
            buf[pos + 5],
            buf[pos + 6],
            buf[pos + 7],
        ]);
        let title_len = buf[pos + 8] as usize;
        pos += 9;
        if pos + title_len > buf.len() {
            break;
        }
        let title = String::from_utf8_lossy(&buf[pos..pos + title_len])
            .trim()
            .to_string();
        pos += title_len;
        let start_secs = start_100ns as f64 / 10_000_000.0;
        let label = if title.is_empty() {
            format!("Chapter {}", chapters.len() + 1)
        } else {
            title
        };
        chapters.push((label, start_secs));
    }
    if !chapters.is_empty() {
        out.chapters = chapters;
    }
}

/* ============================================================================
   FLAC / WAV / OGG-Opus
   ============================================================================ */

fn parse_flac(file: &mut File, _file_len: u64) -> ParsedAudioFile {
    let mut out = ParsedAudioFile::default();
    let mut magic = [0u8; 4];
    if file.read_exact(&mut magic).is_err() || &magic != b"fLaC" {
        return out;
    }
    loop {
        let mut hdr = [0u8; 4];
        if file.read_exact(&mut hdr).is_err() {
            break;
        }
        let is_last = (hdr[0] & 0x80) != 0;
        let block_type = hdr[0] & 0x7F;
        let block_len =
            ((hdr[1] as usize) << 16) | ((hdr[2] as usize) << 8) | (hdr[3] as usize);
        if block_len > 12 * 1024 * 1024 {
            let _ = file.seek(SeekFrom::Current(block_len as i64));
        } else {
            let mut data = vec![0u8; block_len];
            if file.read_exact(&mut data).is_err() {
                break;
            }
            match block_type {
                0 if data.len() >= 18 => {
                    // STREAMINFO
                    let sr = ((data[10] as u32) << 12)
                        | ((data[11] as u32) << 4)
                        | ((data[12] as u32) >> 4);
                    let samples = (((data[13] & 0x0F) as u64) << 32)
                        | ((data[14] as u64) << 24)
                        | ((data[15] as u64) << 16)
                        | ((data[16] as u64) << 8)
                        | (data[17] as u64);
                    if sr > 0 && samples > 0 {
                        out.duration_secs = samples as f64 / sr as f64;
                    }
                }
                4 => parse_vorbis_comments(&data, &mut out),
                6 if out.cover.is_none() => {
                    out.cover = parse_flac_picture(&data);
                }
                _ => {}
            }
        }
        if is_last {
            break;
        }
    }
    out
}

fn parse_vorbis_comments(data: &[u8], out: &mut ParsedAudioFile) {
    if data.len() < 8 {
        return;
    }
    let vendor_len = u32::from_le_bytes([data[0], data[1], data[2], data[3]]) as usize;
    let mut pos = 4 + vendor_len;
    if pos + 4 > data.len() {
        return;
    }
    let count =
        u32::from_le_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]]) as usize;
    pos += 4;
    for _ in 0..count.min(256) {
        if pos + 4 > data.len() {
            break;
        }
        let len =
            u32::from_le_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]]) as usize;
        pos += 4;
        if pos + len > data.len() {
            break;
        }
        let entry = String::from_utf8_lossy(&data[pos..pos + len]);
        pos += len;
        if let Some((k, v)) = entry.split_once('=') {
            let val = v.trim();
            if val.is_empty() {
                continue;
            }
            match k.to_ascii_uppercase().as_str() {
                "TITLE" => out.title = Some(val.to_string()),
                "ALBUM" => out.album = Some(val.to_string()),
                "ARTIST" | "ALBUMARTIST" if out.artist.is_none() => {
                    out.artist = Some(val.to_string())
                }
                "TRACKNUMBER" => out.track_number = parse_track_num(val),
                _ => {}
            }
        }
    }
}

fn parse_flac_picture(data: &[u8]) -> Option<(String, Vec<u8>)> {
    if data.len() < 32 {
        return None;
    }
    let mime_len = u32::from_be_bytes([data[4], data[5], data[6], data[7]]) as usize;
    let mut pos = 8 + mime_len;
    if pos + 4 > data.len() {
        return None;
    }
    let mime = String::from_utf8_lossy(&data[8..8 + mime_len]).to_ascii_lowercase();
    let desc_len =
        u32::from_be_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]]) as usize;
    pos += 4 + desc_len + 16; // width, height, depth, colors
    if pos + 4 > data.len() {
        return None;
    }
    let img_len =
        u32::from_be_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]]) as usize;
    pos += 4;
    let img = data.get(pos..pos + img_len)?;
    let ext = sniff_image_ext(img, &mime)?;
    Some((ext.to_string(), img.to_vec()))
}

fn parse_wav(file: &mut File, file_len: u64) -> ParsedAudioFile {
    let mut out = ParsedAudioFile::default();
    let mut riff = [0u8; 12];
    if file.read_exact(&mut riff).is_err() || &riff[..4] != b"RIFF" || &riff[8..12] != b"WAVE" {
        return out;
    }
    let mut pos = 12u64;
    let mut byte_rate = 0u32;
    let mut data_size = 0u32;
    let mut hdr = [0u8; 8];
    while pos + 8 <= file_len {
        if file.seek(SeekFrom::Start(pos)).is_err() || file.read_exact(&mut hdr).is_err() {
            break;
        }
        let size = u32::from_le_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]);
        if &hdr[..4] == b"fmt " && size >= 16 {
            let mut fmt = [0u8; 16];
            if file.read_exact(&mut fmt).is_ok() {
                byte_rate = u32::from_le_bytes([fmt[8], fmt[9], fmt[10], fmt[11]]);
            }
        } else if &hdr[..4] == b"data" {
            data_size = size;
            if byte_rate > 0 {
                break;
            }
        }
        pos += 8 + size as u64 + (size as u64 & 1);
    }
    if byte_rate > 0 && data_size > 0 {
        out.duration_secs = data_size as f64 / byte_rate as f64;
    }
    out
}

fn parse_ogg(file: &mut File, file_len: u64) -> ParsedAudioFile {
    let mut out = ParsedAudioFile::default();
    let head_len = file_len.min(32 * 1024) as usize;
    let mut head = vec![0u8; head_len];
    let n = file.read(&mut head).unwrap_or(0);
    let slice = &head[..n];

    let mut sample_rate: u32 = 48000;
    if let Some(pos) = find_bytes(slice, b"\x01vorbis") {
        if pos + 16 <= slice.len() {
            let sr = u32::from_le_bytes([
                slice[pos + 12],
                slice[pos + 13],
                slice[pos + 14],
                slice[pos + 15],
            ]);
            if sr > 0 {
                sample_rate = sr;
            }
        }
    } else if find_bytes(slice, b"OpusHead").is_some() {
        sample_rate = 48000;
    }

    if let Some(pos) = find_bytes(slice, b"\x03vorbis") {
        parse_vorbis_comments(&slice[pos + 7..], &mut out);
    } else if let Some(pos) = find_bytes(slice, b"OpusTags") {
        parse_vorbis_comments(&slice[pos + 8..], &mut out);
    }

    // Find last OggS page granule position in final 64 KB
    let tail_start = file_len.saturating_sub(64 * 1024);
    if file.seek(SeekFrom::Start(tail_start)).is_ok() {
        let mut tail = Vec::new();
        if file.read_to_end(&mut tail).is_ok() {
            let mut last_granule = 0u64;
            for i in 0..tail.len().saturating_sub(14) {
                if &tail[i..i + 4] == b"OggS" {
                    let g = u64::from_le_bytes([
                        tail[i + 6],
                        tail[i + 7],
                        tail[i + 8],
                        tail[i + 9],
                        tail[i + 10],
                        tail[i + 11],
                        tail[i + 12],
                        tail[i + 13],
                    ]);
                    if g != u64::MAX && g > last_granule {
                        last_granule = g;
                    }
                }
            }
            if last_granule > 0 && sample_rate > 0 {
                out.duration_secs = last_granule as f64 / sample_rate as f64;
            }
        }
    }
    out
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}
