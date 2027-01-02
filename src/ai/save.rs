//! Step 8: turning the finished draft into an entry. Always a draft, never
//! published.

use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::checks;
use super::compose::{BriefInput, Draft, value_text};
use super::settings::{WriterSettings, field_title};
use crate::schema::models::{SchemaFile, StorageMode};

/// An upload chosen for the image field.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ImageRef {
    pub hash: String,
    pub filename: String,
    pub mime: String,
    #[serde(default)]
    pub size: u64,
}

/// What the page sends to save.
#[derive(Debug, Clone, Deserialize)]
pub struct SaveRequest {
    #[serde(flatten)]
    pub input: BriefInput,
    #[serde(flatten)]
    pub draft: Draft,
    #[serde(default)]
    pub images: Vec<ImageRef>,
}

fn prop<'a>(schema: &'a SchemaFile, field: &str) -> Option<&'a Value> {
    schema.schema.get("properties").and_then(|p| p.get(field))
}

/// A text value shaped for its property: a list of strings for an array
/// property (split on commas), otherwise the string.
fn shaped(schema: &SchemaFile, field: &str, text: &str) -> Value {
    let is_string_array = prop(schema, field).is_some_and(|d| {
        d.get("type") == Some(&json!("array"))
            && d.get("items").and_then(|i| i.get("type")) == Some(&json!("string"))
    });
    if is_string_array {
        Value::Array(
            text.split(',')
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .map(|s| Value::String(s.to_string()))
                .collect(),
        )
    } else {
        Value::String(text.to_string())
    }
}

/// Maps the draft onto the schema's fields, with `_status` set to draft.
///
/// The id field (such as `slug`) is made from the title when the draft has
/// none. Refused, with one message per problem, when a required field is
/// missing or the pull quote isn't in the brief word for word. The result
/// still has to pass the schema's own validation before it is saved.
pub fn build_entry(
    schema: &SchemaFile,
    settings: &WriterSettings,
    req: &SaveRequest,
) -> Result<Value, Vec<String>> {
    let mut data = Map::new();

    for f in settings.detail_fields() {
        let text = req
            .input
            .details
            .get(&f)
            .map(value_text)
            .unwrap_or_default();
        if !text.is_empty() {
            data.insert(f.clone(), shaped(schema, &f, &text));
        }
    }
    for (field, text) in req.draft.texts(schema, settings) {
        data.insert(field.clone(), shaped(schema, &field, &text));
    }
    if let Some(field) = &settings.image_field
        && !req.images.is_empty()
    {
        let refs: Vec<Value> = req
            .images
            .iter()
            .map(|i| {
                json!({ "hash": i.hash, "filename": i.filename, "mime": i.mime, "size": i.size })
            })
            .collect();
        let is_array = prop(schema, field).and_then(|d| d.get("type")) == Some(&json!("array"));
        let value = if is_array {
            Value::Array(refs)
        } else {
            refs.into_iter().next().unwrap_or(Value::Null)
        };
        data.insert(field.clone(), value);
    }
    if let Some(id_field) = &schema.meta.id_field
        && prop(schema, id_field).is_some()
        && !data
            .get(id_field)
            .is_some_and(|v| !value_text(v).is_empty())
        && !req.draft.title.trim().is_empty()
    {
        let slug = slug::slugify(req.draft.title.trim());
        if !slug.is_empty() {
            data.insert(id_field.clone(), Value::String(slug));
        }
    }

    let mut problems = Vec::new();
    let required: Vec<&str> = schema
        .schema
        .get("required")
        .and_then(Value::as_array)
        .map(|r| r.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    for field in required {
        if !data.get(field).is_some_and(|v| !value_text(v).is_empty()) {
            problems.push(format!(
                "{} is missing. Add it before saving.",
                field_title(schema, field)
            ));
        }
    }
    if let Some(field) = &settings.quote_field
        && let Some(quote) = data.get(field).map(value_text)
        && let Some(issue) = checks::quote_check(field, &quote, &req.input.fact_text())
    {
        problems.push(format!("{}: {}", field_title(schema, field), issue.message));
    }
    if !problems.is_empty() {
        return Err(problems);
    }

    // Whatever the request held, the writer only ever makes drafts.
    data.insert("_status".into(), Value::String("draft".into()));
    Ok(Value::Object(data))
}

/// Picks an unused id for a new directory-mode entry: the id the content
/// store would give it, with `-2`, `-3` and so on added if that is taken, so
/// saving never overwrites an existing entry. When the schema has an id field
/// it is set to match. `taken` says whether an id is in use. Single-file
/// schemas get `None`: their ids are generated and never collide.
pub fn choose_id(
    schema: &SchemaFile,
    data: &mut Value,
    taken: impl Fn(&str) -> bool,
) -> Option<String> {
    if schema.meta.storage != StorageMode::Directory {
        return None;
    }
    let base = crate::content::generate_entry_id(schema, data);
    let mut id = base.clone();
    let mut n = 2;
    while taken(&id) {
        id = format!("{base}-{n}");
        n += 1;
    }
    if let Some(id_field) = &schema.meta.id_field
        && data.get(id_field).is_some()
    {
        data[id_field] = Value::String(id.clone());
    }
    Some(id)
}
