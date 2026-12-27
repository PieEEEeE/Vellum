use std::path::PathBuf;
use std::sync::Arc;

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Multipart, Path, Query, Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post},
};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

use crate::models::{
    AppError, BookFormat, BookSummary, SyncMergeResult, SyncSnapshot, SyncSnapshotResponse,
};
use crate::parsers::{audio::is_audio_extension, detect_format_with_bytes};
use crate::storage::LibraryStore;

const INDEX_HTML: &str = include_str!("../web/index.html");
const STYLES_CSS: &str = include_str!("../web/styles.css");
const APP_JS: &str = include_str!("../web/app.js");

const MAX_DOC_BYTES: u64 = 128 * 1024 * 1024;
const AUDIO_RANGE_CHUNK_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Serialize)]
struct ErrorBody {
    error: String,
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let status = match &self {
            AppError::UnsupportedFormat(_) => StatusCode::UNSUPPORTED_MEDIA_TYPE,
            AppError::BadRequest(_) => StatusCode::BAD_REQUEST,
            AppError::ParseError(_) => StatusCode::UNPROCESSABLE_ENTITY,
            AppError::NotFound => StatusCode::NOT_FOUND,
            AppError::StorageError(_) => StatusCode::INTERNAL_SERVER_ERROR,
        };
        (
            status,
            Json(ErrorBody {
                error: self.to_string(),
            }),
        )
            .into_response()
    }
}

#[derive(Serialize)]
struct HealthResponse {
    status: &'static str,
    app: &'static str,
}

#[derive(Serialize)]
struct UploadResponse {
    books: Vec<BookSummary>,
}

#[derive(Deserialize)]
pub struct ProgressUpdateRequest {
    pub chapter_index: usize,
    pub scroll_fraction: f64,
    pub percent: f64,
    #[serde(default)]
    pub view_mode: Option<String>,
}

#[derive(Deserialize)]
pub struct CreateBookmarkRequest {
    pub chapter_index: usize,
    pub scroll_fraction: f64,
    pub label: String,
    pub note: Option<String>,
}

#[derive(Deserialize)]
pub struct UpdateBookmarkRequest {
    pub label: Option<String>,
    pub note: Option<String>,
}

#[derive(Deserialize)]
pub struct UpdateBookMetaRequest {
    pub groups: Option<Vec<String>>,
    pub favorite: Option<bool>,
    pub title: Option<String>,
    pub author: Option<String>,
}

#[derive(Deserialize)]
pub struct UpdateAudioDurationRequest {
    pub track_index: usize,
    pub duration_secs: f64,
}

#[derive(Deserialize)]
pub struct CreateGroupRequest {
    pub name: String,
}

#[derive(Deserialize)]
pub struct RenameGroupRequest {
    pub new_name: String,
}

#[derive(Deserialize)]
pub struct AssetQuery {
    pub path: String,
}

pub fn build_router(store: LibraryStore) -> Router {
    build_router_with_token(store, None)
}

pub fn build_router_with_token(store: LibraryStore, auth_token: Option<String>) -> Router {
    let upload_routes = Router::new()
        .route("/api/books/upload", post(upload_books))
        .route("/api/books/upload-audiobook", post(upload_audiobook))
        .route("/api/books/{id}/tracks", post(append_audiobook_tracks))
        .layer(DefaultBodyLimit::disable());

    let shared_token = Arc::new(auth_token);

    Router::new()
        .route("/", get(serve_index))
        .route("/styles.css", get(serve_styles))
        .route("/app.js", get(serve_script))
        .route("/_auth", get(handle_auth_bootstrap))
        .route("/api/health", get(health_check))
        .route("/api/books", get(list_books))
        .merge(upload_routes)
        .route("/api/books/{id}", get(get_book).delete(delete_book))
        .route("/api/books/{id}/file", get(serve_original_file).head(serve_original_file))
        .route(
            "/api/books/{id}/audio/{track_index}",
            get(serve_audio_track).head(serve_audio_track),
        )
        .route(
            "/api/books/{id}/audio-duration",
            patch(update_audio_duration),
        )
        .route("/api/books/{id}/asset", get(serve_book_asset))
        .route("/api/books/{id}/cover", get(serve_book_cover))
        .route("/api/books/{id}/progress", patch(update_progress))
        .route("/api/books/{id}/meta", patch(update_book_meta))
        .route("/api/books/{id}/bookmarks", post(create_bookmark))
        .route(
            "/api/books/{id}/bookmarks/{bookmark_id}",
            delete(delete_bookmark).patch(update_bookmark),
        )
        .route("/api/groups", get(list_groups).post(create_group))
        .route(
            "/api/groups/{name}",
            patch(rename_group).delete(delete_group),
        )
        .route("/api/sync/snapshot", get(get_sync_snapshot))
        .route(
            "/api/sync/merge",
            post(merge_sync_snapshot).layer(DefaultBodyLimit::max(16 * 1024 * 1024)),
        )
        .with_state(store)
        .layer(middleware::from_fn_with_state(
            shared_token,
            security_middleware,
        ))
}

async fn handle_auth_bootstrap() -> Response {
    // Handled directly inside security_middleware when an auth token is configured
    (StatusCode::FOUND, [(header::LOCATION, "/")]).into_response()
}

async fn security_middleware(
    State(expected_token): State<Arc<Option<String>>>,
    req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path();

    if let Some(expected) = expected_token.as_deref() {
        // Initial authenticated WebView entry: /_auth?t=<token> -> sets HttpOnly SameSite=Strict cookie & redirects to /
        if path == "/_auth" {
            let provided = req
                .uri()
                .query()
                .and_then(|q| {
                    q.split('&')
                        .find_map(|pair| pair.strip_prefix("t="))
                })
                .unwrap_or("");
            if !constant_time_eq(provided.as_bytes(), expected.as_bytes()) {
                return unauthorized_response();
            }
            let cookie = format!(
                "vellum_sid={expected}; Path=/; HttpOnly; SameSite=Strict"
            );
            let mut resp = (
                StatusCode::FOUND,
                [
                    (header::LOCATION, "/".to_string()),
                    (header::SET_COOKIE, cookie),
                    (header::CACHE_CONTROL, "no-store".to_string()),
                ],
            )
                .into_response();
            apply_security_headers(&mut resp);
            return resp;
        }

        // Gate every /api/* endpoint behind either X-Vellum-Token header or HttpOnly vellum_sid cookie
        if path.starts_with("/api/") {
            let header_ok = req
                .headers()
                .get("x-vellum-token")
                .and_then(|v| v.to_str().ok())
                .map(|v| constant_time_eq(v.trim().as_bytes(), expected.as_bytes()))
                .unwrap_or(false);

            let cookie_ok = !header_ok
                && req
                    .headers()
                    .get(header::COOKIE)
                    .and_then(|v| v.to_str().ok())
                    .map(|raw| {
                        raw.split(';').any(|part| {
                            part.trim()
                                .strip_prefix("vellum_sid=")
                                .map(|val| {
                                    constant_time_eq(val.trim().as_bytes(), expected.as_bytes())
                                })
                                .unwrap_or(false)
                        })
                    })
                    .unwrap_or(false);

            if !header_ok && !cookie_ok {
                return unauthorized_response();
            }
        }
    }

    let mut resp = next.run(req).await;
    apply_security_headers(&mut resp);
    resp
}

fn unauthorized_response() -> Response {
    let mut resp = (
        StatusCode::UNAUTHORIZED,
        [(header::CACHE_CONTROL, "no-store")],
        Json(ErrorBody {
            error: "Unauthorized".to_string(),
        }),
    )
        .into_response();
    apply_security_headers(&mut resp);
    resp
}

fn apply_security_headers(resp: &mut Response) {
    let headers = resp.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::X_FRAME_OPTIONS,
        HeaderValue::from_static("SAMEORIGIN"),
    );
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

async fn serve_index(headers: HeaderMap) -> Response {
    let etag = format!("W/\"html-{}\"", simple_hash_hex(INDEX_HTML));
    if matches_etag(&headers, &etag) {
        return (StatusCode::NOT_MODIFIED, [(header::ETAG, etag)]).into_response();
    }
    (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8".to_string()),
            (header::ETAG, etag),
            (header::CACHE_CONTROL, "no-cache".to_string()),
            (
                header::CONTENT_SECURITY_POLICY,
                "default-src 'self'; img-src 'self' https: data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'".to_string(),
            ),
        ],
        INDEX_HTML,
    )
        .into_response()
}

async fn serve_styles(headers: HeaderMap) -> Response {
    let etag = format!("W/\"css-{}\"", simple_hash_hex(STYLES_CSS));
    if matches_etag(&headers, &etag) {
        return (StatusCode::NOT_MODIFIED, [(header::ETAG, etag)]).into_response();
    }
    (
        [
            (header::CONTENT_TYPE, "text/css; charset=utf-8".to_string()),
            (header::ETAG, etag),
            (header::CACHE_CONTROL, "no-cache".to_string()),
        ],
        STYLES_CSS,
    )
        .into_response()
}

async fn serve_script(headers: HeaderMap) -> Response {
    let etag = format!("W/\"js-{}\"", simple_hash_hex(APP_JS));
    if matches_etag(&headers, &etag) {
        return (StatusCode::NOT_MODIFIED, [(header::ETAG, etag)]).into_response();
    }
    (
        [
            (
                header::CONTENT_TYPE,
                "application/javascript; charset=utf-8".to_string(),
            ),
            (header::ETAG, etag),
            (header::CACHE_CONTROL, "no-cache".to_string()),
        ],
        APP_JS,
    )
        .into_response()
}

async fn health_check() -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        app: "Vellum Book Reader",
    })
}

async fn list_books(State(store): State<LibraryStore>) -> Json<Vec<BookSummary>> {
    Json(store.list_books().await)
}

async fn stage_multipart_field_to_disk(
    store: &LibraryStore,
    field: &mut axum::extract::multipart::Field<'_>,
) -> Result<(PathBuf, u64, Vec<u8>), AppError> {
    let tmp_path = store.create_upload_temp_path().await?;
    let mut file = tokio::fs::File::create(&tmp_path)
        .await
        .map_err(|e| AppError::StorageError(format!("Failed to create upload buffer: {e}")))?;

    let mut written: u64 = 0;
    let mut head: Vec<u8> = Vec::with_capacity(64);

    while let Some(chunk) = field
        .chunk()
        .await
        .map_err(|e| AppError::BadRequest(format!("Failed to read uploaded bytes: {e}")))?
    {
        if head.len() < 64 {
            let need = (64 - head.len()).min(chunk.len());
            head.extend_from_slice(&chunk[..need]);
        }
        if let Err(e) = file.write_all(&chunk).await {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(AppError::StorageError(format!(
                "Failed to write upload buffer: {e}"
            )));
        }
        written += chunk.len() as u64;
    }

    let _ = file.flush().await;
    Ok((tmp_path, written, head))
}

async fn cleanup_staged(files: &[(String, PathBuf)]) {
    for (_, p) in files {
        let _ = tokio::fs::remove_file(p).await;
    }
}

async fn upload_books(
    State(store): State<LibraryStore>,
    mut multipart: Multipart,
) -> Result<(StatusCode, Json<UploadResponse>), AppError> {
    let mut added: Vec<BookSummary> = Vec::new();
    let mut grouped_audio_tracks: Vec<(String, PathBuf)> = Vec::new();
    let mut standalone_m4b: Vec<(String, PathBuf)> = Vec::new();

    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|e| AppError::BadRequest(format!("Failed to read upload form: {e}")))?
    {
        let file_name = field
            .file_name()
            .map(|s| s.to_string())
            .unwrap_or_else(|| "book".to_string());

        let (tmp_path, written, head) = match stage_multipart_field_to_disk(&store, &mut field).await
        {
            Ok(v) => v,
            Err(e) => {
                cleanup_staged(&grouped_audio_tracks).await;
                cleanup_staged(&standalone_m4b).await;
                return Err(e);
            }
        };

        if written == 0 {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            if file_name == "book" {
                continue;
            }
            cleanup_staged(&grouped_audio_tracks).await;
            cleanup_staged(&standalone_m4b).await;
            return Err(AppError::BadRequest("Uploaded file is empty.".to_string()));
        }

        // Detect format from filename or magic bytes (never loading large audio files into RAM)
        let format = match detect_format_with_bytes(&file_name, &head) {
            Ok(fmt) => fmt,
            Err(_) if head.starts_with(b"PK\x03\x04") || head.starts_with(b"PK\x05\x06") => {
                // ZIP container without extension: read bytes to distinguish EPUB vs DOCX
                if written > MAX_DOC_BYTES {
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                    cleanup_staged(&grouped_audio_tracks).await;
                    cleanup_staged(&standalone_m4b).await;
                    return Err(AppError::BadRequest(
                        "Document exceeds 128 MB limit.".to_string(),
                    ));
                }
                let bytes = tokio::fs::read(&tmp_path)
                    .await
                    .map_err(|e| AppError::StorageError(format!("Failed to read upload: {e}")))?;
                match detect_format_with_bytes(&file_name, &bytes) {
                    Ok(fmt) => fmt,
                    Err(e) => {
                        let _ = tokio::fs::remove_file(&tmp_path).await;
                        cleanup_staged(&grouped_audio_tracks).await;
                        cleanup_staged(&standalone_m4b).await;
                        return Err(e);
                    }
                }
            }
            Err(e) => {
                let _ = tokio::fs::remove_file(&tmp_path).await;
                cleanup_staged(&grouped_audio_tracks).await;
                cleanup_staged(&standalone_m4b).await;
                return Err(e);
            }
        };

        if format == BookFormat::Audio {
            let ext = std::path::Path::new(&file_name)
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if ext == "m4b" {
                standalone_m4b.push((file_name, tmp_path));
            } else {
                grouped_audio_tracks.push((file_name, tmp_path));
            }
        } else {
            if written > MAX_DOC_BYTES {
                let _ = tokio::fs::remove_file(&tmp_path).await;
                cleanup_staged(&grouped_audio_tracks).await;
                cleanup_staged(&standalone_m4b).await;
                return Err(AppError::BadRequest(
                    "Document exceeds 128 MB limit.".to_string(),
                ));
            }
            let bytes = tokio::fs::read(&tmp_path)
                .await
                .map_err(|e| AppError::StorageError(format!("Failed to read upload: {e}")))?;
            let _ = tokio::fs::remove_file(&tmp_path).await;
            match store.add_book(file_name, bytes).await {
                Ok(summary) => added.push(summary),
                Err(e) => {
                    cleanup_staged(&grouped_audio_tracks).await;
                    cleanup_staged(&standalone_m4b).await;
                    return Err(e);
                }
            }
        }
    }

    for (m4b_name, m4b_path) in standalone_m4b {
        match store
            .add_audiobook_from_files(vec![(m4b_name, m4b_path)], None, None)
            .await
        {
            Ok(summary) => added.push(summary),
            Err(e) => {
                cleanup_staged(&grouped_audio_tracks).await;
                return Err(e);
            }
        }
    }

    if !grouped_audio_tracks.is_empty() {
        let summary = store
            .add_audiobook_from_files(grouped_audio_tracks, None, None)
            .await?;
        added.push(summary);
    }

    if added.is_empty() {
        return Err(AppError::BadRequest(
            "Please select at least one .pdf, .docx, .epub, or audiobook file to upload."
                .to_string(),
        ));
    }

    Ok((StatusCode::CREATED, Json(UploadResponse { books: added })))
}

async fn upload_audiobook(
    State(store): State<LibraryStore>,
    mut multipart: Multipart,
) -> Result<(StatusCode, Json<UploadResponse>), AppError> {
    let mut custom_title: Option<String> = None;
    let mut custom_author: Option<String> = None;
    let mut tracks: Vec<(String, PathBuf)> = Vec::new();

    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|e| AppError::BadRequest(format!("Failed to read audiobook form: {e}")))?
    {
        let field_name = field.name().unwrap_or("").to_string();
        if field_name == "title" {
            if let Ok(text) = field.text().await {
                let t = text.trim().to_string();
                if !t.is_empty() {
                    custom_title = Some(t);
                }
            }
            continue;
        }
        if field_name == "author" {
            if let Ok(text) = field.text().await {
                let a = text.trim().to_string();
                if !a.is_empty() {
                    custom_author = Some(a);
                }
            }
            continue;
        }

        let file_name = field
            .file_name()
            .map(|s| s.to_string())
            .unwrap_or_else(|| "track.mp3".to_string());

        let (tmp_path, written, head) = match stage_multipart_field_to_disk(&store, &mut field).await
        {
            Ok(v) => v,
            Err(e) => {
                cleanup_staged(&tracks).await;
                return Err(e);
            }
        };

        if written == 0 {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            continue;
        }

        let ext = std::path::Path::new(&file_name)
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        let valid = is_audio_extension(ext)
            || crate::parsers::audio::detect_audio_magic(&head).is_some();
        if !valid {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            cleanup_staged(&tracks).await;
            return Err(AppError::UnsupportedFormat(if ext.is_empty() {
                "unknown".to_string()
            } else {
                format!(".{ext}")
            }));
        }

        tracks.push((file_name, tmp_path));
    }

    if tracks.is_empty() {
        return Err(AppError::BadRequest(
            "Please select at least one audio file (.m4b, .m4a, .mp3, .ogg, .opus, .flac, .wav)."
                .to_string(),
        ));
    }

    let summary = store
        .add_audiobook_from_files(tracks, custom_title, custom_author)
        .await?;
    Ok((
        StatusCode::CREATED,
        Json(UploadResponse {
            books: vec![summary],
        }),
    ))
}

async fn append_audiobook_tracks(
    State(store): State<LibraryStore>,
    Path(id): Path<String>,
    mut multipart: Multipart,
) -> Result<Json<BookSummary>, AppError> {
    let mut tracks: Vec<(String, PathBuf)> = Vec::new();

    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|e| AppError::BadRequest(format!("Failed to read tracks form: {e}")))?
    {
        let file_name = field
            .file_name()
            .map(|s| s.to_string())
            .unwrap_or_else(|| "track.mp3".to_string());
        let (tmp_path, written, head) = match stage_multipart_field_to_disk(&store, &mut field).await
        {
            Ok(v) => v,
            Err(e) => {
                cleanup_staged(&tracks).await;
                return Err(e);
            }
        };
        if written == 0 {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            continue;
        }
        let ext = std::path::Path::new(&file_name)
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        let valid = is_audio_extension(ext)
            || crate::parsers::audio::detect_audio_magic(&head).is_some();
        if !valid {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            cleanup_staged(&tracks).await;
            return Err(AppError::UnsupportedFormat(if ext.is_empty() {
                "unknown".to_string()
            } else {
                format!(".{ext}")
            }));
        }
        tracks.push((file_name, tmp_path));
    }

    let updated = store.append_audiobook_tracks(&id, tracks).await?;
    Ok(Json(updated))
}

async fn get_book(
    State(store): State<LibraryStore>,
    Path(id): Path<String>,
) -> Result<impl IntoResponse, AppError> {
    let detail = store.get_book(&id).await?;
    Ok(Json(detail))
}

async fn serve_original_file(
    State(store): State<LibraryStore>,
    Path(id): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    if let Ok((path, mime, file_name, file_len)) = store.get_audio_track_file(&id, 0).await {
        return serve_file_with_range(path, mime, file_name, file_len, method, &headers).await;
    }

    let (path, format, file_name, file_len) = store.get_original_file_path(&id).await?;
    let content_type = match format {
        BookFormat::Pdf => "application/pdf",
        BookFormat::Docx => {
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        }
        BookFormat::Epub => "application/epub+zip",
        BookFormat::Audio => "audio/mpeg",
    };

    serve_file_with_range(
        path,
        content_type.to_string(),
        file_name,
        file_len,
        method,
        &headers,
    )
    .await
}

async fn serve_audio_track(
    State(store): State<LibraryStore>,
    Path((id, track_index)): Path<(String, usize)>,
    method: Method,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let (path, mime, file_name, file_len) = store.get_audio_track_file(&id, track_index).await?;
    serve_file_with_range(path, mime, file_name, file_len, method, &headers).await
}

async fn serve_file_with_range(
    path: PathBuf,
    mime: String,
    file_name: String,
    file_len: u64,
    method: Method,
    headers: &HeaderMap,
) -> Result<Response, AppError> {
    let disposition = format!("inline; filename=\"{}\"", file_name.replace('"', "_"));

    if method == Method::HEAD {
        return Ok((
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, mime),
                (header::ACCEPT_RANGES, "bytes".to_string()),
                (header::CONTENT_LENGTH, file_len.to_string()),
                (header::CONTENT_DISPOSITION, disposition),
            ],
            Vec::<u8>::new(),
        )
            .into_response());
    }

    if let Some(range_val) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        let Some((start, end_requested)) = parse_byte_range(range_val, file_len) else {
            return Ok((
                StatusCode::RANGE_NOT_SATISFIABLE,
                [(header::CONTENT_RANGE, format!("bytes */{file_len}"))],
                Vec::<u8>::new(),
            )
                .into_response());
        };

        let end = end_requested.min(start.saturating_add(AUDIO_RANGE_CHUNK_BYTES - 1));
        let chunk_len = end.saturating_sub(start) + 1;

        let mut file = tokio::fs::File::open(&path)
            .await
            .map_err(|_| AppError::NotFound)?;
        file.seek(std::io::SeekFrom::Start(start))
            .await
            .map_err(|e| AppError::StorageError(format!("Failed to seek audio: {e}")))?;

        let mut buf = Vec::with_capacity(chunk_len as usize);
        file.take(chunk_len)
            .read_to_end(&mut buf)
            .await
            .map_err(|e| AppError::StorageError(format!("Failed to read audio chunk: {e}")))?;

        let actual_end = start + (buf.len() as u64).saturating_sub(1);
        return Ok((
            StatusCode::PARTIAL_CONTENT,
            [
                (header::CONTENT_TYPE, mime),
                (header::ACCEPT_RANGES, "bytes".to_string()),
                (header::CONTENT_LENGTH, buf.len().to_string()),
                (
                    header::CONTENT_RANGE,
                    format!("bytes {start}-{actual_end}/{file_len}"),
                ),
                (header::CACHE_CONTROL, "public, max-age=3600".to_string()),
            ],
            buf,
        )
            .into_response());
    }

    // Fallback for non-Range GET requests: cap huge files via 206 or return full <= 32 MB
    if file_len > 32 * 1024 * 1024 {
        let chunk_len = AUDIO_RANGE_CHUNK_BYTES.min(file_len);
        let file = tokio::fs::File::open(&path)
            .await
            .map_err(|_| AppError::NotFound)?;
        let mut buf = Vec::with_capacity(chunk_len as usize);
        file.take(chunk_len)
            .read_to_end(&mut buf)
            .await
            .map_err(|e| AppError::StorageError(format!("Failed to read audio: {e}")))?;
        let end = (buf.len() as u64).saturating_sub(1);
        return Ok((
            StatusCode::PARTIAL_CONTENT,
            [
                (header::CONTENT_TYPE, mime),
                (header::ACCEPT_RANGES, "bytes".to_string()),
                (header::CONTENT_LENGTH, buf.len().to_string()),
                (header::CONTENT_RANGE, format!("bytes 0-{end}/{file_len}")),
            ],
            buf,
        )
            .into_response());
    }

    let bytes = tokio::fs::read(&path)
        .await
        .map_err(|_| AppError::NotFound)?;
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, mime),
            (header::ACCEPT_RANGES, "bytes".to_string()),
            (header::CONTENT_LENGTH, bytes.len().to_string()),
            (header::CONTENT_DISPOSITION, disposition),
        ],
        bytes,
    )
        .into_response())
}

fn parse_byte_range(header_val: &str, file_len: u64) -> Option<(u64, u64)> {
    if file_len == 0 {
        return None;
    }
    let spec = header_val.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_s, end_s) = first.split_once('-')?;

    if start_s.is_empty() {
        // Suffix range: bytes=-500
        let suffix: u64 = end_s.trim().parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = file_len.saturating_sub(suffix);
        return Some((start, file_len - 1));
    }

    let start: u64 = start_s.trim().parse().ok()?;
    if start >= file_len {
        return None;
    }
    let end = if end_s.trim().is_empty() {
        file_len - 1
    } else {
        end_s.trim().parse::<u64>().ok()?.min(file_len - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

async fn update_audio_duration(
    State(store): State<LibraryStore>,
    Path(id): Path<String>,
    Json(payload): Json<UpdateAudioDurationRequest>,
) -> Result<Json<BookSummary>, AppError> {
    let updated = store
        .update_audio_duration(&id, payload.track_index, payload.duration_secs)
        .await?;
    Ok(Json(updated))
}

async fn serve_book_asset(
    State(store): State<LibraryStore>,
    Path(id): Path<String>,
    Query(query): Query<AssetQuery>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let etag = format!("W/\"asset-{id}-{}\"", simple_hash_hex(&query.path));
    if matches_etag(&headers, &etag) {
        return Ok((StatusCode::NOT_MODIFIED, [(header::ETAG, etag)]).into_response());
    }
    let (mime, bytes) = store.get_epub_asset(&id, &query.path).await?;
    Ok((
        [
            (header::CONTENT_TYPE, mime),
            (header::ETAG, etag),
            (
                header::CONTENT_SECURITY_POLICY,
                "sandbox; default-src 'none'; img-src 'self' data:".to_string(),
            ),
            (
                header::CACHE_CONTROL,
                "public, max-age=604800, immutable".to_string(),
            ),
        ],
        bytes,
    )
        .into_response())
}

async fn serve_book_cover(
    State(store): State<LibraryStore>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let etag = format!("W/\"cover-{id}\"");
    if matches_etag(&headers, &etag) {
        return Ok((StatusCode::NOT_MODIFIED, [(header::ETAG, etag)]).into_response());
    }
    let (mime, bytes) = store.get_book_cover(&id).await?;
    Ok((
        [
            (header::CONTENT_TYPE, mime),
            (header::ETAG, etag),
            (
                header::CONTENT_SECURITY_POLICY,
                "sandbox; default-src 'none'; img-src 'self' data:".to_string(),
            ),
            (
                header::CACHE_CONTROL,
                "public, max-age=604800".to_string(),
            ),
        ],
        bytes,
    )
        .into_response())
}

fn matches_etag(headers: &HeaderMap, etag: &str) -> bool {
    headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(',').any(|part| part.trim() == etag))
        .unwrap_or(false)
}

fn simple_hash_hex(s: &str) -> String {
    let h = s
        .bytes()
        .fold(0xcbf29ce484222325u64, |acc, b| (acc ^ b as u64).wrapping_mul(0x100000001b3));
    format!("{h:016x}")
}

async fn update_progress(
    State(store): State<LibraryStore>,
    Path(id): Path<String>,
    Json(payload): Json<ProgressUpdateRequest>,
) -> Result<Json<BookSummary>, AppError> {
    let updated = store
        .update_progress(
            &id,
            payload.chapter_index,
            payload.scroll_fraction,
            payload.percent,
            payload.view_mode,
        )
        .await?;
    Ok(Json(updated))
}

async fn create_bookmark(
    State(store): State<LibraryStore>,
    Path(id): Path<String>,
    Json(payload): Json<CreateBookmarkRequest>,
) -> Result<(StatusCode, Json<crate::models::Bookmark>), AppError> {
    let bookmark = store
        .add_bookmark(
            &id,
            payload.chapter_index,
            payload.scroll_fraction,
            payload.label,
            payload.note,
        )
        .await?;
    Ok((StatusCode::CREATED, Json(bookmark)))
}

async fn update_bookmark(
    State(store): State<LibraryStore>,
    Path((id, bookmark_id)): Path<(String, String)>,
    Json(payload): Json<UpdateBookmarkRequest>,
) -> Result<Json<crate::models::Bookmark>, AppError> {
    let updated = store
        .update_bookmark(&id, &bookmark_id, payload.label, payload.note)
        .await?;
    Ok(Json(updated))
}

async fn delete_bookmark(
    State(store): State<LibraryStore>,
    Path((id, bookmark_id)): Path<(String, String)>,
) -> Result<StatusCode, AppError> {
    store.delete_bookmark(&id, &bookmark_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn delete_book(
    State(store): State<LibraryStore>,
    Path(id): Path<String>,
) -> Result<StatusCode, AppError> {
    store.delete_book(&id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn update_book_meta(
    State(store): State<LibraryStore>,
    Path(id): Path<String>,
    Json(payload): Json<UpdateBookMetaRequest>,
) -> Result<Json<BookSummary>, AppError> {
    let updated = store
        .update_book_meta(
            &id,
            payload.groups,
            payload.favorite,
            payload.title,
            payload.author,
        )
        .await?;
    Ok(Json(updated))
}

async fn list_groups(State(store): State<LibraryStore>) -> Json<Vec<String>> {
    Json(store.list_groups().await)
}

async fn create_group(
    State(store): State<LibraryStore>,
    Json(payload): Json<CreateGroupRequest>,
) -> Result<(StatusCode, Json<Vec<String>>), AppError> {
    let groups = store.create_group(payload.name).await?;
    Ok((StatusCode::CREATED, Json(groups)))
}

async fn rename_group(
    State(store): State<LibraryStore>,
    Path(name): Path<String>,
    Json(payload): Json<RenameGroupRequest>,
) -> Result<Json<Vec<String>>, AppError> {
    let groups = store.rename_group(&name, payload.new_name).await?;
    Ok(Json(groups))
}

async fn delete_group(
    State(store): State<LibraryStore>,
    Path(name): Path<String>,
) -> Result<Json<Vec<String>>, AppError> {
    let groups = store.delete_group(&name).await?;
    Ok(Json(groups))
}

async fn get_sync_snapshot(State(store): State<LibraryStore>) -> Json<SyncSnapshotResponse> {
    Json(store.build_sync_snapshot().await)
}

async fn merge_sync_snapshot(
    State(store): State<LibraryStore>,
    Json(remote): Json<SyncSnapshot>,
) -> Result<Json<SyncMergeResult>, AppError> {
    let result = store.merge_sync_snapshot(remote).await?;
    Ok(Json(result))
}
