use std::path::PathBuf;
use std::sync::{mpsc, OnceLock};

use jni::JNIEnv;
use jni::objects::{JClass, JString};
use jni::sys::{jint, jstring};
use tokio::net::TcpListener;
use uuid::Uuid;

use crate::routes::build_router_with_token;
use crate::storage::LibraryStore;

static SERVER_PORT: OnceLock<u16> = OnceLock::new();
static SESSION_TOKEN: OnceLock<String> = OnceLock::new();

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_vellum_reader_VellumServer_startServer<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    data_dir: JString<'local>,
) -> jint {
    if let Some(&port) = SERVER_PORT.get() {
        return port as jint;
    }

    let data_dir_str: String = match env.get_string(&data_dir) {
        Ok(s) => s.into(),
        Err(_) => return -1,
    };

    // 256-bit cryptographically random per-launch token (gates all /api/* routes)
    let token = SESSION_TOKEN
        .get_or_init(|| format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple()))
        .clone();

    let (tx, rx) = mpsc::channel::<Result<u16, String>>();
    let data_path = PathBuf::from(data_dir_str);

    std::thread::spawn(move || {
        let rt = match tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
        {
            Ok(rt) => rt,
            Err(e) => {
                let _ = tx.send(Err(format!("Failed to start tokio runtime: {e}")));
                return;
            }
        };

        rt.block_on(async move {
            let store = match LibraryStore::init(&data_path).await {
                Ok(s) => s,
                Err(e) => {
                    let _ = tx.send(Err(format!("Failed to init library store: {e}")));
                    return;
                }
            };

            let listener = match TcpListener::bind("127.0.0.1:47291").await {
                Ok(l) => l,
                Err(_) => match TcpListener::bind("127.0.0.1:0").await {
                    Ok(l) => l,
                    Err(e) => {
                        let _ = tx.send(Err(format!("Failed to bind local server: {e}")));
                        return;
                    }
                },
            };

            let port = match listener.local_addr() {
                Ok(addr) => addr.port(),
                Err(e) => {
                    let _ = tx.send(Err(format!("Failed to read bound port: {e}")));
                    return;
                }
            };

            let _ = tx.send(Ok(port));

            let app = build_router_with_token(store, Some(token));
            let _ = axum::serve(listener, app).await;
        });
    });

    match rx.recv() {
        Ok(Ok(port)) => {
            let _ = SERVER_PORT.set(port);
            port as jint
        }
        _ => -1,
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_vellum_reader_VellumServer_getAuthToken<'local>(
    env: JNIEnv<'local>,
    _class: JClass<'local>,
) -> jstring {
    let tok = SESSION_TOKEN.get().map(|s| s.as_str()).unwrap_or("");
    match env.new_string(tok) {
        Ok(js) => js.into_raw(),
        Err(_) => std::ptr::null_mut(),
    }
}
