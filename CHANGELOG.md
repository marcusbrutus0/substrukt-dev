# Changelog

## v0.16.1

### Features

- **Write with AI** is now a floating button that opens a brief composer:
  type or paste the brief, attach documents and images, and send. The draft
  page builds the whole entry by itself, starting with the detail fields
  picked out of the brief, and ends on a readable draft to check and save.
  What the editor types can also ask for a focus, tone or length.

### Bug Fixes

- Saving a schema after reaching the editor through the admin sent an empty
  schema and failed with "Invalid JSON: EOF". The schema form now submits
  without htmx.

## v0.16.0

### Features

- **Write with AI**: an optional writer that drafts a whole entry in the
  house style of the published ones, using Claude. Turn it on with
  `ANTHROPIC_API_KEY` and an `ai` block in a schema's `x-substrukt` settings.
  It takes a brief (notes, or a PDF, Word or text file), plans titles, short
  fields and section outlines for approval, writes each section live with
  stop, continue, revise and undo, suggests images from the media library
  (each image is described once and the description kept), and checks the
  draft for banned phrases, copying from other entries, numbers and quotes
  not in the brief, search field lengths, language and unsupported claims.
  Saving always creates a draft; the writer never publishes.
- Editors and admins only, with a per-user hourly limit
  (`SUBSTRUKT_AI_REQUESTS_PER_HOUR`), a daily spend cap
  (`SUBSTRUKT_AI_DAILY_BUDGET_USD`) and a usage log of tokens and cost with
  no content in it.

## v0.14.6

### Bug Fixes

- **`MAX_BODY_SIZE` is honoured**: `--max-body-size` now reads the `MAX_BODY_SIZE`
  environment variable. Deployments that set it were silently running on the
  50 MB default, so any upload above that was rejected with a 413 before the
  request reached a handler -- taking the rest of the submitted form with it.
- **Uploads in arrays land in the right slot**: array rows are parsed in the
  browser's index space rather than being compacted on the way in. Removing a
  row and adding another could previously drop an upload into the wrong entry
  and leave an empty `{}` behind, which rendered as a populated row and
  resubmitted itself on every save. Existing entries carrying such rows are
  cleaned up the next time they are saved.
- **Rejected uploads fail the save**: a file that could not be stored (a
  disallowed MIME type, for example) was logged and skipped, so the entry saved
  with the previous asset still attached and reported success. The error is now
  shown on the form and the save is blocked.
- **More media types accepted**: `video/quicktime`, `video/x-matroska`,
  `video/mpeg`, `image/avif`, `image/heic`, and `image/heif`.

### Internal

- Array indices parsed from form data are bounded before they are used to size
  a `Vec`.

## v0.13.0

### New Features

- **Auth rebuild on allowthem**: User accounts, sessions, invitations, and API tokens now run on the `allowthem` library. Existing data migrates on first boot. Bearer-token API auth is app-scoped.
- **Email sending**: Built-in SMTP sender supporting StartTLS, implicit TLS, and unencrypted relays.
- **Password reset**: Self-service password reset flow with email-delivered tokens.
- **Email verification**: Unverified users are hard-blocked at login with a resend flow. Invitation-based signups are implicitly verified.
- **Advanced validation rules**: Schema-level rules (e.g. regex, bounds, cross-field constraints) enforced at publish time, with inline form hints.
- **Content references**: Recursive reference resolution, `label_field` for display, delete warnings when removing referenced entries.
- **Version history**: Version diff route, authorship metadata, API history endpoints, revamped history UI.
- **Bulk operations API**: Five new bulk endpoints for publish / unpublish / delete / update / create.
- **Media management**: Focal-point selection, upload deletion, export bundle fixes.
- **Shared query pipeline**: API pagination, sorting, and field filtering across content endpoints.
- **Admin UX polish**: Status filter, server-side sorting, date filtering, column sorting, schema entry counts, collapsible sidebar, array previews, unsaved-changes warnings, import confirmation.

### Bug Fixes

- Migrator now tolerates migrations applied by allowthem into the shared DB.
- `sort_entries` descending order fixed.
- Single-kind API returns an entry regardless of status.
- Flash messages correctly consumed on edit pages.
- Re-invite after expiry behavior pinned by tests.

### Internal

- 140+ new integration tests covering validation, references, history, bulk ops, media, pagination, and auth.
- Dependency upgrade to sqlx 0.9.

## v0.12.0

### New Features

- **Markdown rendering in the API**: Content fields with `format: "markdown"` can now be served as rendered HTML via the API. Add `?render=html` to any content GET endpoint to receive pre-rendered HTML instead of raw markdown. Rendered output is wrapped in `<div class="sk-markdown">` for easy CSS scoping -- style with `.sk-markdown h1`, `.sk-markdown p`, etc.

- **Schema-level render default**: Set `"render": "html"` in a schema's `x-substrukt` block to serve rendered HTML by default, without requiring `?render=html` on every request. Use `?render=raw` to override back to raw markdown when needed. Ideal for SSG consumers that always want HTML.

- **Enhanced markdown editor**: The EasyMDE editor now includes a full toolbar (bold, italic, strikethrough, headings, code, lists, links, images), side-by-side live preview that stays inline in the form, and full dark mode support matching the CMS theme.

- **Copy-to-clipboard buttons** for API tokens and invite URLs.

- **Formatted timestamps and audit details**: Dates in the admin UI are now human-readable instead of raw ISO strings. Audit log details are displayed as readable key-value pairs.

### Improvements

- Inline validation messages on required form fields when submitting.
- Flash messages added for entry deletion, invitation revocation, and other actions that previously gave no feedback.
- Active sidebar navigation link now has a clear visual indicator.
- Login form supports password manager autofill (`autocomplete` attributes).
- CSRF token expiry now shows a styled error page with guidance instead of plain text.
- Disabled pagination controls and buttons show proper visual states (opacity, cursor).
- Import Bundle button disabled until a file is selected.
- Delete App button uses danger styling.
- Invite URLs are now full absolute URLs.
- Schema validation errors use user-friendly language instead of internal jargon.
- Error pages (404, 403, 429, 500) now show the full sidebar navigation.
- Uploads empty state shows guidance text.
- Long text values in content lists are truncated with ellipsis.
- `title` field is sorted to appear first in content forms.
- Published status shown as Yes/No badges in content lists.

### Accessibility

- Accessible labels added to form controls: schema filter dropdown, app name input, role dropdown, and dark mode toggle.
- Login error messages announced to screen readers via `role="alert"`.

### Bug Fixes

- Fixed `_status` field appearing as an editable form field.
- Fixed sidebar app name not updating after rename (full page reload).
- Fixed navigation context missing on error pages.
