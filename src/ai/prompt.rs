//! Helpers for putting untrusted text into a prompt.
//!
//! Everything that comes from content or from the user (examples, the brief,
//! edited drafts) goes inside a tag as data. The text is escaped so it can't
//! close the tag or open a new one, whatever it contains.

/// Escapes `&`, `<` and `>` so the text can't form a tag.
pub fn escape_data(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(c),
        }
    }
    out
}

/// Escapes a value for use inside a double-quoted attribute.
pub fn escape_attr(text: &str) -> String {
    escape_data(text).replace('"', "&quot;")
}

/// Wraps untrusted text in `<tag attr="value" ...>…</tag>`.
///
/// The tag name and attribute names are ours and are written as given.
/// Attribute values and the body are escaped.
pub fn data_block(tag: &str, attrs: &[(&str, &str)], body: &str) -> String {
    let mut out = String::new();
    out.push('<');
    out.push_str(tag);
    for (name, value) in attrs {
        out.push(' ');
        out.push_str(name);
        out.push_str("=\"");
        out.push_str(&escape_attr(value));
        out.push('"');
    }
    out.push_str(">\n");
    out.push_str(&escape_data(body));
    out.push_str("\n</");
    out.push_str(tag);
    out.push('>');
    out
}

/// Cuts `text` to at most `max_chars` characters, on a character boundary,
/// and marks the cut.
pub fn truncate_chars(text: &str, max_chars: usize) -> String {
    match text.char_indices().nth(max_chars) {
        None => text.to_string(),
        Some((byte_idx, _)) => format!("{} […]", &text[..byte_idx]),
    }
}
