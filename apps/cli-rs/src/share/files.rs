//! `whk share <folder or file>`: whk answers the edge's streams itself, so no
//! server runs and nothing listens on this machine.
//!
//! The link is public, so every request is judged by the file's real path
//! (symlinks resolved): inside the shared folder, nothing hidden on the way
//! (`.env`, `.git`), and a type web pages are made of ([`content_type`]), which
//! includes any `.js` and `.json` in the folder.

use std::convert::Infallible;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use anyhow::Result;
use http_body_util::Full;
use hyper::body::{Bytes, Incoming};
use hyper::header::{CACHE_CONTROL, CONTENT_TYPE, LOCATION};
use hyper::{Request, Response, StatusCode, Uri};
use hyper_util::rt::TokioIo;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use tokio::io::{AsyncRead, AsyncWrite};

use super::usage;

/// The most the edge passes on (`MAX_RESPONSE` in apps/edge-rs/src/content.rs).
const MAX_FILE: u64 = 50 * 1024 * 1024;

/// The most entries a folder's list shows.
const MAX_LISTED: usize = 1000;

const NAME: &AsciiSet = &NON_ALPHANUMERIC.remove(b'.').remove(b'-').remove(b'_');

/// A shared folder or a single file, by its real path.
#[derive(Debug)]
pub struct Files(PathBuf);

impl Files {
    pub fn open(target: &str) -> Result<Self> {
        let root = Path::new(target)
            .canonicalize()
            .map_err(|e| usage(format!("Could not open {target}: {e}")))?;
        let home = dirs::home_dir().and_then(|h| h.canonicalize().ok());
        if root.parent().is_none() || home.is_some_and(|h| h.starts_with(&root)) {
            return Err(usage(format!(
                "{target} is a whole disk or holds your home folder, and anyone with the link could open its files. Share a folder with only what people should see."
            )));
        }
        if !root.is_dir() && content_type(&root).is_none() {
            return Err(usage(format!(
                "{target} is not a file a preview shows. Give an HTML file, or the folder it is in."
            )));
        }
        Ok(Self(root))
    }

    /// The real path of what a visitor asked for, if they may have it.
    fn find(&self, path: &str) -> Option<PathBuf> {
        if self.0.is_file() {
            return (path == "/").then(|| self.0.clone());
        }
        let name = percent_decode_str(path.trim_start_matches('/'))
            .decode_utf8()
            .ok()?;
        // Before the disk is asked: on Windows, looking up `\\host\x` calls
        // that host.
        let plain = |c| matches!(c, Component::Normal(_));
        if !Path::new(&*name).components().all(plain) {
            return None;
        }
        self.visible(&self.0.join(&*name))
    }

    fn visible(&self, path: &Path) -> Option<PathBuf> {
        let real = path.canonicalize().ok()?;
        let below = real.strip_prefix(&self.0).ok()?;
        let hidden = below
            .components()
            .any(|c| c.as_os_str().to_string_lossy().starts_with('.'));
        (!hidden).then_some(real)
    }

    fn answer(&self, uri: &Uri) -> Response<Full<Bytes>> {
        let path = uri.path();
        let Some(found) = self.find(path) else {
            return nothing();
        };
        if !found.is_dir() {
            return file(&found);
        }
        // A page's relative links need the slash.
        if !path.ends_with('/') {
            let last = path.rsplit('/').next().unwrap_or_default();
            let query = uri.query().map(|q| format!("?{q}")).unwrap_or_default();
            return Response::builder()
                .status(StatusCode::FOUND)
                .header(LOCATION, format!("./{last}/{query}"))
                .body(Full::default())
                .expect("a request path is a header value");
        }
        match self.visible(&found.join("index.html")) {
            Some(index) => file(&index),
            None => reply(StatusCode::OK, HTML, self.list(&found)),
        }
    }

    /// A folder without an index page: its folders and pages.
    fn list(&self, dir: &Path) -> String {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().into_string().ok()?;
                let real = (!name.starts_with('.')).then(|| self.visible(&entry.path()))??;
                if real.is_dir() {
                    Some(name + "/")
                } else {
                    (content_type(&real) == Some(HTML)).then_some(name)
                }
            })
            .collect();
        names.sort();
        let more = if names.len() > MAX_LISTED {
            names.truncate(MAX_LISTED);
            format!("<p>Only the first {MAX_LISTED} are listed.</p>")
        } else {
            String::new()
        };
        let items: String = names
            .iter()
            .map(|name| {
                let slash = if name.ends_with('/') { "/" } else { "" };
                let href = utf8_percent_encode(name.trim_end_matches('/'), NAME);
                let text = name.replace('&', "&amp;").replace('<', "&lt;");
                format!("<li><a href=\"./{href}{slash}\">{text}</a>")
            })
            .collect();
        let title = if items.is_empty() {
            "No pages here yet"
        } else {
            "Pages"
        };
        format!(
            "<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content=\"width=device-width\"><title>{title}</title><style>:root{{color-scheme:light dark;font:17px/2 system-ui}}body{{max-width:40rem;margin:3rem auto;padding:0 1rem}}</style><h1>{title}</h1><ul>{items}</ul>{more}"
        )
    }
}

/// Answers one of the edge's streams from the files.
pub async fn serve<S>(stream: S, files: Arc<Files>)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let service = hyper::service::service_fn(move |request: Request<Incoming>| {
        let files = files.clone();
        async move {
            let answer = tokio::task::spawn_blocking(move || files.answer(request.uri())).await;
            Ok::<_, Infallible>(answer.unwrap_or_else(|_| nothing()))
        }
    });
    // An error is a visitor who left.
    let _ = hyper::server::conn::http1::Builder::new()
        .serve_connection(TokioIo::new(stream), service)
        .await;
}

fn file(path: &Path) -> Response<Full<Bytes>> {
    let fits = path
        .metadata()
        .is_ok_and(|m| m.is_file() && m.len() <= MAX_FILE);
    match content_type(path).filter(|_| fits) {
        Some(kind) => match std::fs::read(path) {
            Ok(bytes) => reply(StatusCode::OK, kind, bytes),
            Err(_) => nothing(),
        },
        None => nothing(),
    }
}

fn nothing() -> Response<Full<Bytes>> {
    reply(
        StatusCode::NOT_FOUND,
        HTML,
        "<!doctype html><title>Not found</title><h1>Not found</h1><p>Nothing at this address is shared.</p>",
    )
}

fn reply(status: StatusCode, kind: &str, body: impl Into<Bytes>) -> Response<Full<Bytes>> {
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, kind)
        // An edit shows on reload.
        .header(CACHE_CONTROL, "no-cache")
        .body(Full::new(body.into()))
        .expect("fixed header values")
}

const HTML: &str = "text/html; charset=utf-8";

/// The type of a file web pages are made of; `None` is never sent.
fn content_type(path: &Path) -> Option<&'static str> {
    Some(
        match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
            "html" | "htm" => HTML,
            "css" => "text/css; charset=utf-8",
            // JSX for pages that compile it in the browser.
            "js" | "mjs" | "jsx" => "text/javascript; charset=utf-8",
            "json" => "application/json",
            "svg" => "image/svg+xml",
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "avif" => "image/avif",
            "ico" => "image/x-icon",
            "woff" => "font/woff",
            "woff2" => "font/woff2",
            "ttf" => "font/ttf",
            "otf" => "font/otf",
            _ => return None,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status(files: &Files, path: &str) -> u16 {
        files.answer(&path.parse().unwrap()).status().as_u16()
    }

    /// A folder to share, beside a file that is not in it.
    fn folder() -> (PathBuf, Files) {
        let dir = std::env::temp_dir().join(format!("whk-files-{:x}", rand::random::<u64>()));
        let root = dir.join("mockups");
        std::fs::create_dir_all(root.join("a b")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        for name in [
            "one.html",
            "a b/index.html",
            "app.css",
            ".env",
            ".git/x.html",
            "id.pem",
        ] {
            std::fs::write(root.join(name), name).unwrap();
        }
        std::fs::write(dir.join("outside.html"), "secret").unwrap();
        let files = Files::open(root.to_str().unwrap()).unwrap();
        (dir, files)
    }

    #[test]
    fn a_folder_serves_its_web_files_and_nothing_else() {
        let (dir, files) = folder();
        for path in ["/", "/one.html", "/app.css", "/a%20b/", "//one.html"] {
            assert_eq!(status(&files, path), 200, "{path}");
        }
        for path in [
            "/.env",
            "/%2eenv",
            "/.git/",
            "/.git/x.html",
            "/id.pem",
            "/../outside.html",
            "/%2e%2e/outside.html",
            "/..%2foutside.html",
            "/a%20b/../../outside.html",
            "/%2fetc/hosts",
            "/one.html%00",
            "/missing.html",
        ] {
            assert_eq!(status(&files, path), 404, "{path}");
        }
        let absolute = format!("/%2f{}", dir.join("outside.html").display());
        assert_eq!(status(&files, &absolute), 404);

        let slash = files.answer(&"/a%20b?tab=2".parse().unwrap());
        assert_eq!(slash.headers()[LOCATION], "./a%20b/?tab=2");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_reaches_only_what_the_link_may_show() {
        let (dir, files) = folder();
        let link = |to: &str, name: &str| {
            std::os::unix::fs::symlink(files.0.join(to), files.0.join(name)).unwrap();
        };
        link("../outside.html", "out.html");
        link("..", "up");
        link(".env", "env.html");
        link("one.html", "in.html");
        for path in ["/out.html", "/up/", "/up/outside.html", "/env.html"] {
            assert_eq!(status(&files, path), 404, "{path}");
        }
        assert_eq!(status(&files, "/in.html"), 200);
        let list = files.list(&files.0);
        assert!(
            list.contains("in.html") && !list.contains("out.html"),
            "{list}"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_folder_without_an_index_lists_its_pages() {
        let (dir, files) = folder();
        std::fs::write(files.0.join("<b> #2.html"), "").unwrap();
        let list = files.list(&files.0);
        assert!(
            list.contains("<a href=\"./one.html\">one.html</a>"),
            "{list}"
        );
        assert!(list.contains("<a href=\"./a%20b/\">a b/</a>"), "{list}");
        assert!(
            list.contains("<a href=\"./%3Cb%3E%20%232.html\">&lt;b> #2.html</a>"),
            "{list}"
        );
        for hidden in [".env", ".git", "id.pem", "app.css"] {
            assert!(!list.contains(hidden), "{list}");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_single_file_is_shared_alone() {
        let (dir, files) = folder();
        let one = Files::open(files.0.join("one.html").to_str().unwrap()).unwrap();
        assert_eq!(status(&one, "/"), 200);
        assert_eq!(status(&one, "/app.css"), 404);
        assert!(Files::open(files.0.join("id.pem").to_str().unwrap()).is_err());
        assert!(Files::open("/").is_err());
        assert!(Files::open(dirs::home_dir().unwrap().to_str().unwrap()).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
