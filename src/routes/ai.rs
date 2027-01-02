//! "Write with AI" pages and endpoints, under `/apps/{app}/write/{schema}`.
//!
//! The server keeps no writer state. The page holds the brief, plan and
//! sections and sends what each step needs, so nothing reaches the content
//! store until the user saves.

use axum::{
    Extension, Json, Router,
    extract::{Multipart, Path, State},
    http::{HeaderMap, StatusCode},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
};
use axum_htmx::HxRequest;
use serde_json::{Value, json};
use tower_sessions::Session;

use crate::ai::brief;
use crate::ai::call::{AiError, Usage};
use crate::ai::compose::BriefInput;
use crate::ai::compose::Draft;
use crate::ai::guard;
use crate::ai::settings::{WriterSettings, field_title};
use crate::ai::style::{StyleContext, build_style_context};
use crate::ai::{AiWriter, checks, facts, images, plan, save, section};
use crate::app_context::AppContext;
use crate::auth;
use crate::routes::error_response_with_nav;
use crate::schema;
use crate::schema::models::{Kind, SchemaFile};
use crate::state::AppState;
use crate::templates::base_for_htmx;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/{schema_slug}", get(writer_page))
        .route("/{schema_slug}/brief", post(extract_brief))
        .route("/{schema_slug}/facts", post(extract_facts))
        .route("/{schema_slug}/plan", post(make_plan))
        .route("/{schema_slug}/section", post(write_section))
        .route("/{schema_slug}/images", post(suggest_images))
        .route("/{schema_slug}/check", post(check_draft))
        .route("/{schema_slug}/save", post(save_draft))
}

/// A schema the writer can be used on.
pub(crate) struct WriterTarget {
    pub schema: SchemaFile,
    pub settings: WriterSettings,
}

/// Checks the writer is on, the user may use it, and the schema is set up.
pub(crate) fn load_target(
    state: &AppState,
    app: &AppContext,
    role: &str,
    schema_slug: &str,
) -> Result<WriterTarget, (StatusCode, String)> {
    if state.ai.is_none() {
        return Err((
            StatusCode::NOT_FOUND,
            "Write with AI is off on this server.".into(),
        ));
    }
    if !crate::ai::can_use_writer(role) {
        return Err((
            StatusCode::FORBIDDEN,
            "Only editors and admins can use Write with AI.".into(),
        ));
    }
    let schemas_dir = state.config.app_schemas_dir(&app.app.slug);
    let schema = match schema::get_schema(&schemas_dir, schema_slug) {
        Ok(Some(s)) => s,
        Ok(None) => return Err((StatusCode::NOT_FOUND, "Schema not found.".into())),
        Err(e) => return Err((StatusCode::INTERNAL_SERVER_ERROR, format!("Error: {e}"))),
    };
    if schema.meta.kind == Kind::Single {
        return Err((
            StatusCode::NOT_FOUND,
            "Write with AI works on collections only.".into(),
        ));
    }
    match WriterSettings::from_schema(&schema) {
        Ok(Some(settings)) => Ok(WriterTarget { schema, settings }),
        Ok(None) => Err((
            StatusCode::NOT_FOUND,
            "Write with AI isn't set up for this schema.".into(),
        )),
        Err(e) => Err((StatusCode::INTERNAL_SERVER_ERROR, e.to_string())),
    }
}

pub(crate) fn ai_error(e: &AiError) -> Response {
    json_error(
        StatusCode::from_u16(e.status()).unwrap_or(StatusCode::BAD_GATEWAY),
        e.to_string(),
    )
}

pub(crate) fn writer(state: &AppState) -> &AiWriter {
    state
        .ai
        .as_ref()
        .expect("load_target checks the writer is on")
}

/// The house style for a new entry with these details.
#[allow(clippy::result_large_err)]
pub(crate) fn style_for(
    state: &AppState,
    app: &AppContext,
    target: &WriterTarget,
    input: &BriefInput,
    exclude_id: Option<&str>,
) -> Result<StyleContext, Response> {
    let content_dir = state.config.app_content_dir(&app.app.slug);
    match build_style_context(
        &content_dir,
        &target.schema,
        &input.details_value(),
        exclude_id,
    ) {
        Ok(Some(style)) => Ok(style),
        Ok(None) => Err(json_error(
            StatusCode::NOT_FOUND,
            "Write with AI isn't set up for this schema.",
        )),
        Err(e) => Err(json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string())),
    }
}

/// Applies the hourly limit and the daily budget before a model call.
pub(crate) async fn admit(state: &AppState, user_id: &str) -> Result<(), AiError> {
    guard::admit(writer(state), &state.pool, user_id).await
}

/// Logs one model call: tokens and cost in `ai_usage`, and a line in the
/// audit log. No brief or draft text is logged.
pub(crate) async fn log_use(
    state: &AppState,
    app_id: i64,
    user_id: &str,
    schema_slug: &str,
    action: &str,
    usage: Usage,
    estimated: bool,
) {
    let model = writer(state).model.clone();
    let record = guard::UsageRecord {
        user_id,
        app_id,
        schema_slug,
        action,
        model: &model,
        usage,
        estimated,
    };
    match guard::record(&state.pool, &record).await {
        Ok(cost) => state.audit.log_with_app(
            user_id,
            "ai_use",
            "ai",
            &format!("{schema_slug}/{action}"),
            Some(&format!(
                "{model}: {} input and {} output tokens, ${cost:.4}{}",
                usage.input_tokens + usage.cache_read_tokens + usage.cache_write_tokens,
                usage.output_tokens,
                if estimated {
                    " (estimated, stopped early)"
                } else {
                    ""
                }
            )),
            Some(app_id),
        ),
        Err(e) => tracing::error!("Couldn't log Write with AI use: {e}"),
    }
}

pub(crate) fn json_error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({ "error": message.into() }))).into_response()
}

/// Multipart bodies skip the CSRF middleware, so the writer checks the header
/// itself.
pub(crate) async fn check_csrf_header(session: &Session, headers: &HeaderMap) -> bool {
    match headers.get("X-CSRF-Token").and_then(|v| v.to_str().ok()) {
        Some(token) => auth::verify_csrf_token(session, token).await,
        None => false,
    }
}

fn field_info(schema: &SchemaFile, field: &str) -> Value {
    let def = schema.schema.get("properties").and_then(|p| p.get(field));
    let str_of = |key: &str| {
        def.and_then(|d| d.get(key))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    json!({
        "name": field,
        "title": field_title(schema, field),
        "description": str_of("description"),
        "multiline": str_of("format") == "textarea",
    })
}

/// What the page script needs to know about the schema.
fn page_config(app_slug: &str, target: &WriterTarget, csrf_token: &str) -> Value {
    let schema = &target.schema;
    let s = &target.settings;
    let slug = &schema.meta.slug;
    let infos = |fields: &[String]| -> Vec<Value> {
        fields.iter().map(|f| field_info(schema, f)).collect()
    };
    let opt = |f: &Option<String>| f.as_ref().map(|f| field_info(schema, f));
    json!({
        "app": app_slug,
        "schema": slug,
        "schema_title": schema.meta.title,
        "csrf": csrf_token,
        "base": format!("/apps/{app_slug}/write/{slug}"),
        "list_url": format!("/apps/{app_slug}/content/{slug}"),
        "details": infos(&s.detail_fields()),
        "brand_field": s.brand_field,
        "title_field": opt(&s.title(schema)),
        "plan_fields": infos(&s.plan_fields),
        "sections": infos(&s.section_fields(schema)),
        "quote_field": opt(&s.quote_field),
        "seo_title_field": opt(&s.seo_title_field),
        "seo_description_field": opt(&s.seo_description_field),
        "image_field": opt(&s.image_field),
        "image_multiple": s.image_field.as_ref().is_some_and(|f| {
            schema.schema.get("properties").and_then(|p| p.get(f)).and_then(|d| d.get("type"))
                == Some(&json!("array"))
        }),
        "uploads_url": format!("/apps/{app_slug}/uploads"),
        "max_brief_mb": brief::MAX_BRIEF_FILE_BYTES / (1024 * 1024),
    })
}

/// What the "Write with AI" launcher needs on a collection page, or `None`
/// when the writer can't be used there: it's off, the user is a viewer, or the
/// schema has no writer settings.
pub fn launcher_config(
    state: &AppState,
    app: &AppContext,
    role: &str,
    schema: &SchemaFile,
    csrf_token: &str,
) -> Option<Value> {
    if state.ai.is_none() || !crate::ai::can_use_writer(role) || schema.meta.kind == Kind::Single {
        return None;
    }
    let settings = WriterSettings::from_schema(schema).ok().flatten()?;
    let app_slug = &app.app.slug;
    let slug = &schema.meta.slug;
    let content_dir = state.config.app_content_dir(app_slug);
    let published = crate::content::list_entries(&content_dir, schema)
        .map(|entries| {
            entries
                .iter()
                .filter(|e| crate::content::get_entry_status(&e.data) == "published")
                .count()
        })
        .unwrap_or(0);
    Some(json!({
        "app": app_slug,
        "schema": slug,
        "schema_title": schema.meta.title,
        "csrf": csrf_token,
        "base": format!("/apps/{app_slug}/write/{slug}"),
        "write_url": format!("/apps/{app_slug}/write/{slug}"),
        "uploads_url": format!("/apps/{app_slug}/uploads"),
        "max_brief_mb": brief::MAX_BRIEF_FILE_BYTES / (1024 * 1024),
        "images": settings.image_field.is_some(),
        "published": published,
    }))
}

fn username_str(user: &allowthem_core::User) -> String {
    user.username
        .as_ref()
        .map(|u| u.as_str().to_string())
        .unwrap_or_default()
}

async fn writer_page(
    Extension(user): Extension<allowthem_core::User>,
    Extension(role): Extension<auth::CurrentUserRole>,
    HxRequest(is_htmx): HxRequest,
    State(state): State<AppState>,
    session: Session,
    app: AppContext,
    Path((_app_slug, schema_slug)): Path<(String, String)>,
) -> Response {
    let csrf_token = auth::ensure_csrf_token(&session).await;
    let ath_csrf = auth::ath_csrf(&session).await;
    let current_username = username_str(&user);

    let target = match load_target(&state, &app, &role.0, &schema_slug) {
        Ok(t) => t,
        Err((status, message)) => {
            return error_response_with_nav(
                &state,
                status,
                &message,
                is_htmx,
                &role.0,
                &current_username,
                &csrf_token,
                &ath_csrf,
            );
        }
    };

    let config = page_config(&app.app.slug, &target, &csrf_token);
    let rendered = state
        .templates
        .acquire_env()
        .map_err(|e| e.to_string())
        .and_then(|env| {
            env.get_template("ai/writer.html")
                .and_then(|t| {
                    t.render(minijinja::context! {
                        base_template => base_for_htmx(is_htmx),
                        csrf_token => csrf_token,
                        ath_csrf => ath_csrf,
                        user_role => role.0,
                        current_username => current_username,
                        app => app.template_context(),
                        nav_schemas => app.nav_schemas(&state.config),
                        schema_title => target.schema.meta.title,
                        schema_slug => schema_slug,
                        writer_config => minijinja::Value::from_serialize(&config),
                        ai_launcher => launcher_config(&state, &app, &role.0, &target.schema, &csrf_token)
                            .map(|c| minijinja::Value::from_serialize(&c)),
                    })
                })
                .map_err(|e| e.to_string())
        });
    match rendered {
        Ok(html) => Html(html).into_response(),
        Err(e) => {
            tracing::error!("Writer page render error: {e}");
            (StatusCode::INTERNAL_SERVER_ERROR, "Render error").into_response()
        }
    }
}

/// Takes the text out of an uploaded brief file. Nothing is stored.
async fn extract_brief(
    Extension(role): Extension<auth::CurrentUserRole>,
    State(state): State<AppState>,
    session: Session,
    headers: HeaderMap,
    app: AppContext,
    Path((_app_slug, schema_slug)): Path<(String, String)>,
    mut multipart: Multipart,
) -> Response {
    if let Err((status, message)) = load_target(&state, &app, &role.0, &schema_slug) {
        return json_error(status, message);
    }
    if !check_csrf_header(&session, &headers).await {
        return json_error(StatusCode::FORBIDDEN, "Invalid CSRF token");
    }

    let mut file: Option<(String, String, Vec<u8>)> = None;
    loop {
        match multipart.next_field().await {
            Ok(Some(field)) => {
                if field.name() != Some("file") {
                    continue;
                }
                let filename = field.file_name().unwrap_or("brief").to_string();
                let mime = field.content_type().unwrap_or("").to_string();
                match field.bytes().await {
                    Ok(bytes) => file = Some((filename, mime, bytes.to_vec())),
                    Err(_) => {
                        return json_error(StatusCode::BAD_REQUEST, "The upload didn't finish.");
                    }
                }
            }
            Ok(None) => break,
            Err(_) => return json_error(StatusCode::BAD_REQUEST, "The upload didn't finish."),
        }
    }
    let Some((filename, mime, bytes)) = file else {
        return json_error(StatusCode::BAD_REQUEST, "No file was sent.");
    };

    let name = filename.clone();
    let result =
        tokio::task::spawn_blocking(move || brief::extract_text(&name, &mime, &bytes)).await;
    match result {
        Ok(Ok(text)) => {
            let chars = text.chars().count();
            Json(json!({
                "filename": filename,
                "text": text,
                "chars": chars,
                "over_limit": chars > brief::MAX_BRIEF_CHARS,
            }))
            .into_response()
        }
        Ok(Err(e)) => json_error(StatusCode::UNPROCESSABLE_ENTITY, e.to_string()),
        Err(_) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "The file couldn't be read.",
        ),
    }
}

/// Picks the detail fields out of the note and the documents.
async fn extract_facts(
    Extension(user): Extension<allowthem_core::User>,
    Extension(role): Extension<auth::CurrentUserRole>,
    State(state): State<AppState>,
    app: AppContext,
    Path((_app_slug, schema_slug)): Path<(String, String)>,
    Json(input): Json<BriefInput>,
) -> Response {
    let target = match load_target(&state, &app, &role.0, &schema_slug) {
        Ok(t) => t,
        Err((status, message)) => return json_error(status, message),
    };
    if input.brief.trim().is_empty() && input.note.trim().is_empty() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "Write a brief or attach a document first.",
        );
    }
    let user_id = user.id.to_string();
    if let Err(e) = admit(&state, &user_id).await {
        return ai_error(&e);
    }
    let content_dir = state.config.app_content_dir(&app.app.slug);
    let entries = match crate::content::list_entries(&content_dir, &target.schema) {
        Ok(e) => e,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let known = facts::known_values(&entries, &target.settings);
    match facts::extract_facts(
        writer(&state),
        &target.schema,
        &target.settings,
        &input,
        &known,
    )
    .await
    {
        Ok((details, usage)) => {
            log_use(
                &state,
                app.app.id,
                &user_id,
                &schema_slug,
                "facts",
                usage,
                false,
            )
            .await;
            Json(json!({ "details": details })).into_response()
        }
        Err(e) => ai_error(&e),
    }
}

#[derive(serde::Deserialize)]
struct PlanBody {
    #[serde(flatten)]
    input: BriefInput,
    /// The entry being rewritten, which is never its own example.
    #[serde(default)]
    exclude_id: Option<String>,
}

/// Suggests titles, the short fields and section outlines.
async fn make_plan(
    Extension(user): Extension<allowthem_core::User>,
    Extension(role): Extension<auth::CurrentUserRole>,
    State(state): State<AppState>,
    app: AppContext,
    Path((_app_slug, schema_slug)): Path<(String, String)>,
    Json(body): Json<PlanBody>,
) -> Response {
    let target = match load_target(&state, &app, &role.0, &schema_slug) {
        Ok(t) => t,
        Err((status, message)) => return json_error(status, message),
    };
    if body.input.is_empty() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "Add the details or some notes first.",
        );
    }
    let user_id = user.id.to_string();
    if let Err(e) = admit(&state, &user_id).await {
        return ai_error(&e);
    }
    let style = match style_for(
        &state,
        &app,
        &target,
        &body.input,
        body.exclude_id.as_deref(),
    ) {
        Ok(s) => s,
        Err(r) => return r,
    };
    match plan::make_plan(
        writer(&state),
        &target.schema,
        &target.settings,
        &style,
        &body.input,
    )
    .await
    {
        Ok((plan, usage)) => {
            log_use(
                &state,
                app.app.id,
                &user_id,
                &schema_slug,
                "plan",
                usage,
                false,
            )
            .await;
            Json(json!({ "plan": plan, "examples": style.example_ids })).into_response()
        }
        Err(e) => ai_error(&e),
    }
}

/// Writes one section and streams it as server-sent events: `delta` for each
/// piece, then `done` with the full new text, or `error`. If the editor stops,
/// the connection closes and the request to Claude is cancelled.
async fn write_section(
    Extension(user): Extension<allowthem_core::User>,
    Extension(role): Extension<auth::CurrentUserRole>,
    State(state): State<AppState>,
    app: AppContext,
    Path((_app_slug, schema_slug)): Path<(String, String)>,
    Json(body): Json<section::SectionRequest>,
) -> Response {
    use axum::response::sse::{Event, KeepAlive, Sse};

    let target = match load_target(&state, &app, &role.0, &schema_slug) {
        Ok(t) => t,
        Err((status, message)) => return json_error(status, message),
    };
    if let Err(message) = section::validate(&target.schema, &target.settings, &body) {
        return json_error(StatusCode::BAD_REQUEST, message);
    }
    let user_id = user.id.to_string();
    if let Err(e) = admit(&state, &user_id).await {
        return ai_error(&e);
    }
    let style = match style_for(
        &state,
        &app,
        &target,
        &body.input,
        body.exclude_id.as_deref(),
    ) {
        Ok(s) => s,
        Err(r) => return r,
    };

    // For logging a stopped call, whose real token counts never arrive.
    let prompt_chars = crate::ai::compose::system_prompt(&target.schema, &style)
        .chars()
        .count()
        + section::section_prompt(&target.schema, &target.settings, &body)
            .chars()
            .count();
    let streamed_chars = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let app_id = app.app.id;

    let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<Event>();
    let task_state = state.clone();
    tokio::spawn(async move {
        let pieces = tx.clone();
        let counter = streamed_chars.clone();
        let work = section::write_section(
            writer(&task_state),
            &target.schema,
            &target.settings,
            &style,
            &body,
            move |piece| {
                counter.fetch_add(piece.chars().count(), std::sync::atomic::Ordering::Relaxed);
                let _ = pieces.send(
                    Event::default()
                        .event("delta")
                        .data(json!({ "text": piece }).to_string()),
                );
            },
        );
        tokio::select! {
            result = work => {
                let event = match result {
                    Ok(done) => {
                        log_use(&task_state, app_id, &user_id, &schema_slug, "section", done.usage, false).await;
                        Event::default().event("done").data(
                            json!({ "text": done.text, "cut_short": done.cut_short }).to_string(),
                        )
                    }
                    Err(e) => Event::default()
                        .event("error")
                        .data(json!({ "error": e.to_string() }).to_string()),
                };
                let _ = tx.send(event);
            }
            // The editor stopped: dropping `work` cancels the request.
            _ = tx.closed() => {
                let usage = Usage {
                    input_tokens: guard::estimate_tokens(prompt_chars),
                    output_tokens: guard::estimate_tokens(
                        streamed_chars.load(std::sync::atomic::Ordering::Relaxed),
                    ),
                    ..Usage::default()
                };
                log_use(&task_state, app_id, &user_id, &schema_slug, "section", usage, true).await;
            }
        }
    });

    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv()
            .await
            .map(|event| (Ok::<_, std::convert::Infallible>(event), rx))
    });
    Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response()
}

#[derive(serde::Deserialize)]
struct ImagesBody {
    #[serde(flatten)]
    input: BriefInput,
    #[serde(default)]
    title: String,
    #[serde(default)]
    fields: serde_json::Map<String, Value>,
    #[serde(default)]
    sections: serde_json::Map<String, Value>,
}

/// Describes library images that have no description yet (a batch at a
/// time), then suggests the ones that suit the draft.
async fn suggest_images(
    Extension(user): Extension<allowthem_core::User>,
    Extension(role): Extension<auth::CurrentUserRole>,
    State(state): State<AppState>,
    app: AppContext,
    Path((_app_slug, schema_slug)): Path<(String, String)>,
    Json(body): Json<ImagesBody>,
) -> Response {
    let target = match load_target(&state, &app, &role.0, &schema_slug) {
        Ok(t) => t,
        Err((status, message)) => return json_error(status, message),
    };
    if target.settings.image_field.is_none() {
        return json_error(
            StatusCode::NOT_FOUND,
            "This schema has no image field for the writer.",
        );
    }
    let user_id = user.id.to_string();
    if let Err(e) = admit(&state, &user_id).await {
        return ai_error(&e);
    }
    let writer = writer(&state);
    let mut library = match images::library(&state.pool, app.app.id).await {
        Ok(l) => l,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };

    let uploads_dir = state.config.app_uploads_dir(&app.app.slug);
    let todo: Vec<images::LibraryImage> = library
        .iter()
        .filter(|i| i.description.is_none() && i.describable())
        .take(images::DESCRIBE_PER_REQUEST)
        .cloned()
        .collect();
    let mut described_now = 0;
    for batch in todo.chunks(images::DESCRIBE_BATCH) {
        let (pairs, usage) = match images::describe_batch(writer, &uploads_dir, batch).await {
            Ok(r) => r,
            Err(e) => return ai_error(&e),
        };
        if usage != Usage::default() {
            log_use(
                &state,
                app.app.id,
                &user_id,
                &schema_slug,
                "describe_images",
                usage,
                false,
            )
            .await;
        }
        for (hash, description) in pairs {
            if let Err(e) = images::save_description(
                &state.pool,
                app.app.id,
                &hash,
                &description,
                &writer.model,
            )
            .await
            {
                tracing::warn!("Failed to store an image description: {e}");
            }
            if let Some(img) = library.iter_mut().find(|i| i.hash == hash) {
                img.description = Some(description);
            }
            described_now += 1;
        }
    }
    let undescribed_left = library
        .iter()
        .filter(|i| i.description.is_none() && i.describable())
        .count();

    let details = body.input.details_value();
    let mut parts: Vec<(&str, &Value)> = Vec::new();
    if let Some(obj) = details.as_object() {
        parts.extend(obj.iter().map(|(k, v)| (k.as_str(), v)));
    }
    parts.extend(body.fields.iter().map(|(k, v)| (k.as_str(), v)));
    parts.extend(body.sections.iter().map(|(k, v)| (k.as_str(), v)));
    let draft = images::draft_text(&body.title, &parts);

    let suggestions = match images::suggest(writer, &draft, &library).await {
        Ok((s, usage)) => {
            if usage != Usage::default() {
                log_use(
                    &state,
                    app.app.id,
                    &user_id,
                    &schema_slug,
                    "suggest_images",
                    usage,
                    false,
                )
                .await;
            }
            s
        }
        Err(e) => return ai_error(&e),
    };
    let app_slug = &app.app.slug;
    let suggestions: Vec<Value> = suggestions
        .iter()
        .filter_map(|s| {
            let img = library.iter().find(|i| i.hash == s.hash)?;
            Some(json!({
                "hash": img.hash,
                "filename": img.filename,
                "mime": img.mime,
                "size": img.size,
                "url": format!("/apps/{app_slug}/uploads/file/{}/{}", img.hash, img.filename),
                "reason": s.reason,
            }))
        })
        .collect();
    Json(json!({
        "suggestions": suggestions,
        "described_now": described_now,
        "undescribed_left": undescribed_left,
        "library_size": library.len(),
    }))
    .into_response()
}

fn default_true() -> bool {
    true
}

#[derive(serde::Deserialize)]
struct CheckBody {
    #[serde(flatten)]
    input: BriefInput,
    #[serde(flatten)]
    draft: Draft,
    #[serde(default)]
    exclude_id: Option<String>,
    /// Also ask Claude to review language and claims.
    #[serde(default = "default_true")]
    review: bool,
}

/// Checks the draft: the local checks always, and Claude's review if asked.
/// A failed review still returns the local results.
async fn check_draft(
    Extension(user): Extension<allowthem_core::User>,
    Extension(role): Extension<auth::CurrentUserRole>,
    State(state): State<AppState>,
    app: AppContext,
    Path((_app_slug, schema_slug)): Path<(String, String)>,
    Json(body): Json<CheckBody>,
) -> Response {
    let target = match load_target(&state, &app, &role.0, &schema_slug) {
        Ok(t) => t,
        Err((status, message)) => return json_error(status, message),
    };
    let content_dir = state.config.app_content_dir(&app.app.slug);
    let entries = match crate::content::list_entries(&content_dir, &target.schema) {
        Ok(e) => e,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let others = checks::other_entry_texts(
        &entries,
        &target.schema,
        &target.settings,
        body.exclude_id.as_deref(),
    );
    let mut issues = checks::local_checks(
        &target.schema,
        &target.settings,
        &body.draft,
        &body.input,
        &others,
    );
    let mut review_error = None;
    let user_id = user.id.to_string();
    if body.review
        && let Err(e) = admit(&state, &user_id).await
    {
        review_error = Some(e.to_string());
    } else if body.review {
        match checks::review(
            writer(&state),
            &target.schema,
            &target.settings,
            &body.draft,
            &body.input,
        )
        .await
        {
            Ok((found, usage)) => {
                if usage != Usage::default() {
                    log_use(
                        &state,
                        app.app.id,
                        &user_id,
                        &schema_slug,
                        "review",
                        usage,
                        false,
                    )
                    .await;
                }
                issues.extend(found)
            }
            Err(e) => review_error = Some(e.to_string()),
        }
    }
    Json(json!({ "issues": issues, "review_error": review_error })).into_response()
}

/// Saves the draft as a new entry with status draft. This is the only step
/// that writes content.
async fn save_draft(
    Extension(user): Extension<allowthem_core::User>,
    Extension(role): Extension<auth::CurrentUserRole>,
    State(state): State<AppState>,
    app: AppContext,
    Path((_app_slug, schema_slug)): Path<(String, String)>,
    Json(body): Json<save::SaveRequest>,
) -> Response {
    let target = match load_target(&state, &app, &role.0, &schema_slug) {
        Ok(t) => t,
        Err((status, message)) => return json_error(status, message),
    };
    let mut data = match save::build_entry(&target.schema, &target.settings, &body) {
        Ok(d) => d,
        Err(problems) => {
            return (
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(json!({ "error": problems.join(" "), "problems": problems })),
            )
                .into_response();
        }
    };

    let content_dir = state.config.app_content_dir(&app.app.slug);
    let entry_dir = content_dir.join(&target.schema.meta.slug);
    let id = save::choose_id(&target.schema, &mut data, |id| {
        entry_dir.join(format!("{id}.json")).exists()
    });

    let ctx = crate::content::ValidationContext {
        entry_id: None,
        target_status: "draft",
        cache: &state.cache,
        app_slug: &app.app.slug,
        schema_slug: &schema_slug,
    };
    if let Err(errors) = crate::content::validate_content(&target.schema, &data, &ctx) {
        let problems: Vec<String> = errors.iter().map(|e| e.to_string()).collect();
        return (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "error": problems.join(" "), "problems": problems })),
        )
            .into_response();
    }

    let hashes = crate::uploads::extract_upload_hashes(&data);
    let id = match crate::content::save_entry(&content_dir, &target.schema, id.as_deref(), data) {
        Ok(id) => id,
        Err(e) => {
            tracing::error!("Write with AI save error: {e}");
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "The draft couldn't be saved.",
            );
        }
    };
    crate::cache::reload_entry(
        &state.cache,
        &state.etag_cache,
        &content_dir,
        &target.schema,
        &id,
        &app.app.slug,
    );
    let _ =
        crate::uploads::db_update_references(&state.pool, app.app.id, &schema_slug, &id, &hashes)
            .await;
    state.audit.log_with_app(
        &user.id.to_string(),
        "content_create",
        "content",
        &format!("{schema_slug}/{id}"),
        Some("Write with AI, saved as draft"),
        Some(app.app.id),
    );
    Json(json!({
        "id": id,
        "edit_url": format!("/apps/{}/content/{schema_slug}/{id}/edit", app.app.slug),
    }))
    .into_response()
}
