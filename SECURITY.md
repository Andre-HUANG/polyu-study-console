# Security policy

PolyFlow v1.0.x is a personal workspace. A private deployment gives one owner access from several devices. Everyone using the same owner account can read its courses, mail, tasks and conversations. The public repository contains software and demonstration data.

## Reporting a vulnerability

Use GitHub’s private reporting form when it is available. If the repository does not offer the form, ask the maintainer for a private contact channel in a public issue. Include an affected version and the conditions under which the issue occurs. Use synthetic records, blank configuration and redacted logs in reports. [GitHub security page](https://github.com/clpBlog/polyflow/security)

## What is stored and shared

| Data | Handling |
|---|---|
| University sign-in | Credentials and MFA are entered at the provider. Browser profiles contain live session cookies and require the same protection as credentials. |
| Workspace sign-in | The private server bootstraps from owner credentials in its environment. Changes require the current password, store a salted scrypt hash and revoke previous sessions. Session cookies are Secure, HttpOnly and scoped to the site. |
| Connected services | Saved Canvas and Microsoft OAuth credentials and private calendar subscriptions are encrypted. A configured `APP_ENCRYPTION_KEY` is a base64-encoded 32-byte key. Otherwise Node generates a key under `.data/`. Back up the configuration and data together in protected storage. |
| School records | Course snapshots, priority mail previews, reader bodies, translations, tasks and chat history are personal data. JSON stores and reader exports can contain readable text. Apply filesystem permissions and access-controlled, encrypted backups. |
| Model requests | With DeepSeek configured, the server sends batch labels for translation. Opening mail with automatic processing enabled or explicitly requesting a summary, translation or answer can send content to the configured model service. A workspace question includes ranked excerpts from the selected scope and recent conversation. API keys remain on the server. |
| Device uploads | If enabled, a dedicated sync key authorizes a device to upload validated Canvas and priority-mail snapshots. A publisher sends the configured fields to the owner's HTTPS workspace. Whoever holds this key can replace those snapshots. |

## Hosting

- Run local desktop mode on loopback. Its local APIs check the request host and protect browser mutations against cross-origin access. The local Python and macOS bridges use the desktop owner's privileges.
- Enable `POLYFLOW_PRIVATE_SERVER=1` on a single-owner server, configure the exact HTTPS origin and expose the reverse proxy. Keep Node bound or published to loopback. Keep OAuth callback query strings, request bodies, credentials and school data out of proxy and application logs.
- For a server-side Chrome installation, use the dedicated service account, persistent profile and local sockets in the systemd guide. Anyone with access to the private desktop may interact with the signed-in account. The browser's environment needs only its own settings. [Ubuntu deployment](deploy/systemd/README.md)
- Local workspace changes affect the planner. School connectors have read-only responsibilities. Opening an email in the provider's interface can invoke the provider's normal read behavior. Use separate mock records for testing.
- Conversations treat email, files and course text as untrusted evidence. The server validates source IDs and links against the selected records. Suggested tasks require an explicit user action.

## Removal and recovery

Disconnect providers in Settings and revoke access at the provider when appropriate. The mail reader and global assistant each have their own clear-history controls. Include browser storage, exported JSON and prior backups in a removal plan. Device sync keys, owner credentials and AI provider keys can be rotated independently. After suspected browser-profile exposure, revoke the corresponding provider sessions and reconnect. Protect `.env*`, `.data/`, system configuration, service profiles and their backups outside the release archive.
