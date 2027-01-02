//! Calls to Claude, with errors an editor can act on.

use std::fmt;

use anthropic::types::messages::{
    ContentBlock, EffortLevel, JsonOutputFormat, MessageCreateParams, MessageCreateSystem,
    MessageParam, OutputConfig, StopReason, ThinkingConfigParam,
};
use serde_json::Value;

use super::AiWriter;

/// Why a call to Claude gave no usable result.
#[derive(Debug, Clone, PartialEq)]
pub enum AiError {
    /// Claude declined to write this.
    Refused,
    /// The call took too long.
    Timeout,
    /// The API is overloaded or rate limited.
    Busy,
    /// A limit of ours: the per-user limit or the daily budget.
    LimitReached(String),
    /// The API returned an error.
    Api(String),
    /// The reply wasn't in the expected form.
    BadOutput(String),
}

impl AiError {
    /// Maps an SDK error. The detail goes to the log, not the editor.
    pub fn from_sdk(error: impl Into<anthropic::Error>) -> Self {
        let error: anthropic::Error = error.into();
        if error.is_timeout() {
            return Self::Timeout;
        }
        match &error {
            anthropic::Error::Api(e) if matches!(e.status().as_u16(), 429 | 503 | 529) => {
                Self::Busy
            }
            anthropic::Error::Event(e) if e.is_retryable() => Self::Busy,
            anthropic::Error::Connection(_) => {
                tracing::warn!("Claude call failed to connect: {error}");
                Self::Api("Claude couldn't be reached. Try again.".into())
            }
            _ => {
                tracing::warn!("Claude call failed: {error}");
                Self::Api("Claude returned an error. Try again.".into())
            }
        }
    }

    /// HTTP status for the writer's endpoints.
    pub fn status(&self) -> u16 {
        match self {
            Self::Refused => 422,
            Self::Timeout => 504,
            Self::Busy | Self::LimitReached(_) => 429,
            Self::Api(_) | Self::BadOutput(_) => 502,
        }
    }
}

impl fmt::Display for AiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Refused => write!(
                f,
                "Claude declined to write this. Nothing was changed. Try rewording the brief or the request."
            ),
            Self::Timeout => write!(
                f,
                "Claude took too long to reply. Nothing was changed. Try again."
            ),
            Self::Busy => write!(
                f,
                "Claude is busy right now. Nothing was changed. Try again in a minute."
            ),
            Self::LimitReached(why) => write!(f, "{why}"),
            Self::Api(why) => write!(f, "{why} Nothing was changed."),
            Self::BadOutput(why) => write!(
                f,
                "Claude's reply couldn't be used ({why}). Nothing was changed. Try again."
            ),
        }
    }
}

impl std::error::Error for AiError {}

/// Tokens used by one call.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Usage {
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
}

impl From<&anthropic::types::messages::Usage> for Usage {
    fn from(u: &anthropic::types::messages::Usage) -> Self {
        Self {
            input_tokens: u.input_tokens,
            output_tokens: u.output_tokens,
            cache_read_tokens: u.cache_read_input_tokens.unwrap_or(0),
            cache_write_tokens: u.cache_creation_input_tokens.unwrap_or(0),
        }
    }
}

/// A request with the writer's model, adaptive thinking and the given effort.
///
/// The system prompt is marked for caching: it holds the examples, which stay
/// the same across every step of one entry.
pub fn params(
    writer: &AiWriter,
    system: String,
    user: MessageParam,
    max_tokens: i64,
    effort: EffortLevel,
) -> MessageCreateParams {
    MessageCreateParams::new(writer.model.as_str(), [user], max_tokens)
        .system(MessageCreateSystem::from_raw(serde_json::json!([{
            "type": "text",
            "text": system,
            "cache_control": { "type": "ephemeral" },
        }])))
        .thinking(ThinkingConfigParam::adaptive())
        .output_config(OutputConfig::new().effort(effort))
}

/// Sends a request whose reply must match `schema`, and returns the parsed
/// JSON.
pub async fn json_call(
    writer: &AiWriter,
    params: MessageCreateParams,
    schema: Value,
    effort: EffortLevel,
) -> Result<(Value, Usage), AiError> {
    let params = params.output_config(
        OutputConfig::new()
            .effort(effort)
            .format(JsonOutputFormat::new(schema)),
    );
    let message = writer
        .client
        .messages()
        .create(params)
        .await
        .map_err(AiError::from_sdk)?;
    let usage = Usage::from(&message.usage);

    match message.stop_reason {
        Some(StopReason::Refusal) => return Err(AiError::Refused),
        Some(StopReason::MaxTokens) => {
            return Err(AiError::BadOutput("the reply was too long".into()));
        }
        _ => {}
    }
    let text: String = message
        .content
        .iter()
        .filter_map(|b| match b {
            ContentBlock::Text(t) => Some(t.text.as_str()),
            _ => None,
        })
        .collect();
    let value = serde_json::from_str(&text)
        .map_err(|_| AiError::BadOutput("the reply wasn't valid JSON".into()))?;
    Ok((value, usage))
}

/// The end of a streamed reply.
#[derive(Debug, Clone, PartialEq)]
pub struct Streamed {
    pub text: String,
    /// The reply hit the token limit before it finished.
    pub cut_short: bool,
    pub usage: Usage,
}

/// Streams a text reply, calling `on_text` with each piece as it arrives.
///
/// On an error or a refusal the text so far is dropped and an error returned,
/// so the caller can leave its copy unchanged. Dropping the future cancels the
/// request.
pub async fn stream_text(
    writer: &AiWriter,
    params: MessageCreateParams,
    mut on_text: impl FnMut(&str),
) -> Result<Streamed, AiError> {
    let mut stream = writer
        .client
        .messages()
        .create_stream(params)
        .accumulate()
        .await
        .map_err(AiError::from_sdk)?;
    let mut text = String::new();
    while let Some(event) = stream.try_next().await.map_err(AiError::from_sdk)? {
        if let Some(delta) = event.text_delta() {
            text.push_str(delta);
            on_text(delta);
        }
    }
    let message = stream.final_message().await.map_err(AiError::from_sdk)?;
    let usage = Usage::from(&message.usage);
    match message.stop_reason {
        Some(StopReason::Refusal) => Err(AiError::Refused),
        Some(StopReason::MaxTokens) => Ok(Streamed {
            text,
            cut_short: true,
            usage,
        }),
        _ => Ok(Streamed {
            text,
            cut_short: false,
            usage,
        }),
    }
}
