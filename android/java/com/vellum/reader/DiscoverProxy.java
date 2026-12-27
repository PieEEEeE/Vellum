package com.vellum.reader;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.util.LruCache;
import android.util.Xml;

import org.json.JSONArray;
import org.json.JSONObject;
import org.xmlpull.v1.XmlPullParser;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.URI;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

public final class DiscoverProxy {
    private static final String USER_AGENT = "VellumReader/1.2 (Android; PublicDomainClient)";
    private static final int CONNECT_TIMEOUT_MS = 10000;
    private static final int READ_TIMEOUT_MS = 18000;
    private static final int DOWNLOAD_READ_TIMEOUT_MS = 45000;
    private static final int MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
    private static final int MAX_GDOC_DOWNLOAD_BYTES = 40 * 1024 * 1024;
    private static final long MAX_GDOC_UNCOMPRESSED_BYTES = 128L * 1024L * 1024L;
    private static final int MAX_GDOC_ZIP_ENTRIES = 4000;
    private static final int MAX_GDOC_INPUT_CHARS = 4096;
    private static final int MAX_GDOC_URL_CHARS = 2048;
    private static final int MAX_GDOC_REDIRECTS = 5;
    private static final int MAX_FEED_BYTES = 4 * 1024 * 1024;
    private static final long FEED_CACHE_TTL_MS = 5 * 60 * 1000L;
    private static final AtomicBoolean GDOC_IMPORT_IN_FLIGHT = new AtomicBoolean(false);

    private static final class CachedFeed {
        final String json;
        final long expiresAt;
        CachedFeed(String json, long expiresAt) {
            this.json = json;
            this.expiresAt = expiresAt;
        }
    }

    private static final LruCache<String, CachedFeed> FEED_CACHE = new LruCache<>(24);

    public static void clearCache() {
        FEED_CACHE.evictAll();
    }

    private static String getCachedFeed(String key) {
        CachedFeed entry = FEED_CACHE.get(key);
        if (entry != null && System.currentTimeMillis() < entry.expiresAt) {
            return entry.json;
        }
        return null;
    }

    private static String putCachedFeed(String key, String json) {
        if (json != null && !json.isEmpty()) {
            FEED_CACHE.put(key, new CachedFeed(json, System.currentTimeMillis() + FEED_CACHE_TTL_MS));
        }
        return json;
    }

    private DiscoverProxy() {}

    public static boolean isOnline(Context context) {
        try {
            ConnectivityManager cm = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return false;
            Network active = cm.getActiveNetwork();
            if (active == null) return false;
            NetworkCapabilities caps = cm.getNetworkCapabilities(active);
            if (caps == null) return false;
            return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
        } catch (Exception e) {
            return false;
        }
    }

    public static String fetchGutendex(String search, String topic, int page) throws Exception {
        String cacheKey = "gut:" + (search != null ? search.trim() : "") + "|" + (topic != null ? topic.trim() : "") + "|" + page;
        String cached = getCachedFeed(cacheKey);
        if (cached != null) return cached;

        StringBuilder sb = new StringBuilder("https://gutendex.com/books/?languages=en");
        if (page > 1) {
            sb.append("&page=").append(page);
        }
        if (search != null && !search.trim().isEmpty()) {
            sb.append("&search=").append(urlEncode(search.trim()));
        }
        if (topic != null && !topic.trim().isEmpty()) {
            sb.append("&topic=").append(urlEncode(topic.trim()));
        }

        try {
            String raw = httpGetStringWithTimeout(sb.toString(), 7000, 9000);
            JSONObject root = new JSONObject(raw);
            JSONArray results = root.optJSONArray("results");
            JSONArray booksOut = new JSONArray();

            if (results != null) {
                for (int i = 0; i < results.length(); i++) {
                    JSONObject item = results.optJSONObject(i);
                    if (item == null) continue;

                    String title = item.optString("title", "Untitled").trim();
                    JSONArray authorsArr = item.optJSONArray("authors");
                    String author = "Unknown Author";
                    if (authorsArr != null && authorsArr.length() > 0) {
                        JSONObject a0 = authorsArr.optJSONObject(0);
                        if (a0 != null && !a0.optString("name").isEmpty()) {
                            author = formatGutenbergAuthor(a0.optString("name"));
                        }
                    }

                    int id = item.optInt("id", i);
                    JSONObject formats = item.optJSONObject("formats");
                    String epubUrl = "";
                    String coverUrl = "";
                    if (formats != null) {
                        epubUrl = formats.optString("application/epub+zip", "");
                        coverUrl = formats.optString("image/jpeg", "");
                    }
                    if (epubUrl.isEmpty() && id > 0) {
                        epubUrl = "https://www.gutenberg.org/ebooks/" + id + ".epub.images";
                    }
                    if (coverUrl.isEmpty() && id > 0) {
                        coverUrl = "https://www.gutenberg.org/cache/epub/" + id + "/pg" + id + ".cover.medium.jpg";
                    }

                    int downloads = item.optInt("download_count", 0);
                    JSONArray subjects = item.optJSONArray("subjects");
                    String tag = "";
                    if (subjects != null && subjects.length() > 0) {
                        tag = subjects.optString(0, "");
                    }

                    JSONObject out = new JSONObject();
                    out.put("id", "gutenberg-" + id);
                    out.put("title", title);
                    out.put("author", author);
                    out.put("summary", tag);
                    out.put("meta", downloads > 0 ? (formatCount(downloads) + " DOWNLOADS") : "PROJECT GUTENBERG");
                    out.put("cover_url", coverUrl);
                    out.put("epub_url", epubUrl);
                    out.put("web_url", "https://www.gutenberg.org/ebooks/" + id);
                    out.put("source", "Project Gutenberg");
                    booksOut.put(out);
                }
            }

            JSONObject resp = new JSONObject();
            resp.put("source", "gutenberg");
            resp.put("has_next", !root.isNull("next") && !root.optString("next", "").isEmpty());
            resp.put("count", root.optInt("count", booksOut.length()));
            resp.put("books", booksOut);
            return putCachedFeed(cacheKey, resp.toString());
        } catch (Exception gutendexErr) {
            // Automatic fallback to Project Gutenberg's official OPDS catalog
            return putCachedFeed(cacheKey, fetchGutenbergOfficialOpds(search, topic, page));
        }
    }

    private static String fetchGutenbergOfficialOpds(String search, String topic, int page) throws Exception {
        StringBuilder sb = new StringBuilder("https://www.gutenberg.org/ebooks/search.opds/?sort_order=downloads");
        StringBuilder q = new StringBuilder();
        if (search != null && !search.trim().isEmpty()) {
            q.append(search.trim());
        }
        if (topic != null && !topic.trim().isEmpty()) {
            if (q.length() > 0) q.append(" ");
            q.append(topic.trim());
        }
        if (q.length() > 0) {
            sb.append("&query=").append(urlEncode(q.toString()));
        }
        int startIndex = Math.max(1, (page - 1) * 25 + 1);
        if (startIndex > 1) {
            sb.append("&start_index=").append(startIndex);
        }

        String feedUrl = sb.toString();
        String xml = httpGetString(feedUrl);
        JSONObject parsed = parseAtomOpdsXml(xml, feedUrl, "Project Gutenberg");
        JSONArray books = parsed.optJSONArray("books");
        if (books == null) books = new JSONArray();

        JSONObject resp = new JSONObject();
        resp.put("source", "gutenberg");
        resp.put("has_next", books.length() >= 25);
        resp.put("count", books.length());
        resp.put("books", books);
        return resp.toString();
    }

    public static String fetchStandardEbooks(String query) throws Exception {
        String cacheKey = "se:" + (query != null ? query.trim().toLowerCase(Locale.US) : "");
        String cached = getCachedFeed(cacheKey);
        if (cached != null) return cached;

        String feedUrl = "https://standardebooks.org/feeds/atom/new-releases";
        String xml = httpGetString(feedUrl);
        JSONObject parsed = parseAtomOpdsXml(xml, feedUrl, "Standard Ebooks");

        if (query != null && !query.trim().isEmpty()) {
            String q = query.trim().toLowerCase(Locale.US);
            JSONArray books = parsed.optJSONArray("books");
            JSONArray filtered = new JSONArray();
            if (books != null) {
                for (int i = 0; i < books.length(); i++) {
                    JSONObject b = books.optJSONObject(i);
                    if (b == null) continue;
                    String hay = (b.optString("title") + " " + b.optString("author") + " " + b.optString("summary"))
                            .toLowerCase(Locale.US);
                    if (hay.contains(q)) {
                        filtered.put(b);
                    }
                }
            }
            parsed.put("books", filtered);
        }

        // Standard Ebooks Atom feed links to the book web page; derive direct compatible EPUB URL if missing
        JSONArray books = parsed.optJSONArray("books");
        if (books != null) {
            for (int i = 0; i < books.length(); i++) {
                JSONObject b = books.optJSONObject(i);
                if (b == null) continue;
                String webUrl = b.optString("web_url", "");
                if (b.optString("epub_url", "").isEmpty() && webUrl.startsWith("https://standardebooks.org/ebooks/")) {
                    // Book page offers direct download; keep web_url accessible and try standard download path
                    String slugPath = webUrl.substring("https://standardebooks.org/ebooks/".length());
                    if (slugPath.endsWith("/")) slugPath = slugPath.substring(0, slugPath.length() - 1);
                    String fileSlug = slugPath.replace("/", "_");
                    b.put("epub_url", webUrl + "/downloads/" + fileSlug + ".epub?source=feed");
                }
                if (b.optString("meta", "").isEmpty()) {
                    b.put("meta", "STANDARD EBOOKS · PUBLIC DOMAIN");
                }
            }
        }
        return putCachedFeed(cacheKey, parsed.toString());
    }

    public static String fetchOpenLibrary(String query) throws Exception {
        String cacheKey = "ol:" + (query != null ? query.trim().toLowerCase(Locale.US) : "");
        String cached = getCachedFeed(cacheKey);
        if (cached != null) return cached;

        String baseQ = (query == null || query.trim().isEmpty())
                ? "subject:classic_literature"
                : query.trim();
        String fullQ = "(" + baseQ + ") AND ebook_access:public";
        String url = "https://openlibrary.org/search.json?q=" + urlEncode(fullQ)
                + "&fields=key,title,author_name,cover_i,first_publish_year,ia,ebook_access,public_scan_b&limit=24";

        String raw = httpGetString(url);
        JSONObject root = new JSONObject(raw);
        JSONArray docs = root.optJSONArray("docs");
        JSONArray booksOut = new JSONArray();

        if (docs != null) {
            for (int i = 0; i < docs.length(); i++) {
                JSONObject doc = docs.optJSONObject(i);
                if (doc == null) continue;

                String title = doc.optString("title", "").trim();
                if (title.isEmpty()) continue;

                String access = doc.optString("ebook_access", "");
                boolean isPublic = "public".equalsIgnoreCase(access) || doc.optBoolean("public_scan_b", false);
                if (!isPublic) continue;

                JSONArray authors = doc.optJSONArray("author_name");
                String author = (authors != null && authors.length() > 0)
                        ? authors.optString(0, "Unknown Author")
                        : "Unknown Author";

                int coverId = doc.optInt("cover_i", 0);
                String coverUrl = coverId > 0
                        ? ("https://covers.openlibrary.org/b/id/" + coverId + "-M.jpg")
                        : "";

                String key = doc.optString("key", "");
                String webUrl = key.isEmpty() ? "https://openlibrary.org" : ("https://openlibrary.org" + key);

                String iaList = pickPublicIaCandidates(doc.optJSONArray("ia"));
                String primaryIa = "";
                if (!iaList.isEmpty()) {
                    int comma = iaList.indexOf(',');
                    primaryIa = comma > 0 ? iaList.substring(0, comma) : iaList;
                }

                String epubUrl = primaryIa.isEmpty()
                        ? ""
                        : ("https://archive.org/download/" + urlEncode(primaryIa) + "/" + urlEncode(primaryIa) + ".epub");
                String pdfUrl = primaryIa.isEmpty()
                        ? ""
                        : ("https://archive.org/download/" + urlEncode(primaryIa) + "/" + urlEncode(primaryIa) + ".pdf");

                int firstYear = doc.optInt("first_publish_year", 0);
                String meta = firstYear > 0 ? ("PUBLISHED " + firstYear + " · PUBLIC DOMAIN") : "OPEN LIBRARY · PUBLIC DOMAIN";

                JSONObject out = new JSONObject();
                out.put("id", "ol-" + (key.isEmpty() ? i : key.replace("/", "_")));
                out.put("title", title);
                out.put("author", author);
                out.put("summary", "");
                out.put("meta", meta);
                out.put("cover_url", coverUrl);
                out.put("epub_url", epubUrl);
                out.put("pdf_url", pdfUrl);
                out.put("ia_ids", iaList);
                out.put("web_url", webUrl);
                out.put("source", "Open Library");
                booksOut.put(out);
            }
        }

        JSONObject resp = new JSONObject();
        resp.put("source", "openlibrary");
        resp.put("books", booksOut);
        return putCachedFeed(cacheKey, resp.toString());
    }

    public static String fetchLibriVox(String query, int page) throws Exception {
        int safePage = Math.max(1, page);
        String qTrim = query != null ? query.trim() : "";
        String cacheKey = "lv:" + qTrim.toLowerCase(Locale.US) + "|" + safePage;
        String cached = getCachedFeed(cacheKey);
        if (cached != null) return cached;

        StringBuilder qExpr = new StringBuilder("collection:(librivoxaudio) AND mediatype:(audio)");
        if (!qTrim.isEmpty()) {
            String safeTerm = qTrim.replace("\"", " ").trim();
            qExpr.append(" AND (title:(").append(safeTerm).append(") OR creator:(").append(safeTerm).append("))");
        }

        String url = "https://archive.org/advancedsearch.php?q=" + urlEncode(qExpr.toString())
                + "&fl[]=identifier&fl[]=title&fl[]=creator&fl[]=description&fl[]=downloads&fl[]=runtime"
                + "&sort[]=downloads+desc&rows=24&page=" + safePage + "&output=json";

        String raw = httpGetString(url);
        JSONObject root = new JSONObject(raw);
        JSONObject response = root.optJSONObject("response");
        int numFound = response != null ? response.optInt("numFound", 0) : 0;
        JSONArray docs = response != null ? response.optJSONArray("docs") : null;
        JSONArray booksOut = new JSONArray();

        if (docs != null) {
            for (int i = 0; i < docs.length(); i++) {
                JSONObject doc = docs.optJSONObject(i);
                if (doc == null) continue;
                String iaId = doc.optString("identifier", "").trim();
                String title = doc.optString("title", "").trim();
                if (iaId.isEmpty() || title.isEmpty()) continue;

                String author = "LibriVox Volunteers";
                Object creatorObj = doc.opt("creator");
                if (creatorObj instanceof JSONArray) {
                    JSONArray arr = (JSONArray) creatorObj;
                    if (arr.length() > 0 && !arr.optString(0).isEmpty()) {
                        author = arr.optString(0);
                    }
                } else if (creatorObj instanceof String && !((String) creatorObj).trim().isEmpty()) {
                    author = ((String) creatorObj).trim();
                }

                String summary = "";
                Object descObj = doc.opt("description");
                if (descObj instanceof JSONArray) {
                    JSONArray arr = (JSONArray) descObj;
                    if (arr.length() > 0) summary = stripHtmlTags(arr.optString(0, ""));
                } else if (descObj instanceof String) {
                    summary = stripHtmlTags((String) descObj);
                }
                if (summary.length() > 150) {
                    summary = summary.substring(0, 147) + "...";
                }

                int downloads = doc.optInt("downloads", 0);
                String runtime = doc.optString("runtime", "").trim();
                StringBuilder meta = new StringBuilder("AUDIOBOOK");
                if (!runtime.isEmpty()) {
                    meta.append(" · ").append(runtime.toUpperCase(Locale.US));
                }
                if (downloads > 0) {
                    meta.append(" · ").append(formatCount(downloads)).append(" LISTENS");
                }

                JSONObject out = new JSONObject();
                out.put("id", "lv-" + iaId);
                out.put("title", title);
                out.put("author", author);
                out.put("summary", summary);
                out.put("meta", meta.toString());
                out.put("cover_url", "https://archive.org/services/img/" + urlEncode(iaId));
                out.put("audio_ia", iaId);
                out.put("is_audio", true);
                out.put("web_url", "https://archive.org/details/" + urlEncode(iaId));
                out.put("source", "LibriVox");
                booksOut.put(out);
            }
        }

        JSONObject resp = new JSONObject();
        resp.put("source", "librivox");
        resp.put("count", numFound);
        resp.put("has_next", safePage * 24 < numFound && booksOut.length() > 0);
        resp.put("books", booksOut);
        return putCachedFeed(cacheKey, resp.toString());
    }

    public static String importLibriVoxAudio(
            String iaIdRaw,
            String titleHint,
            String authorHint,
            int serverPort,
            String authToken
    ) throws Exception {
        if (serverPort <= 0) {
            throw new IOException("Local Vellum server is not ready");
        }
        String iaId = iaIdRaw != null ? iaIdRaw.trim() : "";
        if (iaId.isEmpty()) {
            throw new IOException("Missing LibriVox archive identifier");
        }

        String metaRaw = httpGetStringWithTimeout(
                "https://archive.org/metadata/" + urlEncode(iaId),
                10000,
                15000
        );
        JSONObject metaRoot = new JSONObject(metaRaw);
        JSONArray files = metaRoot.optJSONArray("files");
        if (files == null || files.length() == 0) {
            throw new IOException("No downloadable audio files found for this audiobook");
        }

        String bestM4b = null;
        long bestM4bSize = Long.MAX_VALUE;
        java.util.List<String> mp364 = new java.util.ArrayList<>();
        java.util.List<String> mp3Other = new java.util.ArrayList<>();

        for (int i = 0; i < files.length(); i++) {
            JSONObject f = files.optJSONObject(i);
            if (f == null) continue;
            if ("true".equalsIgnoreCase(f.optString("private", ""))) continue;
            String name = f.optString("name", "");
            if (name.isEmpty()) continue;
            String low = name.toLowerCase(Locale.US);
            long size = 0;
            try {
                size = Long.parseLong(f.optString("size", "0"));
            } catch (NumberFormatException ignored) {
            }

            if (low.endsWith(".m4b")) {
                if (bestM4b == null || (size > 0 && size < bestM4bSize)) {
                    bestM4b = name;
                    bestM4bSize = size > 0 ? size : bestM4bSize;
                }
            } else if (low.endsWith("_64kb.mp3")) {
                mp364.add(name);
            } else if (low.endsWith(".mp3") && !low.endsWith("_128kb.mp3")) {
                mp3Other.add(name);
            }
        }

        java.util.List<String> chosenFiles = new java.util.ArrayList<>();
        if (bestM4b != null) {
            chosenFiles.add(bestM4b);
        } else if (!mp364.isEmpty()) {
            java.util.Collections.sort(mp364);
            for (int i = 0; i < Math.min(mp364.size(), 36); i++) {
                chosenFiles.add(mp364.get(i));
            }
        } else if (!mp3Other.isEmpty()) {
            java.util.Collections.sort(mp3Other);
            for (int i = 0; i < Math.min(mp3Other.size(), 36); i++) {
                chosenFiles.add(mp3Other.get(i));
            }
        }

        if (chosenFiles.isEmpty()) {
            throw new IOException("No M4B or MP3 audio tracks available for this recording");
        }

        return streamRemoteAudioToLocalServer(iaId, chosenFiles, titleHint, authorHint, serverPort, authToken);
    }

    private static String streamRemoteAudioToLocalServer(
            String iaId,
            java.util.List<String> remoteNames,
            String titleHint,
            String authorHint,
            int serverPort,
            String authToken
    ) throws IOException {
        String boundary = "----VellumAudioStream" + System.currentTimeMillis();
        URL localUrl = new URL("http://127.0.0.1:" + serverPort + "/api/books/upload-audiobook");
        HttpURLConnection localConn = (HttpURLConnection) localUrl.openConnection();
        localConn.setRequestMethod("POST");
        localConn.setDoOutput(true);
        localConn.setConnectTimeout(10000);
        localConn.setReadTimeout(300000);
        localConn.setChunkedStreamingMode(64 * 1024);
        localConn.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary);
        if (authToken != null && !authToken.isEmpty()) {
            localConn.setRequestProperty("X-Vellum-Token", authToken);
        }

        byte[] buf = new byte[64 * 1024];
        try (OutputStream os = localConn.getOutputStream()) {
            if (titleHint != null && !titleHint.trim().isEmpty()) {
                writeMultipartTextField(os, boundary, "title", titleHint.trim());
            }
            if (authorHint != null && !authorHint.trim().isEmpty()) {
                writeMultipartTextField(os, boundary, "author", authorHint.trim());
            }

            int streamedFiles = 0;
            for (String fname : remoteNames) {
                String dlUrl = "https://archive.org/download/" + urlEncode(iaId) + "/" + encodePathSegments(fname);
                HttpURLConnection remoteConn = openFollowingRedirects(dlUrl, CONNECT_TIMEOUT_MS, 180000);
                try (InputStream is = remoteConn.getInputStream()) {
                    String cleanName = fname.contains("/") ? fname.substring(fname.lastIndexOf('/') + 1) : fname;
                    String safeName = cleanName.replace("\"", "_");
                    byte[] partHdr = (
                            "--" + boundary + "\r\n" +
                            "Content-Disposition: form-data; name=\"file\"; filename=\"" + safeName + "\"\r\n" +
                            "Content-Type: application/octet-stream\r\n\r\n"
                    ).getBytes(StandardCharsets.UTF_8);
                    os.write(partHdr);
                    int n;
                    while ((n = is.read(buf)) != -1) {
                        os.write(buf, 0, n);
                    }
                    os.write("\r\n".getBytes(StandardCharsets.UTF_8));
                    streamedFiles++;
                } finally {
                    remoteConn.disconnect();
                }
            }

            if (streamedFiles == 0) {
                throw new IOException("Could not download audiobook stream");
            }
            os.write(("--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8));
            os.flush();
        }

        int code = localConn.getResponseCode();
        InputStream respStream = (code >= 200 && code < 400) ? localConn.getInputStream() : localConn.getErrorStream();
        String respBody = respStream != null ? new String(readAll(respStream, 2 * 1024 * 1024), StandardCharsets.UTF_8) : "{}";
        localConn.disconnect();
        if (code < 200 || code >= 300) {
            throw new IOException("Audiobook import failed (HTTP " + code + "): " + respBody);
        }
        return respBody;
    }

    private static void writeMultipartTextField(OutputStream os, String boundary, String name, String value) throws IOException {
        byte[] bytes = (
                "--" + boundary + "\r\n" +
                "Content-Disposition: form-data; name=\"" + name + "\"\r\n\r\n" +
                value + "\r\n"
        ).getBytes(StandardCharsets.UTF_8);
        os.write(bytes);
    }

    private static HttpURLConnection openFollowingRedirects(String urlStr, int connectTimeoutMs, int readTimeoutMs) throws IOException {
        String currentUrl = urlStr;
        for (int redirect = 0; redirect < 6; redirect++) {
            validateExternalHttpUrl(currentUrl);
            URL url = new URL(currentUrl);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(connectTimeoutMs);
            conn.setReadTimeout(readTimeoutMs);
            conn.setRequestProperty("User-Agent", USER_AGENT);
            conn.setRequestProperty("Accept", "*/*");

            int code = conn.getResponseCode();
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.trim().isEmpty()) {
                    throw new IOException("Redirect without Location header");
                }
                currentUrl = resolveUrl(currentUrl, loc);
                continue;
            }
            if (code < 200 || code >= 300) {
                conn.disconnect();
                throw new IOException("Remote server returned HTTP " + code);
            }
            return conn;
        }
        throw new IOException("Too many redirects");
    }

    private static String pickPublicIaCandidates(JSONArray iaArr) {
        if (iaArr == null || iaArr.length() == 0) return "";
        java.util.List<String> preferred = new java.util.ArrayList<>();
        java.util.List<String> others = new java.util.ArrayList<>();
        for (int i = 0; i < iaArr.length() && (preferred.size() + others.size()) < 16; i++) {
            String id = iaArr.optString(i, "").trim();
            if (id.isEmpty()) continue;
            String low = id.toLowerCase(Locale.US);
            // Skip audiobooks (LibriVox) and ISBN-only restricted stubs first
            if (low.contains("librivox")) continue;
            if (low.endsWith("gut")
                    || low.contains("gutenberg")
                    || low.endsWith("goog")
                    || low.endsWith("uoft")
                    || low.endsWith("rich")
                    || low.endsWith("yale")
                    || low.endsWith("harv")
                    || low.endsWith("nypl")
                    || low.endsWith("corn")) {
                preferred.add(id);
            } else if (!low.startsWith("isbn_") && !low.startsWith("bwb_")) {
                others.add(id);
            }
        }
        // Fallback: include bwb_/isbn_ entries only if nothing else was found
        if (preferred.isEmpty() && others.isEmpty()) {
            for (int i = 0; i < Math.min(iaArr.length(), 6); i++) {
                String id = iaArr.optString(i, "").trim();
                if (!id.isEmpty() && !id.toLowerCase(Locale.US).contains("librivox")) {
                    others.add(id);
                }
            }
        }

        StringBuilder out = new StringBuilder();
        int count = 0;
        for (String id : preferred) {
            if (count >= 6) break;
            if (count > 0) out.append(',');
            out.append(id);
            count++;
        }
        for (String id : others) {
            if (count >= 6) break;
            if (count > 0) out.append(',');
            out.append(id);
            count++;
        }
        return out.toString();
    }

    public static String fetchOpds(String feedUrl) throws Exception {
        validateExternalHttpUrl(feedUrl);
        String cacheKey = "opds:" + feedUrl.trim();
        String cached = getCachedFeed(cacheKey);
        if (cached != null) return cached;
        String xml = httpGetString(feedUrl);
        JSONObject parsed = parseAtomOpdsXml(xml, feedUrl, "OPDS Catalog");
        return putCachedFeed(cacheKey, parsed.toString());
    }

    public static String importRemoteBook(
            String fileUrl,
            String fallbackPdfUrl,
            String iaIdsCsv,
            String titleHint,
            int serverPort,
            String authToken
    ) throws Exception {
        if (serverPort <= 0) {
            throw new IOException("Local Vellum server is not ready");
        }

        // If importing an Open Library book with Internet Archive IDs, resolve a verified public unencrypted file first
        if (iaIdsCsv != null && !iaIdsCsv.trim().isEmpty()) {
            return importFromArchiveCandidates(iaIdsCsv.trim(), titleHint, serverPort, authToken);
        }

        validateExternalHttpUrl(fileUrl);

        byte[] fileBytes = null;
        String usedUrl = fileUrl;
        String ext = guessExtension(fileUrl, ".epub");
        try {
            fileBytes = httpGetBytes(fileUrl, MAX_DOWNLOAD_BYTES, CONNECT_TIMEOUT_MS, DOWNLOAD_READ_TIMEOUT_MS);
        } catch (IOException primaryErr) {
            if (fallbackPdfUrl != null && !fallbackPdfUrl.trim().isEmpty()) {
                validateExternalHttpUrl(fallbackPdfUrl);
                fileBytes = httpGetBytes(fallbackPdfUrl, MAX_DOWNLOAD_BYTES, CONNECT_TIMEOUT_MS, DOWNLOAD_READ_TIMEOUT_MS);
                usedUrl = fallbackPdfUrl;
                ext = ".pdf";
            } else {
                throw primaryErr;
            }
        }

        if (fileBytes == null || fileBytes.length < 32) {
            throw new IOException("Downloaded file was empty or unavailable");
        }

        // Follow <meta http-equiv="refresh" content="0; url=..."> download landing pages (used by Standard Ebooks)
        if (looksLikeHtml(fileBytes)) {
            String refreshUrl = extractMetaRefreshUrl(fileBytes, usedUrl);
            if (refreshUrl != null && !refreshUrl.isEmpty()) {
                validateExternalHttpUrl(refreshUrl);
                fileBytes = httpGetBytes(refreshUrl, MAX_DOWNLOAD_BYTES, CONNECT_TIMEOUT_MS, DOWNLOAD_READ_TIMEOUT_MS);
                usedUrl = refreshUrl;
                ext = guessExtension(refreshUrl, ext);
            }
        }

        // Guard against HTML error/landing pages masquerading as EPUB/PDF
        if (fileBytes == null || fileBytes.length < 32 || looksLikeHtml(fileBytes)) {
            if (fallbackPdfUrl != null && !fallbackPdfUrl.trim().isEmpty() && !usedUrl.equals(fallbackPdfUrl)) {
                validateExternalHttpUrl(fallbackPdfUrl);
                fileBytes = httpGetBytes(fallbackPdfUrl, MAX_DOWNLOAD_BYTES, CONNECT_TIMEOUT_MS, DOWNLOAD_READ_TIMEOUT_MS);
                ext = ".pdf";
                if (fileBytes == null || fileBytes.length < 32 || looksLikeHtml(fileBytes)) {
                    throw new IOException("This edition is not directly downloadable as EPUB or PDF");
                }
            } else {
                throw new IOException("This source returned a web page instead of a direct EPUB/PDF file");
            }
        }

        return uploadDownloadedBytes(fileBytes, titleHint, ext, serverPort, authToken);
    }

    private static String importFromArchiveCandidates(String iaIdsCsv, String titleHint, int serverPort, String authToken) throws Exception {
        String[] ids = iaIdsCsv.split(",");
        boolean sawRestricted = false;

        for (String rawId : ids) {
            String iaId = rawId.trim();
            if (iaId.isEmpty()) continue;

            try {
                String metaRaw = httpGetStringWithTimeout(
                        "https://archive.org/metadata/" + urlEncode(iaId),
                        8000,
                        10000
                );
                JSONObject metaRoot = new JSONObject(metaRaw);
                JSONObject itemMeta = metaRoot.optJSONObject("metadata");
                if (itemMeta != null) {
                    String restricted = itemMeta.optString("access-restricted-item", "");
                    if ("true".equalsIgnoreCase(restricted)) {
                        sawRestricted = true;
                        continue;
                    }
                }

                JSONArray files = metaRoot.optJSONArray("files");
                if (files == null) continue;

                String bestEpub = null;
                long bestEpubSize = Long.MAX_VALUE;
                String bestPdf = null;
                long bestPdfSize = Long.MAX_VALUE;

                for (int i = 0; i < files.length(); i++) {
                    JSONObject f = files.optJSONObject(i);
                    if (f == null) continue;
                    String priv = f.optString("private", "");
                    if ("true".equalsIgnoreCase(priv)) {
                        sawRestricted = true;
                        continue;
                    }
                    String name = f.optString("name", "");
                    if (name.isEmpty()) continue;
                    String low = name.toLowerCase(Locale.US);
                    if (low.contains("encrypted") || low.contains("_lcp")) continue;

                    long size = 0;
                    try {
                        size = Long.parseLong(f.optString("size", "0"));
                    } catch (NumberFormatException ignored) {
                    }
                    if (size > MAX_DOWNLOAD_BYTES) continue;

                    if (low.endsWith(".epub")) {
                        if (bestEpub == null || (size > 0 && size < bestEpubSize)) {
                            bestEpub = name;
                            bestEpubSize = size > 0 ? size : bestEpubSize;
                        }
                    } else if (low.endsWith(".pdf")) {
                        if (bestPdf == null || (size > 0 && size < bestPdfSize)) {
                            bestPdf = name;
                            bestPdfSize = size > 0 ? size : bestPdfSize;
                        }
                    }
                }

                String[] tryNames = (bestEpub != null && bestPdf != null)
                        ? new String[]{bestEpub, bestPdf}
                        : (bestEpub != null ? new String[]{bestEpub} : (bestPdf != null ? new String[]{bestPdf} : new String[0]));

                for (String fname : tryNames) {
                    String dlUrl = "https://archive.org/download/" + urlEncode(iaId) + "/" + encodePathSegments(fname);
                    try {
                        byte[] bytes = httpGetBytes(dlUrl, MAX_DOWNLOAD_BYTES, CONNECT_TIMEOUT_MS, DOWNLOAD_READ_TIMEOUT_MS);
                        if (bytes != null && bytes.length >= 32 && !looksLikeHtml(bytes)) {
                            String ext = fname.toLowerCase(Locale.US).endsWith(".pdf") ? ".pdf" : ".epub";
                            return uploadDownloadedBytes(bytes, titleHint, ext, serverPort, authToken);
                        }
                    } catch (IOException dlErr) {
                        String msg = dlErr.getMessage() != null ? dlErr.getMessage() : "";
                        if (msg.contains("HTTP 401") || msg.contains("HTTP 403")) {
                            sawRestricted = true;
                        }
                    }
                }
            } catch (Exception ignored) {
                // Try next candidate edition
            }
        }

        if (sawRestricted) {
            throw new IOException("This Open Library edition is borrow-only. Tap DETAILS to borrow it on Open Library.");
        }
        throw new IOException("No directly downloadable EPUB or PDF was found for this Open Library edition.");
    }

    private static String encodePathSegments(String path) {
        String[] parts = path.split("/");
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < parts.length; i++) {
            if (i > 0) sb.append('/');
            sb.append(urlEncode(parts[i]).replace("+", "%20"));
        }
        return sb.toString();
    }

    private static final class ParsedGoogleLink {
        final String docId;
        final boolean isDriveLink;
        final String canonicalUrl;

        ParsedGoogleLink(String docId, boolean isDriveLink, String canonicalUrl) {
            this.docId = docId;
            this.isDriveLink = isDriveLink;
            this.canonicalUrl = canonicalUrl;
        }
    }

    private static final class DownloadResult {
        final byte[] bytes;
        final String contentDisposition;
        final String contentType;
        final String finalUrl;

        DownloadResult(byte[] bytes, String contentDisposition, String contentType, String finalUrl) {
            this.bytes = bytes;
            this.contentDisposition = contentDisposition;
            this.contentType = contentType;
            this.finalUrl = finalUrl;
        }
    }

    /**
     * Extracts and strictly canonicalizes a Google Docs or Google Drive file link from untrusted text.
     * Strips all attacker-controlled query parameters, fragments, userInfo, ports, and surrounding text,
     * returning ONLY "https://docs.google.com/document/d/<id>/edit" or "https://drive.google.com/file/d/<id>/view".
     */
    public static String extractGoogleLinkFromText(String rawText) {
        try {
            ParsedGoogleLink parsed = parseAndValidateGoogleLink(rawText);
            return parsed != null ? parsed.canonicalUrl : null;
        } catch (IOException ignored) {
            return null;
        }
    }

    private static ParsedGoogleLink parseAndValidateGoogleLink(String rawText) throws IOException {
        if (rawText == null || rawText.trim().isEmpty()) return null;
        // Bound input length before regex scanning to prevent ReDoS / memory exhaustion from huge intents
        String bounded = rawText.length() > MAX_GDOC_INPUT_CHARS
                ? rawText.substring(0, MAX_GDOC_INPUT_CHARS)
                : rawText;

        java.util.regex.Pattern p = java.util.regex.Pattern.compile(
                "(?:https?://)?(?:docs|drive)\\.google\\.com/[A-Za-z0-9_./?=&%+-]{1,1024}",
                java.util.regex.Pattern.CASE_INSENSITIVE
        );
        java.util.regex.Matcher m = p.matcher(bounded);
        if (!m.find()) {
            return null;
        }

        String found = m.group().trim();
        while (found.endsWith(".") || found.endsWith(",") || found.endsWith(";") || found.endsWith(")")) {
            found = found.substring(0, found.length() - 1);
        }
        if (found.length() > MAX_GDOC_URL_CHARS) {
            throw new IOException("Google Docs link is too long.");
        }
        if (found.indexOf('@') >= 0 || found.indexOf('\\') >= 0) {
            throw new IOException("Invalid characters in Google Docs link.");
        }

        String low = found.toLowerCase(Locale.US);
        if (low.startsWith("http://")) {
            found = "https://" + found.substring(7);
        } else if (!low.startsWith("https://")) {
            found = "https://" + found;
        }

        Uri uri = Uri.parse(found);
        if (!"https".equalsIgnoreCase(uri.getScheme())) {
            throw new IOException("Only HTTPS Google Docs links are allowed.");
        }
        if (uri.getUserInfo() != null && !uri.getUserInfo().isEmpty()) {
            throw new IOException("Invalid Google Docs URL authority.");
        }
        int port = uri.getPort();
        if (port != -1 && port != 443) {
            throw new IOException("Non-standard ports are not allowed for Google Docs links.");
        }

        String host = uri.getHost() != null ? uri.getHost().toLowerCase(Locale.US) : "";
        String path = uri.getPath() != null ? uri.getPath() : "";

        // Detect "Publish to web" links which do not support /export?format=...
        if ("docs.google.com".equals(host) && path.contains("/document/d/e/")) {
            throw new IOException(
                    "Published web links (/d/e/.../pub) don't support direct export. "
                            + "In Google Docs, tap Share → Copy link (the /document/d/... link) and try again."
            );
        }

        if ("docs.google.com".equals(host)) {
            java.util.regex.Matcher idMatcher = java.util.regex.Pattern
                    .compile("^/document/(?:u/\\d{1,3}/)?d/([A-Za-z0-9_-]{10,128})(?:/.*)?$")
                    .matcher(path);
            if (idMatcher.matches()) {
                String docId = idMatcher.group(1);
                return new ParsedGoogleLink(
                        docId,
                        false,
                        "https://docs.google.com/document/d/" + docId + "/edit"
                );
            }
            return null;
        }

        if ("drive.google.com".equals(host)) {
            String docId = null;
            java.util.regex.Matcher idMatcher = java.util.regex.Pattern
                    .compile("^/file/(?:u/\\d{1,3}/)?d/([A-Za-z0-9_-]{10,128})(?:/.*)?$")
                    .matcher(path);
            if (idMatcher.matches()) {
                docId = idMatcher.group(1);
            } else if ("/open".equals(path) || "/uc".equals(path)) {
                String qId = uri.getQueryParameter("id");
                if (qId != null && qId.matches("^[A-Za-z0-9_-]{10,128}$")) {
                    docId = qId;
                }
            }
            if (docId != null) {
                return new ParsedGoogleLink(
                        docId,
                        true,
                        "https://drive.google.com/file/d/" + docId + "/view"
                );
            }
        }

        return null;
    }

    public static String importGoogleDoc(
            String rawInput,
            String formatRaw,
            String titleHint,
            int serverPort,
            String authToken
    ) throws Exception {
        if (serverPort <= 0) {
            throw new IOException("Local Vellum server is not ready");
        }
        if (!GDOC_IMPORT_IN_FLIGHT.compareAndSet(false, true)) {
            throw new IOException("Another Google Docs import is already in progress. Please wait a moment.");
        }
        try {
            ParsedGoogleLink parsed = parseAndValidateGoogleLink(rawInput);
            if (parsed == null) {
                throw new IOException("Please paste a valid Google Docs link (docs.google.com/document/d/...).");
            }

            String docId = parsed.docId;
            boolean isDriveLink = parsed.isDriveLink;

            String fmt = formatRaw != null ? formatRaw.trim().toLowerCase(Locale.US) : "epub";
            if (!"epub".equals(fmt) && !"docx".equals(fmt) && !"pdf".equals(fmt)) {
                fmt = "epub";
            }
            String expectedExt = "." + fmt;

            // Rebuild export URL strictly from validated docId & allowlisted format (never pass raw user URL)
            String exportUrl = "https://docs.google.com/document/d/" + docId + "/export?format=" + fmt;
            DownloadResult res;
            boolean usedDriveFallback = false;
            try {
                res = downloadGoogleExport(exportUrl);
            } catch (IOException exportErr) {
                // If the user pasted a drive.google.com link to an uploaded EPUB/PDF/DOCX (not a native Google Doc),
                // fall back to direct Drive download.
                if (isDriveLink) {
                    String msg = exportErr.getMessage() != null ? exportErr.getMessage() : "";
                    if (msg.contains("HTTP 400") || msg.contains("HTTP 404") || msg.contains("HTTP 415") || msg.contains("not found")) {
                        String directUrl = "https://drive.usercontent.google.com/download?id="
                                + urlEncode(docId) + "&export=download&confirm=t";
                        res = downloadGoogleExport(directUrl);
                        usedDriveFallback = true;
                    } else {
                        throw exportErr;
                    }
                } else {
                    throw exportErr;
                }
            }

            if (res == null || res.bytes == null || res.bytes.length < 32) {
                throw new IOException("Google Docs returned an empty document.");
            }

            if (looksLikeHtml(res.bytes)) {
                throw new IOException(
                        "This Google Doc isn't publicly shared. In Google Docs, tap Share → General access → "
                                + "\"Anyone with the link\" (Viewer), then try again."
                );
            }

            // Deep structural & anti-polyglot / anti-APK / anti-ZIP-bomb verification before local upload
            String verifiedExt = verifyDownloadedDocumentStructure(
                    res.bytes,
                    expectedExt,
                    !usedDriveFallback
            );

            String cdFilename = sanitizeMetadataText(parseContentDispositionFilename(res.contentDisposition));
            String safeTitleHint = sanitizeMetadataText(titleHint);

            String baseName;
            if (!safeTitleHint.isEmpty()) {
                baseName = safeTitleHint;
            } else if (!cdFilename.isEmpty()) {
                baseName = stripKnownDocExt(cdFilename);
            } else {
                baseName = "Google_Doc_" + docId.substring(0, Math.min(8, docId.length()));
            }

            return uploadDownloadedBytes(res.bytes, baseName, verifiedExt, serverPort, authToken);
        } finally {
            GDOC_IMPORT_IN_FLIGHT.set(false);
        }
    }

    private static DownloadResult downloadGoogleExport(String urlStr) throws IOException {
        String currentUrl = urlStr;
        for (int redirect = 0; redirect < MAX_GDOC_REDIRECTS; redirect++) {
            validateGoogleExportUrl(currentUrl);

            URL url = new URL(currentUrl);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(DOWNLOAD_READ_TIMEOUT_MS);
            conn.setRequestProperty("User-Agent", USER_AGENT);
            conn.setRequestProperty("Accept", "*/*");

            int code = conn.getResponseCode();
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.trim().isEmpty()) {
                    throw new IOException("Google Docs redirect missing Location header");
                }
                currentUrl = resolveUrl(currentUrl, loc);
                continue;
            }

            if (code == 401 || code == 403) {
                conn.disconnect();
                throw new IOException(
                        "Access denied (HTTP " + code + "). In Google Docs, set Share → General access → "
                                + "\"Anyone with the link\" (Viewer), then try again."
                );
            }
            if (code == 404) {
                conn.disconnect();
                throw new IOException("Google Doc not found (HTTP 404). Check that the link is complete.");
            }
            if (code < 200 || code >= 300) {
                conn.disconnect();
                throw new IOException("Google Docs returned HTTP " + code);
            }

            long declaredLength = conn.getContentLengthLong();
            if (declaredLength > MAX_GDOC_DOWNLOAD_BYTES) {
                conn.disconnect();
                throw new IOException("Document exceeds the 40 MB Google Docs import limit.");
            }

            String cd = conn.getHeaderField("Content-Disposition");
            String ct = conn.getHeaderField("Content-Type");
            try (InputStream is = conn.getInputStream()) {
                byte[] bytes = readAll(is, MAX_GDOC_DOWNLOAD_BYTES);
                return new DownloadResult(bytes, cd, ct, currentUrl);
            } finally {
                conn.disconnect();
            }
        }
        throw new IOException("Too many redirects while downloading Google Doc");
    }

    /**
     * Enforces a strict Google-only HTTPS host allowlist plus public-IP SSRF checks on every redirect hop.
     */
    private static void validateGoogleExportUrl(String raw) throws IOException {
        if (raw == null || raw.trim().isEmpty() || raw.length() > MAX_GDOC_URL_CHARS) {
            throw new IOException("Invalid Google Docs URL");
        }
        Uri parsed = Uri.parse(raw.trim());
        if (!"https".equalsIgnoreCase(parsed.getScheme())) {
            throw new IOException("Blocked non-HTTPS redirect during Google Docs import.");
        }
        if (parsed.getUserInfo() != null && !parsed.getUserInfo().isEmpty()) {
            throw new IOException("Blocked malformed redirect authority during Google Docs import.");
        }
        int port = parsed.getPort();
        if (port != -1 && port != 443) {
            throw new IOException("Blocked non-standard port during Google Docs import.");
        }
        String host = parsed.getHost() != null ? parsed.getHost().trim().toLowerCase(Locale.US) : "";
        if ("accounts.google.com".equals(host) || host.endsWith(".accounts.google.com")) {
            throw new IOException(
                    "This Google Doc is private. In Google Docs, tap Share → General access → "
                            + "\"Anyone with the link\" (Viewer), then try again."
            );
        }
        boolean allowedHost = "docs.google.com".equals(host)
                || "drive.google.com".equals(host)
                || "drive.usercontent.google.com".equals(host)
                || (host.endsWith(".googleusercontent.com")
                    && host.length() > ".googleusercontent.com".length()
                    && host.matches("^[a-z0-9.-]+$")
                    && !host.contains("..")
                    && !host.startsWith("."));
        if (!allowedHost) {
            throw new IOException("Blocked unexpected redirect to non-Google host.");
        }
        validateExternalHttpUrl(raw);
    }

    /**
     * Strictly verifies downloaded bytes as a genuine PDF, EPUB, or DOCX before passing them to the local server.
     * Blocks HTML/JS/SVG/executables/APKs/ZIP-bombs/path-traversal archives and format-spoofed polyglots.
     */
    private static String verifyDownloadedDocumentStructure(
            byte[] bytes,
            String expectedExt,
            boolean strictExpectedFormat
    ) throws IOException {
        // 1. PDF check: magic header %PDF- and basic PDF structure marker
        if (bytes.length >= 8
                && bytes[0] == '%'
                && bytes[1] == 'P'
                && bytes[2] == 'D'
                && bytes[3] == 'F'
                && bytes[4] == '-') {
            int tailLen = Math.min(bytes.length, 4096);
            String tail = new String(bytes, bytes.length - tailLen, tailLen, StandardCharsets.ISO_8859_1);
            if (!tail.contains("%%EOF") && !tail.contains("endobj") && !tail.contains("startxref")) {
                throw new IOException("Downloaded PDF appears corrupted or invalid.");
            }
            if (strictExpectedFormat && !".pdf".equals(expectedExt)) {
                throw new IOException("Google Docs returned a PDF instead of the requested " + expectedExt.toUpperCase(Locale.US) + " format.");
            }
            return ".pdf";
        }

        // 2. EPUB / DOCX check: must be a valid ZIP archive with strict structural markers
        if (bytes.length >= 4
                && bytes[0] == 'P'
                && bytes[1] == 'K'
                && bytes[2] == 0x03
                && bytes[3] == 0x04) {
            boolean hasEpubContainer = false;
            boolean hasEpubMimetype = false;
            boolean hasWordDocumentXml = false;
            boolean hasContentTypes = false;
            int entryCount = 0;
            long declaredUncompressed = 0;

            try (ZipInputStream zis = new ZipInputStream(new ByteArrayInputStream(bytes))) {
                ZipEntry entry;
                while ((entry = zis.getNextEntry()) != null) {
                    entryCount++;
                    if (entryCount > MAX_GDOC_ZIP_ENTRIES) {
                        throw new IOException("Document archive contains too many entries and was blocked for safety.");
                    }
                    String name = entry.getName();
                    if (name == null
                            || name.isEmpty()
                            || name.length() > 255
                            || name.indexOf('\0') >= 0
                            || name.startsWith("/")
                            || name.contains("\\")
                            || name.contains("..")) {
                        throw new IOException("Document archive contains an unsafe entry path and was blocked.");
                    }

                    String low = name.toLowerCase(Locale.US);
                    // Reject Android APKs and executable archives masquerading as EPUB/DOCX
                    if ("androidmanifest.xml".equals(low)
                            || "classes.dex".equals(low)
                            || low.endsWith(".dex")
                            || low.endsWith(".so")
                            || low.endsWith(".apk")
                            || low.endsWith(".exe")
                            || low.endsWith(".dll")
                            || low.endsWith(".sh")
                            || low.endsWith(".bat")) {
                        throw new IOException("Blocked unsafe executable or package file inside archive.");
                    }

                    long entrySize = entry.getSize();
                    if (entrySize > 0) {
                        declaredUncompressed += entrySize;
                        if (declaredUncompressed > MAX_GDOC_UNCOMPRESSED_BYTES) {
                            throw new IOException("Document archive exceeds safe decompressed size limit.");
                        }
                    }

                    if ("meta-inf/container.xml".equals(low)) {
                        hasEpubContainer = true;
                    } else if ("mimetype".equals(low)) {
                        byte[] mtBuf = new byte[64];
                        int n = zis.read(mtBuf);
                        if (n > 0) {
                            String mt = new String(mtBuf, 0, n, StandardCharsets.US_ASCII).trim().toLowerCase(Locale.US);
                            if (mt.startsWith("application/epub+zip")) {
                                hasEpubMimetype = true;
                            }
                        }
                    } else if ("word/document.xml".equals(low)) {
                        hasWordDocumentXml = true;
                    } else if ("[content_types].xml".equals(low)) {
                        hasContentTypes = true;
                    }
                    zis.closeEntry();
                }
            } catch (IOException io) {
                throw io;
            } catch (Exception e) {
                throw new IOException("Downloaded archive is corrupted or unreadable.");
            }

            if (hasEpubContainer || hasEpubMimetype) {
                if (strictExpectedFormat && !".epub".equals(expectedExt)) {
                    throw new IOException("Google Docs returned an EPUB instead of the requested " + expectedExt.toUpperCase(Locale.US) + " format.");
                }
                return ".epub";
            }
            if (hasWordDocumentXml && hasContentTypes) {
                if (strictExpectedFormat && !".docx".equals(expectedExt)) {
                    throw new IOException("Google Docs returned a DOCX instead of the requested " + expectedExt.toUpperCase(Locale.US) + " format.");
                }
                return ".docx";
            }
            throw new IOException("Downloaded file is not a valid EPUB or DOCX document.");
        }

        throw new IOException("Downloaded file is not a supported EPUB, DOCX, or PDF document.");
    }

    private static String sanitizeMetadataText(String raw) {
        if (raw == null || raw.isEmpty()) return "";
        StringBuilder sb = new StringBuilder(Math.min(raw.length(), 120));
        for (int i = 0; i < raw.length() && sb.length() < 120; i++) {
            char c = raw.charAt(i);
            // Strip ASCII controls, quotes, path separators, and Unicode BiDi override/isolate controls
            if (c < 0x20 || c == 0x7F || c == '"' || c == '/' || c == '\\') continue;
            if ((c >= '\u202A' && c <= '\u202E')
                    || (c >= '\u2066' && c <= '\u2069')
                    || c == '\u200E'
                    || c == '\u200F'
                    || c == '\uFEFF') {
                continue;
            }
            sb.append(c);
        }
        return sb.toString().trim();
    }

    private static String parseContentDispositionFilename(String header) {
        if (header == null || header.trim().isEmpty()) return null;
        if (header.length() > 1024) {
            header = header.substring(0, 1024);
        }
        // Prefer RFC 5987 filename*=UTF-8''...
        java.util.regex.Matcher mStar = java.util.regex.Pattern
                .compile("filename\\*\\s*=\\s*(?:UTF-8|utf-8)''([^;\\r\\n]+)")
                .matcher(header);
        if (mStar.find()) {
            try {
                String decoded = java.net.URLDecoder.decode(mStar.group(1).trim(), "UTF-8");
                if (!decoded.isEmpty()) return decoded;
            } catch (Exception ignored) {
            }
        }
        java.util.regex.Matcher mQuoted = java.util.regex.Pattern
                .compile("filename\\s*=\\s*\"([^\"]+)\"")
                .matcher(header);
        if (mQuoted.find()) {
            return mQuoted.group(1).trim();
        }
        java.util.regex.Matcher mBare = java.util.regex.Pattern
                .compile("filename\\s*=\\s*([^;\\r\\n]+)")
                .matcher(header);
        if (mBare.find()) {
            return mBare.group(1).trim();
        }
        return null;
    }

    private static String stripKnownDocExt(String name) {
        String low = name.toLowerCase(Locale.US);
        if (low.endsWith(".epub")) return name.substring(0, name.length() - 5);
        if (low.endsWith(".docx")) return name.substring(0, name.length() - 5);
        if (low.endsWith(".pdf")) return name.substring(0, name.length() - 4);
        return name;
    }

    private static String uploadDownloadedBytes(byte[] fileBytes, String titleHint, String ext, int serverPort, String authToken) throws IOException {
        String finalExt = ext;
        if (fileBytes.length >= 5
                && fileBytes[0] == '%'
                && fileBytes[1] == 'P'
                && fileBytes[2] == 'D'
                && fileBytes[3] == 'F'
                && fileBytes[4] == '-') {
            finalExt = ".pdf";
        }

        String safeBase = sanitizeFilename(titleHint != null && !titleHint.trim().isEmpty() ? titleHint : "Downloaded_Book");
        if (!safeBase.toLowerCase(Locale.US).endsWith(".epub")
                && !safeBase.toLowerCase(Locale.US).endsWith(".pdf")
                && !safeBase.toLowerCase(Locale.US).endsWith(".docx")) {
            safeBase = safeBase + finalExt;
        }

        return postToLocalUpload(serverPort, authToken, safeBase, fileBytes);
    }

    private static String postToLocalUpload(int serverPort, String authToken, String fileName, byte[] fileBytes) throws IOException {
        String boundary = "----VellumDiscover" + System.currentTimeMillis();
        URL url = new URL("http://127.0.0.1:" + serverPort + "/api/books/upload");
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        conn.setRequestMethod("POST");
        conn.setDoOutput(true);
        conn.setConnectTimeout(10000);
        conn.setReadTimeout(30000);
        conn.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary);
        if (authToken != null && !authToken.isEmpty()) {
            conn.setRequestProperty("X-Vellum-Token", authToken);
        }

        String safeName = fileName.replace("\"", "_");
        byte[] headerBytes = (
                "--" + boundary + "\r\n" +
                "Content-Disposition: form-data; name=\"file\"; filename=\"" + safeName + "\"\r\n" +
                "Content-Type: application/octet-stream\r\n\r\n"
        ).getBytes(StandardCharsets.UTF_8);
        byte[] footerBytes = ("\r\n--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8);

        conn.setFixedLengthStreamingMode(headerBytes.length + fileBytes.length + footerBytes.length);
        try (OutputStream os = conn.getOutputStream()) {
            os.write(headerBytes);
            os.write(fileBytes);
            os.write(footerBytes);
        }

        int code = conn.getResponseCode();
        InputStream stream = (code >= 200 && code < 400) ? conn.getInputStream() : conn.getErrorStream();
        String respBody = stream != null ? new String(readAll(stream, 2 * 1024 * 1024), StandardCharsets.UTF_8) : "{}";
        conn.disconnect();
        if (code < 200 || code >= 300) {
            throw new IOException("Import failed (HTTP " + code + "): " + respBody);
        }
        return respBody;
    }

    private static JSONObject parseAtomOpdsXml(String xml, String baseUrl, String defaultSource) throws Exception {
        XmlPullParser parser = Xml.newPullParser();
        parser.setFeature(XmlPullParser.FEATURE_PROCESS_NAMESPACES, true);
        parser.setInput(new java.io.StringReader(xml));

        String feedTitle = defaultSource;
        JSONArray books = new JSONArray();
        JSONArray subsections = new JSONArray();

        boolean inEntry = false;
        boolean inAuthor = false;
        String currentTag = null;

        String entryId = "";
        String entryTitle = "";
        String entryAuthor = "";
        String entrySummary = "";
        String entryCover = "";
        String entryEpub = "";
        String entryPdf = "";
        String entryWeb = "";
        String entrySubUrl = "";

        int eventType = parser.getEventType();
        while (eventType != XmlPullParser.END_DOCUMENT) {
            if (eventType == XmlPullParser.START_TAG) {
                String tag = parser.getName();
                currentTag = tag;

                if ("entry".equals(tag)) {
                    inEntry = true;
                    inAuthor = false;
                    entryId = "";
                    entryTitle = "";
                    entryAuthor = "";
                    entrySummary = "";
                    entryCover = "";
                    entryEpub = "";
                    entryPdf = "";
                    entryWeb = "";
                    entrySubUrl = "";
                } else if (inEntry && "author".equals(tag)) {
                    inAuthor = true;
                } else if (inEntry && "link".equals(tag)) {
                    String href = parser.getAttributeValue(null, "href");
                    String rel = parser.getAttributeValue(null, "rel");
                    String type = parser.getAttributeValue(null, "type");
                    String resolved = resolveUrl(baseUrl, href);
                    if (resolved != null && !resolved.isEmpty()) {
                        String relLow = rel != null ? rel.toLowerCase(Locale.US) : "";
                        String typeLow = type != null ? type.toLowerCase(Locale.US) : "";

                        if (typeLow.contains("application/epub+zip") || resolved.toLowerCase(Locale.US).endsWith(".epub")) {
                            if (entryEpub.isEmpty()) entryEpub = resolved;
                        } else if (typeLow.contains("application/pdf") || resolved.toLowerCase(Locale.US).endsWith(".pdf")) {
                            if (entryPdf.isEmpty()) entryPdf = resolved;
                        } else if (relLow.contains("image") || relLow.contains("thumbnail") || typeLow.startsWith("image/")) {
                            if (entryCover.isEmpty() || relLow.contains("thumbnail")) {
                                entryCover = resolved;
                            }
                        } else if (typeLow.contains("application/atom+xml")
                                && (relLow.isEmpty() || relLow.contains("subsection") || relLow.contains("opds-catalog") || relLow.contains("start") || relLow.contains("sort"))) {
                            if (entrySubUrl.isEmpty()) entrySubUrl = resolved;
                        } else if (relLow.equals("alternate") || typeLow.contains("text/html")) {
                            if (entryWeb.isEmpty()) entryWeb = resolved;
                        }
                    }
                } else if (inEntry && ("thumbnail".equals(tag) || "content".equals(tag))) {
                    String mediaUrl = parser.getAttributeValue(null, "url");
                    if (mediaUrl != null && !mediaUrl.isEmpty() && entryCover.isEmpty()) {
                        String resolved = resolveUrl(baseUrl, mediaUrl);
                        if (resolved != null) entryCover = resolved;
                    }
                }
            } else if (eventType == XmlPullParser.TEXT) {
                String text = parser.getText();
                if (text != null && !text.trim().isEmpty()) {
                    if (!inEntry && "title".equals(currentTag) && feedTitle.equals(defaultSource)) {
                        feedTitle = text.trim();
                    } else if (inEntry) {
                        if (inAuthor && "name".equals(currentTag)) {
                            if (entryAuthor.isEmpty()) entryAuthor = text.trim();
                        } else if ("title".equals(currentTag) && entryTitle.isEmpty()) {
                            entryTitle = text.trim();
                        } else if ("id".equals(currentTag) && entryId.isEmpty()) {
                            entryId = text.trim();
                        } else if (("summary".equals(currentTag) || "content".equals(currentTag)) && entrySummary.isEmpty()) {
                            entrySummary = stripHtmlTags(text.trim());
                            if (entrySummary.length() > 160) {
                                entrySummary = entrySummary.substring(0, 157) + "...";
                            }
                        }
                    }
                }
            } else if (eventType == XmlPullParser.END_TAG) {
                String tag = parser.getName();
                if ("author".equals(tag)) {
                    inAuthor = false;
                } else if ("entry".equals(tag) && inEntry) {
                    inEntry = false;
                    if (!entryTitle.isEmpty()) {
                        // Recognize Project Gutenberg OPDS book entries (/ebooks/{id}.opds) for direct 1-tap EPUB download
                        String pgId = extractGutenbergId(entryId, entrySubUrl);
                        if (pgId != null) {
                            if (entryEpub.isEmpty()) {
                                entryEpub = "https://www.gutenberg.org/ebooks/" + pgId + ".epub.images";
                            }
                            if (entryCover.isEmpty() || entryCover.startsWith("data:")) {
                                entryCover = "https://www.gutenberg.org/cache/epub/" + pgId + "/pg" + pgId + ".cover.medium.jpg";
                            }
                            if (entryWeb.isEmpty()) {
                                entryWeb = "https://www.gutenberg.org/ebooks/" + pgId;
                            }
                            if (entryAuthor.isEmpty() && !entrySummary.isEmpty()) {
                                entryAuthor = entrySummary;
                                entrySummary = "";
                            }
                        }

                        boolean hasAcquisition = !entryEpub.isEmpty() || !entryPdf.isEmpty();
                        if (hasAcquisition || !entryWeb.isEmpty()) {
                            JSONObject b = new JSONObject();
                            b.put("id", pgId != null ? ("gutenberg-" + pgId) : (entryId.isEmpty() ? ("opds-" + books.length()) : entryId));
                            b.put("title", entryTitle);
                            b.put("author", entryAuthor.isEmpty() ? defaultSource : entryAuthor);
                            b.put("summary", entrySummary);
                            b.put("meta", defaultSource.toUpperCase(Locale.US));
                            b.put("cover_url", entryCover);
                            b.put("epub_url", entryEpub);
                            b.put("pdf_url", entryPdf);
                            b.put("web_url", entryWeb.isEmpty() ? entrySubUrl : entryWeb);
                            b.put("source", defaultSource);
                            books.put(b);
                        } else if (!entrySubUrl.isEmpty()) {
                            JSONObject sub = new JSONObject();
                            sub.put("title", entryTitle);
                            sub.put("summary", entrySummary);
                            sub.put("url", entrySubUrl);
                            subsections.put(sub);
                        }
                    }
                }
                currentTag = null;
            }
            eventType = parser.next();
        }

        JSONObject result = new JSONObject();
        result.put("feed_title", feedTitle);
        result.put("feed_url", baseUrl);
        result.put("books", books);
        result.put("subsections", subsections);
        return result;
    }

    private static String extractGutenbergId(String entryId, String subUrl) {
        String[] candidates = new String[]{entryId, subUrl};
        for (String c : candidates) {
            if (c == null) continue;
            int idx = c.indexOf("/ebooks/");
            if (idx >= 0) {
                String tail = c.substring(idx + "/ebooks/".length());
                StringBuilder digits = new StringBuilder();
                for (int i = 0; i < tail.length(); i++) {
                    char ch = tail.charAt(i);
                    if (ch >= '0' && ch <= '9') digits.append(ch);
                    else break;
                }
                if (digits.length() > 0 && (tail.endsWith(".opds") || digits.length() == tail.length())) {
                    return digits.toString();
                }
            }
        }
        return null;
    }

    private static String httpGetString(String urlStr) throws IOException {
        return httpGetStringWithTimeout(urlStr, CONNECT_TIMEOUT_MS, READ_TIMEOUT_MS);
    }

    private static String httpGetStringWithTimeout(String urlStr, int connectTimeoutMs, int readTimeoutMs) throws IOException {
        byte[] bytes = httpGetBytes(urlStr, MAX_FEED_BYTES, connectTimeoutMs, readTimeoutMs);
        return new String(bytes, StandardCharsets.UTF_8);
    }

    private static byte[] httpGetBytes(String urlStr, int maxBytes) throws IOException {
        return httpGetBytes(urlStr, maxBytes, CONNECT_TIMEOUT_MS, READ_TIMEOUT_MS);
    }

    private static byte[] httpGetBytes(String urlStr, int maxBytes, int connectTimeoutMs, int readTimeoutMs) throws IOException {
        String currentUrl = urlStr;
        for (int redirect = 0; redirect < 6; redirect++) {
            validateExternalHttpUrl(currentUrl);
            URL url = new URL(currentUrl);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(connectTimeoutMs);
            conn.setReadTimeout(readTimeoutMs);
            conn.setRequestProperty("User-Agent", USER_AGENT);
            conn.setRequestProperty("Accept", "*/*");

            int code = conn.getResponseCode();
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.trim().isEmpty()) {
                    throw new IOException("Redirect without Location header");
                }
                currentUrl = resolveUrl(currentUrl, loc);
                continue;
            }

            if (code < 200 || code >= 300) {
                conn.disconnect();
                throw new IOException("Remote server returned HTTP " + code);
            }

            try (InputStream is = conn.getInputStream()) {
                return readAll(is, maxBytes);
            } finally {
                conn.disconnect();
            }
        }
        throw new IOException("Too many redirects");
    }

    private static byte[] readAll(InputStream is, int maxBytes) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream(32 * 1024);
        byte[] buf = new byte[16 * 1024];
        int total = 0;
        int n;
        while ((n = is.read(buf)) != -1) {
            total += n;
            if (total > maxBytes) {
                throw new IOException("File exceeds maximum allowed size");
            }
            out.write(buf, 0, n);
        }
        return out.toByteArray();
    }

    private static void validateExternalHttpUrl(String raw) throws IOException {
        if (raw == null || raw.trim().isEmpty()) {
            throw new IOException("Missing URL");
        }
        Uri uri = Uri.parse(raw.trim());
        String scheme = uri.getScheme();
        if (!"https".equalsIgnoreCase(scheme)) {
            throw new IOException("Only HTTPS URLs are supported for remote catalogs");
        }
        String host = uri.getHost();
        if (host == null || host.trim().isEmpty()) {
            throw new IOException("Invalid host in URL");
        }
        String lowerHost = host.trim().toLowerCase(Locale.US);
        if ("localhost".equals(lowerHost) || "127.0.0.1".equals(lowerHost) || "::1".equals(lowerHost)) {
            throw new IOException("Localhost URLs are not allowed for remote catalogs");
        }
        try {
            InetAddress[] addrs = InetAddress.getAllByName(lowerHost);
            if (addrs == null || addrs.length == 0) {
                throw new IOException("Unable to resolve host");
            }
            for (InetAddress addr : addrs) {
                if (!isPublicRoutableAddress(addr)) {
                    throw new IOException("Private or non-public network addresses are not allowed");
                }
            }
        } catch (IOException io) {
            throw io;
        } catch (Exception e) {
            throw new IOException("Could not validate remote host");
        }
    }

    private static boolean isPublicRoutableAddress(InetAddress addr) {
        if (addr == null
                || addr.isAnyLocalAddress()
                || addr.isLoopbackAddress()
                || addr.isLinkLocalAddress()
                || addr.isSiteLocalAddress()
                || addr.isMulticastAddress()) {
            return false;
        }
        byte[] raw = addr.getAddress();
        if (addr instanceof Inet4Address && raw.length == 4) {
            return isPublicIpv4(raw[0] & 0xFF, raw[1] & 0xFF, raw[2] & 0xFF);
        }
        if (addr instanceof Inet6Address && raw.length == 16) {
            int b0 = raw[0] & 0xFF;
            int b1 = raw[1] & 0xFF;
            // fc00::/7 Unique Local Addresses (ULA)
            if ((b0 & 0xFE) == 0xFC) return false;
            // fe80::/10 Link-Local & fec0::/10 Site-Local
            if (b0 == 0xFE && (b1 & 0xC0) == 0x80) return false;
            // IPv4-mapped IPv6 ::ffff:a.b.c.d
            boolean isV4Mapped = true;
            for (int i = 0; i < 10; i++) {
                if (raw[i] != 0) {
                    isV4Mapped = false;
                    break;
                }
            }
            if (isV4Mapped && (raw[10] & 0xFF) == 0xFF && (raw[11] & 0xFF) == 0xFF) {
                return isPublicIpv4(raw[12] & 0xFF, raw[13] & 0xFF, raw[14] & 0xFF);
            }
            return true;
        }
        return false;
    }

    private static boolean isPublicIpv4(int a, int b, int c) {
        if (a == 0) return false;                                 // 0.0.0.0/8
        if (a == 10) return false;                                // 10.0.0.0/8
        if (a == 100 && b >= 64 && b <= 127) return false;        // 100.64.0.0/10 CGNAT
        if (a == 127) return false;                               // 127.0.0.0/8 loopback
        if (a == 169 && b == 254) return false;                   // 169.254.0.0/16 link-local / cloud metadata
        if (a == 172 && b >= 16 && b <= 31) return false;         // 172.16.0.0/12
        if (a == 192 && b == 0 && (c == 0 || c == 2)) return false; // 192.0.0.0/24 & TEST-NET-1
        if (a == 192 && b == 168) return false;                   // 192.168.0.0/16
        if (a == 198 && (b == 18 || b == 19)) return false;       // 198.18.0.0/15 benchmark
        if (a == 198 && b == 51 && c == 100) return false;        // TEST-NET-2
        if (a == 203 && b == 0 && c == 113) return false;         // TEST-NET-3
        if (a >= 224) return false;                               // Multicast & reserved/broadcast
        return true;
    }

    private static String resolveUrl(String baseUrl, String href) {
        if (href == null || href.trim().isEmpty()) return null;
        try {
            return URI.create(baseUrl).resolve(href.trim()).toString();
        } catch (Exception e) {
            return href.trim();
        }
    }

    private static String urlEncode(String s) {
        try {
            return URLEncoder.encode(s, "UTF-8");
        } catch (Exception e) {
            return s;
        }
    }

    private static String formatGutenbergAuthor(String raw) {
        String trimmed = raw.trim();
        int comma = trimmed.indexOf(',');
        if (comma > 0 && comma < trimmed.length() - 1) {
            String last = trimmed.substring(0, comma).trim();
            String first = trimmed.substring(comma + 1).trim();
            if (!first.isEmpty() && !last.isEmpty()) {
                return first + " " + last;
            }
        }
        return trimmed;
    }

    private static String formatCount(int n) {
        if (n >= 1000000) return String.format(Locale.US, "%.1fM", n / 1000000.0);
        if (n >= 1000) return String.format(Locale.US, "%.1fK", n / 1000.0);
        return String.valueOf(n);
    }

    private static String stripHtmlTags(String html) {
        return html.replaceAll("<[^>]+>", " ").replaceAll("\\s+", " ").trim();
    }

    private static String guessExtension(String url, String fallback) {
        String low = url.toLowerCase(Locale.US);
        if (low.contains(".pdf")) return ".pdf";
        if (low.contains(".docx")) return ".docx";
        if (low.contains(".epub")) return ".epub";
        return fallback;
    }

    private static boolean looksLikeHtml(byte[] bytes) {
        int len = Math.min(bytes.length, 512);
        String head = new String(bytes, 0, len, StandardCharsets.UTF_8).trim().toLowerCase(Locale.US);
        return head.startsWith("<!doctype html")
                || head.startsWith("<html")
                || head.startsWith("<head")
                || (head.startsWith("<?xml") && (head.contains("<html") || head.contains("<!doctype html")));
    }

    private static String extractMetaRefreshUrl(byte[] htmlBytes, String baseUrl) {
        int len = Math.min(htmlBytes.length, 16384);
        String html = new String(htmlBytes, 0, len, StandardCharsets.UTF_8);
        java.util.regex.Pattern p = java.util.regex.Pattern.compile(
                "http-equiv\\s*=\\s*[\"']?refresh[\"']?[^>]*content\\s*=\\s*[\"'][^\"']*url\\s*=\\s*([^\"'\\s>]+)",
                java.util.regex.Pattern.CASE_INSENSITIVE
        );
        java.util.regex.Matcher m = p.matcher(html);
        if (m.find()) {
            String raw = m.group(1).replace("&amp;", "&");
            return resolveUrl(baseUrl, raw);
        }
        return null;
    }

    private static String sanitizeFilename(String input) {
        String cleaned = input.replaceAll("[^a-zA-Z0-9._ -]", "").trim();
        cleaned = cleaned.replaceAll("\\s+", "_");
        if (cleaned.length() > 64) cleaned = cleaned.substring(0, 64);
        return cleaned.isEmpty() ? "Book" : cleaned;
    }
}
