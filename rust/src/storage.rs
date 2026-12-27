use std::path::{Path, PathBuf};
use std::sync::Arc;

use chrono::Utc;
use tokio::sync::RwLock;
use uuid::Uuid;

use crate::models::{
    AppError, AudioChapter, AudioTrack, BookContent, BookDetailResponse, BookFormat, BookSummary,
    Bookmark, LocalBookFileInfo, ReadingProgress, SyncBookEntry, SyncMergeResult, SyncSnapshot,
    SyncSnapshotResponse, TocEntry,
};
use crate::parsers::{
    audio::{audio_mime_for_extension, detect_audio_magic, is_audio_extension, natural_cmp, parse_audio_file},
    detect_format_with_bytes, estimate_reading_minutes, parse_document, pick_cover_theme,
    title_from_filename,
};

#[derive(Clone)]
pub struct LibraryStore {
    data_dir: PathBuf,
    books: Arc<RwLock<Vec<BookSummary>>>,
    groups: Arc<RwLock<Vec<String>>>,
    content_cache: Arc<RwLock<Vec<(String, BookContent)>>>,
}

impl LibraryStore {
    pub async fn init(data_dir: impl AsRef<Path>) -> Result<Self, AppError> {
        let data_dir = data_dir.as_ref().to_path_buf();
        tokio::fs::create_dir_all(data_dir.join("books"))
            .await
            .map_err(|e| AppError::StorageError(format!("Failed to create data directory: {e}")))?;

        let index_path = data_dir.join("library.json");
        let books = if tokio::fs::try_exists(&index_path).await.unwrap_or(false) {
            let raw = tokio::fs::read_to_string(&index_path).await.map_err(|e| {
                AppError::StorageError(format!("Failed to read library index: {e}"))
            })?;
            serde_json::from_str::<Vec<BookSummary>>(&raw).map_err(|e| {
                AppError::StorageError(format!("Failed to parse library index: {e}"))
            })?
        } else {
            Vec::new()
        };

        let groups_path = data_dir.join("groups.json");
        let mut groups = if tokio::fs::try_exists(&groups_path).await.unwrap_or(false) {
            let raw = tokio::fs::read_to_string(&groups_path).await.map_err(|e| {
                AppError::StorageError(format!("Failed to read groups file: {e}"))
            })?;
            serde_json::from_str::<Vec<String>>(&raw).unwrap_or_default()
        } else {
            Vec::new()
        };

        for book in &books {
            for g in &book.groups {
                insert_unique_group(&mut groups, g);
            }
        }
        sort_groups(&mut groups);

        // Clean up any leftover partial upload temp files from interrupted sessions
        let tmp_dir = data_dir.join("tmp_uploads");
        if tokio::fs::try_exists(&tmp_dir).await.unwrap_or(false) {
            let _ = tokio::fs::remove_dir_all(&tmp_dir).await;
        }

        Ok(Self {
            data_dir,
            books: Arc::new(RwLock::new(books)),
            groups: Arc::new(RwLock::new(groups)),
            content_cache: Arc::new(RwLock::new(Vec::with_capacity(2))),
        })
    }

    pub async fn list_books(&self) -> Vec<BookSummary> {
        let books = self.books.read().await;
        let mut sorted = books.clone();
        sorted.sort_by(|a, b| {
            let a_time = a.last_opened_at.unwrap_or(a.added_at);
            let b_time = b.last_opened_at.unwrap_or(b.added_at);
            b_time.cmp(&a_time)
        });
        sorted
    }

    pub async fn add_book(
        &self,
        file_name: String,
        bytes: Vec<u8>,
    ) -> Result<BookSummary, AppError> {
        if bytes.is_empty() {
            return Err(AppError::BadRequest("Uploaded file is empty.".to_string()));
        }

        let clean_name = sanitize_file_name(&file_name);
        let format = detect_format_with_bytes(&clean_name, &bytes)?;
        if format == BookFormat::Audio {
            let tmp_path = self.create_upload_temp_path().await?;
            tokio::fs::write(&tmp_path, &bytes)
                .await
                .map_err(|e| AppError::StorageError(format!("Failed to stage audio upload: {e}")))?;
            return self
                .add_audiobook_from_files(vec![(clean_name, tmp_path)], None, None)
                .await;
        }
        let id = Uuid::new_v4().to_string();
        let file_size_bytes = bytes.len() as u64;

        let parse_id = id.clone();
        let parse_name = clean_name.clone();
        let parse_bytes = bytes.clone();

        let content: BookContent = tokio::task::spawn_blocking(move || {
            parse_document(&parse_id, &parse_name, format, &parse_bytes)
        })
        .await
        .map_err(|e| AppError::ParseError(format!("Parser task failed: {e}")))??;

        let book_dir = self.data_dir.join("books").join(&id);
        tokio::fs::create_dir_all(&book_dir)
            .await
            .map_err(|e| AppError::StorageError(format!("Failed to create book directory: {e}")))?;

        let orig_path = book_dir.join(format!("original.{}", format.as_str()));
        tokio::fs::write(&orig_path, &bytes)
            .await
            .map_err(|e| AppError::StorageError(format!("Failed to store uploaded file: {e}")))?;

        let content_json = serde_json::to_vec(&content)
            .map_err(|e| AppError::StorageError(format!("Failed to serialize book: {e}")))?;
        tokio::fs::write(book_dir.join("book.json"), content_json)
            .await
            .map_err(|e| AppError::StorageError(format!("Failed to save parsed book: {e}")))?;

        let summary = BookSummary {
            id: id.clone(),
            title: content.title.clone(),
            author: content.author.clone(),
            format,
            file_name: clean_name,
            file_size_bytes,
            chapter_count: content.chapters.len(),
            page_count: content.page_count,
            word_count: content.word_count,
            reading_minutes: estimate_reading_minutes(content.word_count),
            duration_secs: content.duration_secs,
            has_extracted_text: content.has_extracted_text,
            cover_theme: pick_cover_theme(&content.title),
            cover_image: content.cover_image.clone(),
            added_at: Utc::now(),
            last_opened_at: None,
            progress: ReadingProgress::default(),
            bookmarks: Vec::new(),
            groups: Vec::new(),
            favorite: false,
            meta_updated_at: None,
            deleted_bookmark_ids: Vec::new(),
        };

        {
            let mut books = self.books.write().await;
            books.push(summary.clone());
            self.persist_index(&books).await?;
        }

        Ok(summary)
    }

    pub async fn create_upload_temp_path(&self) -> Result<PathBuf, AppError> {
        let tmp_dir = self.data_dir.join("tmp_uploads");
        tokio::fs::create_dir_all(&tmp_dir)
            .await
            .map_err(|e| AppError::StorageError(format!("Failed to create temp upload dir: {e}")))?;
        Ok(tmp_dir.join(format!("{}.part", Uuid::new_v4())))
    }

    pub async fn add_audiobook_from_files(
        &self,
        staged_files: Vec<(String, PathBuf)>,
        custom_title: Option<String>,
        custom_author: Option<String>,
    ) -> Result<BookSummary, AppError> {
        if staged_files.is_empty() {
            return Err(AppError::BadRequest(
                "Please select at least one audiobook file.".to_string(),
            ));
        }

        let id = Uuid::new_v4().to_string();
        let book_dir = self.data_dir.join("books").join(&id);
        tokio::fs::create_dir_all(&book_dir)
            .await
            .map_err(|e| AppError::StorageError(format!("Failed to create book directory: {e}")))?;

        let mut parsed_items = Vec::with_capacity(staged_files.len());
        let mut total_size: u64 = 0;

        for (raw_name, tmp_path) in staged_files {
            let clean_name = sanitize_file_name(&raw_name);
            let file_size = tokio::fs::metadata(&tmp_path)
                .await
                .map(|m| m.len())
                .unwrap_or(0);
            if file_size == 0 {
                let _ = tokio::fs::remove_file(&tmp_path).await;
                continue;
            }

            let ext = resolve_audio_ext(&clean_name, &tmp_path).await;
            let parse_path = tmp_path.clone();
            let parse_ext = ext.clone();
            let meta = tokio::task::spawn_blocking(move || parse_audio_file(&parse_path, &parse_ext))
                .await
                .unwrap_or_default();

            total_size += file_size;
            parsed_items.push((clean_name, ext, tmp_path, file_size, meta));
        }

        if parsed_items.is_empty() {
            let _ = tokio::fs::remove_dir_all(&book_dir).await;
            return Err(AppError::BadRequest("Uploaded audio file is empty.".to_string()));
        }

        // Sort multi-track audiobooks by embedded track number first, then natural filename order
        parsed_items.sort_by(|a, b| {
            match (a.4.track_number, b.4.track_number) {
                (Some(ta), Some(tb)) if ta != tb => ta.cmp(&tb),
                _ => natural_cmp(&a.0, &b.0),
            }
        });

        let mut audio_tracks: Vec<AudioTrack> = Vec::with_capacity(parsed_items.len());
        let mut audio_chapters: Vec<AudioChapter> = Vec::new();
        let mut cover_image: Option<String> = None;
        let mut book_album: Option<String> = None;
        let mut book_artist: Option<String> = None;
        let mut first_track_title: Option<String> = None;
        let first_file_name = parsed_items[0].0.clone();

        for (idx, (clean_name, ext, tmp_path, file_size, meta)) in
            parsed_items.into_iter().enumerate()
        {
            let stored_name = format!("track_{idx:03}.{ext}");
            let dest_path = book_dir.join(&stored_name);
            move_or_copy_file(&tmp_path, &dest_path).await?;

            if cover_image.is_none() {
                if let Some((cov_ext, cov_bytes)) = meta.cover {
                    let cov_name = format!("cover.{cov_ext}");
                    if tokio::fs::write(book_dir.join(&cov_name), cov_bytes)
                        .await
                        .is_ok()
                    {
                        cover_image = Some(cov_name);
                    }
                }
            }
            if book_album.is_none() {
                book_album = meta.album.clone();
            }
            if book_artist.is_none() {
                book_artist = meta.artist.clone();
            }
            if first_track_title.is_none() {
                first_track_title = meta.title.clone();
            }

            let track_title = meta
                .title
                .filter(|t| !t.trim().is_empty())
                .unwrap_or_else(|| title_from_filename(&clean_name));

            let track = AudioTrack {
                index: idx,
                title: track_title.clone(),
                file_name: clean_name,
                stored_name,
                mime_type: audio_mime_for_extension(&ext).to_string(),
                duration_secs: meta.duration_secs.max(0.0),
                file_size_bytes: file_size,
            };

            if !meta.chapters.is_empty() {
                let ch_count = meta.chapters.len();
                for (c_i, (ch_title, start_secs)) in meta.chapters.iter().enumerate() {
                    let next_start = if c_i + 1 < ch_count {
                        meta.chapters[c_i + 1].1
                    } else {
                        track.duration_secs.max(*start_secs)
                    };
                    audio_chapters.push(AudioChapter {
                        index: audio_chapters.len(),
                        title: ch_title.clone(),
                        track_index: idx,
                        start_secs: *start_secs,
                        duration_secs: (next_start - *start_secs).max(0.0),
                    });
                }
            } else {
                audio_chapters.push(AudioChapter {
                    index: audio_chapters.len(),
                    title: track_title,
                    track_index: idx,
                    start_secs: 0.0,
                    duration_secs: track.duration_secs,
                });
            }

            audio_tracks.push(track);
        }

        let is_multi = audio_tracks.len() > 1;
        let title = custom_title
            .filter(|t| !t.trim().is_empty())
            .or_else(|| if is_multi { book_album.clone() } else { first_track_title.clone().or(book_album.clone()) })
            .unwrap_or_else(|| {
                let raw = title_from_filename(&first_file_name);
                if is_multi {
                    strip_trailing_track_suffix(&raw)
                } else {
                    raw
                }
            });

        let author = custom_author
            .filter(|a| !a.trim().is_empty())
            .or(book_artist)
            .unwrap_or_else(|| "Unknown Author".to_string());

        let total_duration: f64 = audio_tracks.iter().map(|t| t.duration_secs).sum();
        let duration_opt = if total_duration > 0.0 {
            Some(total_duration)
        } else {
            None
        };
        let reading_minutes = if total_duration > 0.0 {
            (total_duration / 60.0).ceil().max(1.0) as usize
        } else {
            1
        };

        let toc: Vec<TocEntry> = audio_chapters
            .iter()
            .map(|ch| TocEntry {
                id: format!("audio-ch-{}", ch.index),
                title: ch.title.clone(),
                level: 1,
                chapter_index: ch.track_index,
                page_number: None,
            })
            .collect();

        let content = BookContent {
            id: id.clone(),
            title: title.clone(),
            author: author.clone(),
            format: BookFormat::Audio,
            has_extracted_text: false,
            page_count: None,
            word_count: 0,
            cover_image: cover_image.clone(),
            parser_version: 2,
            duration_secs: duration_opt,
            audio_tracks: audio_tracks.clone(),
            audio_chapters,
            toc,
            chapters: Vec::new(),
        };

        let content_json = serde_json::to_vec(&content)
            .map_err(|e| AppError::StorageError(format!("Failed to serialize audiobook: {e}")))?;
        tokio::fs::write(book_dir.join("book.json"), content_json)
            .await
            .map_err(|e| AppError::StorageError(format!("Failed to save audiobook: {e}")))?;

        let summary = BookSummary {
            id: id.clone(),
            title,
            author,
            format: BookFormat::Audio,
            file_name: first_file_name,
            file_size_bytes: total_size,
            chapter_count: audio_tracks.len().max(1),
            page_count: None,
            word_count: 0,
            reading_minutes,
            duration_secs: duration_opt,
            has_extracted_text: false,
            cover_theme: pick_cover_theme(&content.title),
            cover_image,
            added_at: Utc::now(),
            last_opened_at: None,
            progress: ReadingProgress {
                chapter_index: 0,
                scroll_fraction: 0.0,
                percent: 0.0,
                view_mode: Some("audio".to_string()),
                updated_at: None,
            },
            bookmarks: Vec::new(),
            groups: Vec::new(),
            favorite: false,
            meta_updated_at: None,
            deleted_bookmark_ids: Vec::new(),
        };

        {
            let mut books = self.books.write().await;
            books.push(summary.clone());
            self.persist_index(&books).await?;
        }

        Ok(summary)
    }

    pub async fn append_audiobook_tracks(
        &self,
        id: &str,
        staged_files: Vec<(String, PathBuf)>,
    ) -> Result<BookSummary, AppError> {
        if !is_valid_book_id(id) {
            return Err(AppError::BadRequest("Invalid book ID.".to_string()));
        }
        if staged_files.is_empty() {
            return Err(AppError::BadRequest(
                "Please select at least one audio file to add.".to_string(),
            ));
        }

        let is_audio = {
            let books = self.books.read().await;
            books
                .iter()
                .find(|b| b.id == id)
                .map(|b| b.format == BookFormat::Audio)
                .ok_or(AppError::NotFound)?
        };
        if !is_audio {
            return Err(AppError::BadRequest(
                "Tracks can only be appended to an audiobook.".to_string(),
            ));
        }

        let book_dir = self.data_dir.join("books").join(id);
        let content_path = book_dir.join("book.json");
        let raw = tokio::fs::read_to_string(&content_path)
            .await
            .map_err(|_| AppError::NotFound)?;
        let mut content: BookContent = serde_json::from_str(&raw)
            .map_err(|e| AppError::StorageError(format!("Corrupted audiobook data: {e}")))?;

        let mut parsed_items = Vec::with_capacity(staged_files.len());
        for (raw_name, tmp_path) in staged_files {
            let clean_name = sanitize_file_name(&raw_name);
            let file_size = tokio::fs::metadata(&tmp_path)
                .await
                .map(|m| m.len())
                .unwrap_or(0);
            if file_size == 0 {
                let _ = tokio::fs::remove_file(&tmp_path).await;
                continue;
            }
            let ext = resolve_audio_ext(&clean_name, &tmp_path).await;
            let parse_path = tmp_path.clone();
            let parse_ext = ext.clone();
            let meta = tokio::task::spawn_blocking(move || parse_audio_file(&parse_path, &parse_ext))
                .await
                .unwrap_or_default();
            parsed_items.push((clean_name, ext, tmp_path, file_size, meta));
        }

        parsed_items.sort_by(|a, b| match (a.4.track_number, b.4.track_number) {
            (Some(ta), Some(tb)) if ta != tb => ta.cmp(&tb),
            _ => natural_cmp(&a.0, &b.0),
        });

        let mut added_size: u64 = 0;
        for (clean_name, ext, tmp_path, file_size, meta) in parsed_items {
            let idx = content.audio_tracks.len();
            let stored_name = format!("track_{idx:03}.{ext}");
            move_or_copy_file(&tmp_path, &book_dir.join(&stored_name)).await?;
            added_size += file_size;

            if content.cover_image.is_none() {
                if let Some((cov_ext, cov_bytes)) = meta.cover {
                    let cov_name = format!("cover.{cov_ext}");
                    if tokio::fs::write(book_dir.join(&cov_name), cov_bytes)
                        .await
                        .is_ok()
                    {
                        content.cover_image = Some(cov_name);
                    }
                }
            }

            let track_title = meta
                .title
                .filter(|t| !t.trim().is_empty())
                .unwrap_or_else(|| title_from_filename(&clean_name));

            let track = AudioTrack {
                index: idx,
                title: track_title.clone(),
                file_name: clean_name,
                stored_name,
                mime_type: audio_mime_for_extension(&ext).to_string(),
                duration_secs: meta.duration_secs.max(0.0),
                file_size_bytes: file_size,
            };

            let ch_idx = content.audio_chapters.len();
            content.audio_chapters.push(AudioChapter {
                index: ch_idx,
                title: track_title.clone(),
                track_index: idx,
                start_secs: 0.0,
                duration_secs: track.duration_secs,
            });
            content.toc.push(TocEntry {
                id: format!("audio-ch-{ch_idx}"),
                title: track_title,
                level: 1,
                chapter_index: idx,
                page_number: None,
            });
            content.audio_tracks.push(track);
        }

        let total_duration: f64 = content.audio_tracks.iter().map(|t| t.duration_secs).sum();
        content.duration_secs = if total_duration > 0.0 {
            Some(total_duration)
        } else {
            None
        };

        let content_json = serde_json::to_vec(&content)
            .map_err(|e| AppError::StorageError(format!("Failed to serialize audiobook: {e}")))?;
        tokio::fs::write(&content_path, content_json)
            .await
            .map_err(|e| AppError::StorageError(format!("Failed to save audiobook: {e}")))?;
        self.evict_cached_content(id).await;

        let mut books = self.books.write().await;
        let book = books
            .iter_mut()
            .find(|b| b.id == id)
            .ok_or(AppError::NotFound)?;
        book.file_size_bytes += added_size;
        book.chapter_count = content.audio_tracks.len().max(1);
        book.duration_secs = content.duration_secs;
        book.cover_image = content.cover_image.clone();
        if let Some(d) = content.duration_secs {
            book.reading_minutes = (d / 60.0).ceil().max(1.0) as usize;
        }
        let updated = book.clone();
        self.persist_index(&books).await?;
        Ok(updated)
    }

    pub async fn update_audio_duration(
        &self,
        id: &str,
        track_index: usize,
        duration_secs: f64,
    ) -> Result<BookSummary, AppError> {
        if !is_valid_book_id(id) {
            return Err(AppError::BadRequest("Invalid book ID.".to_string()));
        }
        if !duration_secs.is_finite() || duration_secs <= 0.0 {
            return Err(AppError::BadRequest("Invalid duration.".to_string()));
        }
        let book_dir = self.data_dir.join("books").join(id);
        let content_path = book_dir.join("book.json");
        let raw = tokio::fs::read_to_string(&content_path)
            .await
            .map_err(|_| AppError::NotFound)?;
        let mut content: BookContent = serde_json::from_str(&raw)
            .map_err(|e| AppError::StorageError(format!("Corrupted audiobook data: {e}")))?;
        if content.format != BookFormat::Audio {
            return Err(AppError::BadRequest("Not an audiobook.".to_string()));
        }
        if let Some(track) = content.audio_tracks.get_mut(track_index) {
            track.duration_secs = duration_secs;
        } else {
            return Err(AppError::NotFound);
        }
        // Update matching single-track chapter duration if applicable
        let chapters_for_track: Vec<usize> = content
            .audio_chapters
            .iter()
            .enumerate()
            .filter(|(_, c)| c.track_index == track_index)
            .map(|(i, _)| i)
            .collect();
        if chapters_for_track.len() == 1 {
            content.audio_chapters[chapters_for_track[0]].duration_secs = duration_secs;
        } else if let Some(&last_ci) = chapters_for_track.last() {
            let start = content.audio_chapters[last_ci].start_secs;
            content.audio_chapters[last_ci].duration_secs = (duration_secs - start).max(0.0);
        }

        let total_duration: f64 = content.audio_tracks.iter().map(|t| t.duration_secs).sum();
        content.duration_secs = Some(total_duration);
        if let Ok(json_bytes) = serde_json::to_vec(&content) {
            let _ = tokio::fs::write(&content_path, json_bytes).await;
        }
        self.evict_cached_content(id).await;

        let mut books = self.books.write().await;
        let book = books
            .iter_mut()
            .find(|b| b.id == id)
            .ok_or(AppError::NotFound)?;
        book.duration_secs = Some(total_duration);
        book.reading_minutes = (total_duration / 60.0).ceil().max(1.0) as usize;
        let updated = book.clone();
        self.persist_index(&books).await?;
        Ok(updated)
    }

    pub async fn get_audio_track_file(
        &self,
        id: &str,
        track_index: usize,
    ) -> Result<(PathBuf, String, String, u64), AppError> {
        if !is_valid_book_id(id) {
            return Err(AppError::BadRequest("Invalid book ID.".to_string()));
        }
        let book_dir = self.data_dir.join("books").join(id);

        // Fast path: reuse cached BookContent instead of re-reading/re-parsing book.json on every HTTP Range seek
        let cached_content = {
            let cache = self.content_cache.read().await;
            cache.iter().find(|(cid, _)| cid == id).map(|(_, c)| c.clone())
        };
        let content = match cached_content {
            Some(c) => c,
            None => {
                let raw = tokio::fs::read_to_string(book_dir.join("book.json"))
                    .await
                    .map_err(|_| AppError::NotFound)?;
                let parsed: BookContent =
                    serde_json::from_str(&raw).map_err(|_| AppError::NotFound)?;
                self.put_cached_content(id.to_string(), parsed.clone()).await;
                parsed
            }
        };
        if content.format != BookFormat::Audio {
            return Err(AppError::NotFound);
        }
        let track = content
            .audio_tracks
            .get(track_index)
            .ok_or(AppError::NotFound)?;
        if track.stored_name.contains('/') || track.stored_name.contains('\\') || track.stored_name.contains("..") {
            return Err(AppError::BadRequest("Invalid audio track path".to_string()));
        }
        let path = book_dir.join(&track.stored_name);
        let meta = tokio::fs::metadata(&path)
            .await
            .map_err(|_| AppError::NotFound)?;
        Ok((
            path,
            track.mime_type.clone(),
            track.file_name.clone(),
            meta.len(),
        ))
    }

    pub async fn get_book(&self, id: &str) -> Result<BookDetailResponse, AppError> {
        if !is_valid_book_id(id) {
            return Err(AppError::BadRequest("Invalid book ID.".to_string()));
        }
        let now = Utc::now();
        let mut summary = {
            let mut books = self.books.write().await;
            let book = books
                .iter_mut()
                .find(|b| b.id == id)
                .ok_or(AppError::NotFound)?;
            let should_persist = book
                .last_opened_at
                .map(|prev| (now - prev).num_seconds() >= 3)
                .unwrap_or(true);
            book.last_opened_at = Some(now);
            let cloned = book.clone();
            if should_persist {
                self.persist_index(&books).await?;
            }
            cloned
        };

        if let Some(cached) = {
            let cache = self.content_cache.read().await;
            cache.iter().find(|(cid, _)| cid == id).map(|(_, c)| c.clone())
        } {
            if !(summary.format == BookFormat::Epub
                && cached.parser_version < crate::parsers::epub::EPUB_PARSER_VERSION)
            {
                return Ok(BookDetailResponse {
                    summary,
                    content: cached,
                });
            }
        }

        let book_dir = self.data_dir.join("books").join(id);
        let content_path = book_dir.join("book.json");
        let raw = tokio::fs::read_to_string(&content_path)
            .await
            .map_err(|_| AppError::NotFound)?;
        let mut content: BookContent = serde_json::from_str(&raw)
            .map_err(|e| AppError::StorageError(format!("Corrupted book data: {e}")))?;

        // Transparently upgrade already-imported EPUBs to include inline images & cover art
        if summary.format == BookFormat::Epub
            && content.parser_version < crate::parsers::epub::EPUB_PARSER_VERSION
        {
            let orig_path = book_dir.join("original.epub");
            if let Ok(epub_bytes) = tokio::fs::read(&orig_path).await {
                let parse_id = id.to_string();
                let parse_name = summary.file_name.clone();
                if let Ok(Ok(mut fresh)) = tokio::task::spawn_blocking(move || {
                    parse_document(&parse_id, &parse_name, BookFormat::Epub, &epub_bytes)
                })
                .await
                {
                    fresh.title = summary.title.clone();
                    fresh.author = summary.author.clone();
                    if let Ok(json_bytes) = serde_json::to_vec(&fresh) {
                        let _ = tokio::fs::write(&content_path, json_bytes).await;
                    }
                    let mut books = self.books.write().await;
                    if let Some(book) = books.iter_mut().find(|b| b.id == id) {
                        book.cover_image = fresh.cover_image.clone();
                        book.chapter_count = fresh.chapters.len();
                        book.word_count = fresh.word_count;
                        book.has_extracted_text = fresh.has_extracted_text;
                        summary = book.clone();
                        let _ = self.persist_index(&books).await;
                    }
                    content = fresh;
                }
            }
        }

        self.put_cached_content(id.to_string(), content.clone()).await;
        Ok(BookDetailResponse { summary, content })
    }

    async fn put_cached_content(&self, id: String, content: BookContent) {
        let mut cache = self.content_cache.write().await;
        cache.retain(|(cid, _)| cid != &id);
        if cache.len() >= 2 {
            cache.remove(0);
        }
        cache.push((id, content));
    }

    async fn evict_cached_content(&self, id: &str) {
        let mut cache = self.content_cache.write().await;
        cache.retain(|(cid, _)| cid != id);
    }

    pub async fn get_epub_asset(
        &self,
        id: &str,
        asset_path: &str,
    ) -> Result<(String, Vec<u8>), AppError> {
        if !is_valid_book_id(id) {
            return Err(AppError::BadRequest("Invalid book ID.".to_string()));
        }
        let format = {
            let books = self.books.read().await;
            books
                .iter()
                .find(|b| b.id == id)
                .map(|b| b.format)
                .ok_or(AppError::NotFound)?
        };
        if format != BookFormat::Epub {
            return Err(AppError::NotFound);
        }

        let orig_path = self
            .data_dir
            .join("books")
            .join(id)
            .join("original.epub");
        let requested = asset_path.to_string();
        tokio::task::spawn_blocking(move || {
            crate::parsers::epub::read_epub_asset_from_path(&orig_path, &requested)
        })
        .await
        .map_err(|e| AppError::StorageError(format!("Asset read task failed: {e}")))?
    }

    pub async fn get_book_cover(&self, id: &str) -> Result<(String, Vec<u8>), AppError> {
        if !is_valid_book_id(id) {
            return Err(AppError::BadRequest("Invalid book ID.".to_string()));
        }
        let (format, cover_path) = {
            let books = self.books.read().await;
            let book = books.iter().find(|b| b.id == id).ok_or(AppError::NotFound)?;
            (book.format, book.cover_image.clone())
        };
        let Some(path) = cover_path else {
            return Err(AppError::NotFound);
        };
        if format == BookFormat::Epub {
            let book_dir = self.data_dir.join("books").join(id);
            let cache_bin = book_dir.join("cached_cover.bin");
            let cache_mime = book_dir.join("cached_cover.mime");
            if let (Ok(bytes), Ok(mime)) = (
                tokio::fs::read(&cache_bin).await,
                tokio::fs::read_to_string(&cache_mime).await,
            ) {
                if !bytes.is_empty() && !mime.trim().is_empty() {
                    return Ok((mime.trim().to_string(), bytes));
                }
            }
            let (mime, bytes) = self.get_epub_asset(id, &path).await?;
            if !bytes.is_empty() {
                let _ = tokio::fs::write(&cache_bin, &bytes).await;
                let _ = tokio::fs::write(&cache_mime, &mime).await;
            }
            return Ok((mime, bytes));
        }
        if format == BookFormat::Audio {
            // Restrict to simple filename inside book directory
            if path.contains('/') || path.contains('\\') || path.contains("..") {
                return Err(AppError::BadRequest("Invalid cover path".to_string()));
            }
            let full = self.data_dir.join("books").join(id).join(&path);
            let bytes = tokio::fs::read(&full).await.map_err(|_| AppError::NotFound)?;
            let lower = path.to_ascii_lowercase();
            let mime = if lower.ends_with(".png") {
                "image/png"
            } else if lower.ends_with(".webp") {
                "image/webp"
            } else {
                "image/jpeg"
            };
            return Ok((mime.to_string(), bytes));
        }
        Err(AppError::NotFound)
    }

    pub async fn get_original_file_path(
        &self,
        id: &str,
    ) -> Result<(PathBuf, BookFormat, String, u64), AppError> {
        if !is_valid_book_id(id) {
            return Err(AppError::BadRequest("Invalid book ID.".to_string()));
        }
        let (format, file_name) = {
            let books = self.books.read().await;
            let book = books.iter().find(|b| b.id == id).ok_or(AppError::NotFound)?;
            (book.format, book.file_name.clone())
        };

        let path = self
            .data_dir
            .join("books")
            .join(id)
            .join(format!("original.{}", format.as_str()));
        let meta = tokio::fs::metadata(&path)
            .await
            .map_err(|_| AppError::NotFound)?;
        Ok((path, format, file_name, meta.len()))
    }

    pub async fn update_progress(
        &self,
        id: &str,
        chapter_index: usize,
        scroll_fraction: f64,
        percent: f64,
        view_mode: Option<String>,
    ) -> Result<BookSummary, AppError> {
        let mut books = self.books.write().await;
        let book = books
            .iter_mut()
            .find(|b| b.id == id)
            .ok_or(AppError::NotFound)?;

        let max_sections = book
            .page_count
            .unwrap_or(0)
            .max(book.chapter_count)
            .max(1);
        let clamped_chapter = chapter_index.min(max_sections.saturating_sub(1));
        let normalized_mode = view_mode
            .map(|m| m.trim().to_ascii_lowercase())
            .filter(|m| m == "original" || m == "reflow" || m == "audio")
            .or_else(|| book.progress.view_mode.clone());

        book.progress = ReadingProgress {
            chapter_index: clamped_chapter,
            scroll_fraction: scroll_fraction.clamp(0.0, 1.0),
            percent: percent.clamp(0.0, 100.0),
            view_mode: normalized_mode,
            updated_at: Some(Utc::now()),
        };
        book.last_opened_at = Some(Utc::now());
        let updated = book.clone();
        self.persist_index(&books).await?;
        Ok(updated)
    }

    pub async fn add_bookmark(
        &self,
        id: &str,
        chapter_index: usize,
        scroll_fraction: f64,
        label: String,
        note: Option<String>,
    ) -> Result<Bookmark, AppError> {
        let mut books = self.books.write().await;
        let book = books
            .iter_mut()
            .find(|b| b.id == id)
            .ok_or(AppError::NotFound)?;

        let max_sections = book
            .page_count
            .unwrap_or(0)
            .max(book.chapter_count)
            .max(1);
        let bookmark = Bookmark {
            id: Uuid::new_v4().to_string(),
            chapter_index: chapter_index.min(max_sections.saturating_sub(1)),
            scroll_fraction: scroll_fraction.clamp(0.0, 1.0),
            label: if label.trim().is_empty() {
                format!("Chapter {}", chapter_index + 1)
            } else {
                label.trim().to_string()
            },
            note: note.and_then(|n| {
                let t = n.trim().to_string();
                if t.is_empty() { None } else { Some(t) }
            }),
            created_at: Utc::now(),
        };

        book.bookmarks.push(bookmark.clone());
        self.persist_index(&books).await?;
        Ok(bookmark)
    }

    pub async fn update_bookmark(
        &self,
        id: &str,
        bookmark_id: &str,
        label: Option<String>,
        note: Option<String>,
    ) -> Result<Bookmark, AppError> {
        let mut books = self.books.write().await;
        let book = books
            .iter_mut()
            .find(|b| b.id == id)
            .ok_or(AppError::NotFound)?;
        let bm = book
            .bookmarks
            .iter_mut()
            .find(|b| b.id == bookmark_id)
            .ok_or(AppError::NotFound)?;

        if let Some(l) = label {
            let t = l.trim();
            if !t.is_empty() {
                bm.label = t.to_string();
            }
        }
        bm.note = note.and_then(|n| {
            let t = n.trim().to_string();
            if t.is_empty() { None } else { Some(t) }
        });
        let cloned = bm.clone();
        book.meta_updated_at = Some(Utc::now());
        self.persist_index(&books).await?;
        Ok(cloned)
    }

    pub async fn delete_bookmark(&self, id: &str, bookmark_id: &str) -> Result<(), AppError> {
        let mut books = self.books.write().await;
        let book = books
            .iter_mut()
            .find(|b| b.id == id)
            .ok_or(AppError::NotFound)?;

        let before = book.bookmarks.len();
        book.bookmarks.retain(|b| b.id != bookmark_id);
        if book.bookmarks.len() == before {
            return Err(AppError::NotFound);
        }
        if !book.deleted_bookmark_ids.iter().any(|x| x == bookmark_id) {
            book.deleted_bookmark_ids.push(bookmark_id.to_string());
            if book.deleted_bookmark_ids.len() > 128 {
                let excess = book.deleted_bookmark_ids.len() - 128;
                book.deleted_bookmark_ids.drain(0..excess);
            }
        }
        book.meta_updated_at = Some(Utc::now());
        self.persist_index(&books).await
    }

    pub async fn delete_book(&self, id: &str) -> Result<(), AppError> {
        if !is_valid_book_id(id) {
            return Err(AppError::BadRequest("Invalid book ID.".to_string()));
        }
        {
            let mut books = self.books.write().await;
            let before = books.len();
            books.retain(|b| b.id != id);
            if books.len() == before {
                return Err(AppError::NotFound);
            }
            self.persist_index(&books).await?;
        }

        self.evict_cached_content(id).await;
        let book_dir = self.data_dir.join("books").join(id);
        if tokio::fs::try_exists(&book_dir).await.unwrap_or(false) {
            let _ = tokio::fs::remove_dir_all(&book_dir).await;
        }
        Ok(())
    }

    pub async fn list_groups(&self) -> Vec<String> {
        let groups = self.groups.read().await;
        groups.clone()
    }

    pub async fn create_group(&self, raw_name: String) -> Result<Vec<String>, AppError> {
        let name = clean_group_name(&raw_name)?;
        let mut groups = self.groups.write().await;
        insert_unique_group(&mut groups, &name);
        sort_groups(&mut groups);
        self.persist_groups(&groups).await?;
        Ok(groups.clone())
    }

    pub async fn rename_group(
        &self,
        old_name: &str,
        raw_new_name: String,
    ) -> Result<Vec<String>, AppError> {
        let new_name = clean_group_name(&raw_new_name)?;

        let mut groups = self.groups.write().await;
        let existed = groups
            .iter()
            .any(|g| g.eq_ignore_ascii_case(old_name));
        if !existed {
            return Err(AppError::NotFound);
        }

        groups.retain(|g| !g.eq_ignore_ascii_case(old_name));
        insert_unique_group(&mut groups, &new_name);
        sort_groups(&mut groups);
        self.persist_groups(&groups).await?;

        let mut books = self.books.write().await;
        let mut books_changed = false;
        for book in books.iter_mut() {
            if book.groups.iter().any(|g| g.eq_ignore_ascii_case(old_name)) {
                book.groups.retain(|g| !g.eq_ignore_ascii_case(old_name));
                insert_unique_group(&mut book.groups, &new_name);
                sort_groups(&mut book.groups);
                books_changed = true;
            }
        }
        if books_changed {
            self.persist_index(&books).await?;
        }

        Ok(groups.clone())
    }

    pub async fn delete_group(&self, name: &str) -> Result<Vec<String>, AppError> {
        let mut groups = self.groups.write().await;
        let before = groups.len();
        groups.retain(|g| !g.eq_ignore_ascii_case(name));
        if groups.len() == before {
            return Err(AppError::NotFound);
        }
        self.persist_groups(&groups).await?;

        let mut books = self.books.write().await;
        let mut books_changed = false;
        for book in books.iter_mut() {
            let b_before = book.groups.len();
            book.groups.retain(|g| !g.eq_ignore_ascii_case(name));
            if book.groups.len() != b_before {
                books_changed = true;
            }
        }
        if books_changed {
            self.persist_index(&books).await?;
        }

        Ok(groups.clone())
    }

    pub async fn update_book_meta(
        &self,
        id: &str,
        new_groups: Option<Vec<String>>,
        favorite: Option<bool>,
        title: Option<String>,
        author: Option<String>,
    ) -> Result<BookSummary, AppError> {
        let mut groups_to_register = Vec::new();
        let updated = {
            let mut books = self.books.write().await;
            let book = books
                .iter_mut()
                .find(|b| b.id == id)
                .ok_or(AppError::NotFound)?;

            if let Some(gs) = new_groups {
                let mut cleaned = Vec::new();
                for g in gs {
                    let trimmed = g.trim();
                    if !trimmed.is_empty() && trimmed.len() <= 48 {
                        insert_unique_group(&mut cleaned, trimmed);
                        groups_to_register.push(trimmed.to_string());
                    }
                }
                sort_groups(&mut cleaned);
                book.groups = cleaned;
            }
            if let Some(fav) = favorite {
                book.favorite = fav;
            }
            if let Some(t) = title {
                let trimmed = t.trim();
                if !trimmed.is_empty() {
                    book.title = trimmed.to_string();
                }
            }
            if let Some(a) = author {
                let trimmed = a.trim();
                if !trimmed.is_empty() {
                    book.author = trimmed.to_string();
                }
            }
            book.meta_updated_at = Some(Utc::now());

            let cloned = book.clone();
            self.persist_index(&books).await?;
            cloned
        };

        if !groups_to_register.is_empty() {
            let mut groups = self.groups.write().await;
            let before = groups.len();
            for g in groups_to_register {
                insert_unique_group(&mut groups, &g);
            }
            if groups.len() != before {
                sort_groups(&mut groups);
                self.persist_groups(&groups).await?;
            }
        }

        Ok(updated)
    }

    pub async fn build_sync_snapshot(&self) -> SyncSnapshotResponse {
        let books = self.books.read().await.clone();
        let groups = self.groups.read().await.clone();
        let local_files = self.collect_local_book_files(&books).await;

        let sync_books: Vec<SyncBookEntry> = books
            .iter()
            .map(|b| book_summary_to_sync_entry(b, None, None))
            .collect();

        SyncSnapshotResponse {
            snapshot: SyncSnapshot {
                version: 1,
                updated_at: Utc::now(),
                groups,
                books: sync_books,
                prefs: None,
                prefs_updated_at: None,
            },
            local_files,
        }
    }

    pub async fn merge_sync_snapshot(
        &self,
        remote: SyncSnapshot,
    ) -> Result<SyncMergeResult, AppError> {
        let mut updated_books: usize = 0;
        let mut matched_remote_indices = std::collections::HashSet::new();
        let mut drive_links: std::collections::HashMap<String, (Option<String>, Option<String>)> =
            std::collections::HashMap::new();
        let mut dirty_book_ids: Vec<String> = Vec::new();

        // 1. Merge groups (union)
        let merged_groups = {
            let mut groups = self.groups.write().await;
            let before = groups.len();
            for g in &remote.groups {
                let trimmed = g.trim();
                if !trimmed.is_empty() && trimmed.len() <= 48 {
                    insert_unique_group(&mut groups, trimmed);
                }
            }
            for rb in &remote.books {
                for g in &rb.groups {
                    let trimmed = g.trim();
                    if !trimmed.is_empty() && trimmed.len() <= 48 {
                        insert_unique_group(&mut groups, trimmed);
                    }
                }
            }
            if groups.len() != before {
                sort_groups(&mut groups);
                self.persist_groups(&groups).await?;
            }
            groups.clone()
        };

        // 2. Merge matching local books with remote records
        let local_books_after = {
            let mut books = self.books.write().await;
            let mut index_changed = false;

            for book in books.iter_mut() {
                let local_key = compute_sync_key(book);
                let found_idx = remote
                    .books
                    .iter()
                    .enumerate()
                    .find(|(idx, rb)| {
                        !matched_remote_indices.contains(idx)
                            && (rb.local_id == book.id
                                || rb.sync_key == local_key
                                || (rb.format == book.format
                                    && rb.file_size_bytes > 0
                                    && rb.file_size_bytes == book.file_size_bytes))
                    })
                    .map(|(idx, _)| idx);

                if let Some(r_idx) = found_idx {
                    matched_remote_indices.insert(r_idx);
                    let rb = &remote.books[r_idx];
                    if rb.drive_file_id.is_some() {
                        drive_links.insert(
                            book.id.clone(),
                            (rb.drive_file_id.clone(), rb.drive_file_name.clone()),
                        );
                    }

                    let mut this_book_changed = false;

                    // Progress: newest updated_at wins (fallback to higher percent if timestamps equal/missing)
                    let take_remote_progress = match (rb.progress.updated_at, book.progress.updated_at) {
                        (Some(rt), Some(lt)) => rt > lt,
                        (Some(_), None) => true,
                        (None, Some(_)) => false,
                        (None, None) => rb.progress.percent > book.progress.percent + 0.01,
                    };
                    if take_remote_progress {
                        let max_sections = book
                            .page_count
                            .unwrap_or(0)
                            .max(book.chapter_count)
                            .max(1);
                        book.progress = ReadingProgress {
                            chapter_index: rb
                                .progress
                                .chapter_index
                                .min(max_sections.saturating_sub(1)),
                            scroll_fraction: rb.progress.scroll_fraction.clamp(0.0, 1.0),
                            percent: rb.progress.percent.clamp(0.0, 100.0),
                            view_mode: rb
                                .progress
                                .view_mode
                                .clone()
                                .or_else(|| book.progress.view_mode.clone()),
                            updated_at: rb.progress.updated_at,
                        };
                        this_book_changed = true;
                    }

                    // last_opened_at: take newest
                    match (rb.last_opened_at, book.last_opened_at) {
                        (Some(rt), Some(lt)) if rt > lt => {
                            book.last_opened_at = Some(rt);
                            this_book_changed = true;
                        }
                        (Some(rt), None) => {
                            book.last_opened_at = Some(rt);
                            this_book_changed = true;
                        }
                        _ => {}
                    }

                    // Bookmark tombstones (union, capped at 128)
                    for del_id in &rb.deleted_bookmark_ids {
                        if !book.deleted_bookmark_ids.iter().any(|x| x == del_id) {
                            book.deleted_bookmark_ids.push(del_id.clone());
                            this_book_changed = true;
                        }
                    }
                    if book.deleted_bookmark_ids.len() > 128 {
                        let excess = book.deleted_bookmark_ids.len() - 128;
                        book.deleted_bookmark_ids.drain(0..excess);
                    }

                    // Remove locally any bookmark deleted on remote
                    let bm_before = book.bookmarks.len();
                    book.bookmarks
                        .retain(|b| !book.deleted_bookmark_ids.iter().any(|d| d == &b.id));
                    if book.bookmarks.len() != bm_before {
                        this_book_changed = true;
                    }

                    // Merge remote bookmarks into local
                    let remote_meta_newer = match (rb.meta_updated_at, book.meta_updated_at) {
                        (Some(rt), Some(lt)) => rt > lt,
                        (Some(_), None) => true,
                        _ => false,
                    };
                    for rbm in &rb.bookmarks {
                        if book.deleted_bookmark_ids.iter().any(|d| d == &rbm.id) {
                            continue;
                        }
                        if let Some(existing) = book.bookmarks.iter_mut().find(|b| b.id == rbm.id) {
                            if remote_meta_newer
                                || (existing.note.is_none() && rbm.note.is_some())
                            {
                                if existing.label != rbm.label || existing.note != rbm.note {
                                    existing.label = rbm.label.clone();
                                    existing.note = rbm.note.clone();
                                    this_book_changed = true;
                                }
                            }
                        } else {
                            let same_pos = book.bookmarks.iter().any(|b| {
                                b.chapter_index == rbm.chapter_index
                                    && (b.scroll_fraction - rbm.scroll_fraction).abs() < 0.01
                                    && b.label == rbm.label
                            });
                            if !same_pos {
                                book.bookmarks.push(rbm.clone());
                                this_book_changed = true;
                            }
                        }
                    }

                    // Metadata (favorite, groups, title, author)
                    if remote_meta_newer {
                        if book.favorite != rb.favorite {
                            book.favorite = rb.favorite;
                            this_book_changed = true;
                        }
                        if !rb.title.trim().is_empty() && book.title != rb.title {
                            book.title = rb.title.clone();
                            dirty_book_ids.push(book.id.clone());
                            this_book_changed = true;
                        }
                        if !rb.author.trim().is_empty() && book.author != rb.author {
                            book.author = rb.author.clone();
                            dirty_book_ids.push(book.id.clone());
                            this_book_changed = true;
                        }
                        let mut cleaned_groups = Vec::new();
                        for g in &rb.groups {
                            let t = g.trim();
                            if !t.is_empty() && t.len() <= 48 {
                                insert_unique_group(&mut cleaned_groups, t);
                            }
                        }
                        sort_groups(&mut cleaned_groups);
                        if book.groups != cleaned_groups {
                            book.groups = cleaned_groups;
                            this_book_changed = true;
                        }
                        book.meta_updated_at = rb.meta_updated_at;
                    } else {
                        if book.groups.is_empty() && !rb.groups.is_empty() {
                            for g in &rb.groups {
                                let t = g.trim();
                                if !t.is_empty() && t.len() <= 48 {
                                    insert_unique_group(&mut book.groups, t);
                                }
                            }
                            sort_groups(&mut book.groups);
                            this_book_changed = true;
                        }
                        if !book.favorite && rb.favorite && book.meta_updated_at.is_none() {
                            book.favorite = true;
                            this_book_changed = true;
                        }
                    }

                    if this_book_changed {
                        updated_books += 1;
                        index_changed = true;
                    }
                }
            }

            if index_changed {
                self.persist_index(&books).await?;
            }
            books.clone()
        };

        for bid in dirty_book_ids {
            self.evict_cached_content(&bid).await;
        }

        // 3. Collect remote-only books (preserved in merged snapshot so no device wipes another's data)
        let mut remote_only_books: Vec<SyncBookEntry> = Vec::new();
        let mut merged_entries: Vec<SyncBookEntry> = local_books_after
            .iter()
            .map(|b| {
                let (df_id, df_name) = drive_links
                    .get(&b.id)
                    .cloned()
                    .unwrap_or((None, None));
                book_summary_to_sync_entry(b, df_id, df_name)
            })
            .collect();

        for (idx, rb) in remote.books.into_iter().enumerate() {
            if !matched_remote_indices.contains(&idx) {
                remote_only_books.push(rb.clone());
                merged_entries.push(rb);
            }
        }

        let local_files = self.collect_local_book_files(&local_books_after).await;

        Ok(SyncMergeResult {
            snapshot: SyncSnapshot {
                version: 1,
                updated_at: Utc::now(),
                groups: merged_groups,
                books: merged_entries,
                prefs: remote.prefs,
                prefs_updated_at: remote.prefs_updated_at,
            },
            updated_books,
            local_files,
            remote_only_books,
        })
    }

    async fn collect_local_book_files(&self, books: &[BookSummary]) -> Vec<LocalBookFileInfo> {
        let mut out = Vec::with_capacity(books.len());
        for b in books {
            let rel_path = match b.format {
                BookFormat::Pdf => Some(format!("books/{}/original.pdf", b.id)),
                BookFormat::Epub => Some(format!("books/{}/original.epub", b.id)),
                BookFormat::Docx => Some(format!("books/{}/original.docx", b.id)),
                BookFormat::Audio => {
                    if b.chapter_count <= 1 {
                        let book_json_path = self.data_dir.join("books").join(&b.id).join("book.json");
                        if let Ok(raw) = tokio::fs::read_to_string(&book_json_path).await {
                            if let Ok(content) = serde_json::from_str::<BookContent>(&raw) {
                                if content.audio_tracks.len() == 1 {
                                    Some(format!(
                                        "books/{}/{}",
                                        b.id, content.audio_tracks[0].stored_name
                                    ))
                                } else {
                                    None
                                }
                            } else {
                                None
                            }
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                }
            };

            if let Some(rel) = rel_path {
                let full = self.data_dir.join(&rel);
                if let Ok(meta) = tokio::fs::metadata(&full).await {
                    if meta.is_file() && meta.len() > 0 {
                        out.push(LocalBookFileInfo {
                            sync_key: compute_sync_key(b),
                            local_id: b.id.clone(),
                            title: b.title.clone(),
                            author: b.author.clone(),
                            format: b.format,
                            file_name: b.file_name.clone(),
                            file_size_bytes: meta.len(),
                            relative_path: rel,
                        });
                    }
                }
            }
        }
        out
    }

    async fn persist_index(&self, books: &[BookSummary]) -> Result<(), AppError> {
        let index_path = self.data_dir.join("library.json");
        let tmp_path = self.data_dir.join("library.json.tmp");
        let data = serde_json::to_vec_pretty(books)
            .map_err(|e| AppError::StorageError(format!("Failed to serialize library: {e}")))?;

        tokio::fs::write(&tmp_path, data)
            .await
            .map_err(|e| AppError::StorageError(format!("Failed to write library index: {e}")))?;
        tokio::fs::rename(&tmp_path, &index_path)
            .await
            .map_err(|e| AppError::StorageError(format!("Failed to save library index: {e}")))?;
        Ok(())
    }

    async fn persist_groups(&self, groups: &[String]) -> Result<(), AppError> {
        let groups_path = self.data_dir.join("groups.json");
        let tmp_path = self.data_dir.join("groups.json.tmp");
        let data = serde_json::to_vec_pretty(groups)
            .map_err(|e| AppError::StorageError(format!("Failed to serialize groups: {e}")))?;

        tokio::fs::write(&tmp_path, data)
            .await
            .map_err(|e| AppError::StorageError(format!("Failed to write groups: {e}")))?;
        tokio::fs::rename(&tmp_path, &groups_path)
            .await
            .map_err(|e| AppError::StorageError(format!("Failed to save groups: {e}")))?;
        Ok(())
    }
}

fn is_valid_book_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn clean_group_name(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("Group name cannot be empty.".to_string()));
    }
    if trimmed.len() > 48 {
        return Err(AppError::BadRequest(
            "Group name must be 48 characters or fewer.".to_string(),
        ));
    }
    Ok(trimmed)
}

fn insert_unique_group(groups: &mut Vec<String>, name: &str) {
    if !groups.iter().any(|g| g.eq_ignore_ascii_case(name)) {
        groups.push(name.to_string());
    }
}

fn sort_groups(groups: &mut [String]) {
    groups.sort_by(|a, b| a.to_ascii_lowercase().cmp(&b.to_ascii_lowercase()));
}

fn sanitize_file_name(raw: &str) -> String {
    let base = std::path::Path::new(raw)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("uploaded_book");
    let cleaned: String = base
        .chars()
        .filter(|c| !matches!(c, '/' | '\\' | '\0' | '<' | '>' | ':' | '"' | '|' | '?' | '*'))
        .collect();
    if cleaned.trim().is_empty() {
        "uploaded_book".to_string()
    } else {
        cleaned
    }
}

async fn resolve_audio_ext(file_name: &str, path: &Path) -> String {
    if let Some(ext) = Path::new(file_name).extension().and_then(|s| s.to_str()) {
        if is_audio_extension(ext) {
            return ext.to_ascii_lowercase();
        }
    }
    if let Ok(mut f) = tokio::fs::File::open(path).await {
        use tokio::io::AsyncReadExt;
        let mut head = [0u8; 16];
        if let Ok(n) = f.read(&mut head).await {
            if let Some(ext) = detect_audio_magic(&head[..n]) {
                return ext.to_string();
            }
        }
    }
    "mp3".to_string()
}

async fn move_or_copy_file(src: &Path, dst: &Path) -> Result<(), AppError> {
    if tokio::fs::rename(src, dst).await.is_ok() {
        return Ok(());
    }
    tokio::fs::copy(src, dst)
        .await
        .map_err(|e| AppError::StorageError(format!("Failed to store audio file: {e}")))?;
    let _ = tokio::fs::remove_file(src).await;
    Ok(())
}

fn compute_sync_key(b: &BookSummary) -> String {
    let base = b
        .file_name
        .rsplit_once('.')
        .map(|(stem, _)| stem)
        .unwrap_or(&b.file_name);
    let norm: String = base
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .take(40)
        .collect();
    let label = if norm.is_empty() {
        b.title
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .map(|c| c.to_ascii_lowercase())
            .take(40)
            .collect::<String>()
    } else {
        norm
    };
    format!("{}:{}:{}", b.format.as_str(), b.file_size_bytes, label)
}

fn book_summary_to_sync_entry(
    b: &BookSummary,
    drive_file_id: Option<String>,
    drive_file_name: Option<String>,
) -> SyncBookEntry {
    SyncBookEntry {
        sync_key: compute_sync_key(b),
        local_id: b.id.clone(),
        title: b.title.clone(),
        author: b.author.clone(),
        format: b.format,
        file_name: b.file_name.clone(),
        file_size_bytes: b.file_size_bytes,
        duration_secs: b.duration_secs,
        added_at: b.added_at,
        last_opened_at: b.last_opened_at,
        progress: b.progress.clone(),
        bookmarks: b.bookmarks.clone(),
        deleted_bookmark_ids: b.deleted_bookmark_ids.clone(),
        groups: b.groups.clone(),
        favorite: b.favorite,
        meta_updated_at: b.meta_updated_at,
        drive_file_id,
        drive_file_name,
    }
}

fn strip_trailing_track_suffix(raw: &str) -> String {
    // Strip common trailing chapter/track suffixes like "Dune 01", "Dune Chapter 1", "Dune Part 01"
    let tokens: Vec<&str> = raw.split_whitespace().collect();
    if tokens.len() <= 1 {
        return raw.to_string();
    }
    let mut end = tokens.len();
    if tokens[end - 1].chars().all(|c| c.is_ascii_digit()) {
        end -= 1;
        if end > 1 {
            let prev = tokens[end - 1].to_ascii_lowercase();
            if matches!(prev.as_str(), "chapter" | "ch" | "track" | "part" | "disc" | "cd" | "ep") {
                end -= 1;
            }
        }
    }
    let candidate = tokens[..end].join(" ").trim().to_string();
    if candidate.len() >= 2 {
        candidate
    } else {
        raw.to_string()
    }
}
