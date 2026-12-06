# Architecture

PolyU 控制台 3.0.0 serves a Vue 3 browser application and JSON API from the same Node.js process. Its primary deployment is one personal workspace shared by that owner's devices. Hash routes keep the current view, language switch, search, and global assistant in one application shell.

## Components

| Component | Implementation | Responsibility |
|---|---|---|
| Browser application | `web/src/`, `web/styles/` | Seven views, locally bundled Vue, shared navigation, bilingual templates and the installable PWA. |
| HTTP service | `server.mjs`, `server/private-server.mjs` | Serves the application, selects local or private mode, checks requests, resolves connector data and calls the configured model. |
| School connectors | `server/canvas-*.mjs`, `server/cloud-canvas.mjs`, `server/graph-mail.mjs`, `bridge/` | Read-only Canvas, Microsoft Graph and local browser sources. |
| Private desktop | `deploy/private-browser/`, `server/browser-*.mjs` | Separate Linux user and Chrome profile. The authenticated owner can use the remote desktop; the app reads school records over a local Unix socket. |
| Assistant and AI | `server/copilot-context.mjs`, `server/workspace-copilot.mjs`, `server/ai-*.mjs` | Ranks bilingual evidence, validates citations, stores conversation history and sends requests to the selected provider. |
| Durable state | `server/private-json.mjs`, `server/workspace-state.mjs`, `server/personal-tasks.mjs`, `server/translations.mjs` | Private files, revision checks, tasks, preferences, course progress, bookmarks and cached translations. |

## Request and storage boundaries

In local mode, Node binds to loopback and serves demo data or the owner's local connections. The active browser holds its task list and display state. Assistant history, translations, AI settings and connector files use `.data/`. The local bridge opens a persistent browser profile for the initial provider sign-in.

Private mode requires an HTTPS origin and an initial owner password. The reverse proxy forwards the full site to Node; read and write access to private endpoints requires owner authentication. `/healthz` is public. Device publishing uses a separate optional sync key restricted to snapshot uploads. The server stores workspace and integration state under `.data/private/`. A native install maps `.data/` to `/var/lib/polyflow/`. Local browser profiles and private-server profiles all contain personal data. [Security policy](../SECURITY.md)

JSON files with revisioned updates are committed by writing a temporary file and renaming it in place. Concurrent changes are serialized within one Node process. A stale update gets an HTTP 409 and the client can reload. Run one writer per data directory. The UI refreshes workspace preferences and tasks periodically and on focus; the assistant checks its saved state when opened. Local completion, Canvas submission and course-file bookmarks have distinct meanings.

## Connecting a school account

**Canvas OAuth.** Register the exact Web redirect URI `https://planner.example.com/api/integrations/canvas/oauth/callback` for the deployed instance. Put the school-issued client ID and client secret in the server environment. The following scoped GET permissions correspond to course discovery, assignments, the owner's submission status and course modules.

```text
url:GET|/api/v1/courses
url:GET|/api/v1/courses/:course_id/assignments
url:GET|/api/v1/courses/:course_id/assignments/:assignment_id/submissions/:user_id
url:GET|/api/v1/courses/:course_id/modules
url:GET|/api/v1/courses/:course_id/modules/:module_id/items
```

Personal tokens can be used where provided by the institution. Calendar Feed imports due dates and events. A private-server browser connection can supply assignments and module resources while an existing calendar subscription supplies events. Caches belong to the active connection; a failed or partial read can retain previously verified items and surface a status notice.

**Microsoft 365.** Register a Web application with callback `https://planner.example.com/api/integrations/outlook/graph/callback`. The delegated Graph flow requests `Mail.Read` and `offline_access`; configure the tenant explicitly for a single-tenant registration. The local Outlook web bridge also supports a signed-in browser and depends on the web application's behavior. The optional server browser reads the visible Flagged view. School authorization changes and provider UI changes can require a fresh login or connector update.

## Model evidence and output

The active AI provider controls the assistant, translations, mail summaries and material AI. DeepSeek uses Chat Completions. ChatGPT uses the OpenAI Responses API with the selected model and supported reasoning effort. The server encrypts each saved API key and returns only status and preferences to the UI.

The global assistant reads from the active Canvas/Outlook snapshots, stored tasks and bookmarks, and the translation cache. It ranks original and translated labels, observes the selected scope, includes aggregate counts and recent conversation, and bounds the model input. Private mode builds evidence on the server; local mode can include an explicit projection of the current local workspace. References are accepted only for records actually supplied to the model and navigation metadata is resolved by the server. Suggested tasks are stored only on user confirmation. Batch label translations persist across restarts.

The service worker can cache an eligible application shell. Private responses use `no-store`; private data APIs remain online requests. Optional model and provider connections are described in the [environment template](../.env.example).
