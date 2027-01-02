//! Step 9: keeping use in bounds.
//!
//! Editors and admins only ([`super::can_use_writer`]), a per-user hourly
//! limit, a daily spend cap across all users, and a log of each model call
//! with its tokens and cost. The log never holds brief or draft text.

use sqlx::SqlitePool;

use super::AiWriter;
use super::call::{AiError, Usage};

/// Dollars per million tokens, `(input, output)`, by model id prefix.
/// Unknown models are priced as the most expensive, so the cap errs safe.
const PRICES: &[(&str, f64, f64)] = &[
    ("claude-fable-5-2", 8.0, 40.0),
    ("claude-mythos-5-2", 8.0, 40.0),
    ("claude-fable-5", 10.0, 50.0),
    ("claude-mythos-5", 10.0, 50.0),
    ("claude-opus-5-5", 4.0, 20.0),
    ("claude-opus-5", 5.0, 25.0),
    ("claude-opus-4", 5.0, 25.0),
    ("claude-sonnet-5", 2.0, 10.0),
    ("claude-sonnet-4", 3.0, 15.0),
    ("claude-haiku-5", 0.10, 0.50),
    ("claude-haiku-4", 1.0, 5.0),
];
const UNKNOWN_PRICE: (f64, f64) = (10.0, 50.0);

/// `(input, output)` dollars per million tokens. The longest matching prefix
/// wins, so `claude-opus-5-5` isn't priced as `claude-opus-5`.
pub fn price_per_mtok(model: &str) -> (f64, f64) {
    PRICES
        .iter()
        .filter(|(prefix, _, _)| model.starts_with(prefix))
        .max_by_key(|(prefix, _, _)| prefix.len())
        .map(|(_, i, o)| (*i, *o))
        .unwrap_or(UNKNOWN_PRICE)
}

/// What a call cost. Cache reads are priced at a tenth of input and cache
/// writes at 1.25 times, which is at or above the real rates.
pub fn cost_usd(model: &str, usage: &Usage) -> f64 {
    let (input, output) = price_per_mtok(model);
    (usage.input_tokens as f64 * input
        + usage.output_tokens as f64 * output
        + usage.cache_read_tokens as f64 * input * 0.1
        + usage.cache_write_tokens as f64 * input * 1.25)
        / 1_000_000.0
}

/// A rough token count for text: about four characters a token.
pub fn estimate_tokens(chars: usize) -> i64 {
    chars.div_ceil(4) as i64
}

/// Spend so far today (UTC), across all users.
pub async fn spent_today(pool: &SqlitePool) -> eyre::Result<f64> {
    let (spent,): (Option<f64>,) =
        sqlx::query_as("SELECT SUM(cost_usd) FROM ai_usage WHERE created_at >= date('now')")
            .fetch_one(pool)
            .await?;
    Ok(spent.unwrap_or(0.0))
}

/// Lets a request through, or says why not: the user's hourly limit, then
/// the daily budget.
pub async fn admit(writer: &AiWriter, pool: &SqlitePool, user_id: &str) -> Result<(), AiError> {
    let spent = spent_today(pool).await.map_err(|e| {
        tracing::error!("Couldn't read today's AI spend: {e}");
        AiError::LimitReached("Write with AI is unavailable right now. Try again later.".into())
    })?;
    if spent >= writer.daily_budget_usd {
        return Err(AiError::LimitReached(
            "Today's Write with AI budget is used up. It resets at midnight UTC.".into(),
        ));
    }
    if !writer.user_limiter.check(user_id) {
        return Err(AiError::LimitReached(
            "You've reached the hourly limit for Write with AI. Try again later.".into(),
        ));
    }
    Ok(())
}

/// One model call, for the log.
#[derive(Debug, Clone)]
pub struct UsageRecord<'a> {
    pub user_id: &'a str,
    pub app_id: i64,
    pub schema_slug: &'a str,
    /// plan, section, describe_images, suggest_images or review.
    pub action: &'a str,
    pub model: &'a str,
    pub usage: Usage,
    /// The tokens are an estimate, because the call was stopped.
    pub estimated: bool,
}

/// Stores a call's tokens and cost. Returns the cost.
pub async fn record(pool: &SqlitePool, r: &UsageRecord<'_>) -> eyre::Result<f64> {
    let cost = cost_usd(r.model, &r.usage);
    sqlx::query(
        "INSERT INTO ai_usage (user_id, app_id, schema_slug, action, model, input_tokens,
             output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, estimated)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(r.user_id)
    .bind(r.app_id)
    .bind(r.schema_slug)
    .bind(r.action)
    .bind(r.model)
    .bind(r.usage.input_tokens)
    .bind(r.usage.output_tokens)
    .bind(r.usage.cache_read_tokens)
    .bind(r.usage.cache_write_tokens)
    .bind(cost)
    .bind(r.estimated)
    .execute(pool)
    .await?;
    Ok(cost)
}
