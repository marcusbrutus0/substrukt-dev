//! Per-schema writer settings, read from the schema's `x-substrukt.ai` block.
//!
//! A schema without the block doesn't get the writer. Example:
//!
//! ```json
//! "x-substrukt": {
//!   "title": "Case Studies", "slug": "case-studies",
//!   "ai": {
//!     "brand_field": "brand",
//!     "tag_fields": ["project_types", "industry", "region"],
//!     "examples": 3,
//!     "guide": {
//!       "notes": "Short sentences. British spelling.",
//!       "banned_phrases": ["game changer", "leverage"],
//!       "spellings": ["L'Oréal", "GitHub Copilot"]
//!     }
//!   }
//! }
//! ```

use serde::Deserialize;
use serde_json::Value;

use crate::schema::models::SchemaFile;

pub const DEFAULT_EXAMPLES: usize = 3;
pub const MAX_EXAMPLES: usize = 5;

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WritingGuide {
    /// Free-text house style notes.
    #[serde(default)]
    pub notes: String,
    /// Phrases the writer must never use.
    #[serde(default)]
    pub banned_phrases: Vec<String>,
    /// Names written exactly as they must appear.
    #[serde(default)]
    pub spellings: Vec<String>,
}

impl WritingGuide {
    pub fn is_empty(&self) -> bool {
        self.notes.trim().is_empty()
            && self.banned_phrases.iter().all(|p| p.trim().is_empty())
            && self.spellings.iter().all(|s| s.trim().is_empty())
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WriterSettings {
    /// Field holding the client or brand, comma separated. Best match first.
    #[serde(default)]
    pub brand_field: Option<String>,
    /// Fields holding comma separated tags. Used after the brand.
    #[serde(default)]
    pub tag_fields: Vec<String>,
    /// Fields shown from each example, in order. Empty means every string
    /// field, in schema order.
    #[serde(default)]
    pub example_fields: Vec<String>,
    /// How many published entries to use as examples.
    #[serde(default = "default_examples")]
    pub examples: usize,
    #[serde(default)]
    pub guide: WritingGuide,
}

fn default_examples() -> usize {
    DEFAULT_EXAMPLES
}

impl WriterSettings {
    /// Reads the settings from a schema.
    ///
    /// `Ok(None)` when the schema has no `ai` block. A block that is malformed
    /// or names a field the schema doesn't have is an error, so a typo shows up
    /// instead of quietly matching nothing.
    pub fn from_schema(schema: &SchemaFile) -> eyre::Result<Option<Self>> {
        let Some(raw) = schema.schema.get("x-substrukt").and_then(|m| m.get("ai")) else {
            return Ok(None);
        };
        let settings: Self = serde_json::from_value(raw.clone()).map_err(|e| {
            eyre::eyre!(
                "Invalid \"ai\" settings in schema '{}': {e}",
                schema.meta.slug
            )
        })?;

        if settings.examples == 0 || settings.examples > MAX_EXAMPLES {
            eyre::bail!(
                "\"ai.examples\" in schema '{}' must be between 1 and {MAX_EXAMPLES}, got {}",
                schema.meta.slug,
                settings.examples
            );
        }

        let properties = schema.schema.get("properties").and_then(Value::as_object);
        let unknown: Vec<&str> = settings
            .brand_field
            .iter()
            .chain(&settings.tag_fields)
            .chain(&settings.example_fields)
            .map(String::as_str)
            .filter(|f| !properties.is_some_and(|p| p.contains_key(*f)))
            .collect();
        if !unknown.is_empty() {
            eyre::bail!(
                "\"ai\" settings in schema '{}' name fields the schema doesn't have: {}",
                schema.meta.slug,
                unknown.join(", ")
            );
        }

        Ok(Some(settings))
    }

    /// The fields shown from each example: `example_fields`, or every string
    /// field in schema order.
    pub fn fields_for_examples(&self, schema: &SchemaFile) -> Vec<String> {
        if !self.example_fields.is_empty() {
            return self.example_fields.clone();
        }
        schema
            .schema
            .get("properties")
            .and_then(Value::as_object)
            .map(|props| {
                props
                    .iter()
                    .filter(|(name, def)| {
                        !name.starts_with('_')
                            && def.get("type").and_then(Value::as_str) == Some("string")
                    })
                    .map(|(name, _)| name.clone())
                    .collect()
            })
            .unwrap_or_default()
    }
}
