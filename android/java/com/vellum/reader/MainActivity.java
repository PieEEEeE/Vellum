package com.vellum.reader;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.view.HapticFeedbackConstants;
import android.view.KeyEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends Activity {
    private static final int FILE_CHOOSER_REQUEST_CODE = 1001;

    private FrameLayout rootLayout;
    private WebView webView;
    private boolean currentIsDark = true;
    private ValueCallback<Uri[]> pendingFileCallback;
    private NativePdfRenderer nativePdfRenderer;
    private GoogleDriveSync googleDriveSync;
    private AppUpdater appUpdater;
    private final ExecutorService bgExecutor = Executors.newFixedThreadPool(2);
    private volatile int serverPort = -1;
    private volatile String serverAuthToken = "";
    private volatile boolean pageLoaded = false;
    private volatile boolean volumeKeysPaging = false;
    private volatile boolean readerActive = false;
    private Uri pendingExternalUri;
    private Uri pendingOAuthRedirectUri;
    private String pendingSharedGoogleDocUrl;
    private TextToSpeech ttsEngine;
    private volatile boolean ttsReady = false;
    private volatile boolean ttsInitRequested = false;
    private String pendingTtsText;
    private float pendingTtsRate = 1.0f;
    private String pendingTtsUtteranceId;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        File dataDir = new File(getFilesDir(), "vellum_data");
        if (!dataDir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            dataDir.mkdirs();
        }
        nativePdfRenderer = new NativePdfRenderer(dataDir);
        googleDriveSync = new GoogleDriveSync(this, dataDir);
        appUpdater = new AppUpdater(this);

        rootLayout = new FrameLayout(this);
        rootLayout.setBackgroundColor(Color.parseColor("#0A0A0B"));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            rootLayout.setOnApplyWindowInsetsListener((v, insets) -> {
                Insets bars = insets.getInsets(
                        WindowInsets.Type.systemBars()
                                | WindowInsets.Type.displayCutout()
                                | WindowInsets.Type.ime()
                );
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return WindowInsets.CONSUMED;
            });
        } else {
            rootLayout.setFitsSystemWindows(true);
        }

        webView = new WebView(this);
        webView.setLayoutParams(new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
        ));
        webView.setBackgroundColor(Color.parseColor("#0A0A0B"));

        CookieManager.getInstance().setAcceptCookie(true);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setGeolocationEnabled(false);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setMediaPlaybackRequiresUserGesture(false);

        webView.addJavascriptInterface(new AndroidBridge(), "VellumAndroid");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String host = uri.getHost();
                String path = uri.getPath();
                if (("127.0.0.1".equals(host) || "localhost".equals(host))
                        && path != null
                        && path.startsWith("/android-pdf/")) {
                    return handleNativePdfRequest(uri);
                }
                if (("127.0.0.1".equals(host) || "localhost".equals(host))
                        && path != null
                        && path.startsWith("/android-discover/")) {
                    return handleDiscoverRequest(uri);
                }
                if (("127.0.0.1".equals(host) || "localhost".equals(host))
                        && path != null
                        && "/android-sync/status".equals(path)) {
                    return jsonOk(googleDriveSync.buildStatusJson().toString());
                }
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String host = uri.getHost();
                if ("127.0.0.1".equals(host) || "localhost".equals(host)) {
                    return false;
                }
                if (isSafeExternalWebUri(uri)) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, uri));
                    } catch (Exception ignored) {
                    }
                }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                pageLoaded = true;
                consumePendingOAuthRedirect();
                consumePendingExternalUri();
                consumePendingSharedGoogleDoc();
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(
                    WebView view,
                    ValueCallback<Uri[]> filePathCallback,
                    FileChooserParams fileChooserParams
            ) {
                if (pendingFileCallback != null) {
                    pendingFileCallback.onReceiveValue(null);
                    pendingFileCallback = null;
                }
                pendingFileCallback = filePathCallback;

                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("*/*");
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);

                try {
                    startActivityForResult(
                            Intent.createChooser(intent, "Select E-books or Audiobooks"),
                            FILE_CHOOSER_REQUEST_CODE
                    );
                } catch (Exception e) {
                    pendingFileCallback = null;
                    Toast.makeText(MainActivity.this, "Unable to open file picker", Toast.LENGTH_SHORT).show();
                    return false;
                }
                return true;
            }
        });

        rootLayout.addView(webView);
        setContentView(rootLayout);
        applySystemBarTheme(currentIsDark);

        captureExternalIntent(getIntent());

        final String dataDirPath = dataDir.getAbsolutePath();
        bgExecutor.execute(() -> {
            int port = VellumServer.startServer(dataDirPath);
            String token = port > 0 ? VellumServer.getAuthToken() : "";
            serverPort = port;
            serverAuthToken = token != null ? token : "";
            runOnUiThread(() -> {
                if (port > 0) {
                    String bootUrl = !serverAuthToken.isEmpty()
                            ? ("http://127.0.0.1:" + port + "/_auth?t=" + serverAuthToken)
                            : ("http://127.0.0.1:" + port + "/");
                    webView.loadUrl(bootUrl);
                } else {
                    Toast.makeText(
                            MainActivity.this,
                            "Failed to start Vellum local server",
                            Toast.LENGTH_LONG
                    ).show();
                }
            });
        });
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (appUpdater != null && appUpdater.handleInstallCallbackIntent(this, intent, this::dispatchUpdateEvent)) {
            return;
        }
        captureExternalIntent(intent);
        consumePendingOAuthRedirect();
        consumePendingExternalUri();
        consumePendingSharedGoogleDoc();
    }

    @Override
    protected void onResume() {
        super.onResume();
        applySystemBarTheme(currentIsDark);
        if (appUpdater != null) {
            appUpdater.resumePendingInstallIfPermitted(this, this::dispatchUpdateEvent);
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            applySystemBarTheme(currentIsDark);
        }
    }

    @SuppressWarnings("deprecation")
    private void captureExternalIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (Intent.ACTION_VIEW.equals(action) && intent.getData() != null) {
            Uri data = intent.getData();
            if (GoogleDriveSync.isOAuthRedirect(data)) {
                pendingOAuthRedirectUri = data;
                return;
            }
            pendingExternalUri = data;
        } else if (Intent.ACTION_SEND.equals(action)) {
            Uri stream = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (stream != null) {
                pendingExternalUri = stream;
                return;
            }
            String sharedText = intent.getStringExtra(Intent.EXTRA_TEXT);
            if (sharedText != null && !sharedText.trim().isEmpty()) {
                String bounded = sharedText.length() > 4096 ? sharedText.substring(0, 4096) : sharedText;
                String gdocUrl = DiscoverProxy.extractGoogleLinkFromText(bounded);
                if (gdocUrl != null && !gdocUrl.isEmpty()) {
                    pendingSharedGoogleDocUrl = gdocUrl;
                } else {
                    Toast.makeText(this, "Share a Google Docs link or supported book file to import into Vellum", Toast.LENGTH_LONG).show();
                }
            }
        }
    }

    private void consumePendingSharedGoogleDoc() {
        final String url = pendingSharedGoogleDocUrl;
        if (url == null || url.isEmpty() || !pageLoaded || webView == null) {
            return;
        }
        pendingSharedGoogleDocUrl = null;
        final String quoted = JSONObject.quote(url);
        runOnUiThread(() -> {
            if (webView == null) return;
            webView.evaluateJavascript(
                    "(function(){ if (window.vellumOnSharedGoogleDocLink) { try { window.vellumOnSharedGoogleDocLink(" + quoted + "); } catch(e){} } })()",
                    null
            );
        });
    }

    private void consumePendingOAuthRedirect() {
        final Uri uri = pendingOAuthRedirectUri;
        if (uri == null || googleDriveSync == null || !pageLoaded) {
            return;
        }
        pendingOAuthRedirectUri = null;
        googleDriveSync.handleOAuthRedirectAsync(uri, this::dispatchDriveEvent);
    }

    private void dispatchDriveEvent(final JSONObject payload) {
        if (payload == null) return;
        final String quoted = JSONObject.quote(payload.toString());
        runOnUiThread(() -> {
            if (webView == null) return;
            webView.evaluateJavascript(
                    "(function(){ if (window.vellumOnDriveEvent) { try { window.vellumOnDriveEvent(JSON.parse(" + quoted + ")); } catch(e){} } })()",
                    null
            );
        });
    }

    private void dispatchUpdateEvent(final JSONObject payload) {
        if (payload == null) return;
        final String quoted = JSONObject.quote(payload.toString());
        runOnUiThread(() -> {
            if (webView == null) return;
            webView.evaluateJavascript(
                    "(function(){ if (window.vellumOnUpdateEvent) { try { window.vellumOnUpdateEvent(JSON.parse(" + quoted + ")); } catch(e){} } })()",
                    null
            );
        });
    }

    private static boolean isSafeExternalWebUri(Uri uri) {
        if (uri == null) return false;
        String scheme = uri.getScheme();
        return "https".equalsIgnoreCase(scheme) || "http".equalsIgnoreCase(scheme);
    }

    private void consumePendingExternalUri() {
        final Uri uri = pendingExternalUri;
        final int port = serverPort;
        final String token = serverAuthToken;
        if (uri == null || port <= 0 || !pageLoaded) {
            return;
        }
        pendingExternalUri = null;

        bgExecutor.execute(() -> {
            try {
                String fileName = resolveDisplayName(uri);
                String boundary = "----VellumBoundary" + System.currentTimeMillis();
                URL url = new URL("http://127.0.0.1:" + port + "/api/books/upload");
                HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                conn.setConnectTimeout(10000);
                conn.setReadTimeout(120000);
                conn.setChunkedStreamingMode(64 * 1024);
                conn.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary);
                if (token != null && !token.isEmpty()) {
                    conn.setRequestProperty("X-Vellum-Token", token);
                }

                String safeName = fileName.replace("\"", "_");
                byte[] headerBytes = (
                        "--" + boundary + "\r\n" +
                        "Content-Disposition: form-data; name=\"file\"; filename=\"" + safeName + "\"\r\n" +
                        "Content-Type: application/octet-stream\r\n\r\n"
                ).getBytes(StandardCharsets.UTF_8);
                byte[] footerBytes = ("\r\n--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8);

                long totalRead = 0;
                try (InputStream is = getContentResolver().openInputStream(uri);
                     OutputStream os = conn.getOutputStream()) {
                    if (is == null) {
                        conn.disconnect();
                        runOnUiThread(() -> Toast.makeText(MainActivity.this, "Unable to read selected file", Toast.LENGTH_SHORT).show());
                        return;
                    }
                    os.write(headerBytes);
                    byte[] buf = new byte[64 * 1024];
                    int n;
                    while ((n = is.read(buf)) != -1) {
                        os.write(buf, 0, n);
                        totalRead += n;
                    }
                    os.write(footerBytes);
                    os.flush();
                }

                if (totalRead == 0) {
                    conn.disconnect();
                    runOnUiThread(() -> Toast.makeText(MainActivity.this, "Selected file is empty", Toast.LENGTH_SHORT).show());
                    return;
                }

                int status = conn.getResponseCode();
                conn.disconnect();

                runOnUiThread(() -> {
                    if (webView == null) return;
                    if (status >= 200 && status < 300) {
                        webView.evaluateJavascript(
                                "(function(){ if (window.vellumOnExternalBookImported) window.vellumOnExternalBookImported(); })()",
                                null
                        );
                    } else {
                        Toast.makeText(MainActivity.this, "Unsupported or corrupted book file", Toast.LENGTH_LONG).show();
                    }
                });
            } catch (Exception e) {
                runOnUiThread(() -> Toast.makeText(
                        MainActivity.this,
                        "Could not import book: " + (e.getMessage() != null ? e.getMessage() : "Error"),
                        Toast.LENGTH_LONG
                ).show());
            }
        });
    }

    private String resolveDisplayName(Uri uri) {
        String name = null;
        if ("content".equals(uri.getScheme())) {
            try (Cursor cursor = getContentResolver().query(uri, null, null, null, null)) {
                if (cursor != null && cursor.moveToFirst()) {
                    int idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                    if (idx >= 0) {
                        name = cursor.getString(idx);
                    }
                }
            } catch (Exception ignored) {
            }
        }
        if (name == null || name.trim().isEmpty()) {
            name = uri.getLastPathSegment();
        }
        if (name == null || name.trim().isEmpty()) {
            name = "Imported_Book";
        }
        String lower = name.toLowerCase();
        boolean hasKnownExt = lower.endsWith(".pdf")
                || lower.endsWith(".epub")
                || lower.endsWith(".docx")
                || lower.endsWith(".m4b")
                || lower.endsWith(".m4a")
                || lower.endsWith(".mp3")
                || lower.endsWith(".ogg")
                || lower.endsWith(".opus")
                || lower.endsWith(".flac")
                || lower.endsWith(".wav")
                || lower.endsWith(".aac");
        if (!hasKnownExt) {
            String mime = getContentResolver().getType(uri);
            if (mime != null) {
                if (mime.contains("pdf")) name += ".pdf";
                else if (mime.contains("epub")) name += ".epub";
                else if (mime.contains("wordprocessingml")) name += ".docx";
                else if (mime.contains("m4b")) name += ".m4b";
                else if (mime.contains("mp4") || mime.contains("m4a")) name += ".m4a";
                else if (mime.contains("mpeg")) name += ".mp3";
                else if (mime.contains("ogg")) name += ".ogg";
                else if (mime.contains("flac")) name += ".flac";
                else if (mime.contains("wav")) name += ".wav";
                else if (mime.contains("aac")) name += ".aac";
                else {
                    String ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime);
                    if (ext != null && !ext.isEmpty()) name += "." + ext;
                }
            }
        }
        return name;
    }

    private WebResourceResponse handleNativePdfRequest(Uri uri) {
        try {
            List<String> segs = uri.getPathSegments();
            if (segs.size() < 3 || !"android-pdf".equals(segs.get(0))) {
                return jsonError(400, "Invalid PDF request");
            }
            String bookId = segs.get(1);
            String action = segs.get(2);

            if ("info".equals(action)) {
                String json = nativePdfRenderer.getInfoJson(bookId);
                byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
                Map<String, String> headers = new HashMap<>();
                headers.put("Cache-Control", "no-store");
                return new WebResourceResponse(
                        "application/json",
                        "UTF-8",
                        200,
                        "OK",
                        headers,
                        new ByteArrayInputStream(bytes)
                );
            }

            if ("page".equals(action) && segs.size() >= 4) {
                int pageIndex = Integer.parseInt(segs.get(3));
                int widthPx = 1080;
                String wParam = uri.getQueryParameter("w");
                if (wParam != null) {
                    try {
                        widthPx = Integer.parseInt(wParam);
                    } catch (NumberFormatException ignored) {
                    }
                }
                boolean cropMargins = "1".equals(uri.getQueryParameter("crop"));
                byte[] jpeg = nativePdfRenderer.renderPageJpeg(bookId, pageIndex, widthPx, cropMargins);
                Map<String, String> headers = new HashMap<>();
                headers.put("Cache-Control", "public, max-age=3600");
                return new WebResourceResponse(
                        "image/jpeg",
                        null,
                        200,
                        "OK",
                        headers,
                        new ByteArrayInputStream(jpeg)
                );
            }

            return jsonError(404, "Unknown PDF endpoint");
        } catch (Exception e) {
            return jsonError(500, e.getMessage() != null ? e.getMessage() : "PDF render error");
        }
    }

    private WebResourceResponse handleDiscoverRequest(Uri uri) {
        try {
            List<String> segs = uri.getPathSegments();
            if (segs.size() < 2 || !"android-discover".equals(segs.get(0))) {
                return jsonError(400, "Invalid discover request");
            }
            String endpoint = segs.get(1);

            if ("status".equals(endpoint)) {
                boolean online = DiscoverProxy.isOnline(MainActivity.this);
                return jsonOk("{\"online\":" + online + "}");
            }

            if (!DiscoverProxy.isOnline(MainActivity.this)) {
                return jsonError(503, "OFFLINE: Internet connection required");
            }

            if ("gutendex".equals(endpoint)) {
                String search = uri.getQueryParameter("search");
                String topic = uri.getQueryParameter("topic");
                int page = 1;
                String pStr = uri.getQueryParameter("page");
                if (pStr != null) {
                    try {
                        page = Math.max(1, Integer.parseInt(pStr));
                    } catch (NumberFormatException ignored) {
                    }
                }
                return jsonOk(DiscoverProxy.fetchGutendex(search, topic, page));
            }

            if ("standard-ebooks".equals(endpoint)) {
                String q = uri.getQueryParameter("q");
                return jsonOk(DiscoverProxy.fetchStandardEbooks(q));
            }

            if ("openlibrary".equals(endpoint)) {
                String q = uri.getQueryParameter("q");
                return jsonOk(DiscoverProxy.fetchOpenLibrary(q));
            }

            if ("librivox".equals(endpoint)) {
                String q = uri.getQueryParameter("q");
                int page = 1;
                String pStr = uri.getQueryParameter("page");
                if (pStr != null) {
                    try {
                        page = Math.max(1, Integer.parseInt(pStr));
                    } catch (NumberFormatException ignored) {
                    }
                }
                return jsonOk(DiscoverProxy.fetchLibriVox(q, page));
            }

            if ("import-audio".equals(endpoint)) {
                String iaId = uri.getQueryParameter("ia");
                String title = uri.getQueryParameter("title");
                String author = uri.getQueryParameter("author");
                return jsonOk(DiscoverProxy.importLibriVoxAudio(iaId, title, author, serverPort, serverAuthToken));
            }

            if ("opds".equals(endpoint)) {
                String feedUrl = uri.getQueryParameter("url");
                return jsonOk(DiscoverProxy.fetchOpds(feedUrl));
            }

            if ("import".equals(endpoint)) {
                String fileUrl = uri.getQueryParameter("url");
                String fallbackPdf = uri.getQueryParameter("pdf");
                String iaIds = uri.getQueryParameter("ia");
                String title = uri.getQueryParameter("title");
                return jsonOk(DiscoverProxy.importRemoteBook(fileUrl, fallbackPdf, iaIds, title, serverPort, serverAuthToken));
            }

            if ("import-gdoc".equals(endpoint)) {
                String docUrl = uri.getQueryParameter("url");
                String format = uri.getQueryParameter("format");
                String title = uri.getQueryParameter("title");
                if (docUrl != null && docUrl.length() > 2048) {
                    return jsonError(400, "Google Docs URL exceeds maximum length");
                }
                if (title != null && title.length() > 160) {
                    title = title.substring(0, 160);
                }
                return jsonOk(DiscoverProxy.importGoogleDoc(docUrl, format, title, serverPort, serverAuthToken));
            }

            return jsonError(404, "Unknown discover endpoint");
        } catch (Exception e) {
            if (!DiscoverProxy.isOnline(MainActivity.this)) {
                return jsonError(503, "OFFLINE: Internet connection required");
            }
            return jsonError(502, e.getMessage() != null ? e.getMessage() : "Catalog request failed");
        }
    }

    private static WebResourceResponse jsonOk(String json) {
        byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        return new WebResourceResponse(
                "application/json",
                "UTF-8",
                200,
                "OK",
                headers,
                new ByteArrayInputStream(bytes)
        );
    }

    private static WebResourceResponse jsonError(int code, String message) {
        String safe = message.replace("\\", "\\\\").replace("\"", "\\\"");
        byte[] bytes = ("{\"error\":\"" + safe + "\"}").getBytes(StandardCharsets.UTF_8);
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        return new WebResourceResponse(
                "application/json",
                "UTF-8",
                code,
                code == 404 ? "Not Found" : "Error",
                headers,
                new ByteArrayInputStream(bytes)
        );
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != FILE_CHOOSER_REQUEST_CODE || pendingFileCallback == null) {
            return;
        }

        Uri[] results = null;
        if (resultCode == Activity.RESULT_OK && data != null) {
            ClipData clipData = data.getClipData();
            if (clipData != null && clipData.getItemCount() > 0) {
                results = new Uri[clipData.getItemCount()];
                for (int i = 0; i < clipData.getItemCount(); i++) {
                    results[i] = clipData.getItemAt(i).getUri();
                }
            } else if (data.getData() != null) {
                results = new Uri[]{data.getData()};
            }
        }

        pendingFileCallback.onReceiveValue(results);
        pendingFileCallback = null;
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (volumeKeysPaging && readerActive && webView != null) {
            int code = event.getKeyCode();
            if (code == KeyEvent.KEYCODE_VOLUME_DOWN || code == KeyEvent.KEYCODE_VOLUME_UP) {
                if (event.getAction() == KeyEvent.ACTION_DOWN) {
                    final int dir = (code == KeyEvent.KEYCODE_VOLUME_DOWN) ? 1 : -1;
                    webView.evaluateJavascript(
                            "(function(){ if (window.vellumVolumeStep) window.vellumVolumeStep(" + dir + "); })()",
                            null
                    );
                }
                return true;
            }
        }
        return super.dispatchKeyEvent(event);
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (webView == null) {
            super.onBackPressed();
            return;
        }
        webView.evaluateJavascript(
                "(function(){ return window.vellumHandleBack ? window.vellumHandleBack() : false; })()",
                value -> {
                    if (!"true".equals(value)) {
                        runOnUiThread(MainActivity.super::onBackPressed);
                    }
                }
        );
    }

    @Override
    protected void onPause() {
        if (webView != null) {
            webView.evaluateJavascript(
                    "(function(){ if (window.vellumFlushProgress) window.vellumFlushProgress(); })()",
                    null
            );
        }
        super.onPause();
    }

    @Override
    public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        if (level >= TRIM_MEMORY_RUNNING_LOW) {
            if (nativePdfRenderer != null) {
                nativePdfRenderer.trimMemory();
            }
            DiscoverProxy.clearCache();
        }
    }

    @Override
    protected void onDestroy() {
        bgExecutor.shutdownNow();
        if (googleDriveSync != null) {
            googleDriveSync.shutdown();
        }
        if (appUpdater != null) {
            appUpdater.shutdown();
        }
        if (pendingFileCallback != null) {
            pendingFileCallback.onReceiveValue(null);
            pendingFileCallback = null;
        }
        if (ttsEngine != null) {
            try {
                ttsEngine.stop();
                ttsEngine.shutdown();
            } catch (Exception ignored) {
            }
            ttsEngine = null;
            ttsReady = false;
        }
        if (nativePdfRenderer != null) {
            nativePdfRenderer.close();
            nativePdfRenderer = null;
        }
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    private final class AndroidBridge {
        @JavascriptInterface
        public void onThemeChanged(final boolean isDark) {
            runOnUiThread(() -> applySystemBarTheme(isDark));
        }

        @JavascriptInterface
        public boolean hasNativePdfRenderer() {
            return true;
        }

        @JavascriptInterface
        public boolean isOnline() {
            return DiscoverProxy.isOnline(MainActivity.this);
        }

        @JavascriptInterface
        public String getClipboardGoogleLink() {
            try {
                ClipboardManager cm = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
                if (cm == null || !cm.hasPrimaryClip()) return "";
                ClipData clip = cm.getPrimaryClip();
                if (clip == null || clip.getItemCount() == 0) return "";
                CharSequence cs = clip.getItemAt(0).coerceToText(MainActivity.this);
                if (cs == null) return "";
                String text = cs.toString();
                if (text.length() > 4096) text = text.substring(0, 4096);
                String found = DiscoverProxy.extractGoogleLinkFromText(text);
                return found != null ? found : "";
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public void openExternalUrl(final String urlStr) {
            if (urlStr == null || urlStr.trim().isEmpty()) return;
            final Uri parsed = Uri.parse(urlStr.trim());
            if (!isSafeExternalWebUri(parsed)) return;
            runOnUiThread(() -> {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, parsed));
                } catch (Exception ignored) {
                }
            });
        }

        @JavascriptInterface
        public void setReaderState(final boolean active, final boolean keepAwake, final boolean volumePaging) {
            readerActive = active;
            volumeKeysPaging = volumePaging;
            runOnUiThread(() -> {
                if (active && keepAwake) {
                    getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                } else {
                    getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                }
            });
        }

        @JavascriptInterface
        public void hapticTick() {
            runOnUiThread(() -> {
                if (webView != null) {
                    webView.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK);
                }
            });
        }

        @JavascriptInterface
        public boolean hasNativeTts() {
            return true;
        }

        @JavascriptInterface
        public void ttsSpeak(final String text, final float rate, final String utteranceId) {
            if (text == null || text.trim().isEmpty()) return;
            runOnUiThread(() -> speakWithNativeTts(text, rate, utteranceId != null ? utteranceId : "u0"));
        }

        @JavascriptInterface
        public void ttsStop() {
            runOnUiThread(() -> {
                pendingTtsText = null;
                if (ttsEngine != null) {
                    try {
                        ttsEngine.stop();
                    } catch (Exception ignored) {
                    }
                }
            });
        }

        @JavascriptInterface
        public boolean hasGoogleDriveSync() {
            return googleDriveSync != null;
        }

        @JavascriptInterface
        public String driveGetStatus() {
            return googleDriveSync != null ? googleDriveSync.buildStatusJson().toString() : "{\"available\":false}";
        }

        @JavascriptInterface
        public void driveSignIn() {
            runOnUiThread(() -> {
                if (googleDriveSync == null) return;
                if (!DiscoverProxy.isOnline(MainActivity.this)) {
                    Toast.makeText(MainActivity.this, "Internet connection required to sign in to Google Drive", Toast.LENGTH_SHORT).show();
                    return;
                }
                try {
                    startActivity(googleDriveSync.buildSignInIntent());
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this, "Could not open browser for Google sign-in", Toast.LENGTH_LONG).show();
                }
            });
        }

        @JavascriptInterface
        public void driveSignOut() {
            if (googleDriveSync != null) {
                googleDriveSync.signOutAsync(MainActivity.this::dispatchDriveEvent);
            }
        }

        @JavascriptInterface
        public void driveSetOptions(
                final boolean autoSync,
                final boolean syncBookFiles,
                final boolean syncAudioFiles
        ) {
            if (googleDriveSync != null) {
                googleDriveSync.setOptions(autoSync, syncBookFiles, syncAudioFiles);
            }
        }

        @JavascriptInterface
        public void driveSyncNow(final String prefsJson, final String prefsUpdatedAt, final boolean quiet) {
            if (googleDriveSync != null) {
                googleDriveSync.syncNowAsync(
                        serverPort,
                        serverAuthToken,
                        prefsJson,
                        prefsUpdatedAt,
                        quiet,
                        MainActivity.this::dispatchDriveEvent
                );
            }
        }

        @JavascriptInterface
        public void driveDownloadBook(final String driveFileId, final String fileName, final String syncKey) {
            if (googleDriveSync != null) {
                googleDriveSync.downloadBookFromDriveAsync(
                        serverPort,
                        serverAuthToken,
                        driveFileId,
                        fileName,
                        syncKey,
                        MainActivity.this::dispatchDriveEvent
                );
            }
        }

        @JavascriptInterface
        public boolean hasAppUpdater() {
            return appUpdater != null;
        }

        @JavascriptInterface
        public String updateGetStatus() {
            return appUpdater != null ? appUpdater.buildStatusJson().toString() : "{\"available\":false}";
        }

        @JavascriptInterface
        public void updateCheck(final boolean force) {
            if (appUpdater != null) {
                appUpdater.checkForUpdateAsync(force, MainActivity.this::dispatchUpdateEvent);
            }
        }

        @JavascriptInterface
        public void updateDismiss(final String tagName) {
            if (appUpdater != null) {
                appUpdater.dismissVersion(tagName);
            }
        }

        @JavascriptInterface
        public void updateInstall(final String apkUrl, final String htmlUrl, final String tagName) {
            if (appUpdater != null) {
                appUpdater.startDownloadAndInstall(
                        MainActivity.this,
                        apkUrl,
                        htmlUrl,
                        tagName,
                        MainActivity.this::dispatchUpdateEvent
                );
            }
        }
    }

    private void speakWithNativeTts(final String text, final float rate, final String utteranceId) {
        final float clampedRate = Math.max(0.5f, Math.min(2.5f, rate));
        if (ttsEngine != null && ttsReady) {
            ttsEngine.setSpeechRate(clampedRate);
            ttsEngine.speak(text, TextToSpeech.QUEUE_FLUSH, null, utteranceId);
            return;
        }

        pendingTtsText = text;
        pendingTtsRate = clampedRate;
        pendingTtsUtteranceId = utteranceId;

        if (ttsInitRequested) {
            return;
        }
        ttsInitRequested = true;
        ttsEngine = new TextToSpeech(getApplicationContext(), status -> runOnUiThread(() -> {
            if (status == TextToSpeech.SUCCESS && ttsEngine != null) {
                ttsReady = true;
                ttsEngine.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                    @Override
                    public void onStart(String id) {}

                    @Override
                    public void onDone(String id) {
                        notifyWebTtsEvent("done", id);
                    }

                    @Override
                    @SuppressWarnings("deprecation")
                    public void onError(String id) {
                        notifyWebTtsEvent("error", id);
                    }

                    @Override
                    public void onError(String id, int errorCode) {
                        notifyWebTtsEvent("error", id);
                    }
                });
                if (pendingTtsText != null) {
                    String t = pendingTtsText;
                    float r = pendingTtsRate;
                    String u = pendingTtsUtteranceId;
                    pendingTtsText = null;
                    ttsEngine.setSpeechRate(r);
                    ttsEngine.speak(t, TextToSpeech.QUEUE_FLUSH, null, u);
                }
            } else {
                ttsInitRequested = false;
                ttsReady = false;
                notifyWebTtsEvent("unavailable", utteranceId);
            }
        }));
    }

    private void notifyWebTtsEvent(final String event, final String utteranceId) {
        runOnUiThread(() -> {
            if (webView == null) return;
            String safeId = (utteranceId != null ? utteranceId : "").replace("\\", "\\\\").replace("'", "\\'");
            webView.evaluateJavascript(
                    "(function(){ if (window.vellumOnTtsEvent) window.vellumOnTtsEvent('" + event + "','" + safeId + "'); })()",
                    null
            );
        });
    }

    @SuppressWarnings("deprecation")
    private void applySystemBarTheme(boolean isDark) {
        currentIsDark = isDark;
        int bgColor = Color.parseColor(isDark ? "#0A0A0B" : "#F6F5F0");
        Window window = getWindow();
        if (Build.VERSION.SDK_INT < 35) {
            window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
            window.setStatusBarColor(bgColor);
            window.setNavigationBarColor(bgColor);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.setNavigationBarContrastEnforced(false);
        }

        View decor = window.getDecorView();
        decor.setBackgroundColor(bgColor);
        if (rootLayout != null) {
            rootLayout.setBackgroundColor(bgColor);
        }
        if (webView != null) {
            webView.setBackgroundColor(bgColor);
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowInsetsController controller = window.getInsetsController();
            if (controller == null) {
                controller = decor.getWindowInsetsController();
            }
            if (controller != null) {
                int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                        | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                controller.setSystemBarsAppearance(isDark ? 0 : mask, mask);
            }
        } else {
            int flags = decor.getSystemUiVisibility();
            if (isDark) {
                flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    flags &= ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                }
            } else {
                flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                }
            }
            decor.setSystemUiVisibility(flags);
        }
    }
}
