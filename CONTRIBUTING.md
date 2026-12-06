# Contributing to PolyFlow

PolyFlow is a Vue 3 and Node.js workspace for one person. Changes should work with the shipped demo, respect the owner's saved data and remain usable from a keyboard and a phone.

## Run locally

Use Node.js 20+ and Python 3.9+ for testing and packaging. From the repository root, `DEEPSEEK_MOCK=1 node server.mjs` starts the demo and a simulated AI service at <http://127.0.0.1:4173>. The main application uses the vendored Vue runtime and Node's standard library. The optional remote browser has its own dependency manifest and lockfile.

```sh
npm run check && npm test
python3 deploy/systemd/package_browser.py
```

The first command checks JavaScript syntax, compiles Vue templates and runs the JavaScript and Python tests. The second builds a source allowlist archive and boots an extracted private-mode server with temporary credentials. Generated archives go into `.runtime/`.

## Preparing a change

- For a connector change, test with synthetic fixtures. Distinguish manual completion from school submission status, preserve previously reported progress during partial reads, and keep data from different accounts isolated.
- For a UI change, test the desktop and phone layouts, keyboard access and both interface languages. Use the application translator and add missing entries to the shared message dictionary. Use demonstration data when attaching a screenshot.
- For a new API, exercise it through its normal local or authenticated private server route. Cover origin checks, revision conflicts and cancellation when applicable. Keep source navigation and model actions bound to verified records.
- Document new public settings in `.env.example`. Changes to static resources may also require an update to the service worker cache and the release allowlist. Verify the packaged application and update the relevant deployment example.
- In your pull request, describe the user-facing change, list the checks you ran and mention any migration step. Use the private reporting channel for security findings. [Security policy](SECURITY.md)

## License

Project contributions are distributed under the MIT License. Preserve existing attribution and document redistribution rights for any third-party asset you add. [License](LICENSE) · [Architecture](docs/ARCHITECTURE.md)
