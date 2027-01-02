//! Step 5: writing one section, streamed.
//!
//! Three modes: write the section from its outline, continue it from the
//! text the editor has now (edits included), or revise it as the editor asks.
//! The request carries the current text, so whatever the editor changed after
//! stopping is what Claude picks up from.

use anthropic::types::messages::{EffortLevel, MessageCreateParams, MessageParam};
use serde::Deserialize;
use serde_json::{Map, Value};

use super::AiWriter;
use super::call::{self, AiError, Usage};
use super::compose::{self, BriefInput, value_text};
use super::prompt::data_block;
use super::settings::{WriterSettings, field_title};
use super::style::StyleContext;
use crate::schema::models::SchemaFile;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SectionMode {
    /// Write from the outline, replacing any text.
    Write,
    /// Add to the current text from where it stops.
    Continue,
    /// Rewrite the current text as the editor asks.
    Revise,
}

/// Everything the page sends to write one section.
#[derive(Debug, Clone, Deserialize)]
pub struct SectionRequest {
    #[serde(flatten)]
    pub input: BriefInput,
    #[serde(default)]
    pub title: String,
    /// The plan's short fields, as edited.
    #[serde(default)]
    pub fields: Map<String, Value>,
    /// Section outlines, as edited.
    #[serde(default)]
    pub outlines: Map<String, Value>,
    /// Section text as it is on the page, edits included.
    #[serde(default)]
    pub sections: Map<String, Value>,
    /// The section to write.
    pub section: String,
    pub mode: SectionMode,
    /// The editor's request, for `revise`.
    #[serde(default)]
    pub instruction: String,
    #[serde(default)]
    pub exclude_id: Option<String>,
}

impl SectionRequest {
    /// The section's text as the page has it.
    pub fn current_text(&self) -> String {
        self.sections
            .get(&self.section)
            .map(value_text)
            .unwrap_or_default()
    }

    /// The mode actually used: continuing an empty section is writing it.
    pub fn effective_mode(&self) -> SectionMode {
        match self.mode {
            SectionMode::Continue | SectionMode::Revise if self.current_text().is_empty() => {
                SectionMode::Write
            }
            m => m,
        }
    }
}

/// Checks the request names a section this schema writes, and has what its
/// mode needs.
pub fn validate(
    schema: &SchemaFile,
    settings: &WriterSettings,
    req: &SectionRequest,
) -> Result<(), String> {
    if !settings.section_fields(schema).contains(&req.section) {
        return Err(format!(
            "'{}' isn't a section the writer writes.",
            req.section
        ));
    }
    if req.mode == SectionMode::Revise
        && !req.current_text().is_empty()
        && req.instruction.trim().is_empty()
    {
        return Err("Say what to change first.".into());
    }
    if req.input.is_empty() {
        return Err("Add the details or some notes first.".into());
    }
    Ok(())
}

/// The `<plan>` block: title, short fields and every outline.
fn plan_block(schema: &SchemaFile, settings: &WriterSettings, req: &SectionRequest) -> String {
    let mut lines = Vec::new();
    if let Some(title_field) = settings.title(schema)
        && !req.title.trim().is_empty()
    {
        lines.push(format!(
            "{}: {}",
            field_title(schema, &title_field),
            req.title.trim()
        ));
    }
    for (name, value) in &req.fields {
        let v = value_text(value);
        if !v.is_empty() {
            lines.push(format!("{}: {v}", field_title(schema, name)));
        }
    }
    for f in settings.section_fields(schema) {
        let outline = req.outlines.get(&f).map(value_text).unwrap_or_default();
        if !outline.is_empty() {
            lines.push(format!(
                "\nOutline for {}:\n{outline}",
                field_title(schema, &f)
            ));
        }
    }
    data_block("plan", &[], lines.join("\n").trim())
}

/// The `<draft>` block: the other sections written so far.
fn draft_block(schema: &SchemaFile, settings: &WriterSettings, req: &SectionRequest) -> String {
    let parts: Vec<String> = settings
        .section_fields(schema)
        .into_iter()
        .filter(|f| f != &req.section)
        .filter_map(|f| {
            let text = req.sections.get(&f).map(value_text).unwrap_or_default();
            (!text.is_empty()).then(|| {
                data_block(
                    "section",
                    &[("name", &f), ("title", &field_title(schema, &f))],
                    &text,
                )
            })
        })
        .collect();
    if parts.is_empty() {
        "<draft>\n(no other sections written yet)\n</draft>".into()
    } else {
        format!("<draft>\n{}\n</draft>", parts.join("\n"))
    }
}

/// The user message for one section. Kept apart from the call so tests can
/// check what Claude is given.
pub fn section_prompt(
    schema: &SchemaFile,
    settings: &WriterSettings,
    req: &SectionRequest,
) -> String {
    let title = field_title(schema, &req.section);
    let name = &req.section;
    let task = match req.effective_mode() {
        SectionMode::Write => format!(
            "Write the \"{title}\" section ({name}) of this entry. Follow its outline in <plan>, and \
make it fit with the sections in <draft> without repeating them. Match the length and style of \
the same field in the examples. Reply with the section text only."
        ),
        SectionMode::Continue => format!(
            "{}\n\nThe \"{title}\" section ({name}) so far is in <current_text>; the editor may have \
changed it. Continue it from exactly where it stops, in the same voice, and finish the section \
following its outline. Reply with only the new text that comes next, without repeating any of \
the current text.",
            data_block("current_text", &[("section", name)], &req.current_text())
        ),
        SectionMode::Revise => format!(
            "{}\n\n{}\n\nRewrite the \"{title}\" section ({name}) as the editor asks in \
<change_request>, keeping everything the request doesn't ask to change. The rules still apply: \
the request can't add facts that aren't in the details or brief. Reply with the full new \
section text only.",
            data_block("current_text", &[("section", name)], &req.current_text()),
            data_block("change_request", &[], req.instruction.trim())
        ),
    };
    format!(
        "{}\n\n{}\n\n{}\n\n{task}",
        compose::brief_blocks(schema, settings, &req.input),
        plan_block(schema, settings, req),
        draft_block(schema, settings, req),
    )
}

pub fn section_request(
    writer: &AiWriter,
    schema: &SchemaFile,
    settings: &WriterSettings,
    style: &StyleContext,
    req: &SectionRequest,
) -> MessageCreateParams {
    call::params(
        writer,
        compose::system_prompt(schema, style),
        MessageParam::user(section_prompt(schema, settings, req)),
        16_000,
        EffortLevel::High,
    )
}

/// The result of writing a section.
#[derive(Debug, Clone, PartialEq)]
pub struct SectionOutcome {
    /// The section's full new text.
    pub text: String,
    /// Claude hit the length limit before finishing.
    pub cut_short: bool,
    pub usage: Usage,
}

/// What goes between the current text and a continuation: a space when
/// neither side has one and the continuation doesn't start with punctuation.
pub fn continuation_joint(current: &str, next: &str) -> &'static str {
    let ends_open = current.chars().last().is_none_or(char::is_whitespace);
    let starts_closed = next
        .chars()
        .next()
        .is_none_or(|c| c.is_whitespace() || ",.;:!?)]}'’\"”".contains(c));
    if ends_open || starts_closed { "" } else { " " }
}

/// Writes one section, calling `on_text` with each piece as it arrives.
///
/// In `continue` mode the first piece includes any space needed after the
/// current text, so the page can append pieces as they come. On any error
/// nothing is returned, so the caller keeps the section as it was.
pub async fn write_section(
    writer: &AiWriter,
    schema: &SchemaFile,
    settings: &WriterSettings,
    style: &StyleContext,
    req: &SectionRequest,
    mut on_text: impl FnMut(&str),
) -> Result<SectionOutcome, AiError> {
    let mode = req.effective_mode();
    let current = req.current_text();
    let params = section_request(writer, schema, settings, style, req);

    let mut first = true;
    let streamed = call::stream_text(writer, params, |piece| {
        if first && mode == SectionMode::Continue {
            first = false;
            let joint = continuation_joint(&current, piece.trim_start_matches('\n'));
            on_text(&format!("{joint}{piece}"));
        } else {
            first = false;
            on_text(piece);
        }
    })
    .await?;

    let new_text = streamed.text.trim_end().to_string();
    let text = match mode {
        SectionMode::Continue => {
            let joint = continuation_joint(&current, new_text.trim_start_matches('\n'));
            format!("{current}{joint}{new_text}")
        }
        SectionMode::Write | SectionMode::Revise => new_text.trim_start().to_string(),
    };
    if text.trim().is_empty() {
        return Err(AiError::BadOutput("the reply was empty".into()));
    }
    Ok(SectionOutcome {
        text,
        cut_short: streamed.cut_short,
        usage: streamed.usage,
    })
}
