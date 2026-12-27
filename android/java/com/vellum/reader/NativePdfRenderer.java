package com.vellum.reader;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.pdf.PdfRenderer;
import android.os.ParcelFileDescriptor;
import android.util.LruCache;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

public final class NativePdfRenderer {
    private static final int MAX_MEASURED_PAGES = 1200;

    private final File booksRoot;
    private final File coversCacheDir;
    private final LruCache<String, byte[]> pageCache;

    private String openBookId;
    private ParcelFileDescriptor openPfd;
    private PdfRenderer openRenderer;
    private Bitmap scratchBitmap;

    private String cachedInfoBookId;
    private String cachedInfoJson;

    public NativePdfRenderer(File dataDir) {
        this.booksRoot = new File(dataDir, "books");
        this.coversCacheDir = new File(dataDir, "covers_cache");
        if (!this.coversCacheDir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            this.coversCacheDir.mkdirs();
        }

        // Allocate up to 24 MB (or 1/6 of VM heap) for instant page-cache hits
        long maxMemoryKb = Runtime.getRuntime().maxMemory() / 1024L;
        int cacheSizeKb = (int) Math.min(24 * 1024L, Math.max(8 * 1024L, maxMemoryKb / 6L));
        this.pageCache = new LruCache<String, byte[]>(cacheSizeKb) {
            @Override
            protected int sizeOf(String key, byte[] value) {
                return Math.max(1, (value.length + 1023) / 1024);
            }
        };
    }

    private static boolean isValidBookId(String bookId) {
        if (bookId == null || bookId.isEmpty() || bookId.length() > 128) {
            return false;
        }
        for (int i = 0; i < bookId.length(); i++) {
            char c = bookId.charAt(i);
            boolean ok = (c >= 'a' && c <= 'z')
                    || (c >= 'A' && c <= 'Z')
                    || (c >= '0' && c <= '9')
                    || c == '-' || c == '_';
            if (!ok) return false;
        }
        return true;
    }

    private PdfRenderer ensureOpenLocked(String bookId) throws IOException {
        if (!isValidBookId(bookId)) {
            throw new IOException("Invalid book ID");
        }
        if (openRenderer != null && bookId.equals(openBookId)) {
            return openRenderer;
        }
        closeLocked();

        File pdfFile = new File(new File(booksRoot, bookId), "original.pdf");
        if (!pdfFile.isFile()) {
            throw new IOException("PDF file not found");
        }

        ParcelFileDescriptor pfd = ParcelFileDescriptor.open(pdfFile, ParcelFileDescriptor.MODE_READ_ONLY);
        try {
            PdfRenderer renderer = new PdfRenderer(pfd);
            this.openBookId = bookId;
            this.openPfd = pfd;
            this.openRenderer = renderer;
            return renderer;
        } catch (Exception e) {
            try {
                pfd.close();
            } catch (IOException ignored) {
            }
            if (e instanceof IOException) {
                throw (IOException) e;
            }
            throw new IOException("Unable to open PDF", e);
        }
    }

    public synchronized String getInfoJson(String bookId) throws IOException {
        if (!isValidBookId(bookId)) {
            throw new IOException("Invalid book ID");
        }
        if (bookId.equals(cachedInfoBookId) && cachedInfoJson != null) {
            return cachedInfoJson;
        }

        // Fast disk-cache hit for large PDFs across app restarts (invalidated by file size + mtime)
        File pdfFile = new File(new File(booksRoot, bookId), "original.pdf");
        String fileSig = pdfFile.isFile() ? (pdfFile.length() + ":" + pdfFile.lastModified()) : "";
        File infoCacheFile = new File(coversCacheDir, bookId + ".info.json");
        if (!fileSig.isEmpty() && infoCacheFile.isFile() && infoCacheFile.length() > 0) {
            byte[] rawBytes = readFileBytes(infoCacheFile);
            if (rawBytes != null) {
                String raw = new String(rawBytes, StandardCharsets.UTF_8);
                int nl = raw.indexOf('\n');
                if (nl > 0 && fileSig.equals(raw.substring(0, nl))) {
                    String cachedJson = raw.substring(nl + 1);
                    if (cachedJson.startsWith("{")) {
                        cachedInfoBookId = bookId;
                        cachedInfoJson = cachedJson;
                        return cachedJson;
                    }
                }
            }
        }

        PdfRenderer renderer = ensureOpenLocked(bookId);
        int pageCount = renderer.getPageCount();
        float defaultRatio = 1.414f;

        int measureCount = Math.min(pageCount, MAX_MEASURED_PAGES);
        StringBuilder sb = new StringBuilder(64 + measureCount * 7);
        sb.append("{\"page_count\":").append(pageCount).append(",\"ratios\":[");

        for (int i = 0; i < measureCount; i++) {
            float ratio = defaultRatio;
            PdfRenderer.Page page = renderer.openPage(i);
            try {
                int w = page.getWidth();
                int h = page.getHeight();
                if (w > 0 && h > 0) {
                    ratio = Math.max(0.25f, Math.min(4.0f, (float) h / (float) w));
                    if (i == 0) {
                        defaultRatio = ratio;
                    }
                }
            } finally {
                page.close();
            }
            if (i > 0) {
                sb.append(',');
            }
            sb.append(String.format(Locale.US, "%.3f", ratio));
        }

        sb.append("],\"aspect_ratio\":")
                .append(String.format(Locale.US, "%.4f", defaultRatio))
                .append('}');

        String json = sb.toString();
        cachedInfoBookId = bookId;
        cachedInfoJson = json;
        if (!fileSig.isEmpty()) {
            try (FileOutputStream fos = new FileOutputStream(infoCacheFile)) {
                fos.write((fileSig + "\n" + json).getBytes(StandardCharsets.UTF_8));
            } catch (IOException ignored) {
            }
        }
        return json;
    }

    public byte[] renderPageJpeg(String bookId, int pageIndex, int requestedWidthPx) throws IOException {
        return renderPageJpeg(bookId, pageIndex, requestedWidthPx, false);
    }

    public byte[] renderPageJpeg(
            String bookId,
            int pageIndex,
            int requestedWidthPx,
            boolean cropMargins
    ) throws IOException {
        if (!isValidBookId(bookId)) {
            throw new IOException("Invalid book ID");
        }

        boolean isCoverThumb = (pageIndex == 0 && requestedWidthPx <= 360 && !cropMargins);
        int widthPx;
        if (isCoverThumb) {
            widthPx = Math.max(180, Math.min(360, requestedWidthPx));
        } else {
            int clamped = Math.max(360, Math.min(2640, requestedWidthPx));
            // Bucketize widths in 120px increments for high memory-cache hit rates
            widthPx = Math.max(360, Math.min(2640, ((clamped + 60) / 120) * 120));
        }

        String cacheKey = bookId + ":" + pageIndex + ":" + widthPx + ":" + (cropMargins ? 1 : 0);
        byte[] memCached = pageCache.get(cacheKey);
        if (memCached != null && memCached.length > 0) {
            return memCached;
        }

        File cachedCover = isCoverThumb ? new File(coversCacheDir, bookId + ".jpg") : null;
        if (cachedCover != null && cachedCover.isFile() && cachedCover.length() > 0) {
            byte[] cached = readFileBytes(cachedCover);
            if (cached != null && cached.length > 0) {
                pageCache.put(cacheKey, cached);
                return cached;
            }
        }

        byte[] rendered;
        synchronized (this) {
            // Re-check cache after acquiring lock in case an identical request just finished
            byte[] raced = pageCache.get(cacheKey);
            if (raced != null && raced.length > 0) {
                return raced;
            }

            PdfRenderer renderer = ensureOpenLocked(bookId);
            int pageCount = renderer.getPageCount();
            if (pageIndex < 0 || pageIndex >= pageCount) {
                throw new IOException("Page index out of range");
            }

            int renderW = cropMargins ? Math.min(2640, Math.round(widthPx * 1.15f)) : widthPx;
            PdfRenderer.Page page = renderer.openPage(pageIndex);
            Bitmap cropped = null;
            try {
                int pw = Math.max(1, page.getWidth());
                int ph = Math.max(1, page.getHeight());
                int renderH = Math.max(1, Math.round(renderW * ((float) ph / (float) pw)));
                if (renderH > 4096) {
                    float scale = 4096f / renderH;
                    renderH = 4096;
                    renderW = Math.max(1, Math.round(renderW * scale));
                }

                Bitmap target = acquireScratchBitmapLocked(renderW, renderH);
                Canvas canvas = new Canvas(target);
                canvas.drawColor(Color.WHITE);
                page.render(target, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY);

                Bitmap toEncode = target;
                if (cropMargins) {
                    cropped = autoCropWhiteMargins(target);
                    if (cropped != null) {
                        toEncode = cropped;
                    }
                }

                int quality = isCoverThumb ? 84 : (widthPx >= 1800 ? 85 : 88);
                ByteArrayOutputStream out = new ByteArrayOutputStream(isCoverThumb ? 24 * 1024 : 72 * 1024);
                toEncode.compress(Bitmap.CompressFormat.JPEG, quality, out);
                rendered = out.toByteArray();
            } finally {
                page.close();
                if (cropped != null && !cropped.isRecycled()) {
                    cropped.recycle();
                }
            }
        }

        if (rendered.length > 0) {
            pageCache.put(cacheKey, rendered);
            if (cachedCover != null) {
                try (FileOutputStream fos = new FileOutputStream(cachedCover)) {
                    fos.write(rendered);
                } catch (IOException ignored) {
                }
            }
        }
        return rendered;
    }

    private Bitmap acquireScratchBitmapLocked(int width, int height) {
        if (scratchBitmap != null && !scratchBitmap.isRecycled()) {
            if (scratchBitmap.getWidth() == width && scratchBitmap.getHeight() == height) {
                return scratchBitmap;
            }
            scratchBitmap.recycle();
            scratchBitmap = null;
        }
        scratchBitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
        return scratchBitmap;
    }

    /**
     * Fast low-memory white-margin detector (scans ~300 sampled rows using a single-row buffer).
     * Returns a cropped copy if meaningful margins exist, or null to keep the original page.
     */
    private static Bitmap autoCropWhiteMargins(Bitmap src) {
        int w = src.getWidth();
        int h = src.getHeight();
        if (w < 120 || h < 120) {
            return null;
        }

        int stepY = Math.max(2, h / 320);
        int stepX = Math.max(2, w / 240);
        int[] rowBuf = new int[w];

        int minX = w;
        int maxX = -1;
        int minY = h;
        int maxY = -1;

        for (int y = 0; y < h; y += stepY) {
            src.getPixels(rowBuf, 0, w, 0, y, w, 1);
            int rowMinX = -1;
            int rowMaxX = -1;
            for (int x = 0; x < w; x += stepX) {
                int c = rowBuf[x];
                int r = (c >> 16) & 0xFF;
                int g = (c >> 8) & 0xFF;
                int b = c & 0xFF;
                if (r < 242 || g < 242 || b < 242) {
                    if (rowMinX == -1) {
                        rowMinX = x;
                    }
                    rowMaxX = x;
                }
            }
            if (rowMinX != -1) {
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
                if (rowMinX < minX) minX = rowMinX;
                if (rowMaxX > maxX) maxX = rowMaxX;
            }
        }

        if (maxX <= minX || maxY <= minY) {
            return null;
        }

        int padX = Math.max(stepX * 2, Math.round(w * 0.026f));
        int padY = Math.max(stepY * 2, Math.round(h * 0.022f));
        int left = Math.max(0, minX - padX);
        int right = Math.min(w, maxX + padX);
        int top = Math.max(0, minY - padY);
        int bottom = Math.min(h, maxY + padY);

        int cropW = right - left;
        int cropH = bottom - top;

        // Guard against cropping mostly-blank / title-only pages into weird slivers
        if (cropW < w * 0.30f || cropH < h * 0.18f) {
            return null;
        }
        // Skip cropping if margins are already tight
        if (cropW >= w * 0.94f && cropH >= h * 0.94f) {
            return null;
        }

        return Bitmap.createBitmap(src, left, top, cropW, cropH);
    }

    private static byte[] readFileBytes(File f) {
        try (FileInputStream fis = new FileInputStream(f);
             ByteArrayOutputStream out = new ByteArrayOutputStream((int) Math.min(f.length(), 128 * 1024))) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = fis.read(buf)) != -1) {
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        } catch (IOException e) {
            return null;
        }
    }

    private void closeLocked() {
        if (openRenderer != null) {
            try {
                openRenderer.close();
            } catch (Exception ignored) {
            }
            openRenderer = null;
        }
        if (openPfd != null) {
            try {
                openPfd.close();
            } catch (IOException ignored) {
            }
            openPfd = null;
        }
        if (scratchBitmap != null && !scratchBitmap.isRecycled()) {
            scratchBitmap.recycle();
            scratchBitmap = null;
        }
        openBookId = null;
        cachedInfoBookId = null;
        cachedInfoJson = null;
    }

    public void trimMemory() {
        pageCache.evictAll();
    }

    public synchronized void close() {
        pageCache.evictAll();
        closeLocked();
    }
}
