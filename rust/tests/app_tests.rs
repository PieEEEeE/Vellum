use std::io::Write;
use std::path::PathBuf;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::Request;
use lopdf::content::{Content, Operation};
use lopdf::{Document, Object, Stream, dictionary};
use tower::ServiceExt;
use uuid::Uuid;
use zip::write::SimpleFileOptions;

use vellum_reader::models::{BookFormat, ContentBlock};
use vellum_reader::parsers::parse_document;
use vellum_reader::routes::{build_router, build_router_with_token};
use vellum_reader::storage::LibraryStore;

fn build_sample_docx() -> Vec<u8> {
    let mut buf = std::io::Cursor::new(Vec::new());
    {
        let mut zip = zip::ZipWriter::new(&mut buf);
        let opts = SimpleFileOptions::default();

        zip.start_file("docProps/core.xml", opts).unwrap();
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
  xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:title>The Rustacean Odyssey</dc:title>
  <dc:creator>Ada Lovelace</dc:creator>
</cp:coreProperties>"#,
        )
        .unwrap();

        zip.start_file("word/numbering.xml", opts).unwrap();
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="1">
    <w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl>
  </w:abstractNum>
  <w:abstractNum w:abstractNumId="2">
    <w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="2"/></w:num>
</w:numbering>"#,
        )
        .unwrap();

        zip.start_file("word/document.xml", opts).unwrap();
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>Chapter One: Beginnings</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">Hello </w:t></w:r>
      <w:r><w:rPr><w:b/></w:rPr><w:t>bold</w:t></w:r>
      <w:r><w:t xml:space="preserve"> and </w:t></w:r>
      <w:r><w:rPr><w:i/></w:rPr><w:t>italic</w:t></w:r>
      <w:r><w:t xml:space="preserve"> world.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Quote"/></w:pPr>
      <w:r><w:t>Books are a uniquely portable magic.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r><w:t>First bullet</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r><w:t>Second bullet</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>Chapter Two: Tables</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Term</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Meaning</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Vellum</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Fine parchment</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>"#,
        )
        .unwrap();

        zip.finish().unwrap();
    }
    buf.into_inner()
}

fn build_sample_pdf() -> Vec<u8> {
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
    });
    let resources_id = doc.add_object(dictionary! {
        "Font" => dictionary! {
            "F1" => font_id,
        },
    });

    let make_page = |doc: &mut Document, text: &str| {
        let content = Content {
            operations: vec![
                Operation::new("BT", vec![]),
                Operation::new("Tf", vec!["F1".into(), 12.into()]),
                Operation::new("Td", vec![72.into(), 720.into()]),
                Operation::new("Tj", vec![Object::string_literal(text)]),
                Operation::new("ET", vec![]),
            ],
        };
        let content_id = doc.add_object(Stream::new(dictionary! {}, content.encode().unwrap()));
        doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "Contents" => content_id,
        })
    };

    let p1 = make_page(&mut doc, "Chapter 1: Dawn on the Horizon");
    let p2 = make_page(&mut doc, "Second page narrative continues smoothly.");

    let pages = dictionary! {
        "Type" => "Pages",
        "Kids" => vec![p1.into(), p2.into()],
        "Count" => 2,
        "Resources" => resources_id,
        "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
    };
    doc.objects.insert(pages_id, Object::Dictionary(pages));

    let catalog_id = doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    });
    let info_id = doc.add_object(dictionary! {
        "Title" => Object::string_literal("Solaris Field Notes"),
        "Author" => Object::string_literal("Jules Verne"),
    });
    doc.trailer.set("Root", catalog_id);
    doc.trailer.set("Info", info_id);

    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    out
}

#[test]
fn parses_docx_structure_and_metadata() {
    let bytes = build_sample_docx();
    let book = parse_document("test-id", "odyssey.docx", BookFormat::Docx, &bytes).unwrap();

    assert_eq!(book.title, "The Rustacean Odyssey");
    assert_eq!(book.author, "Ada Lovelace");
    assert_eq!(book.format, BookFormat::Docx);
    assert!(book.has_extracted_text);
    assert_eq!(book.chapters.len(), 2);
    assert_eq!(book.toc.len(), 2);
    assert_eq!(book.chapters[0].title, "Chapter One: Beginnings");
    assert_eq!(book.chapters[1].title, "Chapter Two: Tables");

    // Verify rich spans and merged list in chapter 1
    let ch1_blocks = &book.chapters[0].blocks;
    assert!(matches!(ch1_blocks[0], ContentBlock::Heading { level: 1, .. }));
    if let ContentBlock::Paragraph { spans } = &ch1_blocks[1] {
        assert!(spans.iter().any(|s| s.bold && s.text == "bold"));
        assert!(spans.iter().any(|s| s.italic && s.text == "italic"));
    } else {
        panic!("Expected paragraph block");
    }
    assert!(matches!(ch1_blocks[2], ContentBlock::Blockquote { .. }));
    if let ContentBlock::List { ordered, items } = &ch1_blocks[3] {
        assert!(!ordered);
        assert_eq!(items.len(), 2);
    } else {
        panic!("Expected unordered list block");
    }

    // Verify table in chapter 2
    assert!(matches!(
        &book.chapters[1].blocks[1],
        ContentBlock::Table { rows } if rows.len() == 2 && rows[1][0] == "Vellum"
    ));
}

#[test]
fn parses_pdf_pages_and_metadata() {
    let bytes = build_sample_pdf();
    let book = parse_document("pdf-id", "solaris.pdf", BookFormat::Pdf, &bytes).unwrap();

    assert_eq!(book.title, "Solaris Field Notes");
    assert_eq!(book.author, "Jules Verne");
    assert_eq!(book.format, BookFormat::Pdf);
    assert_eq!(book.page_count, Some(2));
    assert_eq!(book.chapters.len(), 2);
    assert!(book.has_extracted_text);
    assert!(book.word_count >= 8);
}

fn build_sample_epub() -> Vec<u8> {
    let mut buf = std::io::Cursor::new(Vec::new());
    {
        let mut zip = zip::ZipWriter::new(&mut buf);
        let opts = SimpleFileOptions::default();

        zip.start_file("mimetype", opts).unwrap();
        zip.write_all(b"application/epub+zip").unwrap();

        zip.start_file("META-INF/container.xml", opts).unwrap();
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#,
        )
        .unwrap();

        zip.start_file("OEBPS/content.opf", opts).unwrap();
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="BookId">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Tales of the Archipelago</dc:title>
    <dc:creator>Ursula Le Guin</dc:creator>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>"#,
        )
        .unwrap();

        zip.start_file("OEBPS/toc.ncx", opts).unwrap();
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <navMap>
    <navPoint id="n1" playOrder="1">
      <navLabel><text>Part I: The Sea</text></navLabel>
      <content src="text/ch1.xhtml"/>
    </navPoint>
    <navPoint id="n2" playOrder="2">
      <navLabel><text>Part II: The Lantern</text></navLabel>
      <content src="text/ch2.xhtml"/>
    </navPoint>
  </navMap>
</ncx>"#,
        )
        .unwrap();

        zip.start_file("OEBPS/text/ch1.xhtml", opts).unwrap();
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter 1</title><style>body { color: black; }</style></head>
  <body>
    <h1>The Open Sea</h1>
    <p>Waves rolled gently &mdash; <b>deep</b> and <em>endless</em>.</p>
    <blockquote>Listen to the tide.</blockquote>
    <ul><li>Compass</li><li>Map</li></ul>
  </body>
</html>"#,
        )
        .unwrap();

        zip.start_file("OEBPS/text/ch2.xhtml", opts).unwrap();
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter 2</title></head>
  <body>
    <p>A warm lantern glowed on the shore.</p>
  </body>
</html>"#,
        )
        .unwrap();

        zip.finish().unwrap();
    }
    buf.into_inner()
}

#[test]
fn parses_epub_spine_ncx_and_xhtml() {
    let bytes = build_sample_epub();
    let book = parse_document("epub-id", "archipelago.epub", BookFormat::Epub, &bytes).unwrap();

    assert_eq!(book.title, "Tales of the Archipelago");
    assert_eq!(book.author, "Ursula Le Guin");
    assert_eq!(book.format, BookFormat::Epub);
    assert!(book.has_extracted_text);
    assert_eq!(book.chapters.len(), 2);
    assert_eq!(book.chapters[0].title, "Part I: The Sea");
    assert_eq!(book.chapters[1].title, "Part II: The Lantern");
    assert_eq!(book.toc.len(), 2);

    let ch1 = &book.chapters[0].blocks;
    assert!(matches!(&ch1[0], ContentBlock::Heading { level: 1, text, .. } if text == "The Open Sea"));
    if let ContentBlock::Paragraph { spans } = &ch1[1] {
        assert!(spans.iter().any(|s| s.text.contains('—')));
        assert!(spans.iter().any(|s| s.bold && s.text == "deep"));
        assert!(spans.iter().any(|s| s.italic && s.text == "endless"));
    } else {
        panic!("Expected paragraph block in EPUB chapter 1");
    }
    assert!(matches!(&ch1[2], ContentBlock::Blockquote { .. }));
    assert!(matches!(&ch1[3], ContentBlock::List { ordered: false, items } if items.len() == 2));
}

#[test]
fn parses_docx_with_backslash_entries_and_pdf_td_linebreaks() {
    // 1. DOCX with Windows-style backslash entry names
    let mut buf = std::io::Cursor::new(Vec::new());
    {
        let mut zip = zip::ZipWriter::new(&mut buf);
        let opts = SimpleFileOptions::default();
        zip.start_file("word\\document.xml", opts).unwrap();
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Windows Zip Heading</w:t></w:r></w:p>
    <w:p><w:r><w:t>Body text works.</w:t></w:r></w:p>
  </w:body>
</w:document>"#,
        )
        .unwrap();
        zip.finish().unwrap();
    }
    let docx = parse_document("bs-docx", "backslash.docx", BookFormat::Docx, &buf.into_inner()).unwrap();
    assert_eq!(docx.chapters[0].title, "Windows Zip Heading");
    assert!(docx.has_extracted_text);

    // 2. PDF with Td vertical positioning separating heading and body
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
    });
    let resources_id = doc.add_object(dictionary! {
        "Font" => dictionary! { "F1" => font_id },
    });
    let content = Content {
        operations: vec![
            Operation::new("BT", vec![]),
            Operation::new("Tf", vec!["F1".into(), 14.into()]),
            Operation::new("Td", vec![72.into(), 720.into()]),
            Operation::new("Tj", vec![Object::string_literal("Chapter 1: Northern Stars")]),
            Operation::new("Td", vec![0.into(), (-30).into()]),
            Operation::new("Tf", vec!["F1".into(), 12.into()]),
            Operation::new("Tj", vec![Object::string_literal("Stargazing begins cleanly.")]),
            Operation::new("ET", vec![]),
        ],
    };
    let content_id = doc.add_object(Stream::new(dictionary! {}, content.encode().unwrap()));
    let page_id = doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "Contents" => content_id,
    });
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => vec![page_id.into()],
            "Count" => 1,
            "Resources" => resources_id,
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        }),
    );
    let catalog_id = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
    doc.trailer.set("Root", catalog_id);
    let mut pdf_bytes = Vec::new();
    doc.save_to(&mut pdf_bytes).unwrap();

    let pdf = parse_document("td-pdf", "td.pdf", BookFormat::Pdf, &pdf_bytes).unwrap();
    assert_eq!(pdf.chapters[0].blocks.len(), 2);
    assert!(matches!(
        &pdf.chapters[0].blocks[0],
        ContentBlock::Heading { text, .. } if text == "Chapter 1: Northern Stars"
    ));
}

struct TempDirGuard(PathBuf);
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn send_router_req(app: &mut Router, req: Request<Body>) -> (u16, String) {
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status().as_u16();
    let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
    (status, String::from_utf8_lossy(&bytes).to_string())
}

#[tokio::test]
async fn end_to_end_upload_read_progress_bookmarks_and_delete() {
    let temp_dir = std::env::temp_dir().join(format!("vellum_test_{}", Uuid::new_v4()));
    let _guard = TempDirGuard(temp_dir.clone());

    let store = LibraryStore::init(&temp_dir).await.unwrap();
    let mut app = build_router(store);

    // 1. Check HTML, CSS, JS & health
    let (status, html) = send_router_req(
        &mut app,
        Request::builder().uri("/").body(Body::empty()).unwrap(),
    )
    .await;
    assert_eq!(status, 200);
    assert!(html.contains("Vellum"));

    let (status, css) = send_router_req(
        &mut app,
        Request::builder().uri("/styles.css").body(Body::empty()).unwrap(),
    )
    .await;
    assert_eq!(status, 200);
    assert!(css.contains("[data-theme=\"dark\"]"));

    let (status, health) = send_router_req(
        &mut app,
        Request::builder()
            .uri("/api/health")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200);
    assert!(health.contains("\"status\":\"ok\""));

    // 2. Reject unsupported format
    let boundary = "----VellumTestBoundary";
    let bad_body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"notes.txt\"\r\nContent-Type: text/plain\r\n\r\nhello\r\n--{boundary}--\r\n"
    )
    .into_bytes();
    let bad_req = Request::builder()
        .method("POST")
        .uri("/api/books/upload")
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(Body::from(bad_body))
        .unwrap();
    let (status, err_body) = send_router_req(&mut app, bad_req).await;
    assert_eq!(status, 415);
    assert!(err_body.contains("Unsupported file type"));

    // 3. Upload DOCX book
    let docx_bytes = build_sample_docx();
    let mut body = Vec::new();
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"odyssey.docx\"\r\nContent-Type: application/vnd.openxmlformats-officedocument.wordprocessingml.document\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(&docx_bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let req = Request::builder()
        .method("POST")
        .uri("/api/books/upload")
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(Body::from(body))
        .unwrap();
    let (status, upload_json) = send_router_req(&mut app, req).await;
    assert_eq!(status, 201);
    let parsed: serde_json::Value = serde_json::from_str(&upload_json).unwrap();
    let book_id = parsed["books"][0]["id"].as_str().unwrap().to_string();
    assert_eq!(parsed["books"][0]["title"], "The Rustacean Odyssey");

    // 4. Upload PDF book
    let pdf_bytes = build_sample_pdf();
    let mut pdf_body = Vec::new();
    pdf_body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"solaris.pdf\"\r\nContent-Type: application/pdf\r\n\r\n"
        )
        .as_bytes(),
    );
    pdf_body.extend_from_slice(&pdf_bytes);
    pdf_body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let pdf_req = Request::builder()
        .method("POST")
        .uri("/api/books/upload")
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(Body::from(pdf_body))
        .unwrap();
    let (status, pdf_upload_json) = send_router_req(&mut app, pdf_req).await;
    assert_eq!(status, 201);
    let pdf_parsed: serde_json::Value = serde_json::from_str(&pdf_upload_json).unwrap();
    let pdf_id = pdf_parsed["books"][0]["id"].as_str().unwrap().to_string();
    assert_eq!(pdf_parsed["books"][0]["title"], "Solaris Field Notes");

    // 4b. Upload EPUB book
    let epub_bytes = build_sample_epub();
    let mut epub_body = Vec::new();
    epub_body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"archipelago.epub\"\r\nContent-Type: application/epub+zip\r\n\r\n"
        )
        .as_bytes(),
    );
    epub_body.extend_from_slice(&epub_bytes);
    epub_body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let epub_req = Request::builder()
        .method("POST")
        .uri("/api/books/upload")
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(Body::from(epub_body))
        .unwrap();
    let (status, epub_upload_json) = send_router_req(&mut app, epub_req).await;
    assert_eq!(status, 201);
    let epub_parsed: serde_json::Value = serde_json::from_str(&epub_upload_json).unwrap();
    assert_eq!(epub_parsed["books"][0]["title"], "Tales of the Archipelago");
    assert_eq!(epub_parsed["books"][0]["format"], "epub");

    // 5. Fetch book detail, original PDF stream, update progress, add bookmark
    let (status, detail_json) = send_router_req(
        &mut app,
        Request::builder()
            .uri(format!("/api/books/{book_id}"))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200);
    assert!(detail_json.contains("Chapter Two: Tables"));

    let (status, orig_pdf) = send_router_req(
        &mut app,
        Request::builder()
            .uri(format!("/api/books/{pdf_id}/file"))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200);
    assert!(orig_pdf.starts_with("%PDF-"));

    let prog_payload = r#"{"chapter_index":1,"scroll_fraction":0.5,"percent":75.0}"#;
    let (status, prog_json) = send_router_req(
        &mut app,
        Request::builder()
            .method("PATCH")
            .uri(format!("/api/books/{book_id}/progress"))
            .header("content-type", "application/json")
            .body(Body::from(prog_payload))
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200);
    assert!(prog_json.contains("75"));

    let bm_payload =
        r#"{"chapter_index":1,"scroll_fraction":0.5,"label":"Important table","note":null}"#;
    let (status, bm_json) = send_router_req(
        &mut app,
        Request::builder()
            .method("POST")
            .uri(format!("/api/books/{book_id}/bookmarks"))
            .header("content-type", "application/json")
            .body(Body::from(bm_payload))
            .unwrap(),
    )
    .await;
    assert_eq!(status, 201);
    let bm_val: serde_json::Value = serde_json::from_str(&bm_json).unwrap();
    let bm_id = bm_val["id"].as_str().unwrap();

    // 6. Test groups, favorites, rename group, and delete group
    let (status, groups_json) = send_router_req(
        &mut app,
        Request::builder()
            .method("POST")
            .uri("/api/groups")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"name":"Sci-Fi"}"#))
            .unwrap(),
    )
    .await;
    assert_eq!(status, 201);
    assert!(groups_json.contains("Sci-Fi"));

    let (status, meta_json) = send_router_req(
        &mut app,
        Request::builder()
            .method("PATCH")
            .uri(format!("/api/books/{book_id}/meta"))
            .header("content-type", "application/json")
            .body(Body::from(r#"{"groups":["Sci-Fi","Classics"],"favorite":true}"#))
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200);
    assert!(meta_json.contains("\"favorite\":true"));
    assert!(meta_json.contains("Classics"));

    let (status, renamed_json) = send_router_req(
        &mut app,
        Request::builder()
            .method("PATCH")
            .uri("/api/groups/Sci-Fi")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"new_name":"Science Fiction"}"#))
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200);
    assert!(renamed_json.contains("Science Fiction"));

    // Verify library & groups persistence across store reload
    let reloaded = LibraryStore::init(&temp_dir).await.unwrap();
    let books = reloaded.list_books().await;
    assert_eq!(books.len(), 3);
    let reloaded_book = books.iter().find(|b| b.id == book_id).unwrap();
    assert!(reloaded_book.favorite);
    assert!(reloaded_book.groups.contains(&"Science Fiction".to_string()));
    assert!(reloaded.list_groups().await.contains(&"Classics".to_string()));

    let (status, after_del_group) = send_router_req(
        &mut app,
        Request::builder()
            .method("DELETE")
            .uri("/api/groups/Classics")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200);
    assert!(!after_del_group.contains("Classics"));

    // 7. Delete bookmark and PDF book
    let (status, _) = send_router_req(
        &mut app,
        Request::builder()
            .method("DELETE")
            .uri(format!("/api/books/{book_id}/bookmarks/{bm_id}"))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, 204);

    let (status, _) = send_router_req(
        &mut app,
        Request::builder()
            .method("DELETE")
            .uri(format!("/api/books/{pdf_id}"))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, 204);
}

#[tokio::test]
async fn persists_view_mode_and_detects_extensionless_formats() {
    let temp_dir = std::env::temp_dir().join(format!("vellum-prog-test-{}", Uuid::new_v4()));
    let _guard = TempDirGuard(temp_dir.clone());
    let store = LibraryStore::init(&temp_dir).await.unwrap();

    // Upload PDF, DOCX, and EPUB even without file extensions (tests magic-byte detection)
    let pdf = store
        .add_book("document_from_android_saf".to_string(), build_sample_pdf())
        .await
        .unwrap();
    assert_eq!(pdf.format, BookFormat::Pdf);

    let docx = store
        .add_book("notes_without_ext".to_string(), build_sample_docx())
        .await
        .unwrap();
    assert_eq!(docx.format, BookFormat::Docx);

    let epub = store
        .add_book("novel_without_ext".to_string(), build_sample_epub())
        .await
        .unwrap();
    assert_eq!(epub.format, BookFormat::Epub);

    // Save Original PDF progress including view_mode="original", plus DOCX & EPUB progress
    store
        .update_progress(&pdf.id, 1, 0.42, 71.0, Some("original".to_string()))
        .await
        .unwrap();
    store
        .update_progress(&docx.id, 1, 0.65, 82.0, Some("reflow".to_string()))
        .await
        .unwrap();
    store
        .update_progress(&epub.id, 1, 0.50, 75.0, Some("reflow".to_string()))
        .await
        .unwrap();

    // Reload from disk and verify exact progress + view_mode persistence
    let reloaded = LibraryStore::init(&temp_dir).await.unwrap();
    let pdf_detail = reloaded.get_book(&pdf.id).await.unwrap();
    assert_eq!(pdf_detail.summary.progress.chapter_index, 1);
    assert!((pdf_detail.summary.progress.scroll_fraction - 0.42).abs() < 1e-6);
    assert_eq!(pdf_detail.summary.progress.view_mode.as_deref(), Some("original"));

    let docx_detail = reloaded.get_book(&docx.id).await.unwrap();
    assert_eq!(docx_detail.summary.progress.chapter_index, 1);
    assert!((docx_detail.summary.progress.scroll_fraction - 0.65).abs() < 1e-6);

    let epub_detail = reloaded.get_book(&epub.id).await.unwrap();
    assert_eq!(epub_detail.summary.progress.chapter_index, 1);
    assert!((epub_detail.summary.progress.scroll_fraction - 0.50).abs() < 1e-6);
}

fn build_illustrated_epub(cover_bytes: &[u8], map_bytes: &[u8]) -> Vec<u8> {
    let mut buf = std::io::Cursor::new(Vec::new());
    {
        let mut zip = zip::ZipWriter::new(&mut buf);
        let opts = SimpleFileOptions::default();

        zip.start_file("mimetype", opts).unwrap();
        zip.write_all(b"application/epub+zip").unwrap();

        zip.start_file("META-INF/container.xml", opts).unwrap();
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#,
        )
        .unwrap();

        zip.start_file("OEBPS/content.opf", opts).unwrap();
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="BookId">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Atlas of Forgotten Isles</dc:title>
    <dc:creator>Cartographer</dc:creator>
    <meta name="cover" content="cover-img"/>
  </metadata>
  <manifest>
    <item id="cover-img" href="images/cover.jpg" media-type="image/jpeg"/>
    <item id="map-img" href="images/map.png" media-type="image/png"/>
    <item id="cover-page" href="text/cover.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="cover-page"/>
    <itemref idref="ch1"/>
  </spine>
</package>"#,
        )
        .unwrap();

        zip.start_file("OEBPS/images/cover.jpg", opts).unwrap();
        zip.write_all(cover_bytes).unwrap();

        zip.start_file("OEBPS/images/map.png", opts).unwrap();
        zip.write_all(map_bytes).unwrap();

        zip.start_file("OEBPS/text/cover.xhtml", opts).unwrap();
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:xlink="http://www.w3.org/1999/xlink">
  <head><title>Cover</title></head>
  <body>
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 900">
      <image width="600" height="900" xlink:href="../images/cover.jpg"/>
    </svg>
  </body>
</html>"#,
        )
        .unwrap();

        zip.start_file("OEBPS/text/ch1.xhtml", opts).unwrap();
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter 1</title></head>
  <body>
    <h1>The Sea Chart</h1>
    <figure>
      <img src="../images/map.png" alt="Island map"/>
      <figcaption>Figure 1: Sea chart</figcaption>
    </figure>
    <p>North of the reef lies the harbor.</p>
  </body>
</html>"#,
        )
        .unwrap();

        zip.finish().unwrap();
    }
    buf.into_inner()
}

#[tokio::test]
async fn epub_extracts_images_serves_assets_and_upgrades_legacy_books() {
    let fake_jpg = b"\xFF\xD8\xFF\xE0FAKEJPGDATA";
    let fake_png = b"\x89PNG\r\n\x1A\nFAKEPNGDATA";
    let epub_bytes = build_illustrated_epub(fake_jpg, fake_png);

    // 1. Direct parser checks
    let parsed = parse_document("img-epub", "atlas.epub", BookFormat::Epub, &epub_bytes).unwrap();
    assert_eq!(parsed.cover_image.as_deref(), Some("OEBPS/images/cover.jpg"));
    assert_eq!(parsed.parser_version, 2);
    assert_eq!(parsed.chapters.len(), 2);

    // Chapter 0 is the image-only SVG cover page
    assert!(matches!(
        &parsed.chapters[0].blocks[0],
        ContentBlock::Image { src, .. } if src == "OEBPS/images/cover.jpg"
    ));

    // Chapter 1 contains the <figure> image with attached <figcaption>
    assert!(parsed.chapters[1].blocks.iter().any(|b| matches!(
        b,
        ContentBlock::Image { src, alt, caption }
            if src == "OEBPS/images/map.png"
                && alt == "Island map"
                && caption.as_deref() == Some("Figure 1: Sea chart")
    )));

    // 2. HTTP endpoints for cover and chapter assets + path traversal defense
    let temp_dir = std::env::temp_dir().join(format!("vellum-epub-img-{}", Uuid::new_v4()));
    let _guard = TempDirGuard(temp_dir.clone());
    let store = LibraryStore::init(&temp_dir).await.unwrap();
    let summary = store
        .add_book("atlas.epub".to_string(), epub_bytes)
        .await
        .unwrap();
    assert_eq!(summary.cover_image.as_deref(), Some("OEBPS/images/cover.jpg"));

    let app = build_router(store.clone());

    let cover_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/books/{}/cover", summary.id))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(cover_resp.status().as_u16(), 200);
    assert_eq!(
        cover_resp.headers().get("content-type").unwrap().to_str().unwrap(),
        "image/jpeg"
    );
    let cover_body = to_bytes(cover_resp.into_body(), usize::MAX).await.unwrap();
    assert_eq!(&cover_body[..], fake_jpg);

    let asset_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/api/books/{}/asset?path=OEBPS%2Fimages%2Fmap.png",
                    summary.id
                ))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(asset_resp.status().as_u16(), 200);
    assert_eq!(
        asset_resp.headers().get("content-type").unwrap().to_str().unwrap(),
        "image/png"
    );
    let asset_body = to_bytes(asset_resp.into_body(), usize::MAX).await.unwrap();
    assert_eq!(&asset_body[..], fake_png);

    let bad_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/books/{}/asset?path=..%2Fsecret.txt", summary.id))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bad_resp.status().as_u16(), 400);

    // 3. Transparent upgrade of pre-existing parser_version=0 EPUB preserving custom title
    store
        .update_book_meta(
            &summary.id,
            None,
            None,
            Some("My Custom Atlas Title".to_string()),
            Some("Custom Author".to_string()),
        )
        .await
        .unwrap();
    let book_json_path = temp_dir.join("books").join(&summary.id).join("book.json");
    let mut legacy_content: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&book_json_path).unwrap()).unwrap();
    legacy_content["parser_version"] = serde_json::json!(0);
    legacy_content["cover_image"] = serde_json::Value::Null;
    legacy_content["chapters"] = serde_json::json!([]);
    std::fs::write(&book_json_path, serde_json::to_vec(&legacy_content).unwrap()).unwrap();

    let upgraded = store.get_book(&summary.id).await.unwrap();
    assert_eq!(upgraded.content.parser_version, 2);
    assert_eq!(upgraded.content.title, "My Custom Atlas Title");
    assert_eq!(upgraded.content.author, "Custom Author");
    assert_eq!(
        upgraded.summary.cover_image.as_deref(),
        Some("OEBPS/images/cover.jpg")
    );
    assert_eq!(upgraded.content.chapters.len(), 2);
}

fn build_sample_mp3_with_id3_and_cover(cover_jpg: &[u8]) -> Vec<u8> {
    let mut frames = Vec::new();
    let push_text_frame = |buf: &mut Vec<u8>, id: &[u8; 4], text: &str| {
        let payload_len = 1 + text.len();
        buf.extend_from_slice(id);
        buf.extend_from_slice(&(payload_len as u32).to_be_bytes());
        buf.extend_from_slice(&[0, 0]);
        buf.push(3); // UTF-8
        buf.extend_from_slice(text.as_bytes());
    };

    push_text_frame(&mut frames, b"TIT2", "Dune Audiobook");
    push_text_frame(&mut frames, b"TPE1", "Frank Herbert");

    // APIC frame
    let mut apic = Vec::new();
    apic.push(0); // ISO-8859-1
    apic.extend_from_slice(b"image/jpeg\0");
    apic.push(3); // Front cover
    apic.push(0); // Empty description
    apic.extend_from_slice(cover_jpg);
    frames.extend_from_slice(b"APIC");
    frames.extend_from_slice(&(apic.len() as u32).to_be_bytes());
    frames.extend_from_slice(&[0, 0]);
    frames.extend_from_slice(&apic);

    let sz = frames.len() as u32;
    let syncsafe = [
        ((sz >> 21) & 0x7F) as u8,
        ((sz >> 14) & 0x7F) as u8,
        ((sz >> 7) & 0x7F) as u8,
        (sz & 0x7F) as u8,
    ];

    let mut out = Vec::new();
    out.extend_from_slice(b"ID3");
    out.extend_from_slice(&[3, 0, 0]);
    out.extend_from_slice(&syncsafe);
    out.extend_from_slice(&frames);

    // Append 10 valid MPEG1 Layer III 128kbps 44.1kHz frames (417 bytes each)
    for _ in 0..10 {
        out.extend_from_slice(&[0xFF, 0xFB, 0x90, 0x00]);
        out.resize(out.len() + 413, 0xAA);
    }
    out
}

fn build_sample_wav(duration_secs: u32) -> Vec<u8> {
    let sample_rate: u32 = 8000;
    let byte_rate: u32 = sample_rate; // 8-bit mono
    let data_size: u32 = byte_rate * duration_secs;
    let riff_size: u32 = 36 + data_size;

    let mut out = Vec::with_capacity((44 + data_size) as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&riff_size.to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&1u16.to_le_bytes()); // mono
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // block align
    out.extend_from_slice(&8u16.to_le_bytes()); // bits per sample
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_size.to_le_bytes());
    out.resize(out.len() + data_size as usize, 0x80);
    out
}

fn mp4_box(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
    let total = (8 + body.len()) as u32;
    let mut out = Vec::with_capacity(total as usize);
    out.extend_from_slice(&total.to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(body);
    out
}

fn build_sample_m4b_with_chapters() -> Vec<u8> {
    let ftyp = mp4_box(b"ftyp", b"M4B \x00\x00\x00\x00M4B mp42");

    // mvhd v0: timescale=1000, duration=120000 (120 seconds)
    let mut mvhd_body = vec![0u8; 24];
    mvhd_body[12..16].copy_from_slice(&1000u32.to_be_bytes());
    mvhd_body[16..20].copy_from_slice(&120_000u32.to_be_bytes());
    let mvhd = mp4_box(b"mvhd", &mvhd_body);

    // ilst with ©nam and ©ART
    let make_ilst_str = |tag: &[u8; 4], val: &str| {
        let mut data_body = vec![0u8; 8];
        data_body[3] = 1; // UTF-8
        data_body.extend_from_slice(val.as_bytes());
        mp4_box(tag, &mp4_box(b"data", &data_body))
    };
    let mut ilst_body = Vec::new();
    ilst_body.extend_from_slice(&make_ilst_str(b"\xA9nam", "Project Hail Mary"));
    ilst_body.extend_from_slice(&make_ilst_str(b"\xA9ART", "Andy Weir"));
    let ilst = mp4_box(b"ilst", &ilst_body);
    let mut meta_body = vec![0u8; 4]; // FullBox version+flags
    meta_body.extend_from_slice(&ilst);
    let meta = mp4_box(b"meta", &meta_body);

    // Nero chpl v1 with 2 chapters (0s and 60s)
    let mut chpl_body = vec![1u8, 0, 0, 0, 0, 0, 0, 0, 2];
    let push_ch = |buf: &mut Vec<u8>, secs: u64, name: &str| {
        buf.extend_from_slice(&(secs * 10_000_000).to_be_bytes());
        buf.push(name.len() as u8);
        buf.extend_from_slice(name.as_bytes());
    };
    push_ch(&mut chpl_body, 0, "Chapter 1: Awakening");
    push_ch(&mut chpl_body, 60, "Chapter 2: Gravity");
    let chpl = mp4_box(b"chpl", &chpl_body);

    let mut udta_body = Vec::new();
    udta_body.extend_from_slice(&meta);
    udta_body.extend_from_slice(&chpl);
    let udta = mp4_box(b"udta", &udta_body);

    let mut moov_body = Vec::new();
    moov_body.extend_from_slice(&mvhd);
    moov_body.extend_from_slice(&udta);
    let moov = mp4_box(b"moov", &moov_body);

    let mdat = mp4_box(b"mdat", &[0u8; 64]);

    let mut out = Vec::new();
    out.extend_from_slice(&ftyp);
    out.extend_from_slice(&moov);
    out.extend_from_slice(&mdat);
    out
}

#[tokio::test]
async fn audiobook_upload_metadata_chapters_multitrack_and_range_streaming() {
    let temp_dir = std::env::temp_dir().join(format!("vellum-audio-test-{}", Uuid::new_v4()));
    let _guard = TempDirGuard(temp_dir.clone());
    let store = LibraryStore::init(&temp_dir).await.unwrap();
    let app = build_router(store.clone());

    // 1. Upload MP3 with ID3v2 tags + embedded JPEG cover via standard /api/books/upload
    let fake_cover = b"\xFF\xD8\xFF\xE0AUDIOBOOKCOVERDATA1234";
    let mp3_bytes = build_sample_mp3_with_id3_and_cover(fake_cover);
    let boundary = "----VellumAudioBoundary";
    let mut mp3_body = Vec::new();
    mp3_body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"dune.mp3\"\r\nContent-Type: audio/mpeg\r\n\r\n"
        )
        .as_bytes(),
    );
    mp3_body.extend_from_slice(&mp3_bytes);
    mp3_body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let mp3_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/books/upload")
                .header(
                    "content-type",
                    format!("multipart/form-data; boundary={boundary}"),
                )
                .body(Body::from(mp3_body))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(mp3_resp.status().as_u16(), 201);
    let mp3_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(mp3_resp.into_body(), usize::MAX).await.unwrap()).unwrap();
    let mp3_id = mp3_json["books"][0]["id"].as_str().unwrap().to_string();
    assert_eq!(mp3_json["books"][0]["format"], "audio");
    assert_eq!(mp3_json["books"][0]["title"], "Dune Audiobook");
    assert_eq!(mp3_json["books"][0]["author"], "Frank Herbert");
    assert!(mp3_json["books"][0]["cover_image"].as_str().is_some());

    // Cover endpoint returns the embedded ID3 APIC JPEG bytes
    let cov_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/books/{mp3_id}/cover"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(cov_resp.status().as_u16(), 200);
    assert_eq!(
        cov_resp.headers().get("content-type").unwrap().to_str().unwrap(),
        "image/jpeg"
    );
    let cov_body = to_bytes(cov_resp.into_body(), usize::MAX).await.unwrap();
    assert_eq!(&cov_body[..], fake_cover);

    // HEAD + HTTP Range 206 Partial Content seeking on audio track
    let head_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("HEAD")
                .uri(format!("/api/books/{mp3_id}/audio/0"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(head_resp.status().as_u16(), 200);
    assert_eq!(
        head_resp.headers().get("accept-ranges").unwrap().to_str().unwrap(),
        "bytes"
    );

    let range_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/books/{mp3_id}/audio/0"))
                .header("range", "bytes=0-63")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(range_resp.status().as_u16(), 206);
    assert_eq!(
        range_resp.headers().get("content-range").unwrap().to_str().unwrap(),
        format!("bytes 0-63/{}", mp3_bytes.len())
    );
    let slice_bytes = to_bytes(range_resp.into_body(), usize::MAX).await.unwrap();
    assert_eq!(&slice_bytes[..], &mp3_bytes[0..64]);

    // 2. Upload M4B with embedded mvhd duration + ilst tags + Nero chpl chapters
    let m4b_bytes = build_sample_m4b_with_chapters();
    let m4b_summary = store
        .add_book("hail_mary.m4b".to_string(), m4b_bytes)
        .await
        .unwrap();
    assert_eq!(m4b_summary.format, BookFormat::Audio);
    assert_eq!(m4b_summary.title, "Project Hail Mary");
    assert_eq!(m4b_summary.author, "Andy Weir");
    assert!((m4b_summary.duration_secs.unwrap_or(0.0) - 120.0).abs() < 0.5);

    let m4b_detail = store.get_book(&m4b_summary.id).await.unwrap();
    assert_eq!(m4b_detail.content.audio_chapters.len(), 2);
    assert_eq!(m4b_detail.content.audio_chapters[0].title, "Chapter 1: Awakening");
    assert_eq!(m4b_detail.content.audio_chapters[1].title, "Chapter 2: Gravity");
    assert!((m4b_detail.content.audio_chapters[1].start_secs - 60.0).abs() < 0.1);

    // 3. Multi-track audiobook upload with natural ordering (10, 2, 1 -> 1, 2, 10) + append track
    let wav1 = build_sample_wav(2);
    let wav2 = build_sample_wav(3);
    let wav10 = build_sample_wav(4);
    let mut multi_body = Vec::new();
    multi_body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"title\"\r\n\r\nThe Odyssey\r\n"
        )
        .as_bytes(),
    );
    for (name, data) in [
        ("Chapter 10.wav", &wav10),
        ("Chapter 2.wav", &wav2),
        ("Chapter 1.wav", &wav1),
    ] {
        multi_body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\nContent-Type: audio/wav\r\n\r\n"
            )
            .as_bytes(),
        );
        multi_body.extend_from_slice(data);
        multi_body.extend_from_slice(b"\r\n");
    }
    multi_body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());

    let multi_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/books/upload-audiobook")
                .header(
                    "content-type",
                    format!("multipart/form-data; boundary={boundary}"),
                )
                .body(Body::from(multi_body))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(multi_resp.status().as_u16(), 201);
    let multi_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(multi_resp.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    let multi_id = multi_json["books"][0]["id"].as_str().unwrap().to_string();
    assert_eq!(multi_json["books"][0]["title"], "The Odyssey");
    assert_eq!(multi_json["books"][0]["chapter_count"], 3);

    let multi_detail = store.get_book(&multi_id).await.unwrap();
    assert_eq!(multi_detail.content.audio_tracks[0].file_name, "Chapter 1.wav");
    assert_eq!(multi_detail.content.audio_tracks[1].file_name, "Chapter 2.wav");
    assert_eq!(multi_detail.content.audio_tracks[2].file_name, "Chapter 10.wav");
    assert!((multi_detail.content.duration_secs.unwrap_or(0.0) - 9.0).abs() < 0.2);

    // Append a 4th track via POST /api/books/{id}/tracks
    let wav11 = build_sample_wav(5);
    let mut append_body = Vec::new();
    append_body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"Chapter 11.wav\"\r\nContent-Type: audio/wav\r\n\r\n"
        )
        .as_bytes(),
    );
    append_body.extend_from_slice(&wav11);
    append_body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let append_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/books/{multi_id}/tracks"))
                .header(
                    "content-type",
                    format!("multipart/form-data; boundary={boundary}"),
                )
                .body(Body::from(append_body))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(append_resp.status().as_u16(), 200);
    let append_json: serde_json::Value =
        serde_json::from_slice(&to_bytes(append_resp.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    assert_eq!(append_json["chapter_count"], 4);

    // Persist audio playback progress
    let updated = store
        .update_progress(&multi_id, 2, 0.5, 65.0, Some("audio".to_string()))
        .await
        .unwrap();
    assert_eq!(updated.progress.chapter_index, 2);
    assert_eq!(updated.progress.view_mode.as_deref(), Some("audio"));
}

#[tokio::test]
async fn bookmark_notes_etag_caching_and_startup_cleanup() {
    let temp_dir = std::env::temp_dir().join(format!("vellum-opt-test-{}", Uuid::new_v4()));
    let _guard = TempDirGuard(temp_dir.clone());

    // 1. Pre-populate a stale tmp_uploads file and confirm LibraryStore::init cleans it up
    let stale_tmp = temp_dir.join("tmp_uploads");
    std::fs::create_dir_all(&stale_tmp).unwrap();
    std::fs::write(stale_tmp.join("interrupted.part"), b"stale").unwrap();
    assert!(stale_tmp.exists());

    let store = LibraryStore::init(&temp_dir).await.unwrap();
    assert!(!stale_tmp.exists());

    let fake_jpg = b"\xFF\xD8\xFF\xE0CACHEDCOVER123";
    let fake_png = b"\x89PNG\r\n\x1A\nCACHEDASSET456";
    let epub = store
        .add_book(
            "cached_atlas.epub".to_string(),
            build_illustrated_epub(fake_jpg, fake_png),
        )
        .await
        .unwrap();

    let mut app = build_router(store.clone());

    // 2. Create bookmark, update label + note via PATCH, and confirm persistence
    let bm = store
        .add_bookmark(&epub.id, 1, 0.33, "Original Label".to_string(), None)
        .await
        .unwrap();
    assert!(bm.note.is_none());

    let (status, patched_json) = send_router_req(
        &mut app,
        Request::builder()
            .method("PATCH")
            .uri(format!("/api/books/{}/bookmarks/{}", epub.id, bm.id))
            .header("content-type", "application/json")
            .body(Body::from(
                r#"{"label":"Harbor Chart","note":"Key passage about the northern reef."}"#,
            ))
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200);
    let patched_bm: serde_json::Value = serde_json::from_str(&patched_json).unwrap();
    assert_eq!(patched_bm["label"], "Harbor Chart");
    assert_eq!(
        patched_bm["note"],
        "Key passage about the northern reef."
    );

    // Reload store from disk to verify bookmark note persistence
    let reloaded = LibraryStore::init(&temp_dir).await.unwrap();
    let reloaded_book = reloaded.get_book(&epub.id).await.unwrap();
    assert_eq!(reloaded_book.summary.bookmarks.len(), 1);
    assert_eq!(reloaded_book.summary.bookmarks[0].label, "Harbor Chart");
    assert_eq!(
        reloaded_book.summary.bookmarks[0].note.as_deref(),
        Some("Key passage about the northern reef.")
    );

    // 3. Cover endpoint caches extracted cover on disk and honors ETag / If-None-Match (304)
    let cover_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/books/{}/cover", epub.id))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(cover_resp.status().as_u16(), 200);
    let cover_etag = cover_resp
        .headers()
        .get("etag")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    let cover_bytes = to_bytes(cover_resp.into_body(), usize::MAX).await.unwrap();
    assert_eq!(&cover_bytes[..], fake_jpg);

    // Verify cached_cover.bin was written to disk so subsequent shelf loads skip ZIP extraction
    let cached_cover_path = temp_dir
        .join("books")
        .join(&epub.id)
        .join("cached_cover.bin");
    assert!(cached_cover_path.exists());
    assert_eq!(std::fs::read(&cached_cover_path).unwrap(), fake_jpg);

    let cover_304 = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/books/{}/cover", epub.id))
                .header("if-none-match", &cover_etag)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(cover_304.status().as_u16(), 304);
    let empty_304 = to_bytes(cover_304.into_body(), usize::MAX).await.unwrap();
    assert!(empty_304.is_empty());

    // 4. Asset endpoint streams directly from file and honors ETag / If-None-Match (304)
    let asset_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/api/books/{}/asset?path=OEBPS%2Fimages%2Fmap.png",
                    epub.id
                ))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(asset_resp.status().as_u16(), 200);
    let asset_etag = asset_resp
        .headers()
        .get("etag")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();

    let asset_304 = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/api/books/{}/asset?path=OEBPS%2Fimages%2Fmap.png",
                    epub.id
                ))
                .header("if-none-match", &asset_etag)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(asset_304.status().as_u16(), 304);
}

#[tokio::test]
async fn sync_snapshot_and_two_device_conflict_free_merge() {
    let dir_a = std::env::temp_dir().join(format!("vellum-sync-a-{}", Uuid::new_v4()));
    let dir_b = std::env::temp_dir().join(format!("vellum-sync-b-{}", Uuid::new_v4()));
    let _ga = TempDirGuard(dir_a.clone());
    let _gb = TempDirGuard(dir_b.clone());

    let store_a = LibraryStore::init(&dir_a).await.unwrap();
    let store_b = LibraryStore::init(&dir_b).await.unwrap();
    let mut app_a = build_router(store_a.clone());
    let mut app_b = build_router(store_b.clone());

    // Both devices independently import the exact same EPUB (different random local UUIDs!)
    let shared_epub = build_sample_epub();
    let book_a = store_a
        .add_book("archipelago.epub".to_string(), shared_epub.clone())
        .await
        .unwrap();
    let book_b = store_b
        .add_book("archipelago.epub".to_string(), shared_epub)
        .await
        .unwrap();
    assert_ne!(book_a.id, book_b.id);

    // Device A also has an exclusive PDF book
    let _pdf_a = store_a
        .add_book("solaris.pdf".to_string(), build_sample_pdf())
        .await
        .unwrap();

    // Device A advances to chapter 1 (72%), adds a bookmark with a note, favorites it, and adds group "Favorites"
    store_a
        .update_progress(&book_a.id, 1, 0.45, 72.0, Some("reflow".to_string()))
        .await
        .unwrap();
    let bm_a = store_a
        .add_bookmark(
            &book_a.id,
            1,
            0.45,
            "Harbor Arrival".to_string(),
            Some("Great opening sentence".to_string()),
        )
        .await
        .unwrap();
    store_a
        .update_book_meta(
            &book_a.id,
            Some(vec!["Sea Classics".to_string()]),
            Some(true),
            None,
            None,
        )
        .await
        .unwrap();

    // Device A exports its snapshot via GET /api/sync/snapshot
    let (status, snap_a_json) = send_router_req(
        &mut app_a,
        Request::builder()
            .uri("/api/sync/snapshot")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200);
    let snap_a_resp: serde_json::Value = serde_json::from_str(&snap_a_json).unwrap();
    assert_eq!(snap_a_resp["local_files"].as_array().unwrap().len(), 2);

    // Attach a simulated Google Drive file ID to Device A's exclusive PDF before Device B merges
    let mut snap_a = snap_a_resp["snapshot"].clone();
    for b in snap_a["books"].as_array_mut().unwrap() {
        if b["format"] == "pdf" {
            b["drive_file_id"] = serde_json::json!("drive_pdf_123");
            b["drive_file_name"] = serde_json::json!("solaris.pdf");
        }
    }

    // Device B merges Device A's snapshot via POST /api/sync/merge
    let (status, merge_b_json) = send_router_req(
        &mut app_b,
        Request::builder()
            .method("POST")
            .uri("/api/sync/merge")
            .header("content-type", "application/json")
            .body(Body::from(snap_a.to_string()))
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200);
    let merge_b: serde_json::Value = serde_json::from_str(&merge_b_json).unwrap();
    assert_eq!(merge_b["updated_books"], 1);
    assert_eq!(merge_b["remote_only_books"].as_array().unwrap().len(), 1);
    assert_eq!(
        merge_b["remote_only_books"][0]["drive_file_id"],
        "drive_pdf_123"
    );

    // Verify Device B now has Device A's progress, bookmark + note, favorite, and group!
    let b_after = store_b.get_book(&book_b.id).await.unwrap();
    assert_eq!(b_after.summary.progress.chapter_index, 1);
    assert!((b_after.summary.progress.percent - 72.0).abs() < 0.01);
    assert!(b_after.summary.favorite);
    assert!(b_after.summary.groups.contains(&"Sea Classics".to_string()));
    assert_eq!(b_after.summary.bookmarks.len(), 1);
    assert_eq!(
        b_after.summary.bookmarks[0].note.as_deref(),
        Some("Great opening sentence")
    );

    // Device B deletes that bookmark and syncs back to Device A — tombstone should prevent resurrection!
    store_b.delete_bookmark(&book_b.id, &bm_a.id).await.unwrap();
    let (status, snap_b_json) = send_router_req(
        &mut app_b,
        Request::builder()
            .uri("/api/sync/snapshot")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200);
    let snap_b_resp: serde_json::Value = serde_json::from_str(&snap_b_json).unwrap();

    let (status, _) = send_router_req(
        &mut app_a,
        Request::builder()
            .method("POST")
            .uri("/api/sync/merge")
            .header("content-type", "application/json")
            .body(Body::from(snap_b_resp["snapshot"].to_string()))
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200);

    let a_after = store_a.get_book(&book_a.id).await.unwrap();
    assert!(a_after.summary.bookmarks.is_empty());
}

#[tokio::test]
async fn security_auth_headers_etag_path_validation_and_pdf_range_streaming() {
    let temp_dir = std::env::temp_dir().join(format!("vellum-sec-test-{}", Uuid::new_v4()));
    let _guard = TempDirGuard(temp_dir.clone());
    let store = LibraryStore::init(&temp_dir).await.unwrap();

    let pdf = store
        .add_book("secure_notes.pdf".to_string(), build_sample_pdf())
        .await
        .unwrap();
    let epub = store
        .add_book(
            "secure_atlas.epub".to_string(),
            build_illustrated_epub(b"\xFF\xD8\xFF\xE0JPG", b"\x89PNG\r\n\x1A\nPNG"),
        )
        .await
        .unwrap();

    let secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_string();
    let app = build_router_with_token(store, Some(secret.clone()));

    // 1. Unauthenticated /api/* requests must be rejected with 401
    let unauth = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/books")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unauth.status().as_u16(), 401);
    assert_eq!(
        unauth.headers().get("x-content-type-options").unwrap().to_str().unwrap(),
        "nosniff"
    );

    // 2. Wrong X-Vellum-Token rejected
    let wrong_tok = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/books")
                .header("x-vellum-token", "wrong-token")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(wrong_tok.status().as_u16(), 401);

    // 3. Valid X-Vellum-Token succeeds
    let ok_hdr = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/books")
                .header("x-vellum-token", &secret)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(ok_hdr.status().as_u16(), 200);

    // 4. /_auth?t=<secret> issues HttpOnly SameSite=Strict cookie and redirects to /
    let bad_boot = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/_auth?t=nope")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bad_boot.status().as_u16(), 401);

    let ok_boot = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/_auth?t={secret}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(ok_boot.status().as_u16(), 302);
    let set_cookie = ok_boot
        .headers()
        .get("set-cookie")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(set_cookie.contains(&format!("vellum_sid={secret}")));
    assert!(set_cookie.contains("HttpOnly"));
    assert!(set_cookie.contains("SameSite=Strict"));

    // 5. Cookie authenticates subsequent /api/* requests
    let ok_cookie = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/books")
                .header("cookie", format!("vellum_sid={secret}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(ok_cookie.status().as_u16(), 200);

    // 6. Static asset security headers + ETag 304 Not Modified
    let idx_resp = app
        .clone()
        .oneshot(Request::builder().uri("/").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(idx_resp.status().as_u16(), 200);
    assert!(idx_resp.headers().get("content-security-policy").is_some());
    assert_eq!(
        idx_resp.headers().get("x-frame-options").unwrap().to_str().unwrap(),
        "SAMEORIGIN"
    );
    let idx_etag = idx_resp.headers().get("etag").unwrap().to_str().unwrap().to_string();
    let idx_304 = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/")
                .header("if-none-match", &idx_etag)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(idx_304.status().as_u16(), 304);

    // 7. Served EPUB assets carry sandbox CSP
    let asset_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/books/{}/asset?path=OEBPS%2Fimages%2Fmap.png", epub.id))
                .header("x-vellum-token", &secret)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(asset_resp.status().as_u16(), 200);
    assert!(
        asset_resp
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap()
            .contains("sandbox")
    );

    // 8. Invalid book ID path traversal rejected
    let trav_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/books/..%2Fsecret/audio/0")
                .header("x-vellum-token", &secret)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(trav_resp.status().as_u16(), 400);

    // 9. PDF file endpoint supports streaming HTTP 206 Range requests
    let pdf_range = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/books/{}/file", pdf.id))
                .header("x-vellum-token", &secret)
                .header("range", "bytes=0-15")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(pdf_range.status().as_u16(), 206);
    let pdf_slice = to_bytes(pdf_range.into_body(), usize::MAX).await.unwrap();
    assert!(pdf_slice.starts_with(b"%PDF-"));
}
