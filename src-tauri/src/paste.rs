use crate::{clipboard, formats, model::*, platform, shell, state::AppState, storage, window};
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::{io::Write, path::Path, sync::Mutex};
use tauri::{AppHandle, Manager};

static EXPORT_GATE: Mutex<()> = Mutex::new(());
static PASTE_GATE: Mutex<()> = Mutex::new(());

pub fn copy_merged(app: &AppHandle, ids: &[i64], separator: &str) -> Result<()> {
    let _guard = PASTE_GATE.try_lock().map_err(|_| CmdError::internal())?;
    let state = app.state::<AppState>();
    let content = state.db(|db| {
        let text = db.merged_text(ids, separator)?;
        let mut content = db.content(ids[0])?;
        content.text = text;
        content.html = None;
        content.rtf = None;
        Ok(content)
    })?;
    let owner = app
        .get_webview_window("panel")
        .ok_or_else(CmdError::internal)?
        .hwnd()
        .map_err(|_| CmdError::internal())?;
    state
        .writer
        .write(&content, true, platform::hwnd(owner.0 as isize))
}

fn terminal_image_path(
    content: &crate::storage::StoredContent,
    dir: &Path,
) -> Result<Option<String>> {
    if content.item.kind != ClipKind::Image {
        return Ok(None);
    }
    let info = content.item.image.as_ref().ok_or_else(CmdError::internal)?;
    let data = std::fs::read(&info.path)?;
    export_png(&data, dir).map(Some)
}

fn export_png(data: &[u8], dir: &Path) -> Result<String> {
    let export_dir = dir.join("paste-images");
    std::fs::create_dir_all(&export_dir)?;
    let path = export_dir.join(format!("{:x}.png", Sha256::digest(data)));
    let _gate = EXPORT_GATE.lock().map_err(|_| CmdError::internal())?;
    if std::fs::read(&path).ok().as_deref() != Some(data) {
        // Publish a complete PNG atomically. Concurrent pastes and interrupted writes must
        // never hand a CLI a partially written file; also repair an invalid cached copy.
        let temp = path.with_extension("tmp");
        let mut file = std::fs::File::create(&temp)?;
        file.write_all(data)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temp, &path)?;
    }
    // One native absolute path, quoted for spaces/Unicode. Never append Enter/newline:
    // the CLI must attach the image without submitting the user's prompt.
    Ok(format!("\"{}\"", path.display()))
}

enum Row {
    Text(String),
    Image(Vec<u8>),
}

fn selected_rows(db: &storage::Storage, ids: &[i64]) -> Result<Vec<Row>> {
    let mut text_bytes = 0;
    let mut png_bytes = 0;
    let mut rows = Vec::with_capacity(ids.len());
    for id in ids {
        let content = db.content(*id)?;
        if content.item.kind == ClipKind::Image {
            let info = content.item.image.ok_or_else(CmdError::internal)?;
            let png = std::fs::read(info.path)?;
            png_bytes += png.len();
            if png_bytes > 64 * 1024 * 1024 {
                return Err(CmdError::new("too_large", "Selected images exceed 64 MiB"));
            }
            if image::guess_format(&png).ok() != Some(image::ImageFormat::Png) {
                return Err(CmdError::new("io", "Stored image is invalid"));
            }
            rows.push(Row::Image(png));
        } else {
            text_bytes += content.text.len();
            if text_bytes > 5_000_000 {
                return Err(CmdError::new("too_large", "Selected text exceeds 5 MB"));
            }
            rows.push(Row::Text(
                content.text.replace("\r\n", "\n").replace('\r', "\n"),
            ));
        }
    }
    Ok(rows)
}

fn append_rtf_text(out: &mut String, value: &str) {
    // RTF Unicode escapes are signed UTF-16 units, including both halves of a pair.
    for unit in value.encode_utf16() {
        match unit {
            9 => out.push_str("\\tab "),
            10 => out.push_str("\\line "),
            32..=126 => {
                let c = unit as u8 as char;
                if matches!(c, '\\' | '{' | '}') {
                    out.push('\\');
                }
                out.push(c);
            }
            _ => {
                let _ = write!(out, "\\u{}?", unit as i16);
            }
        }
    }
}

fn batch_formats(rows: &[Row], dir: &Path) -> Result<Vec<(u32, Vec<u8>)>> {
    let mixed = rows.iter().any(|row| matches!(row, Row::Image(_)));
    let mut text = String::new();
    let mut html = String::from("<span style=\"white-space:pre-wrap\">");
    let mut rtf = String::from("{\\rtf1\\ansi\\uc1 ");
    for (index, row) in rows.iter().enumerate() {
        if index > 0 {
            text.push_str("\r\n");
            html.push_str("<br>");
            rtf.push_str("\\par ");
        }
        match row {
            Row::Text(value) => {
                text.push_str(&value.replace('\n', "\r\n"));
                if mixed {
                    html.push_str(&html_escape::encode_text(value).replace('\n', "<br>"));
                    append_rtf_text(&mut rtf, value);
                }
            }
            Row::Image(png) => {
                text.push_str(&export_png(png, dir)?);
                html.push_str("<img src=\"data:image/png;base64,");
                STANDARD.encode_string(png, &mut html);
                html.push_str("\">");
                rtf.push_str("{\\pict\\pngblip ");
                const HEX: &[u8; 16] = b"0123456789abcdef";
                rtf.reserve(png.len() * 2);
                for byte in png {
                    rtf.push(HEX[(byte >> 4) as usize] as char);
                    rtf.push(HEX[(byte & 15) as usize] as char);
                }
                rtf.push('}');
            }
        }
    }
    let mut values = Vec::new();
    if mixed {
        rtf.push_str("}\0");
        html.push_str("</span>");
        values.push((clipboard::format("Rich Text Format"), rtf.into_bytes()));
        values.push((clipboard::format("HTML Format"), formats::build_html(&html)));
    }
    values.push((clipboard::UNICODE, clipboard::text_bytes(&text)));
    Ok(values)
}

pub fn copy(app: &AppHandle, id: i64, plain: bool) -> Result<()> {
    let _guard = PASTE_GATE.try_lock().map_err(|_| CmdError::internal())?;
    copy_for_target(app, &[id], plain, false)
}

fn copy_for_target(app: &AppHandle, ids: &[i64], plain: bool, terminal: bool) -> Result<()> {
    let state = app.state::<AppState>();
    let owner = app
        .get_webview_window("panel")
        .ok_or_else(CmdError::internal)?
        .hwnd()
        .map_err(|_| CmdError::internal())?;
    let owner = platform::hwnd(owner.0 as isize);
    if let [id] = ids {
        let content = state.db(|db| db.content(*id))?;
        let image_path = if terminal {
            terminal_image_path(&content, &state.dir)?
        } else {
            None
        };
        state
            .writer
            .write_for_paste(&content, plain, owner, image_path.as_deref())?;
    } else {
        let rows = state.db(|db| selected_rows(db, ids))?;
        state
            .writer
            .publish(owner, batch_formats(&rows, &state.dir)?)?;
    }
    let move_to_top = state.settings()?.move_to_top;
    state.db(|db| db.bump(ids, move_to_top))?;
    shell::changed(
        app,
        "bumped",
        if ids.len() == 1 { Some(ids[0]) } else { None },
    );
    Ok(())
}
pub fn paste(app: &AppHandle, ids: &[i64], plain: bool) -> Result<PasteOutcome> {
    let _guard = PASTE_GATE.try_lock().map_err(|_| CmdError::internal())?;
    storage::validate_ids(ids, 1000)?;
    let state = app.state::<AppState>();
    let settings = state.settings()?;
    let target = state
        .panel
        .lock()
        .map_err(|_| CmdError::internal())?
        .target
        .filter(|t| t.valid());
    copy_for_target(
        app,
        ids,
        plain,
        settings.auto_paste && target.is_some_and(|t| platform::terminal(platform::hwnd(t.window))),
    )?;
    if !settings.auto_paste {
        window::hide(app, true)?;
        return Ok(PasteOutcome {
            pasted: false,
            reason: Some("paste_disabled"),
        });
    }
    let Some(target) = target else {
        window::hide(app, false)?;
        return Ok(PasteOutcome {
            pasted: false,
            reason: Some("no_target"),
        });
    };
    if !platform::self_elevated()
        && platform::elevated(platform::pid(platform::hwnd(target.window)))
    {
        return Ok(PasteOutcome {
            pasted: false,
            reason: Some("elevated_target"),
        });
    }
    // Hand the foreground over while the panel still owns it; once hidden, Windows may refuse.
    target.activate();
    window::hide(app, false)?;
    let sequence = state
        .writer
        .sequence
        .load(std::sync::atomic::Ordering::SeqCst);
    platform::paste_to(target, sequence).inspect_err(|err| {
        log::warn!("Paste failed: {}", err.message);
    })?;
    Ok(PasteOutcome {
        pasted: true,
        reason: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{settings::Settings, storage::Storage};

    #[test]
    fn batch_uses_full_text_in_selection_order_and_bumps_atomically() {
        let dir = tempfile::tempdir_in(crate::test_dir()).unwrap();
        let mut db = Storage::open(dir.path()).unwrap();
        let settings = Settings::default();
        let long = "文".repeat(2300);
        let a = db.ingest(Capture::text(&long), &settings).unwrap().0;
        let url = "https://example.org/?a=1&b=2";
        let b = db.ingest(Capture::text(url), &settings).unwrap().0;
        let mut files = Capture::text("");
        files.kind = ClipKind::Files;
        files.paths = vec![r"C:\one.png".into(), r"C:\two.png".into()];
        let c = db.ingest(files, &settings).unwrap().0;
        let ids = [b, a, c];
        let rows = selected_rows(&db, &ids).unwrap();
        let expected = format!("{url}\r\n{long}\r\nC:\\one.png\r\nC:\\two.png");
        assert_eq!(
            batch_formats(&rows, dir.path()).unwrap(),
            vec![(clipboard::UNICODE, clipboard::text_bytes(&expected))]
        );
        db.bump(&ids, false).unwrap();
        db.soft_delete(&[c]).unwrap();
        assert!(selected_rows(&db, &ids).is_err());
        assert!(db.bump(&ids, true).is_err());
        assert_eq!(db.get(a).unwrap().use_count, 2);
        assert_eq!(db.get(b).unwrap().use_count, 2);
    }

    #[test]
    fn mixed_batch_embeds_images_and_escapes_text_in_both_rich_formats() {
        let dir = tempfile::tempdir_in(crate::test_dir()).unwrap();
        let mut db = Storage::open(dir.path()).unwrap();
        let mut image = Capture::text("");
        image.kind = ClipKind::Image;
        image.pixels = Some(image::RgbaImage::new(2, 3));
        let settings = Settings::default();
        let pic = db.ingest(image, &settings).unwrap().0;
        let text = "{\\中😀}\r\n<&>";
        let a = db.ingest(Capture::text(text), &settings).unwrap().0;
        let b = db.ingest(Capture::text("tail"), &settings).unwrap().0;
        let rows = selected_rows(&db, &[a, pic, b]).unwrap();
        let values = batch_formats(&rows, dir.path()).unwrap();
        let rtf = std::str::from_utf8(&values[0].1).unwrap();
        assert!(
            rtf.contains(r"\{\\\u20013?\u-10179?\u-8704?\}\line <&>\par {\pict\pngblip 89504e47")
        );
        assert!(rtf.ends_with("}\\par tail}\0"));
        let html = formats::parse_html(&values[1].1).unwrap();
        assert!(html.contains("<br>&lt;&amp;&gt;<br><img src=\"data:image/png;base64,iVBOR"));
        assert!(html.ends_with("<br>tail</span>"));
        let path = terminal_image_path(&db.content(pic).unwrap(), dir.path())
            .unwrap()
            .unwrap();
        assert_eq!(
            values[2].1,
            clipboard::text_bytes(&format!("{text}\r\n{path}\r\ntail"))
        );
    }

    #[test]
    fn terminal_png_is_quoted_readable_and_survives_history_deletion() {
        let root = tempfile::tempdir_in(crate::test_dir()).unwrap();
        let dir = root.path().join("中文 CLI path with spaces");
        let mut db = Storage::open(&dir).unwrap();
        let pixels = image::RgbaImage::from_pixel(3, 2, image::Rgba([30, 70, 110, 200]));
        let mut capture = Capture::text("");
        capture.kind = ClipKind::Image;
        capture.pixels = Some(pixels.clone());
        let id = db.ingest(capture, &Settings::default()).unwrap().0;
        let content = db.content(id).unwrap();
        let quoted = terminal_image_path(&content, &dir).unwrap().unwrap();
        assert!(quoted.starts_with('"') && quoted.ends_with('"'));
        assert!(!quoted.contains(['\r', '\n']));
        let path = Path::new(&quoted[1..quoted.len() - 1]);
        assert!(path.is_absolute());
        assert_eq!(path.extension().unwrap(), "png");
        assert_eq!(
            terminal_image_path(&content, &dir).unwrap().unwrap(),
            quoted
        );
        std::fs::write(path, b"interrupted old export").unwrap();
        terminal_image_path(&content, &dir).unwrap();
        assert_eq!(image::open(path).unwrap().to_rgba8(), pixels);
        db.delete(&[id]).unwrap();
        assert!(!Path::new(&content.item.image.unwrap().path).exists());
        assert_eq!(image::open(path).unwrap().to_rgba8(), pixels);

        let id = db
            .ingest(Capture::text("text"), &Settings::default())
            .unwrap()
            .0;
        assert!(terminal_image_path(&db.content(id).unwrap(), &dir)
            .unwrap()
            .is_none());
    }
}
