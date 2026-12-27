package com.vellum.reader;

public final class VellumServer {
    static {
        System.loadLibrary("vellum_reader");
    }

    private VellumServer() {}

    /**
     * Starts the embedded Rust Axum server on 127.0.0.1 (or returns the already-bound port).
     * Returns the bound TCP port (> 0), or -1 on error.
     */
    public static native int startServer(String dataDir);

    /**
     * Returns the per-launch 256-bit authentication token required for all /api/* endpoints.
     */
    public static native String getAuthToken();
}
