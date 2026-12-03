# Security

DataLayer QA runs on the tester's own computer. These are the files that must stay off GitHub, and what to do if one leaks.

## Files that are never committed
`.gitignore` keeps all of these out of the repository:

| File / folder | What it is | Why it is private |
|---|---|---|
| `google-oauth-client.json` | Google Cloud *Desktop app* OAuth client (`client_id` + `client_secret`) used by **Send to Google Sheets** | Lets anyone run sign-ins under your Google Cloud project. Use `google-oauth-client.example.json` as the template. |
| `sessions/google-token.json` | The signed-in tester's Google refresh token (written with owner-only permissions) | Gives access to that person's Google Drive files the tool created. |
| `certs/ca-key.pem`, `certs/ca.pem` | The certificate authority of the iPhone Wi-Fi proxy (key written with owner-only permissions) | Every iPhone that installed the certificate trusts this key. With it, anyone could read that phone's secure (HTTPS) traffic. |
| `sessions/`, `DataLayer QA data/` | Captured events, QA sheets, screenshots, reports, and for websites a Chrome profile (cookies, saved logins) | Client data and personal sign-ins. |
| `dist/`, `build/` | The packaged exe and its build files. `dist/` can also hold a copied data folder. | Built output, and may contain everything above. |
| `Data Layer QA Sample/`, `*.xlsx` (outside `test/fixtures`) | QA sheets | Client data. |
| `.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx` | Any other local secret | Always ignored. |

Each computer creates its own iPhone certificate (`certs/`) the first time the iPhone proxy starts. No two installs share a key, and none is shipped in the exe.

## How the tool protects itself while running
- The tester screen listens only on `127.0.0.1`. Requests whose `Host` header isn't `localhost` / `127.0.0.1` / `[::1]` are refused, which blocks DNS rebinding.
- `POST` requests must come from the tool's own page (`Origin` check), so another website open in the browser can't drive it (CSRF).
- `/api/ext/*` only accepts requests whose `Origin` is a Chrome extension (`chrome-extension://…`), which a web page cannot fake.
- Uploads are size-limited (sheets 25 MB, JSON 1 MB). File names are reduced to a plain name inside the session folder, and screenshots must really be PNG or JPEG.
- The iPhone proxy listens on the local network (the phone has to reach it) and runs only while an iOS capture is on.

## If a secret leaks
- **`google-oauth-client.json`:** in Google Cloud Console → APIs & Services → Credentials, reset the client secret (or delete the client and create a new *Desktop app* client). Replace the file and rebuild the exe.
- **`google-token.json`:** revoke DataLayer QA's access at <https://myaccount.google.com/permissions>, then sign in again from the tool.
- **`certs/ca-key.pem`:**
  1. On every iPhone, remove the certificate: Settings → General → VPN & Device Management, and Settings → General → About → Certificate Trust Settings.
  2. Delete the `certs/` folder. The tool creates a new one on its next start.
  3. Install the new certificate on the phones again.
- **Committed by mistake:** removing the file in a new commit isn't enough. Rotate the secret as above first, then rewrite the history (for example with `git filter-repo`) before anyone else clones the repo.

## Reporting a problem
Report security issues privately to the maintainers. Don't open a public issue.
