package com.vellum.reader;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class GoogleDriveSync {
    public static final String CLIENT_ID =
            "679109143778-5n930kcd5knu6ggq0nsb3bjv2f5n0g32.apps.googleusercontent.com";
    public static final String REDIRECT_SCHEME =
            "com.googleusercontent.apps.679109143778-5n930kcd5knu6ggq0nsb3bjv2f5n0g32";
    public static final String REDIRECT_URI = REDIRECT_SCHEME + ":/oauth2redirect";
    private static final String SCOPE = "https://www.googleapis.com/auth/drive.file";

    private static final String PREFS_NAME = "vellum_gdrive_sync";
    private static final String KEY_ACCESS_TOKEN = "access_token";
    private static final String KEY_REFRESH_TOKEN = "refresh_token";
    private static final String KEY_EXPIRES_AT = "expires_at";
    private static final String KEY_EMAIL = "email";
    private static final String KEY_DISPLAY_NAME = "display_name";
    private static final String KEY_PKCE_VERIFIER = "pkce_verifier";
    private static final String KEY_PKCE_STATE = "pkce_state";
    private static final String KEY_FOLDER_ID = "sync_folder_id";
    private static final String KEY_BOOKS_FOLDER_ID = "books_folder_id";
    private static final String KEY_SNAPSHOT_FILE_ID = "snapshot_file_id";
    private static final String KEY_LAST_SYNC_AT = "last_sync_at";
    private static final String KEY_LAST_ERROR = "last_error";
    private static final String KEY_AUTO_SYNC = "auto_sync";
    private static final String KEY_SYNC_BOOK_FILES = "sync_book_files";
    private static final String KEY_SYNC_AUDIO_FILES = "sync_audio_files";
    private static final String KEY_REMOTE_BOOKS_JSON = "remote_books_json";
    private static final String KEY_CACHED_SNAPSHOT_JSON = "cached_snapshot_json";

    private static final String SYNC_FOLDER_NAME = "Vellum Sync";
    private static final String BOOKS_FOLDER_NAME = "Books";
    private static final String SNAPSHOT_FILE_NAME = "vellum_sync_v1.json";
    private static final long MAX_SYNC_FILE_BYTES = 512L * 1024L * 1024L;

    public interface EventListener {
        void onDriveEvent(JSONObject payload);
    }

    private final Context appContext;
    private final File dataDir;
    private final SharedPreferences prefs;
    private final ExecutorService executor = Executors.newFixedThreadPool(2);
    private final Object syncLock = new Object();
    private volatile boolean syncing = false;

    public GoogleDriveSync(Context context, File dataDir) {
        this.appContext = context.getApplicationContext();
        this.dataDir = dataDir;
        this.prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    public void shutdown() {
        executor.shutdownNow();
    }

    private String readSecretToken(String key) {
        String raw = prefs.getString(key, "");
        if (raw == null || raw.isEmpty()) return "";
        String plain = SecureTokenStore.decrypt(raw);
        if (!plain.isEmpty() && !SecureTokenStore.isEncrypted(raw)) {
            // Transparently upgrade legacy plaintext token to Keystore AES-256-GCM
            String encrypted = SecureTokenStore.encrypt(plain);
            if (SecureTokenStore.isEncrypted(encrypted)) {
                prefs.edit().putString(key, encrypted).apply();
            }
        }
        return plain;
    }

    private void putSecretToken(SharedPreferences.Editor ed, String key, String plaintext) {
        if (plaintext == null || plaintext.isEmpty()) {
            ed.remove(key);
        } else {
            ed.putString(key, SecureTokenStore.encrypt(plaintext));
        }
    }

    public static boolean isOAuthRedirect(Uri uri) {
        return uri != null
                && REDIRECT_SCHEME.equals(uri.getScheme())
                && "/oauth2redirect".equals(uri.getPath());
    }

    public boolean isSignedIn() {
        String rt = readSecretToken(KEY_REFRESH_TOKEN);
        String at = readSecretToken(KEY_ACCESS_TOKEN);
        return !rt.isEmpty() || !at.isEmpty();
    }

    public JSONObject buildStatusJson() {
        JSONObject obj = new JSONObject();
        try {
            obj.put("available", true);
            obj.put("signed_in", isSignedIn());
            obj.put("email", prefs.getString(KEY_EMAIL, ""));
            obj.put("display_name", prefs.getString(KEY_DISPLAY_NAME, ""));
            obj.put("syncing", syncing);
            obj.put("last_sync_at", prefs.getString(KEY_LAST_SYNC_AT, ""));
            obj.put("last_error", prefs.getString(KEY_LAST_ERROR, ""));
            obj.put("auto_sync", prefs.getBoolean(KEY_AUTO_SYNC, true));
            obj.put("sync_book_files", prefs.getBoolean(KEY_SYNC_BOOK_FILES, false));
            obj.put("sync_audio_files", prefs.getBoolean(KEY_SYNC_AUDIO_FILES, false));
            String remoteRaw = prefs.getString(KEY_REMOTE_BOOKS_JSON, "[]");
            try {
                obj.put("remote_books", new JSONArray(remoteRaw));
            } catch (Exception ignored) {
                obj.put("remote_books", new JSONArray());
            }
        } catch (Exception ignored) {
        }
        return obj;
    }

    public void setOptions(boolean autoSync, boolean syncBookFiles, boolean syncAudioFiles) {
        prefs.edit()
                .putBoolean(KEY_AUTO_SYNC, autoSync)
                .putBoolean(KEY_SYNC_BOOK_FILES, syncBookFiles)
                .putBoolean(KEY_SYNC_AUDIO_FILES, syncAudioFiles)
                .apply();
    }

    public Intent buildSignInIntent() {
        byte[] verifierBytes = new byte[48];
        byte[] stateBytes = new byte[18];
        SecureRandom rng = new SecureRandom();
        rng.nextBytes(verifierBytes);
        rng.nextBytes(stateBytes);

        String codeVerifier = Base64.encodeToString(
                verifierBytes,
                Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP
        );
        String state = Base64.encodeToString(
                stateBytes,
                Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP
        );

        String codeChallenge;
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(codeVerifier.getBytes(StandardCharsets.US_ASCII));
            codeChallenge = Base64.encodeToString(
                    digest,
                    Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP
            );
        } catch (Exception e) {
            throw new RuntimeException("SHA-256 unavailable", e);
        }

        prefs.edit()
                .putString(KEY_PKCE_VERIFIER, codeVerifier)
                .putString(KEY_PKCE_STATE, state)
                .putString(KEY_LAST_ERROR, "")
                .apply();

        String authUrl = "https://accounts.google.com/o/oauth2/v2/auth"
                + "?client_id=" + urlEnc(CLIENT_ID)
                + "&redirect_uri=" + urlEnc(REDIRECT_URI)
                + "&response_type=code"
                + "&scope=" + urlEnc(SCOPE)
                + "&code_challenge=" + urlEnc(codeChallenge)
                + "&code_challenge_method=S256"
                + "&state=" + urlEnc(state)
                + "&access_type=offline"
                + "&prompt=consent";

        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(authUrl));
        intent.addCategory(Intent.CATEGORY_BROWSABLE);
        return intent;
    }

    public void handleOAuthRedirectAsync(final Uri uri, final EventListener listener) {
        executor.execute(() -> {
            try {
                String err = uri.getQueryParameter("error");
                if (err != null && !err.isEmpty()) {
                    throw new IOException("Google sign-in cancelled (" + err + ")");
                }
                String code = uri.getQueryParameter("code");
                String returnedState = uri.getQueryParameter("state");
                String expectedState = prefs.getString(KEY_PKCE_STATE, "");
                String codeVerifier = prefs.getString(KEY_PKCE_VERIFIER, "");

                if (code == null || code.isEmpty()) {
                    throw new IOException("Missing authorization code from Google");
                }
                if (expectedState == null || expectedState.isEmpty() || !expectedState.equals(returnedState)) {
                    throw new IOException("OAuth state mismatch. Please try signing in again.");
                }
                if (codeVerifier == null || codeVerifier.isEmpty()) {
                    throw new IOException("Missing PKCE verifier. Please try signing in again.");
                }

                String form = "client_id=" + urlEnc(CLIENT_ID)
                        + "&code=" + urlEnc(code)
                        + "&code_verifier=" + urlEnc(codeVerifier)
                        + "&grant_type=authorization_code"
                        + "&redirect_uri=" + urlEnc(REDIRECT_URI);

                HttpResult tokenRes = httpRequest(
                        "POST",
                        "https://oauth2.googleapis.com/token",
                        "application/x-www-form-urlencoded",
                        form.getBytes(StandardCharsets.UTF_8),
                        null,
                        null
                );
                if (tokenRes.status < 200 || tokenRes.status >= 300) {
                    throw new IOException("Token exchange failed (" + tokenRes.status + "): " + extractGoogleError(tokenRes.body));
                }

                JSONObject tok = new JSONObject(tokenRes.body);
                String accessToken = tok.optString("access_token", "");
                String refreshToken = tok.optString("refresh_token", "");
                long expiresIn = tok.optLong("expires_in", 3600L);
                if (accessToken.isEmpty()) {
                    throw new IOException("Google did not return an access token");
                }

                SharedPreferences.Editor ed = prefs.edit();
                putSecretToken(ed, KEY_ACCESS_TOKEN, accessToken);
                if (!refreshToken.isEmpty()) {
                    putSecretToken(ed, KEY_REFRESH_TOKEN, refreshToken);
                }
                ed.putLong(KEY_EXPIRES_AT, System.currentTimeMillis() + (expiresIn * 1000L));
                ed.remove(KEY_PKCE_VERIFIER);
                ed.remove(KEY_PKCE_STATE);
                ed.putString(KEY_LAST_ERROR, "");
                ed.apply();

                // Fetch account email & name using Drive about.get (covered by drive.file scope)
                fetchAndStoreAccountInfo(accessToken);

                JSONObject ev = new JSONObject();
                ev.put("type", "signed_in");
                ev.put("status", buildStatusJson());
                if (listener != null) listener.onDriveEvent(ev);
            } catch (Exception e) {
                String msg = e.getMessage() != null ? e.getMessage() : "Google sign-in failed";
                prefs.edit().putString(KEY_LAST_ERROR, msg).apply();
                notifyError("auth_error", msg, listener);
            }
        });
    }

    public void signOutAsync(final EventListener listener) {
        executor.execute(() -> {
            String rt = readSecretToken(KEY_REFRESH_TOKEN);
            String at = readSecretToken(KEY_ACCESS_TOKEN);
            String toRevoke = !rt.isEmpty() ? rt : at;
            if (toRevoke != null && !toRevoke.isEmpty()) {
                try {
                    httpRequest(
                            "POST",
                            "https://oauth2.googleapis.com/revoke?token=" + urlEnc(toRevoke),
                            "application/x-www-form-urlencoded",
                            new byte[0],
                            null,
                            null
                    );
                } catch (Exception ignored) {
                }
            }
            prefs.edit()
                    .remove(KEY_ACCESS_TOKEN)
                    .remove(KEY_REFRESH_TOKEN)
                    .remove(KEY_EXPIRES_AT)
                    .remove(KEY_EMAIL)
                    .remove(KEY_DISPLAY_NAME)
                    .remove(KEY_FOLDER_ID)
                    .remove(KEY_BOOKS_FOLDER_ID)
                    .remove(KEY_SNAPSHOT_FILE_ID)
                    .remove(KEY_LAST_SYNC_AT)
                    .remove(KEY_LAST_ERROR)
                    .remove(KEY_REMOTE_BOOKS_JSON)
                    .remove(KEY_CACHED_SNAPSHOT_JSON)
                    .apply();

            try {
                JSONObject ev = new JSONObject();
                ev.put("type", "signed_out");
                ev.put("status", buildStatusJson());
                if (listener != null) listener.onDriveEvent(ev);
            } catch (Exception ignored) {
            }
        });
    }

    public void syncNowAsync(
            final int serverPort,
            final String authToken,
            final String localPrefsJson,
            final String localPrefsUpdatedAt,
            final boolean quiet,
            final EventListener listener
    ) {
        executor.execute(() -> {
            synchronized (syncLock) {
                if (syncing) return;
                if (!isSignedIn()) {
                    if (!quiet) notifyError("sync_error", "Not signed in to Google Drive", listener);
                    return;
                }
                if (serverPort <= 0) {
                    if (!quiet) notifyError("sync_error", "Local library server is still starting", listener);
                    return;
                }
                if (!DiscoverProxy.isOnline(appContext)) {
                    if (!quiet) notifyError("sync_error", "Offline — will sync when connected to the internet", listener);
                    return;
                }

                syncing = true;
                try {
                    JSONObject startEv = new JSONObject();
                    startEv.put("type", "sync_start");
                    startEv.put("quiet", quiet);
                    startEv.put("status", buildStatusJson());
                    if (listener != null) listener.onDriveEvent(startEv);

                    String token = ensureValidAccessToken();
                    if (prefs.getString(KEY_EMAIL, "").isEmpty()) {
                        fetchAndStoreAccountInfo(token);
                    }

                    String syncFolderId = ensureSyncFolder(token);
                    String snapshotFileId = findSnapshotFileId(token, syncFolderId);

                    JSONObject remoteSnapshot = null;
                    if (snapshotFileId != null) {
                        String rawRemote = downloadTextFile(token, snapshotFileId);
                        if (rawRemote != null && !rawRemote.trim().isEmpty()) {
                            try {
                                remoteSnapshot = new JSONObject(rawRemote);
                            } catch (Exception ignored) {
                                remoteSnapshot = null;
                            }
                        }
                    }

                    JSONObject mergedSnapshot;
                    JSONArray localFiles;
                    JSONArray remoteOnlyBooks;
                    int updatedBooks = 0;

                    Map<String, String> localAuth = localAuthHeaders(authToken);
                    if (remoteSnapshot != null) {
                        HttpResult mergeRes = httpRequest(
                                "POST",
                                "http://127.0.0.1:" + serverPort + "/api/sync/merge",
                                "application/json",
                                remoteSnapshot.toString().getBytes(StandardCharsets.UTF_8),
                                null,
                                localAuth
                        );
                        if (mergeRes.status < 200 || mergeRes.status >= 300) {
                            throw new IOException("Local merge failed (" + mergeRes.status + ")");
                        }
                        JSONObject mergeObj = new JSONObject(mergeRes.body);
                        mergedSnapshot = mergeObj.getJSONObject("snapshot");
                        updatedBooks = mergeObj.optInt("updated_books", 0);
                        localFiles = mergeObj.optJSONArray("local_files");
                        remoteOnlyBooks = mergeObj.optJSONArray("remote_only_books");
                    } else {
                        HttpResult snapRes = httpRequest(
                                "GET",
                                "http://127.0.0.1:" + serverPort + "/api/sync/snapshot",
                                null,
                                null,
                                null,
                                localAuth
                        );
                        if (snapRes.status < 200 || snapRes.status >= 300) {
                            throw new IOException("Could not read local snapshot (" + snapRes.status + ")");
                        }
                        JSONObject snapObj = new JSONObject(snapRes.body);
                        mergedSnapshot = snapObj.getJSONObject("snapshot");
                        localFiles = snapObj.optJSONArray("local_files");
                        remoteOnlyBooks = new JSONArray();
                    }
                    if (localFiles == null) localFiles = new JSONArray();
                    if (remoteOnlyBooks == null) remoteOnlyBooks = new JSONArray();

                    // Merge reader preferences (newest prefs_updated_at wins)
                    JSONObject prefsToApply = null;
                    String prefsToApplyAt = null;
                    JSONObject remotePrefs = mergedSnapshot.optJSONObject("prefs");
                    String remotePrefsAt = mergedSnapshot.optString("prefs_updated_at", "");

                    JSONObject parsedLocalPrefs = null;
                    if (localPrefsJson != null && !localPrefsJson.trim().isEmpty()) {
                        try {
                            parsedLocalPrefs = new JSONObject(localPrefsJson);
                        } catch (Exception ignored) {
                        }
                    }
                    long remotePrefsMs = parseIsoMillis(remotePrefsAt);
                    long localPrefsMs = parseIsoMillis(localPrefsUpdatedAt);

                    if (remotePrefs != null && remotePrefsMs > localPrefsMs) {
                        prefsToApply = remotePrefs;
                        prefsToApplyAt = remotePrefsAt;
                    } else if (parsedLocalPrefs != null) {
                        mergedSnapshot.put("prefs", parsedLocalPrefs);
                        mergedSnapshot.put(
                                "prefs_updated_at",
                                (localPrefsUpdatedAt != null && !localPrefsUpdatedAt.isEmpty())
                                        ? localPrefsUpdatedAt
                                        : nowIsoUtc()
                        );
                    }

                    // Optional: sync e-book and/or single-file audiobook binaries to Drive
                    int uploadedFiles = 0;
                    boolean syncBookFiles = prefs.getBoolean(KEY_SYNC_BOOK_FILES, false);
                    boolean syncAudioFiles = prefs.getBoolean(KEY_SYNC_AUDIO_FILES, false);
                    if ((syncBookFiles || syncAudioFiles) && localFiles.length() > 0) {
                        String booksFolderId = ensureBooksFolder(token, syncFolderId);
                        JSONArray snapBooks = mergedSnapshot.optJSONArray("books");
                        if (snapBooks != null) {
                            Map<String, JSONObject> byKey = new HashMap<>();
                            for (int i = 0; i < snapBooks.length(); i++) {
                                JSONObject sb = snapBooks.optJSONObject(i);
                                if (sb != null) {
                                    byKey.put(sb.optString("sync_key", ""), sb);
                                }
                            }

                            for (int i = 0; i < localFiles.length(); i++) {
                                JSONObject lf = localFiles.optJSONObject(i);
                                if (lf == null) continue;
                                String format = lf.optString("format", "").toLowerCase(Locale.US);
                                boolean isAudio = "audio".equals(format);
                                if (isAudio && !syncAudioFiles) continue;
                                if (!isAudio && !syncBookFiles) continue;

                                String key = lf.optString("sync_key", "");
                                JSONObject entry = byKey.get(key);
                                if (entry == null) continue;
                                String existingDriveId = entry.optString("drive_file_id", "");
                                if (existingDriveId != null && !existingDriveId.isEmpty() && !"null".equals(existingDriveId)) {
                                    continue;
                                }

                                String relPath = lf.optString("relative_path", "");
                                String fileName = lf.optString("file_name", "book.bin");
                                long fileSize = lf.optLong("file_size_bytes", 0L);
                                if (relPath.isEmpty() || fileSize <= 0 || fileSize > MAX_SYNC_FILE_BYTES) {
                                    continue;
                                }
                                File localFile = new File(dataDir, relPath);
                                if (!localFile.isFile()) continue;

                                String mime = mimeForFileName(fileName);
                                String driveName = sanitizeDriveFileName(fileName, key);
                                String uploadedId = uploadFileResumable(token, booksFolderId, driveName, mime, localFile);
                                if (uploadedId != null && !uploadedId.isEmpty()) {
                                    entry.put("drive_file_id", uploadedId);
                                    entry.put("drive_file_name", driveName);
                                    uploadedFiles++;
                                }
                            }
                        }
                    }

                    // Push merged snapshot back to Google Drive
                    mergedSnapshot.put("updated_at", nowIsoUtc());
                    byte[] snapBytes = mergedSnapshot.toString().getBytes(StandardCharsets.UTF_8);
                    String finalFileId = upsertSnapshotFile(token, syncFolderId, snapshotFileId, snapBytes);

                    String nowStr = nowIsoUtc();
                    prefs.edit()
                            .putString(KEY_SNAPSHOT_FILE_ID, finalFileId)
                            .putString(KEY_LAST_SYNC_AT, nowStr)
                            .putString(KEY_LAST_ERROR, "")
                            .putString(KEY_REMOTE_BOOKS_JSON, remoteOnlyBooks.toString())
                            .putString(KEY_CACHED_SNAPSHOT_JSON, mergedSnapshot.toString())
                            .apply();

                    JSONObject doneEv = new JSONObject();
                    doneEv.put("type", "sync_done");
                    doneEv.put("quiet", quiet);
                    doneEv.put("updated_books", updatedBooks);
                    doneEv.put("uploaded_files", uploadedFiles);
                    if (prefsToApply != null) {
                        doneEv.put("prefs", prefsToApply);
                        doneEv.put("prefs_updated_at", prefsToApplyAt != null ? prefsToApplyAt : nowStr);
                    }
                    syncing = false;
                    doneEv.put("status", buildStatusJson());
                    if (listener != null) listener.onDriveEvent(doneEv);
                } catch (Exception e) {
                    syncing = false;
                    String msg = e.getMessage() != null ? e.getMessage() : "Google Drive sync failed";
                    prefs.edit().putString(KEY_LAST_ERROR, msg).apply();
                    if (!quiet) {
                        notifyError("sync_error", msg, listener);
                    } else {
                        try {
                            JSONObject ev = new JSONObject();
                            ev.put("type", "status");
                            ev.put("status", buildStatusJson());
                            if (listener != null) listener.onDriveEvent(ev);
                        } catch (Exception ignored) {
                        }
                    }
                }
            }
        });
    }

    public void downloadBookFromDriveAsync(
            final int serverPort,
            final String authToken,
            final String driveFileId,
            final String fileName,
            final String syncKey,
            final EventListener listener
    ) {
        executor.execute(() -> {
            try {
                if (!isSignedIn()) {
                    throw new IOException("Sign in to Google Drive first");
                }
                if (serverPort <= 0) {
                    throw new IOException("Local server is not ready yet");
                }
                if (!DiscoverProxy.isOnline(appContext)) {
                    throw new IOException("Internet connection required to download from Google Drive");
                }
                if (driveFileId == null || driveFileId.trim().isEmpty()) {
                    throw new IOException("This book does not have a synced file in Google Drive");
                }

                String token = ensureValidAccessToken();
                String dlUrl = "https://www.googleapis.com/drive/v3/files/" + urlEnc(driveFileId.trim()) + "?alt=media";
                HttpURLConnection dlConn = (HttpURLConnection) new URL(dlUrl).openConnection();
                dlConn.setRequestMethod("GET");
                dlConn.setConnectTimeout(15000);
                dlConn.setReadTimeout(120000);
                dlConn.setRequestProperty("Authorization", "Bearer " + token);

                int dlStatus = dlConn.getResponseCode();
                if (dlStatus < 200 || dlStatus >= 300) {
                    String errBody = readStreamToString(dlConn.getErrorStream());
                    dlConn.disconnect();
                    throw new IOException("Drive download failed (" + dlStatus + "): " + extractGoogleError(errBody));
                }

                String safeName = (fileName != null && !fileName.trim().isEmpty())
                        ? fileName.trim().replace("\"", "_")
                        : "synced_book.epub";
                String boundary = "----VellumDriveImport" + System.currentTimeMillis();
                HttpURLConnection upConn = (HttpURLConnection)
                        new URL("http://127.0.0.1:" + serverPort + "/api/books/upload").openConnection();
                upConn.setRequestMethod("POST");
                upConn.setDoOutput(true);
                upConn.setConnectTimeout(15000);
                upConn.setReadTimeout(180000);
                upConn.setChunkedStreamingMode(64 * 1024);
                upConn.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary);
                if (authToken != null && !authToken.isEmpty()) {
                    upConn.setRequestProperty("X-Vellum-Token", authToken);
                }

                byte[] headerBytes = (
                        "--" + boundary + "\r\n"
                                + "Content-Disposition: form-data; name=\"file\"; filename=\"" + safeName + "\"\r\n"
                                + "Content-Type: application/octet-stream\r\n\r\n"
                ).getBytes(StandardCharsets.UTF_8);
                byte[] footerBytes = ("\r\n--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8);

                try (InputStream is = dlConn.getInputStream();
                     OutputStream os = upConn.getOutputStream()) {
                    os.write(headerBytes);
                    byte[] buf = new byte[64 * 1024];
                    int n;
                    while ((n = is.read(buf)) != -1) {
                        os.write(buf, 0, n);
                    }
                    os.write(footerBytes);
                    os.flush();
                } finally {
                    dlConn.disconnect();
                }

                int upStatus = upConn.getResponseCode();
                String upBody = readStreamToString(upStatus >= 400 ? upConn.getErrorStream() : upConn.getInputStream());
                upConn.disconnect();

                if (upStatus < 200 || upStatus >= 300) {
                    throw new IOException("Could not import downloaded book (" + upStatus + ")");
                }

                // Immediately apply saved reading progress & bookmarks from cached Drive snapshot
                String cachedSnap = prefs.getString(KEY_CACHED_SNAPSHOT_JSON, "");
                if (cachedSnap != null && !cachedSnap.isEmpty()) {
                    try {
                        HttpResult mergeRes = httpRequest(
                                "POST",
                                "http://127.0.0.1:" + serverPort + "/api/sync/merge",
                                "application/json",
                                cachedSnap.getBytes(StandardCharsets.UTF_8),
                                null,
                                localAuthHeaders(authToken)
                        );
                        if (mergeRes.status >= 200 && mergeRes.status < 300) {
                            JSONObject mergeObj = new JSONObject(mergeRes.body);
                            JSONArray remainingRemote = mergeObj.optJSONArray("remote_only_books");
                            if (remainingRemote != null) {
                                prefs.edit().putString(KEY_REMOTE_BOOKS_JSON, remainingRemote.toString()).apply();
                            }
                        }
                    } catch (Exception ignored) {
                    }
                }

                JSONObject ev = new JSONObject();
                ev.put("type", "book_downloaded");
                ev.put("sync_key", syncKey != null ? syncKey : "");
                ev.put("file_name", safeName);
                ev.put("upload_response", new JSONObject(upBody));
                ev.put("status", buildStatusJson());
                if (listener != null) listener.onDriveEvent(ev);
            } catch (Exception e) {
                String msg = e.getMessage() != null ? e.getMessage() : "Could not download book from Google Drive";
                notifyError("book_download_error", msg, listener);
            }
        });
    }

    private static Map<String, String> localAuthHeaders(String authToken) {
        if (authToken == null || authToken.isEmpty()) return null;
        Map<String, String> h = new HashMap<>();
        h.put("X-Vellum-Token", authToken);
        return h;
    }

    private String ensureValidAccessToken() throws IOException {
        String accessToken = readSecretToken(KEY_ACCESS_TOKEN);
        long expiresAt = prefs.getLong(KEY_EXPIRES_AT, 0L);
        if (!accessToken.isEmpty()
                && System.currentTimeMillis() < (expiresAt - 60_000L)) {
            return accessToken;
        }

        String refreshToken = readSecretToken(KEY_REFRESH_TOKEN);
        if (refreshToken.isEmpty()) {
            clearTokensOnly();
            throw new IOException("Google Drive session expired. Please sign in again.");
        }

        String form = "client_id=" + urlEnc(CLIENT_ID)
                + "&refresh_token=" + urlEnc(refreshToken)
                + "&grant_type=refresh_token";
        HttpResult res = httpRequest(
                "POST",
                "https://oauth2.googleapis.com/token",
                "application/x-www-form-urlencoded",
                form.getBytes(StandardCharsets.UTF_8),
                null,
                null
        );
        if (res.status < 200 || res.status >= 300) {
            if (res.status == 400 || res.status == 401) {
                if (res.body != null && res.body.contains("invalid_grant")) {
                    clearTokensOnly();
                    throw new IOException("Google Drive authorization was revoked or expired. Please sign in again.");
                }
            }
            throw new IOException("Could not refresh Google Drive token (" + res.status + ")");
        }

        try {
            JSONObject obj = new JSONObject(res.body);
            String nextAccess = obj.optString("access_token", "");
            long expiresIn = obj.optLong("expires_in", 3600L);
            String nextRefresh = obj.optString("refresh_token", "");
            if (nextAccess.isEmpty()) {
                throw new IOException("Google refresh returned no access token");
            }
            SharedPreferences.Editor ed = prefs.edit();
            putSecretToken(ed, KEY_ACCESS_TOKEN, nextAccess);
            if (!nextRefresh.isEmpty()) {
                putSecretToken(ed, KEY_REFRESH_TOKEN, nextRefresh);
            }
            ed.putLong(KEY_EXPIRES_AT, System.currentTimeMillis() + (expiresIn * 1000L));
            ed.apply();
            return nextAccess;
        } catch (IOException io) {
            throw io;
        } catch (Exception e) {
            throw new IOException("Failed to parse token refresh response");
        }
    }

    private void clearTokensOnly() {
        prefs.edit()
                .remove(KEY_ACCESS_TOKEN)
                .remove(KEY_REFRESH_TOKEN)
                .remove(KEY_EXPIRES_AT)
                .apply();
    }

    private void fetchAndStoreAccountInfo(String accessToken) {
        try {
            HttpResult res = httpRequest(
                    "GET",
                    "https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName)",
                    null,
                    null,
                    accessToken,
                    null
            );
            if (res.status >= 200 && res.status < 300) {
                JSONObject root = new JSONObject(res.body);
                JSONObject user = root.optJSONObject("user");
                if (user != null) {
                    prefs.edit()
                            .putString(KEY_EMAIL, user.optString("emailAddress", ""))
                            .putString(KEY_DISPLAY_NAME, user.optString("displayName", ""))
                            .apply();
                }
            }
        } catch (Exception ignored) {
        }
    }

    private String ensureSyncFolder(String token) throws IOException {
        String cached = prefs.getString(KEY_FOLDER_ID, "");
        if (cached != null && !cached.isEmpty() && driveFileExists(token, cached)) {
            return cached;
        }
        String q = "mimeType='application/vnd.google-apps.folder' and name='"
                + SYNC_FOLDER_NAME + "' and trashed=false";
        String found = findFirstDriveFileId(token, q);
        if (found != null) {
            prefs.edit().putString(KEY_FOLDER_ID, found).apply();
            return found;
        }
        String created = createDriveFolder(token, SYNC_FOLDER_NAME, null);
        prefs.edit().putString(KEY_FOLDER_ID, created).apply();
        return created;
    }

    private String ensureBooksFolder(String token, String syncFolderId) throws IOException {
        String cached = prefs.getString(KEY_BOOKS_FOLDER_ID, "");
        if (cached != null && !cached.isEmpty() && driveFileExists(token, cached)) {
            return cached;
        }
        String q = "mimeType='application/vnd.google-apps.folder' and name='"
                + BOOKS_FOLDER_NAME + "' and '" + syncFolderId + "' in parents and trashed=false";
        String found = findFirstDriveFileId(token, q);
        if (found != null) {
            prefs.edit().putString(KEY_BOOKS_FOLDER_ID, found).apply();
            return found;
        }
        String created = createDriveFolder(token, BOOKS_FOLDER_NAME, syncFolderId);
        prefs.edit().putString(KEY_BOOKS_FOLDER_ID, created).apply();
        return created;
    }

    private String findSnapshotFileId(String token, String syncFolderId) throws IOException {
        String cached = prefs.getString(KEY_SNAPSHOT_FILE_ID, "");
        if (cached != null && !cached.isEmpty() && driveFileExists(token, cached)) {
            return cached;
        }
        String q = "name='" + SNAPSHOT_FILE_NAME + "' and '" + syncFolderId + "' in parents and trashed=false";
        String found = findFirstDriveFileId(token, q);
        if (found != null) {
            prefs.edit().putString(KEY_SNAPSHOT_FILE_ID, found).apply();
        }
        return found;
    }

    private boolean driveFileExists(String token, String fileId) {
        try {
            HttpResult res = httpRequest(
                    "GET",
                    "https://www.googleapis.com/drive/v3/files/" + urlEnc(fileId) + "?fields=id,trashed",
                    null,
                    null,
                    token,
                    null
            );
            if (res.status >= 200 && res.status < 300) {
                JSONObject obj = new JSONObject(res.body);
                return !obj.optBoolean("trashed", false);
            }
        } catch (Exception ignored) {
        }
        return false;
    }

    private String findFirstDriveFileId(String token, String query) throws IOException {
        String url = "https://www.googleapis.com/drive/v3/files?q=" + urlEnc(query)
                + "&fields=files(id,name)&orderBy=modifiedTime%20desc&pageSize=1&spaces=drive";
        HttpResult res = httpRequest("GET", url, null, null, token, null);
        if (res.status < 200 || res.status >= 300) {
            throw new IOException("Google Drive query failed (" + res.status + "): " + extractGoogleError(res.body));
        }
        try {
            JSONObject obj = new JSONObject(res.body);
            JSONArray files = obj.optJSONArray("files");
            if (files != null && files.length() > 0) {
                return files.getJSONObject(0).optString("id", null);
            }
            return null;
        } catch (Exception e) {
            throw new IOException("Invalid Drive search response");
        }
    }

    private String createDriveFolder(String token, String name, String parentId) throws IOException {
        try {
            JSONObject meta = new JSONObject();
            meta.put("name", name);
            meta.put("mimeType", "application/vnd.google-apps.folder");
            if (parentId != null && !parentId.isEmpty()) {
                JSONArray parents = new JSONArray();
                parents.put(parentId);
                meta.put("parents", parents);
            }
            HttpResult res = httpRequest(
                    "POST",
                    "https://www.googleapis.com/drive/v3/files?fields=id",
                    "application/json; charset=UTF-8",
                    meta.toString().getBytes(StandardCharsets.UTF_8),
                    token,
                    null
            );
            if (res.status < 200 || res.status >= 300) {
                throw new IOException("Could not create Drive folder (" + res.status + "): " + extractGoogleError(res.body));
            }
            return new JSONObject(res.body).getString("id");
        } catch (IOException io) {
            throw io;
        } catch (Exception e) {
            throw new IOException("Failed to create Drive folder");
        }
    }

    private String downloadTextFile(String token, String fileId) throws IOException {
        HttpResult res = httpRequest(
                "GET",
                "https://www.googleapis.com/drive/v3/files/" + urlEnc(fileId) + "?alt=media",
                null,
                null,
                token,
                null
        );
        if (res.status == 404) {
            return null;
        }
        if (res.status < 200 || res.status >= 300) {
            throw new IOException("Could not download sync state (" + res.status + ")");
        }
        return res.body;
    }

    private String upsertSnapshotFile(
            String token,
            String syncFolderId,
            String existingFileId,
            byte[] jsonBytes
    ) throws IOException {
        if (existingFileId != null && !existingFileId.isEmpty()) {
            Map<String, String> extra = new HashMap<>();
            extra.put("X-HTTP-Method-Override", "PATCH");
            HttpResult res = httpRequest(
                    "POST",
                    "https://www.googleapis.com/upload/drive/v3/files/" + urlEnc(existingFileId) + "?uploadType=media&fields=id",
                    "application/json; charset=UTF-8",
                    jsonBytes,
                    token,
                    extra
            );
            if (res.status >= 200 && res.status < 300) {
                return existingFileId;
            }
            if (res.status != 404) {
                throw new IOException("Could not update sync file (" + res.status + "): " + extractGoogleError(res.body));
            }
        }

        // Create new snapshot file via multipart upload
        String boundary = "vellum_sync_" + System.currentTimeMillis();
        JSONObject meta = new JSONObject();
        try {
            meta.put("name", SNAPSHOT_FILE_NAME);
            meta.put("mimeType", "application/json");
            JSONArray parents = new JSONArray();
            parents.put(syncFolderId);
            meta.put("parents", parents);
        } catch (Exception ignored) {
        }

        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        baos.write(("--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n").getBytes(StandardCharsets.UTF_8));
        baos.write(meta.toString().getBytes(StandardCharsets.UTF_8));
        baos.write(("\r\n--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n").getBytes(StandardCharsets.UTF_8));
        baos.write(jsonBytes);
        baos.write(("\r\n--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8));

        HttpResult res = httpRequest(
                "POST",
                "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id",
                "multipart/related; boundary=" + boundary,
                baos.toByteArray(),
                token,
                null
        );
        if (res.status < 200 || res.status >= 300) {
            throw new IOException("Could not create sync file (" + res.status + "): " + extractGoogleError(res.body));
        }
        try {
            return new JSONObject(res.body).getString("id");
        } catch (Exception e) {
            throw new IOException("Drive did not return created file ID");
        }
    }

    private String uploadFileResumable(
            String token,
            String booksFolderId,
            String driveName,
            String mimeType,
            File file
    ) throws IOException {
        JSONObject meta = new JSONObject();
        try {
            meta.put("name", driveName);
            JSONArray parents = new JSONArray();
            parents.put(booksFolderId);
            meta.put("parents", parents);
        } catch (Exception ignored) {
        }

        byte[] metaBytes = meta.toString().getBytes(StandardCharsets.UTF_8);
        HttpURLConnection initConn = (HttpURLConnection)
                new URL("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name")
                        .openConnection();
        initConn.setRequestMethod("POST");
        initConn.setDoOutput(true);
        initConn.setConnectTimeout(15000);
        initConn.setReadTimeout(30000);
        initConn.setRequestProperty("Authorization", "Bearer " + token);
        initConn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
        initConn.setRequestProperty("X-Upload-Content-Type", mimeType);
        initConn.setRequestProperty("X-Upload-Content-Length", String.valueOf(file.length()));
        try (OutputStream os = initConn.getOutputStream()) {
            os.write(metaBytes);
        }
        int initStatus = initConn.getResponseCode();
        String uploadUri = initConn.getHeaderField("Location");
        initConn.disconnect();
        if (initStatus < 200 || initStatus >= 300 || uploadUri == null || uploadUri.isEmpty()) {
            return null;
        }

        HttpURLConnection putConn = (HttpURLConnection) new URL(uploadUri).openConnection();
        putConn.setRequestMethod("PUT");
        putConn.setDoOutput(true);
        putConn.setConnectTimeout(15000);
        putConn.setReadTimeout(240000);
        putConn.setFixedLengthStreamingMode(file.length());
        putConn.setRequestProperty("Content-Type", mimeType);

        try (FileInputStream fis = new FileInputStream(file);
             OutputStream os = putConn.getOutputStream()) {
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = fis.read(buf)) != -1) {
                os.write(buf, 0, n);
            }
            os.flush();
        }
        int putStatus = putConn.getResponseCode();
        String putBody = readStreamToString(putStatus >= 400 ? putConn.getErrorStream() : putConn.getInputStream());
        putConn.disconnect();
        if (putStatus < 200 || putStatus >= 300) {
            return null;
        }
        try {
            return new JSONObject(putBody).optString("id", null);
        } catch (Exception e) {
            return null;
        }
    }

    private void notifyError(String type, String message, EventListener listener) {
        if (listener == null) return;
        try {
            JSONObject ev = new JSONObject();
            ev.put("type", type);
            ev.put("error", message);
            ev.put("status", buildStatusJson());
            listener.onDriveEvent(ev);
        } catch (Exception ignored) {
        }
    }

    private static final class HttpResult {
        final int status;
        final String body;

        HttpResult(int status, String body) {
            this.status = status;
            this.body = body;
        }
    }

    private static HttpResult httpRequest(
            String method,
            String urlStr,
            String contentType,
            byte[] body,
            String bearerToken,
            Map<String, String> extraHeaders
    ) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setRequestMethod(method);
        conn.setConnectTimeout(15000);
        conn.setReadTimeout(45000);
        if (bearerToken != null && !bearerToken.isEmpty()) {
            conn.setRequestProperty("Authorization", "Bearer " + bearerToken);
        }
        if (contentType != null && !contentType.isEmpty()) {
            conn.setRequestProperty("Content-Type", contentType);
        }
        if (extraHeaders != null) {
            for (Map.Entry<String, String> entry : extraHeaders.entrySet()) {
                conn.setRequestProperty(entry.getKey(), entry.getValue());
            }
        }
        if (body != null) {
            conn.setDoOutput(true);
            conn.setFixedLengthStreamingMode(body.length);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(body);
                os.flush();
            }
        }
        int status = conn.getResponseCode();
        String text = readStreamToString(status >= 400 ? conn.getErrorStream() : conn.getInputStream());
        conn.disconnect();
        return new HttpResult(status, text);
    }

    private static String readStreamToString(InputStream is) throws IOException {
        if (is == null) return "";
        try (InputStream in = is) {
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            byte[] buf = new byte[16 * 1024];
            int n;
            while ((n = in.read(buf)) != -1) {
                baos.write(buf, 0, n);
            }
            return new String(baos.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    private static String extractGoogleError(String body) {
        if (body == null || body.trim().isEmpty()) return "Unknown error";
        try {
            JSONObject obj = new JSONObject(body);
            if (obj.has("error_description")) {
                return obj.optString("error_description", "OAuth error");
            }
            Object errObj = obj.opt("error");
            if (errObj instanceof JSONObject) {
                return ((JSONObject) errObj).optString("message", "Drive API error");
            }
            if (errObj instanceof String) {
                return (String) errObj;
            }
        } catch (Exception ignored) {
        }
        return body.length() > 140 ? body.substring(0, 140) : body;
    }

    private static String mimeForFileName(String name) {
        String lower = name != null ? name.toLowerCase(Locale.US) : "";
        if (lower.endsWith(".pdf")) return "application/pdf";
        if (lower.endsWith(".epub")) return "application/epub+zip";
        if (lower.endsWith(".docx")) return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
        if (lower.endsWith(".m4b") || lower.endsWith(".m4a")) return "audio/mp4";
        if (lower.endsWith(".mp3")) return "audio/mpeg";
        if (lower.endsWith(".ogg") || lower.endsWith(".opus")) return "audio/ogg";
        if (lower.endsWith(".flac")) return "audio/flac";
        if (lower.endsWith(".wav")) return "audio/wav";
        return "application/octet-stream";
    }

    private static String sanitizeDriveFileName(String fileName, String syncKey) {
        String clean = (fileName != null ? fileName.trim() : "book").replaceAll("[\\\\/:*?\"<>|]", "_");
        if (clean.isEmpty()) clean = "book";
        String shortHash = Integer.toHexString(syncKey != null ? syncKey.hashCode() : 0);
        int dot = clean.lastIndexOf('.');
        if (dot > 0) {
            return clean.substring(0, dot) + "_" + shortHash + clean.substring(dot);
        }
        return clean + "_" + shortHash;
    }

    private static String nowIsoUtc() {
        SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US);
        sdf.setTimeZone(TimeZone.getTimeZone("UTC"));
        return sdf.format(new Date());
    }

    private static long parseIsoMillis(String iso) {
        if (iso == null || iso.trim().isEmpty()) return 0L;
        String cleaned = iso.trim();
        // Strip fractional seconds if present (e.g. .123456Z -> Z)
        int dot = cleaned.indexOf('.');
        if (dot > 0) {
            int z = cleaned.indexOf('Z', dot);
            if (z > dot) {
                cleaned = cleaned.substring(0, dot) + "Z";
            }
        }
        try {
            SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US);
            sdf.setTimeZone(TimeZone.getTimeZone("UTC"));
            Date d = sdf.parse(cleaned);
            return d != null ? d.getTime() : 0L;
        } catch (Exception ignored) {
            return 0L;
        }
    }

    private static String urlEnc(String s) {
        try {
            return URLEncoder.encode(s != null ? s : "", "UTF-8");
        } catch (Exception e) {
            return "";
        }
    }
}
