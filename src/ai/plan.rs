//! Step 4: the plan. Title options, the short fields, and an outline for each
//! section, for the user to approve or edit before anything is written.

use anthropic::types::messages::{EffortLevel, MessageParam};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::AiWriter;
use super::call::{self, AiError, Usage};
use super::compose::{self, BriefInput};
use super::settings::{WriterSettings, field_title};
use super::style::StyleContext;
use crate::schema::models::SchemaFile;

/// How many titles the plan offers.
pub const TITLE_OPTIONS: usize = 3;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Plan {
    #[serde(default)]
    pub title_options: Vec<String>,
    /// Short field values, by field name.
    #[serde(default)]
    pub fields: Map<String, Value>,
    /// Section outlines, by field name.
    #[serde(default)]
    pub sections: Map<String, Value>,
}

/// The short fields the plan fills in: `plan_fields`, then the pull quote and
/// the search fields, without repeats.
pub fn plan_output_fields(settings: &WriterSettings) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for f in settings
        .plan_fields
        .iter()
        .chain(&settings.quote_field)
        .chain(&settings.seo_title_field)
        .chain(&settings.seo_description_field)
    {
        if !out.contains(f) {
            out.push(f.clone());
        }
    }
    out
}

/// JSON schema the plan reply must match.
pub fn plan_schema(schema: &SchemaFile, settings: &WriterSettings) -> Value {
    let object = |fields: &[String], describe: &dyn Fn(&str) -> String| {
        let props: Map<String, Value> = fields
            .iter()
            .map(|f| {
                (
                    f.clone(),
                    json!({ "type": "string", "description": describe(f) }),
                )
            })
            .collect();
        json!({
            "type": "object",
            "properties": props,
            "required": fields,
            "additionalProperties": false,
        })
    };
    let field_desc = |f: &str| field_title(schema, f);
    let outline_desc = |f: &str| {
        format!(
            "Outline for {}: the points it covers, one per line",
            field_title(schema, f)
        )
    };
    json!({
        "type": "object",
        "properties": {
            "title_options": {
                "type": "array",
                "items": { "type": "string" },
                "description": format!("{TITLE_OPTIONS} different titles, best first"),
            },
            "fields": object(&plan_output_fields(settings), &field_desc),
            "sections": object(&settings.section_fields(schema), &outline_desc),
        },
        "required": ["title_options", "fields", "sections"],
        "additionalProperties": false,
    })
}

/// The task text for the plan.
pub fn plan_task(schema: &SchemaFile, settings: &WriterSettings) -> String {
    let mut lines = vec![format!(
        "Plan a new entry from the details and brief above. Nothing is written yet; the editor \
will review this plan first."
    )];
    lines.push(format!(
        "- title_options: {TITLE_OPTIONS} different titles in the style of the examples' titles, best first."
    ));
    for f in plan_output_fields(settings) {
        let title = field_title(schema, &f);
        let rule = if Some(&f) == settings.quote_field.as_ref() {
            " Copy a quote from the brief word for word, or leave it empty if the brief has none."
                .to_string()
        } else if Some(&f) == settings.seo_title_field.as_ref() {
            " At most 60 characters.".to_string()
        } else if Some(&f) == settings.seo_description_field.as_ref() {
            " At most 160 characters.".to_string()
        } else {
            " Write it in full, matching the same field in the examples.".to_string()
        };
        lines.push(format!("- fields.{f} ({title}):{rule}"));
    }
    for f in settings.section_fields(schema) {
        lines.push(format!(
            "- sections.{f} ({}): a short outline of what this section covers, one point per line, \
drawn from the brief. Don't write the section itself.",
            field_title(schema, &f)
        ));
    }
    lines.join("\n")
}

/// Builds the plan request. Kept apart from the call so it can be checked.
pub fn plan_request(
    writer: &AiWriter,
    schema: &SchemaFile,
    settings: &WriterSettings,
    style: &StyleContext,
    input: &BriefInput,
) -> anthropic::types::messages::MessageCreateParams {
    let user = format!(
        "{}\n\n{}",
        compose::brief_blocks(schema, settings, input),
        plan_task(schema, settings)
    );
    call::params(
        writer,
        compose::system_prompt(schema, style),
        MessageParam::user(user),
        16_000,
        EffortLevel::High,
    )
}

/// Asks Claude for a plan.
pub async fn make_plan(
    writer: &AiWriter,
    schema: &SchemaFile,
    settings: &WriterSettings,
    style: &StyleContext,
    input: &BriefInput,
) -> Result<(Plan, Usage), AiError> {
    let params = plan_request(writer, schema, settings, style, input);
    let (value, usage) = call::json_call(
        writer,
        params,
        plan_schema(schema, settings),
        EffortLevel::High,
    )
    .await?;
    let mut plan: Plan = serde_json::from_value(value)
        .map_err(|_| AiError::BadOutput("the plan was incomplete".into()))?;
    plan.title_options.retain(|t| !t.trim().is_empty());
    plan.title_options.truncate(TITLE_OPTIONS);
    Ok((plan, usage))
}
