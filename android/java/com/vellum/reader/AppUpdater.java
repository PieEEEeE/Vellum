package com.vellum.reader;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class AppUpdater {
    public static final String REPO_OWNER = "PieEEEeE";
    public static final String REPO_NAME = "Vellum";
    public static final String LATEST_RELEASE_API =
            "https://api.github.com/repos/" + REPO_OWNER + "/" + REPO_NAME + "/releases/latest";
    public static final String RELEASES_WEB_URL =
            "https://github.com/" + REPO_OWNER + "/" + REPO_NAME + "/releases/latest";
    public static final String ACTION_INSTALL_RESULT = "com.vellum.reader.ACTION_INSTALL_RESULT";
    private static final String EXTRA_INSTALL_NONCE = "com.vellum.reader.EXTRA_INSTALL_NONCE";

    private static final String PREFS_NAME = "vellum_app_updater";
    private static final String KEY_LAST_CHECK_MS = "last_check_ms";
    private static final String KEY_CACHED_RELEASE = "cached_release_json";
    private static final String KEY_DISMISSED_TAG = "dismissed_tag";
    private static final long CHECK_INTERVAL_MS = 6L * 60L * 60L * 1000L; // 6 hours

    public interface EventListener {
        void onUpdateEvent(JSONObject payload);
    }

    private final Context appContext;
    private final SharedPreferences prefs;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private volatile boolean checking = false;
    private volatile boolean downloading = false;
    private volatile String activeInstallNonce = null;
    private volatile String pendingDownloadUrl = null;
    private volatile String pendingReleaseHtmlUrl = null;
    private volatile String pendingTag = null;

    public AppUpdater(Context context) {
        this.appContext = context.getApplicationContext();
        this.prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    public void shutdown() {
        executor.shutdownNow();
    }

    public String getCurrentVersionName() {
        try {
            PackageInfo info = appContext.getPackageManager()
                    .getPackageInfo(appContext.getPackageName(), 0);
            if (info.versionName != null && !info.versionName.trim().isEmpty()) {
                return info.versionName.trim();
            }
        } catch (Exception ignored) {
        }
        return "1.5.0";
    }

    public JSONObject buildStatusJson() {
        JSONObject obj = new JSONObject();
        try {
            String current = getCurrentVersionName();
            obj.put("available", true);
            obj.put("current_version", current);
            obj.put("checking", checking);
            obj.put("downloading", downloading);
            obj.put("dismissed_tag", prefs.getString(KEY_DISMISSED_TAG, ""));
            String cachedRaw = prefs.getString(KEY_CACHED_RELEASE, "");
            if (cachedRaw != null && !cachedRaw.isEmpty()) {
                try {
                    JSONObject rel = new JSONObject(cachedRaw);
                    String tag = rel.optString("tag_name", "");
                    if (isVersionNewer(tag, current)) {
                        obj.put("has_update", true);
                        obj.put("release", rel);
                    } else {
                        obj.put("has_update", false);
                    }
                } catch (Exception ignored) {
                    obj.put("has_update", false);
                }
            } else {
                obj.put("has_update", false);
            }
        } catch (Exception ignored) {
        }
        return obj;
    }

    public void dismissVersion(String tag) {
        if (tag != null && !tag.trim().isEmpty()) {
            prefs.edit().putString(KEY_DISMISSED_TAG, tag.trim()).apply();
        }
    }

    public void checkForUpdateAsync(final boolean force, final EventListener listener) {
        if (checking || downloading) return;

        if (!force) {
            long lastMs = prefs.getLong(KEY_LAST_CHECK_MS, 0L);
            if (System.currentTimeMillis() - lastMs < CHECK_INTERVAL_MS) {
                emitEvent("status", null, force, listener);
                return;
            }
        }

        if (!DiscoverProxy.isOnline(appContext)) {
            if (force) {
                emitError("check_error", "Internet connection required to check for updates", listener);
            }
            return;
        }

        checking = true;
        executor.execute(() -> {
            try {
                String currentVersion = getCurrentVersionName();
                HttpURLConnection conn = (HttpURLConnection) new URL(LATEST_RELEASE_API).openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(12000);
                conn.setReadTimeout(20000);
                conn.setRequestProperty("Accept", "application/vnd.github+json");
                conn.setRequestProperty("User-Agent", "Vellum-Android/" + currentVersion);

                int status = conn.getResponseCode();
                if (status == 404) {
                    // No releases published yet
                    conn.disconnect();
                    prefs.edit()
                            .putLong(KEY_LAST_CHECK_MS, System.currentTimeMillis())
                            .remove(KEY_CACHED_RELEASE)
                            .apply();
                    checking = false;
                    emitEvent(force ? "up_to_date" : "status", null, force, listener);
                    return;
                }
                if (status < 200 || status >= 300) {
                    conn.disconnect();
                    throw new IOException("GitHub returned HTTP " + status);
                }

                String body = readStreamToString(conn.getInputStream());
                conn.disconnect();

                JSONObject gh = new JSONObject(body);
                if (gh.optBoolean("draft", false)) {
                    checking = false;
                    emitEvent(force ? "up_to_date" : "status", null, force, listener);
                    return;
                }

                String tagName = gh.optString("tag_name", "").trim();
                String title = gh.optString("name", "").trim();
                if (title.isEmpty()) title = tagName;
                String notes = gh.optString("body", "").trim();
                String htmlUrl = gh.optString("html_url", RELEASES_WEB_URL).trim();
                String publishedAt = gh.optString("published_at", "").trim();

                String apkUrl = "";
                String apkName = "Vellum.apk";
                long apkSize = 0L;
                JSONArray assets = gh.optJSONArray("assets");
                if (assets != null) {
                    for (int i = 0; i < assets.length(); i++) {
                        JSONObject a = assets.optJSONObject(i);
                        if (a == null) continue;
                        String name = a.optString("name", "");
                        if (name.toLowerCase().endsWith(".apk")) {
                            apkUrl = a.optString("browser_download_url", "");
                            apkName = name;
                            apkSize = a.optLong("size", 0L);
                            if (name.equalsIgnoreCase("Vellum.apk")) {
                                break;
                            }
                        }
                    }
                }

                JSONObject rel = new JSONObject();
                rel.put("tag_name", tagName);
                rel.put("title", title);
                rel.put("notes", notes);
                rel.put("html_url", htmlUrl);
                rel.put("published_at", publishedAt);
                rel.put("apk_url", apkUrl);
                rel.put("apk_name", apkName);
                rel.put("apk_size", apkSize);

                SharedPreferences.Editor ed = prefs.edit();
                ed.putLong(KEY_LAST_CHECK_MS, System.currentTimeMillis());
                if (isVersionNewer(tagName, currentVersion)) {
                    ed.putString(KEY_CACHED_RELEASE, rel.toString());
                    if (force) {
                        // Manual check un-dismisses so user can choose to update now
                        ed.remove(KEY_DISMISSED_TAG);
                    }
                } else {
                    ed.remove(KEY_CACHED_RELEASE);
                }
                ed.apply();

                checking = false;
                if (isVersionNewer(tagName, currentVersion)) {
                    emitEvent("update_available", rel, force, listener);
                } else {
                    emitEvent(force ? "up_to_date" : "status", null, force, listener);
                }
            } catch (Exception e) {
                checking = false;
                if (force) {
                    String msg = e.getMessage() != null ? e.getMessage() : "Could not check for updates";
                    emitError("check_error", msg, listener);
                }
            }
        });
    }

    public void startDownloadAndInstall(
            final Activity activity,
            final String apkUrl,
            final String htmlUrl,
            final String tagName,
            final EventListener listener
    ) {
        if (downloading) return;
        if (!DiscoverProxy.isOnline(appContext)) {
            emitError("download_error", "Internet connection required to download update", listener);
            return;
        }
        if (apkUrl == null || apkUrl.trim().isEmpty()) {
            // Release has no APK asset attached — open GitHub release page directly
            openUrlFallback(activity, htmlUrl);
            return;
        }

        // Android 8+ requires user permission to install APKs from this app
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && !appContext.getPackageManager().canRequestPackageInstalls()) {
            pendingDownloadUrl = apkUrl;
            pendingReleaseHtmlUrl = htmlUrl;
            pendingTag = tagName;
            try {
                Intent permIntent = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + appContext.getPackageName())
                );
                activity.startActivity(permIntent);
            } catch (Exception ignored) {
            }
            emitEvent("needs_install_permission", null, true, listener);
            return;
        }

        pendingDownloadUrl = null;
        pendingReleaseHtmlUrl = null;
        pendingTag = null;
        runDownloadAndInstallSession(activity, apkUrl.trim(), htmlUrl, tagName, listener);
    }

    public void resumePendingInstallIfPermitted(final Activity activity, final EventListener listener) {
        if (pendingDownloadUrl == null || downloading) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && !appContext.getPackageManager().canRequestPackageInstalls()) {
            return;
        }
        String url = pendingDownloadUrl;
        String html = pendingReleaseHtmlUrl;
        String tag = pendingTag;
        pendingDownloadUrl = null;
        pendingReleaseHtmlUrl = null;
        pendingTag = null;
        runDownloadAndInstallSession(activity, url, html, tag, listener);
    }

    private void runDownloadAndInstallSession(
            final Activity activity,
            final String apkUrl,
            final String htmlUrl,
            final String tagName,
            final EventListener listener
    ) {
        downloading = true;
        executor.execute(() -> {
            PackageInstaller.Session session = null;
            int sessionId = -1;
            PackageInstaller installer = appContext.getPackageManager().getPackageInstaller();
            try {
                emitProgress(0, 0L, 0L, tagName, listener);

                HttpURLConnection conn = openFollowingRedirects(apkUrl);
                int status = conn.getResponseCode();
                if (status < 200 || status >= 300) {
                    conn.disconnect();
                    throw new IOException("Download failed (HTTP " + status + ")");
                }

                long totalBytes = conn.getContentLengthLong();
                PackageInstaller.SessionParams params =
                        new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
                params.setAppPackageName(appContext.getPackageName());
                if (totalBytes > 0) {
                    params.setSize(totalBytes);
                }

                sessionId = installer.createSession(params);
                session = installer.openSession(sessionId);

                try (InputStream is = conn.getInputStream();
                     OutputStream os = session.openWrite("vellum_update.apk", 0, totalBytes > 0 ? totalBytes : -1)) {
                    byte[] buf = new byte[64 * 1024];
                    long downloaded = 0L;
                    int lastReportedPct = -1;
                    int n;
                    while ((n = is.read(buf)) != -1) {
                        os.write(buf, 0, n);
                        downloaded += n;
                        if (totalBytes > 0) {
                            int pct = (int) Math.min(99, (downloaded * 100L) / totalBytes);
                            if (pct >= lastReportedPct + 3 || pct == 99) {
                                lastReportedPct = pct;
                                emitProgress(pct, downloaded, totalBytes, tagName, listener);
                            }
                        }
                    }
                    session.fsync(os);
                } finally {
                    conn.disconnect();
                }

                emitProgress(100, totalBytes, totalBytes, tagName, listener);

                // Explicit PendingIntent with FLAG_MUTABLE + per-session CSPRNG nonce to block spoofing
                byte[] nonceBytes = new byte[24];
                new SecureRandom().nextBytes(nonceBytes);
                String nonce = Base64.encodeToString(nonceBytes, Base64.NO_WRAP | Base64.URL_SAFE);
                activeInstallNonce = nonce;

                Intent callbackIntent = new Intent(activity, MainActivity.class);
                callbackIntent.setAction(ACTION_INSTALL_RESULT);
                callbackIntent.setPackage(appContext.getPackageName());
                callbackIntent.putExtra(EXTRA_INSTALL_NONCE, nonce);
                int flags = PendingIntent.FLAG_UPDATE_CURRENT;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    flags |= PendingIntent.FLAG_MUTABLE;
                }
                PendingIntent pi = PendingIntent.getActivity(activity, sessionId, callbackIntent, flags);
                session.commit(pi.getIntentSender());
                session.close();
                session = null;
                downloading = false;
                emitEvent("install_prompted", null, true, listener);
            } catch (Exception e) {
                activeInstallNonce = null;
                if (session != null) {
                    try {
                        session.abandon();
                        session.close();
                    } catch (Exception ignored) {
                    }
                } else if (sessionId >= 0) {
                    try {
                        installer.abandonSession(sessionId);
                    } catch (Exception ignored) {
                    }
                }
                downloading = false;
                String msg = e.getMessage() != null ? e.getMessage() : "Could not download update";
                emitError("download_error", msg, listener);
            }
        });
    }

    @SuppressWarnings("deprecation")
    public boolean handleInstallCallbackIntent(Activity activity, Intent intent, EventListener listener) {
        if (intent == null || !ACTION_INSTALL_RESULT.equals(intent.getAction())) {
            return false;
        }
        String expectedNonce = activeInstallNonce;
        String providedNonce = intent.getStringExtra(EXTRA_INSTALL_NONCE);
        if (expectedNonce == null || providedNonce == null
                || !MessageDigest.isEqual(
                        expectedNonce.getBytes(StandardCharsets.UTF_8),
                        providedNonce.getBytes(StandardCharsets.UTF_8))) {
            // Reject spoofed ACTION_INSTALL_RESULT intents sent by external apps
            return true;
        }

        int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
            if (confirm != null) {
                try {
                    activity.startActivity(confirm);
                } catch (Exception e) {
                    activeInstallNonce = null;
                    emitError("install_error", "Could not launch Android installer dialog", listener);
                }
            }
            return true;
        }
        activeInstallNonce = null;
        if (status == PackageInstaller.STATUS_SUCCESS) {
            emitEvent("install_done", null, true, listener);
            return true;
        }
        if (status == PackageInstaller.STATUS_FAILURE_ABORTED) {
            emitEvent("install_cancelled", null, true, listener);
            return true;
        }
        String msg = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
        if (msg == null || msg.trim().isEmpty()) {
            msg = "Update installation failed (code " + status + ")";
        }
        emitError("install_error", msg, listener);
        return true;
    }

    public static boolean isVersionNewer(String remoteTag, String currentVersion) {
        int[] remote = parseSemver(remoteTag);
        int[] current = parseSemver(currentVersion);
        if (remote == null || current == null) return false;
        for (int i = 0; i < 3; i++) {
            if (remote[i] != current[i]) {
                return remote[i] > current[i];
            }
        }
        return false;
    }

    private static int[] parseSemver(String raw) {
        if (raw == null) return null;
        String s = raw.trim();
        if (s.startsWith("v") || s.startsWith("V")) {
            s = s.substring(1).trim();
        }
        int dash = s.indexOf('-');
        if (dash >= 0) s = s.substring(0, dash);
        int plus = s.indexOf('+');
        if (plus >= 0) s = s.substring(0, plus);
        if (s.isEmpty()) return null;

        String[] parts = s.split("\\.");
        int[] nums = new int[]{0, 0, 0};
        for (int i = 0; i < Math.min(3, parts.length); i++) {
            String digits = parts[i].replaceAll("[^0-9]", "");
            if (digits.isEmpty()) return null;
            try {
                nums[i] = Integer.parseInt(digits);
            } catch (NumberFormatException e) {
                return null;
            }
        }
        return nums;
    }

    private static HttpURLConnection openFollowingRedirects(String urlStr) throws IOException {
        String current = urlStr;
        for (int hops = 0; hops < 6; hops++) {
            URL parsed = new URL(current);
            if (!"https".equalsIgnoreCase(parsed.getProtocol())) {
                throw new IOException("Update downloads must use HTTPS");
            }
            HttpURLConnection conn = (HttpURLConnection) parsed.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(120000);
            conn.setRequestProperty("User-Agent", "Vellum-Android");
            int code = conn.getResponseCode();
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.isEmpty()) {
                    throw new IOException("Empty redirect location");
                }
                current = new URL(parsed, loc).toString();
                continue;
            }
            return conn;
        }
        throw new IOException("Too many redirects downloading update");
    }

    private static void openUrlFallback(Activity activity, String url) {
        final String candidate = (url != null && !url.trim().isEmpty()) ? url.trim() : RELEASES_WEB_URL;
        final String target = candidate.startsWith("https://") ? candidate : RELEASES_WEB_URL;
        activity.runOnUiThread(() -> {
            try {
                activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(target)));
            } catch (Exception ignored) {
            }
        });
    }

    private void emitEvent(String type, JSONObject release, boolean force, EventListener listener) {
        if (listener == null) return;
        try {
            JSONObject ev = new JSONObject();
            ev.put("type", type);
            ev.put("force", force);
            if (release != null) ev.put("release", release);
            ev.put("status", buildStatusJson());
            listener.onUpdateEvent(ev);
        } catch (Exception ignored) {
        }
    }

    private void emitProgress(int percent, long downloaded, long total, String tagName, EventListener listener) {
        if (listener == null) return;
        try {
            JSONObject ev = new JSONObject();
            ev.put("type", "download_progress");
            ev.put("percent", percent);
            ev.put("downloaded_bytes", downloaded);
            ev.put("total_bytes", total);
            ev.put("tag_name", tagName != null ? tagName : "");
            ev.put("status", buildStatusJson());
            listener.onUpdateEvent(ev);
        } catch (Exception ignored) {
        }
    }

    private void emitError(String type, String message, EventListener listener) {
        if (listener == null) return;
        try {
            JSONObject ev = new JSONObject();
            ev.put("type", type);
            ev.put("error", message);
            ev.put("status", buildStatusJson());
            listener.onUpdateEvent(ev);
        } catch (Exception ignored) {
        }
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
}
