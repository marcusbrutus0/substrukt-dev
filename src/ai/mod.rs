//! "Write with AI": the case study writer.
//!
//! The feature is off unless `ANTHROPIC_API_KEY` is set. With no key there is
//! no client in the app state and the widget is not rendered.

pub mod brief;
pub mod call;
pub mod checks;
pub mod compose;
pub mod facts;
pub mod guard;
pub mod images;
pub mod plan;
pub mod prompt;
pub mod save;
pub mod section;
pub mod settings;
pub mod style;

use std::fmt;
use std::time::Duration;

use crate::rate_limit::RateLimiter;

pub const DEFAULT_MODEL: &str = "claude-opus-5-5";
pub const DEFAULT_REQUESTS_PER_HOUR: usize = 30;
pub const DEFAULT_DAILY_BUDGET_USD: f64 = 2.0;

/// Whether a user with this role may use the writer: editors and admins.
pub fn can_use_writer(role: &str) -> bool {
    crate::auth::has_min_role(role, "editor")
}

/// Settings for the writer, read from the environment.
#[derive(Clone, PartialEq)]
pub struct AiConfig {
    pub api_key: String,
    pub model: String,
    /// Model calls one user may start per hour.
    pub requests_per_hour: usize,
    /// Spend across all users per UTC day, after which calls are refused.
    pub daily_budget_usd: f64,
}

// Hand-written so the key never reaches a log line.
impl fmt::Debug for AiConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AiConfig")
            .field("api_key", &"<redacted>")
            .field("model", &self.model)
            .field("requests_per_hour", &self.requests_per_hour)
            .field("daily_budget_usd", &self.daily_budget_usd)
            .finish()
    }
}

impl AiConfig {
    /// Reads the process environment. See [`AiConfig::from_vars`].
    pub fn from_env() -> eyre::Result<Option<Self>> {
        Self::from_vars(|name| std::env::var(name).ok())
    }

    /// Builds the config from a variable lookup.
    ///
    /// Returns `Ok(None)` when `ANTHROPIC_API_KEY` is unset or blank, which
    /// turns the feature off. A set but malformed value is an error, so a typo
    /// in a limit fails at startup instead of silently using the default.
    pub fn from_vars(get: impl Fn(&str) -> Option<String>) -> eyre::Result<Option<Self>> {
        let non_blank = |name: &str| {
            get(name)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };

        let Some(api_key) = non_blank("ANTHROPIC_API_KEY") else {
            return Ok(None);
        };

        let model = non_blank("SUBSTRUKT_AI_MODEL").unwrap_or_else(|| DEFAULT_MODEL.to_string());

        let requests_per_hour = match non_blank("SUBSTRUKT_AI_REQUESTS_PER_HOUR") {
            None => DEFAULT_REQUESTS_PER_HOUR,
            Some(v) => match v.parse::<usize>() {
                Ok(n) if n > 0 => n,
                _ => eyre::bail!(
                    "SUBSTRUKT_AI_REQUESTS_PER_HOUR must be a whole number above 0, got {v:?}"
                ),
            },
        };

        let daily_budget_usd = match non_blank("SUBSTRUKT_AI_DAILY_BUDGET_USD") {
            None => DEFAULT_DAILY_BUDGET_USD,
            Some(v) => match v.parse::<f64>() {
                Ok(n) if n.is_finite() && n > 0.0 => n,
                _ => {
                    eyre::bail!("SUBSTRUKT_AI_DAILY_BUDGET_USD must be a number above 0, got {v:?}")
                }
            },
        };

        Ok(Some(Self {
            api_key,
            model,
            requests_per_hour,
            daily_budget_usd,
        }))
    }
}

/// The writer's shared handle: one API client, built once and cloned per call.
pub struct AiWriter {
    pub client: anthropic::Client,
    pub model: String,
    pub daily_budget_usd: f64,
    /// Keyed by user id.
    pub user_limiter: RateLimiter,
}

impl AiWriter {
    pub fn new(config: AiConfig) -> eyre::Result<Self> {
        let client = anthropic::Client::new(config.api_key.clone())
            .map_err(|e| eyre::eyre!("Failed to build the Anthropic client: {e}"))?;
        Ok(Self::with_client(client, config))
    }

    /// Used by tests to pass in a client backed by a mock transport.
    pub fn with_client(client: anthropic::Client, config: AiConfig) -> Self {
        Self {
            client,
            model: config.model,
            daily_budget_usd: config.daily_budget_usd,
            user_limiter: RateLimiter::new(config.requests_per_hour, Duration::from_secs(3600)),
        }
    }
}
