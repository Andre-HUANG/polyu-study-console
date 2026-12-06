# Maintainer guide

## Find the component

- Edit `web/src/App.js` for navigation, keyboard shortcuts and the seven-page shell. Views live in `web/src/views/`; reusable drawers and cards are under `web/src/components/`. The local Vue runtime is mapped in `web/index.html`.
- Follow `server.mjs` for local requests and feature wiring. Private requests pass through `server/private-server.mjs` for owner authentication and same-origin handling. The server-side storage and connector map is in the [architecture guide](ARCHITECTURE.md).
- The product's built-in Chinese/English text is in `web/src/messages.js`; the translator and background translation queue are in `web/src/i18n.js`. Translation data lives with the user's workspace.
- `deploy/systemd/` contains public host installation examples and the release packager. `deploy/private-browser/` contains the optional browser unit and its small locked dependency tree. [Deployment guide](../deploy/systemd/README.md)

## Reproduce a report

Start in an isolated checkout or temporary fixture using demonstration records. `DEEPSEEK_MOCK=1 node server.mjs` exercises model-dependent interactions locally. For school-connector issues, record the connection type, application version, visible status and a synthetic example of the data shape. Preserve the difference between an unreadable course, an assignment with no deadline, and a known submission.

For layout changes, exercise a narrow phone layout and a desktop layout, switch language, and open and close the affected drawer with the keyboard. When testing the global assistant, follow a cited record, add a suggested task and reopen the conversation. Use two independent browser contexts against a single temporary private-mode instance for cross-device state.

## Prepare a release

1. Keep version metadata consistent in the package and status responses. Update the documentation and gallery when user-visible behavior changes.
2. Run `npm run check && npm test`, followed by `python3 deploy/systemd/package_browser.py`. The release is written to `.runtime/build/polyflow-server.tar.gz`. The `--existing` option verifies an existing archive; `--publish` copies a verified package to the local `.runtime/releases/` directory.
3. Review the files selected for source control and the archive allowlist separately. Check that screenshots and fixtures contain only demonstration records and that all sensitive settings in the example environment have empty values.
4. Start an extracted package, load its private login page and exercise required features using a temporary data directory. Browser reader functionality is an optional Ubuntu integration that additionally requires the separate Chrome service.

For contribution expectations and reporting security issues, see the [contribution guide](../CONTRIBUTING.md) and [security policy](../SECURITY.md).
