use std::path::PathBuf;
use std::sync::{mpsc, OnceLock};

use jni::JNIEnv;
use jni::objects::{JClass, JString};
use jni::sys::jint;
use tokio::net::TcpListener;

use crate::routes::build_router;
use crate::storage::LibraryStore;

static SERVER_PORT: OnceLock<u16> = OnceLock::new();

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

            let app = build_router(store);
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
