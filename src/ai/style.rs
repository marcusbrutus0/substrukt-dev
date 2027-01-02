//! House style: the published entries most like the new one, used as
//! examples, and the schema's writing guide.

use std::collections::HashSet;
use std::path::Path;

use serde_json::Value;

use super::prompt::{data_block, escape_attr, truncate_chars};
use super::settings::{WriterSettings, WritingGuide};
use crate::content::{self, ContentEntry};
use crate::schema::models::SchemaFile;

/// Longest text taken from one field of an example, in characters.
pub const MAX_FIELD_CHARS: usize = 3000;

/// A published entry picked as an example, with why it was picked.
#[derive(Debug, Clone, PartialEq)]
pub struct Example {
    pub id: String,
    /// Brands it shares with the new entry.
    pub brand_matches: usize,
    /// Tags it shares with the new entry, counted per field.
    pub tag_matches: usize,
    pub data: Value,
}

/// The style part of the prompt for one new entry.
#[derive(Debug, Clone, PartialEq)]
pub struct StyleContext {
    /// `<writing_guide>` block, or `None` when the schema has no guide.
    pub guide: Option<String>,
    /// `<examples>` block, or `None` when there are no published entries.
    pub examples: Option<String>,
    /// Ids of the entries used, best match first.
    pub example_ids: Vec<String>,
}

/// Picks the published entries most like `target`.
///
/// Drafts are never used, and neither is `exclude_id` (the entry being
/// rewritten). Entries are ranked by shared brands, then shared tags, then id,
/// so the choice is the same every time. Entries with nothing in common still
/// fill the remaining places, since they show the house style all the same.
pub fn pick_examples(
    entries: &[ContentEntry],
    target: &Value,
    exclude_id: Option<&str>,
    settings: &WriterSettings,
) -> Vec<Example> {
    let target_brands = brands(target, settings);
    let target_tags = tags(target, settings);

    let mut picked: Vec<Example> = entries
        .iter()
        .filter(|e| content::get_entry_status(&e.data) == "published")
        .filter(|e| exclude_id != Some(e.id.as_str()))
        .map(|e| Example {
            id: e.id.clone(),
            brand_matches: brands(&e.data, settings)
                .intersection(&target_brands)
                .count(),
            tag_matches: tags(&e.data, settings).intersection(&target_tags).count(),
            data: e.data.clone(),
        })
        .collect();

    picked.sort_by(|a, b| {
        b.brand_matches
            .cmp(&a.brand_matches)
            .then(b.tag_matches.cmp(&a.tag_matches))
            .then(a.id.cmp(&b.id))
    });
    picked.truncate(settings.examples);
    picked
}

/// Renders the examples as an `<examples>` block. `None` if there are none.
pub fn render_examples(
    examples: &[Example],
    schema: &SchemaFile,
    settings: &WriterSettings,
) -> Option<String> {
    if examples.is_empty() {
        return None;
    }
    let fields = settings.fields_for_examples(schema);
    let props = schema.schema.get("properties");

    let mut out = String::from("<examples>\n");
    for ex in examples {
        out.push_str(&format!("<example id=\"{}\">\n", escape_attr(&ex.id)));
        for field in &fields {
            let Some(text) = ex.data.get(field).and_then(Value::as_str) else {
                continue;
            };
            let text = text.trim();
            if text.is_empty() {
                continue;
            }
            let title = props
                .and_then(|p| p.get(field))
                .and_then(|d| d.get("title"))
                .and_then(Value::as_str)
                .unwrap_or(field);
            out.push_str(&data_block(
                "field",
                &[("name", field), ("title", title)],
                &truncate_chars(text, MAX_FIELD_CHARS),
            ));
            out.push('\n');
        }
        out.push_str("</example>\n");
    }
    out.push_str("</examples>");
    Some(out)
}

/// Renders the writing guide as a `<writing_guide>` block. `None` if empty.
pub fn render_guide(guide: &WritingGuide) -> Option<String> {
    if guide.is_empty() {
        return None;
    }
    let list = |items: &[String]| {
        items
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|s| format!("- {s}"))
            .collect::<Vec<_>>()
            .join("\n")
    };

    let mut parts = Vec::new();
    if !guide.notes.trim().is_empty() {
        parts.push(data_block("notes", &[], guide.notes.trim()));
    }
    let banned = list(&guide.banned_phrases);
    if !banned.is_empty() {
        parts.push(data_block("banned_phrases", &[], &banned));
    }
    let spellings = list(&guide.spellings);
    if !spellings.is_empty() {
        parts.push(data_block("spellings", &[], &spellings));
    }
    Some(format!(
        "<writing_guide>\n{}\n</writing_guide>",
        parts.join("\n")
    ))
}

/// Builds the style context for a new entry from the entries on disk.
///
/// `Ok(None)` when the schema has no `ai` settings.
pub fn build_style_context(
    content_dir: &Path,
    schema: &SchemaFile,
    target: &Value,
    exclude_id: Option<&str>,
) -> eyre::Result<Option<StyleContext>> {
    let Some(settings) = WriterSettings::from_schema(schema)? else {
        return Ok(None);
    };
    let entries = content::list_entries(content_dir, schema)?;
    let examples = pick_examples(&entries, target, exclude_id, &settings);
    Ok(Some(StyleContext {
        guide: render_guide(&settings.guide),
        examples: render_examples(&examples, schema, &settings),
        example_ids: examples.into_iter().map(|e| e.id).collect(),
    }))
}

fn brands(data: &Value, settings: &WriterSettings) -> HashSet<String> {
    settings
        .brand_field
        .as_deref()
        .map(|f| split_list(data.get(f)).collect())
        .unwrap_or_default()
}

/// Tags keyed by field, so "Global" as a region doesn't match "Global" as an
/// industry.
fn tags(data: &Value, settings: &WriterSettings) -> HashSet<(String, String)> {
    settings
        .tag_fields
        .iter()
        .flat_map(|f| split_list(data.get(f)).map(move |t| (f.clone(), t)))
        .collect()
}

/// Splits a comma separated string, or an array of strings, into normalised
/// items: trimmed, lower case, inner spaces collapsed, empties dropped.
fn split_list(value: Option<&Value>) -> impl Iterator<Item = String> {
    let raw: Vec<String> = match value {
        Some(Value::String(s)) => s.split(',').map(str::to_string).collect(),
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .flat_map(|s| s.split(','))
            .map(str::to_string)
            .collect(),
        _ => Vec::new(),
    };
    raw.into_iter()
        .map(|s| {
            s.split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase()
        })
        .filter(|s| !s.is_empty())
}
