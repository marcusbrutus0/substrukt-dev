//! The brief: notes the user pastes, or text taken from an uploaded PDF, Word
//! or text file.

use std::fmt;
use std::io::{Cursor, Read};

/// Largest brief file accepted.
pub const MAX_BRIEF_FILE_BYTES: usize = 10 * 1024 * 1024;
/// Longest brief sent to the model, in characters.
pub const MAX_BRIEF_CHARS: usize = 100_000;

#[derive(Debug, Clone, PartialEq)]
pub enum BriefError {
    TooLarge,
    Unsupported(String),
    Unreadable(String),
    Empty,
}

impl fmt::Display for BriefError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooLarge => write!(
                f,
                "The file is over {} MB.",
                MAX_BRIEF_FILE_BYTES / (1024 * 1024)
            ),
            Self::Unsupported(name) => write!(
                f,
                "{name} isn't a file the writer can read. Use a PDF, Word (.docx), text or Markdown file."
            ),
            Self::Unreadable(why) => write!(f, "The file couldn't be read: {why}"),
            Self::Empty => write!(f, "No text was found in the file."),
        }
    }
}

impl std::error::Error for BriefError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BriefKind {
    Text,
    Pdf,
    Docx,
}

/// Works out the file type from its name, then its MIME type.
pub fn kind_of(filename: &str, mime: &str) -> Option<BriefKind> {
    let ext = filename
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "pdf" => return Some(BriefKind::Pdf),
        "docx" => return Some(BriefKind::Docx),
        "txt" | "md" | "markdown" | "text" => return Some(BriefKind::Text),
        _ => {}
    }
    let mime = mime.split(';').next().unwrap_or(mime).trim();
    match mime {
        "application/pdf" => Some(BriefKind::Pdf),
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => {
            Some(BriefKind::Docx)
        }
        m if m.starts_with("text/") => Some(BriefKind::Text),
        _ => None,
    }
}

/// Takes the text out of an uploaded brief file.
pub fn extract_text(filename: &str, mime: &str, bytes: &[u8]) -> Result<String, BriefError> {
    if bytes.len() > MAX_BRIEF_FILE_BYTES {
        return Err(BriefError::TooLarge);
    }
    let kind = kind_of(filename, mime).ok_or_else(|| BriefError::Unsupported(filename.into()))?;
    let raw = match kind {
        BriefKind::Text => String::from_utf8_lossy(bytes).into_owned(),
        BriefKind::Docx => docx_text(bytes).map_err(BriefError::Unreadable)?,
        BriefKind::Pdf => pdf_text(bytes).map_err(BriefError::Unreadable)?,
    };
    let text = clean(&raw);
    if text.is_empty() {
        return Err(BriefError::Empty);
    }
    Ok(text)
}

/// Cuts a brief to [`MAX_BRIEF_CHARS`].
pub fn limit(text: &str) -> String {
    super::prompt::truncate_chars(text.trim(), MAX_BRIEF_CHARS)
}

fn pdf_text(bytes: &[u8]) -> Result<String, String> {
    // The PDF parser can panic on damaged files; treat that as unreadable.
    let bytes = bytes.to_vec();
    match std::panic::catch_unwind(move || pdf_extract::extract_text_from_mem(&bytes)) {
        Ok(Ok(text)) => Ok(text),
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => Err("the PDF is damaged or uses a format that isn't supported".into()),
    }
}

fn docx_text(bytes: &[u8]) -> Result<String, String> {
    let mut archive =
        zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| "not a Word document".to_string())?;
    let mut xml = String::new();
    archive
        .by_name("word/document.xml")
        .map_err(|_| "not a Word document".to_string())?
        .take(50 * 1024 * 1024)
        .read_to_string(&mut xml)
        .map_err(|e| e.to_string())?;
    Ok(docx_xml_to_text(&xml))
}

/// Turns WordprocessingML into plain text: one line per paragraph, tabs and
/// breaks kept, every other tag dropped.
fn docx_xml_to_text(xml: &str) -> String {
    let breaks = regex::Regex::new(r"<w:(?:br|cr)\b[^>]*/>").expect("valid regex");
    let tabs = regex::Regex::new(r"<w:tab\b[^>]*/>").expect("valid regex");
    let paras = regex::Regex::new(r"</w:p>").expect("valid regex");
    let tags = regex::Regex::new(r"<[^>]*>").expect("valid regex");
    let text = breaks.replace_all(xml, "\n");
    let text = tabs.replace_all(&text, "\t");
    let text = paras.replace_all(&text, "\n");
    let text = tags.replace_all(&text, "");
    decode_entities(&text)
}

fn decode_entities(text: &str) -> String {
    let entity =
        regex::Regex::new(r"&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);").expect("valid regex");
    entity
        .replace_all(text, |caps: &regex::Captures| {
            let name = &caps[1];
            match name {
                "amp" => "&".to_string(),
                "lt" => "<".to_string(),
                "gt" => ">".to_string(),
                "quot" => "\"".to_string(),
                "apos" => "'".to_string(),
                _ => {
                    let code = if let Some(hex) = name.strip_prefix("#x") {
                        u32::from_str_radix(hex, 16).ok()
                    } else {
                        name[1..].parse().ok()
                    };
                    code.and_then(char::from_u32)
                        .map(String::from)
                        .unwrap_or_default()
                }
            }
        })
        .into_owned()
}

/// Normalises line endings, trims trailing spaces and collapses runs of blank
/// lines.
fn clean(text: &str) -> String {
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut out = String::with_capacity(text.len());
    let mut blank_run = 0;
    for line in text.lines() {
        let line = line.trim_end();
        if line.is_empty() {
            blank_run += 1;
            if blank_run > 1 {
                continue;
            }
        } else {
            blank_run = 0;
        }
        out.push_str(line);
        out.push('\n');
    }
    out.trim().to_string()
}
