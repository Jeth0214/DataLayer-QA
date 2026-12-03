# DataLayer QA (Android, iPhone & Website)

Checks the Firebase Analytics events an Android or iPhone app sends, or a website's `dataLayer` pushes (see [Website](#website)), against the **Data Layer Framework** sheet, and fills the sheet in:

- **Received Value**: the value the app actually sent (the team's own **Parameter Value** column is left as is)
- **QA Status**: Passed or Failed
- **Auditors Notes**: for Failed rows, the reason

The tester triggers each event on the phone by hand, following the sheet's **Event Trigger** steps. The tool captures the events:
- **Android:** through `adb logcat` with Firebase debug mode on.
- **iPhone:** through a Wi-Fi proxy on this computer that reads the app's Firebase uploads. No Mac, Xcode or cable is needed (see [iPhone](#iphone)).
- **Website:** the site's `dataLayer` pushes, in a Chrome window the tool opens or in your own Chrome with the DataLayer QA extension (see [Website](#website)).

> **Testers:** start at [Install](#install-once-per-computer).
> **Developers:** see [For developers](#for-developers) to run it from source, and [Security](#security-and-files-not-in-git) for the files that must never be committed.

## Install (once per computer)
DataLayer QA is one Windows program: **`DataLayer-QA.exe`**. Nothing else is installed with it.

1. Put `DataLayer-QA.exe` in a folder of its own that you can write to, for example `Documents\DataLayer QA` (not Program Files).
2. Double-click it. The first time, Windows SmartScreen may say *Windows protected your PC* because the program isn't signed: press **More info → Run anyway**.
3. The **DataLayer QA** window opens (plus a small black window: the tool's engine, which you can leave alone or minimize). The first start of each new version takes a few seconds while the tool prepares itself.

What each platform also needs:
- **Android:** `adb` (Android SDK Platform-Tools) on PATH. Or start the tool from a terminal with `DataLayer-QA.exe ui --adb "C:\path\to\adb.exe"`.
- **iPhone:** nothing on the computer. The iPhone gets a certificate the first time (see [iPhone](#iphone)).
- **Website:** Google Chrome installed (see [Website](#website)).

**Where your work is kept:** in a **`DataLayer QA data`** folder created next to the exe: `sessions\` (every session, its sheet, screenshots and reports), the report settings, the Google sign-in and the iPhone certificate (`certs\`). Copy or back up that folder to keep your sessions; to move the tool, move the exe together with it. (If the exe's folder can't be written to, the data goes to `%APPDATA%\DataLayerQA` instead.)

**Updating:** replace `DataLayer-QA.exe` with the new one. The `DataLayer QA data` folder and your sessions stay as they are.

## Start the tester screen
Double-click `DataLayer-QA.exe`. The tester screen opens in its own **DataLayer QA** window, with its own icon on the task bar and no address bar or tabs. (It is drawn by Google Chrome, or Microsoft Edge when Chrome isn't installed, using your own Chrome profile, so the DataLayer QA extension works in it.)
- **To stop the tool, close the DataLayer QA window.** The session is saved first, and the black window closes by itself a few seconds later. Closing the black window also stops it.
- Double-clicking the exe again while it is running opens the window again.
- With neither Chrome nor Edge, the screen opens as a tab in your default browser; then the tool keeps running until you close the black window. `DataLayer-QA.exe ui --no-app` does the same on purpose.

The page opens on a welcome screen that loads while it connects to the tool. Press **Start Debugging** and choose **Android**, **iOS** or **Website**. If a session is already in progress, Start Debugging goes straight back to it.

### Android: Connect → QA sheet → Test
A bar at the top shows the four steps (Platform · Connect · QA sheet · Test); click a finished step to go back to it.
1. **Connect.** Three blocks, each shown once the one before is done:
   1. **Choose the device.** The page lists the phones adb sees and refreshes on its own (or press **Refresh**). It is picked for you when only one is ready.
      - **USB:** plug the phone in with USB debugging on. A phone that shows **Tap “Allow” on the phone** is waiting for you to accept the prompt on its screen; **Offline: reconnect** means plug it in again.
      - **Wi-Fi:** press **Pair over Wi-Fi**. On the phone: Developer options → Wireless debugging → Pair device with pairing code. Enter the IP, port and 6-digit code under **Pair (once per phone)** and press **Pair device**. Then enter the port shown at the top of the Wireless debugging screen under **Connect** (the IP is filled in) and press **Connect**. The phone is selected and the window closes.
   2. **Choose the app to debug.** The apps installed on the phone are listed; type in **Search apps** to filter, and tick the one to test.
   3. **Start capture.** The app restarts with Firebase debug mode on. While capturing the button reads **Restart capture**; tick another app and press it to switch app (it asks first: the captured events are cleared).

   **Setup guides** has step-by-step help: turning on USB debugging, wireless debugging, and what to do when no events show up.

   The **Ready to test?** checklist on the right shows *adb found*, *Device connected and authorized*, *App installed*, *Firebase debug mode on* and *Capture running*. **Continue** unlocks when all five are ticked. The last item, *First Firebase event received*, is recommended: use the app until an event arrives, or press **Continue anyway**.
2. **QA sheet.** In Google Sheets: File → Download → Microsoft Excel (.xlsx), then drop the file. Capture keeps running. The page checks the sheet before you start:
   - which columns it found
   - how many events and parameters
   - things to fix: unknown Parameter Types, events with no Event Trigger steps, parameters listed twice, results carried over from an earlier round
   - which sheet events were already captured during Connect, and captured events that aren't in the sheet (with "did you mean…" for near-misses such as `add_to_kart`)

   A file that can't be read shows why, and the step stays open. **Sample sheet** gives you `Data Layer QA Sample/Datalayer QA Sample.xlsx` to see the expected format. Press **Start testing**.
3. **Test:** step 4 below. In the bar under the title:
   - **Change sheet** uploads another sheet without stopping capture. The tester's marks on the old sheet start over.
   - **Change app** starts a new session with the same QA sheet, for another app (Android: capture stops and you choose the device and app again; iOS: the proxy keeps running and you choose the app again). This session stays in Sessions.
   - **Change platform** stops capture and goes back to the platform choice. Every platform's steps start again from the first one with their defaults (no app, site or extra hosts; Website opens Inside the tool). The session is kept in Sessions, and opening it again brings back its own settings.
   - If capture stops (cable pulled), a red strip offers **Reconnect**.

   Opening a saved Android session from **Sessions** starts on Connect: connect the phone and Continue goes straight to the events.

### Website: Open site → QA sheet → Test
The same four steps as Android; step 2 is **Open site**.
1. **Open site.** Enter the address. The page checks it as you type (`shop.com` becomes `https://shop.com/`; anything that isn't an http(s) address is refused). Pick **Open in**:
   - **Inside the tool**: the site shows in a preview here.
   - **My Chrome (extension)**: your own Chrome, through the DataLayer QA extension. For sites whose bot check (Cloudflare Turnstile, some captchas) refuses the Chrome the tool runs, e.g. a form whose submit button never enables. See [My Chrome (extension)](#my-chrome-extension).

   Press **Open site** (while capturing it reads **Reopen**, or **Open this address** after you change the address). In the preview (**Check the site**), accept the cookie banner or sign in if the test needs it.

   **Ready to test?** shows: *Google Chrome found* (with the extension: *DataLayer QA extension*, Installed in this Chrome), *Website address*, *Site opened*, *Capture running*. **Continue** unlocks when those four are ticked. Two more are recommended:
   - **dataLayer found on the page**, with the GTM / Google tag container IDs it found. Checked again after every page load; if it's missing, accept the cookie banner.
   - **First push received.**

   **Setup guides** covers how it works, sign-in and new visitors, CAPTCHAs, and what to do when no dataLayer is found.
2. **QA sheet.** Same as Android. The site stays open, and pushes made while opening it are matched against the sheet.
3. **Test.** The site moves to the panel beside the events. **Change site** (on the strip above the events) goes back to Open site and shows a **New website** field. **Set new site** starts over on that site: capture stops and every step begins again (open the site, upload the QA sheet, test). The previous session is kept in Sessions.

GTM's own events (`gtm.js`, `gtm.dom`…) pushed before the sheet was uploaded are not kept. If your sheet lists them, reload the page once the sheet is in.

### iOS: Connect iPhone → QA sheet → Test
The same four steps; step 2 is **Connect iPhone**. Details in [iPhone](#iphone).
1. **Connect iPhone.** The screen walks you through it; each block appears once the one before is done:
   1. **Start the proxy.** (It reads **Restart proxy** while running.)
   2. **Set the iPhone's Wi-Fi proxy** to the big address shown (**Copy** copies it), then open any app or web page on the iPhone. A yellow warning means this computer's Wi-Fi is set to Public: set it to Private.
   3. **Install & trust the certificate.** Its sub-steps tick as the iPhone opens `http://qa.cert`, downloads the certificate, and passes **Test the certificate**.
   4. **Choose the app to test** (required). Use the app, send it to the background, and choose it under **Apps sending from this iPhone**, or type it under **Or type its bundle ID** and press **Choose**. Server-side GTM hosts are under **Advanced** here (**Apply**).

   **Ready to test?** shows: *Proxy running*, *iPhone connected through the proxy*, *Certificate trusted*, *App chosen and sending*. **Continue** unlocks when all four are ticked, i.e. once the chosen app's first upload has arrived (iOS sends in batches: send the app to the background).

   **Not seeing uploads? Sites the iPhone opened** (in step 4) lists the sites the iPhone opens, with **Read this host** for apps that use their own server-side GTM; it is read from then on, without a restart. **Setup guides** has the Wi-Fi proxy, the certificate, choosing the app, late events, server-side GTM, and what to undo when you're done.
2. **QA sheet.** Same as Android. The proxy keeps running, so the iPhone keeps its settings.
3. **Test.** The strip above the events shows the uploads read. **Setup** goes back to Connect iPhone.

### Testing each event (all platforms)
4. **For each event:** follow the Event Trigger steps on the phone and check the results as they appear. The tool listens all the time; there is nothing to arm first.
   - **Every fire gets its own table**, newest first, labelled with the screen it fired on (`screen_name` / `screen_class`).
   - Press **Use for report** on the table that should fill the sheet. Until one is chosen, the status shown combines all fires (a parameter fails if it failed in any of them).
   - Set the **Event status** on the bar above the tables: the tester's call on the event as a whole. Pick **Passed**, **Partial Passed**, **Partial Failed**, **Failed**, **Not Tested** or **Not Applicable** from the dropdown (coloured like the report, from **Report settings**), add optional **Notes** (the auditor's notes), and press **Save**. Nothing is set until you save. **Not Applicable** and **Not Tested** close the event at once (no table needed): the event and all its parameters go into the report with that status; **Reopen** clears it.
   - **Show event data** opens two columns: **Received** (exactly what the app sent) and **Needed by the sheet** (only the sheet's parameters the app sent; a parameter it did not send is left out here and shown as missing in the table). Each Received value has a small tag with the type the app actually sent (`string`, `number`, `array`, `bundle`), taken from Firebase's upload log; it turns red when it differs from the sheet's Parameter Type, and reads `unconfirmed` until that log arrives. Items can be collapsed; **Copy JSON** copies either column.
   - **Screenshots:** the phone screen is captured automatically each time a sheet event fires. Press **Take screenshot** on a table to replace it with the current screen. Click a thumbnail to enlarge it; a screenshot you took enlarges with its **Needed by the sheet** data beside it, as in the report. The report's **Screenshot** column gets, for the chosen table:
     1. the screenshot you took with **Take screenshot** (auto screenshots are not used), with its **Needed by the sheet** data beside it in one picture, else
     2. a picture of its **Needed by the sheet** data (drawn by the tool when the report is made), else
     3. nothing (left blank).
   - **Screen only / Screen + code:** **Take screenshot ▾** chooses how a screenshot you took goes in the report: **Screen only** (the screen alone) or **Screen + code** (the screen with its **Needed by the sheet** data beside it). A plain **Take screenshot** keeps the table's choice; new tables use Screen + code with the first item open, as before. Under the thumbnail you can switch between the two at any time until the event is Done. In Screen + code, the **Items shown** boxes (red = has issues) choose which items are open in the picture, and **Show issues** opens just the ones with issues. Items with issues get a red **N issues** label in the picture, and their failing values are highlighted.
   - **Tester's mark column:** **Passed** (no reason needed), **Failed** (write why; Save stays refused, with a red note under the field, until there is a reason) or **N/A** (a parameter the developer can't provide, agreed with the team). **Undo** removes the mark.
   - Press **Mark as Done** to sign the event off. It needs a chosen table and the Event status; otherwise a warning says what is missing. Done events are locked and shown in green in the list. **Reopen** unlocks one (tables and marks stay); **Refresh** clears its tables and marks and starts it over.
5. **Download** (in the bar under the title) gives you the report: you get the same sheet with Received Value, QA Status, Auditors Notes and Screenshot filled in for every **Done** event. Events not marked Done keep whatever the uploaded sheet already had. So you can upload a report from an earlier round, test only what is left, and the earlier results carry over; the event list marks them "from sheet". Marking such an event Done replaces its old result. Import the report back into Google Sheets.

6. **Send to Google Sheets** (next to Download) puts the report in your Google Drive as a Google Sheet and gives you a link to share. See [Send to Google Sheets](#send-to-google-sheets).

Everything is saved in `DataLayer QA data\sessions\<date-time>\` (beside the exe). To continue a session later, open it from **Sessions**.

**Change platform** (bar under the title) starts over from the platform choice, for another sheet, device or app. It asks first; the current session stays in the sessions folder and can be opened again from Sessions.

**Sessions** (bar under the title) lists every saved session, newest first, with its sheet, package, progress and size on disk. Click one to open it and carry on (connect the phone and Start capture again). The download icon gives a session's report without opening it. The share icon (when Google is set up) opens that session's Google Sheet window to copy the link or share it; a session not sent yet is sent first. Sessions already sent show a **Google Sheet** tag. The trash icon deletes a session from disk after you confirm; the session that is open can't be deleted.

The sun / moon icon at the top right switches between light and dark. Until you click it, the page follows the Windows theme.

## Send to Google Sheets
Shares the report without downloading and importing it yourself. The Google sign-in key (`google-oauth-client.json`, a *Desktop app* client from Google Cloud) is built into `DataLayer-QA.exe`, so the button is there on every computer. To use another Google Cloud client, put its `google-oauth-client.json` next to the exe (or in `DataLayer QA data`): that one is used instead.

1. Press **Send to Google Sheets**. The first time, a Google tab opens: pick your account and press **Allow**. The tool only gets access to the files it creates, nothing else in your Drive. The tab closes itself and the report is sent.
2. The report is saved in **your** Google Drive (My Drive) as `<sheet name> - QA results`. A window shows its link: **Open**, **Copy link**, and **Share**: type an email and pick Viewer, Commenter or Editor. **+ Add another email** adds a row: one email per row, each with its own access. Pasting a list of emails into a row splits it into one row each. Wrong addresses are flagged before anything is shared; if Google refuses one, the others still get access and the window says which one failed. **Share with Email** shares with the emails listed (it stays disabled until there is one). **Anyone with link** turns on link sharing. **↻ Update** (next to the "Sent" time) sends the session's latest results to the same Sheet; it works from Sessions too, without opening the session. Google emails the people you add. The window lists who has access; the red **✕** next to a person removes their access (it asks first; Google doesn't email them about it), and next to *Anyone with the link* it turns link sharing off.
3. Re-tested? Press **Update Google Sheet**: the same Sheet gets the new results, so the link you sent still works. Each session has its own Sheet (kept in the session's folder, `google-sheet.json`). If the Sheet was deleted, the tool offers to create a new one, with a new link.

The sign-in is kept on this computer in `DataLayer QA data\sessions\google-token.json`. **Sign out** (in the Google Sheets window) removes it; the Sheets you sent stay in your Drive. While the Google Cloud app is in *Testing* mode, Google asks you to sign in again every 7 days. Publishing the app (Google Auth Platform → Audience → Publish app) stops that.

## iPhone
The iPhone sends its traffic through a proxy in this tool (port **8888**, or `--proxy-port <port>`). Only Firebase's upload hosts (`app-analytics-services.com` and `app-analytics-services-att.com` for newer iOS apps, `app-measurement.com` for older ones) are decrypted and read; every other connection passes through untouched, and the uploads still reach Google.

1. Choose **iOS** on the platform choice and press **Start proxy**. The page shows the address to use, e.g. `192.168.1.107:8888` (other addresses of this computer are listed under it, if it has several).
2. **On the iPhone** (same Wi-Fi as the computer): Settings → Wi-Fi → ⓘ next to the network → Configure Proxy → **Manual** → Server and Port as shown, Authentication off → Save. The first time, Windows asks whether DataLayer QA may use the network: allow it on private networks; on a network set to Public the firewall usually blocks the iPhone (the page warns). **iPhone connected through the proxy** ticks as soon as the iPhone uses it.
3. **Certificate, once per iPhone:** in **Safari** open `http://qa.cert` (or `http://<the address shown>`) → **1. Install certificate** → Allow. Then Settings → General → VPN & Device Management → *DataLayer QA Proxy CA* → Install. Then Settings → General → About → Certificate Trust Settings → turn it on. Back on the qa.cert page, **2. Test the certificate** should say *Certificate trusted*, and **Certificate trusted** ticks here. The certificate is made on this computer the first time (in `DataLayer QA data\certs\`, never shared).
4. **Choose the app to test:** use the app and send it to the background; it appears under **Apps sending from this iPhone** with its upload count. Choose it (or type its bundle ID, e.g. `sa.com.company.app`, and press **Choose**). Only that app's events are read. Choosing another app removes the events captured from the previous one; once the QA sheet is in use, use **Change app** (a new session) to test another app. If the app sends Firebase to its own server-side GTM domain (an Android log shows `Uploading data … url: https://sgtm.company.com/app-measurement`), press **Read this host** next to it under **Not seeing uploads?**, or enter it under **Advanced: server-side GTM hosts** and press **Apply**.
5. Use the app. The strip above the events shows the uploads read, or what is wrong (no uploads yet, certificate refused). **Setup** goes back to the Connect iPhone step.

What is different from Android:
- **Events arrive in batches.** iOS debug mode can't be turned on without Xcode, so Firebase uploads every so often and when the app goes to the background. If an event is slow to appear, send the app to the background for a moment.
- **Screenshots:** take them on the iPhone, then **Add screenshot** on the table, drop the image on it, or paste it (Ctrl+V). PNG and JPEG work.
- **Firebase errors** come from the upload's `error` events, so there are no SDK warning lines.
- Apps that pin their certificates, and GA4 sent from web views, can't be read.
- Each upload is saved in the session's `uploads\` folder. `DataLayer-QA.exe decode <file>.bin` (in a terminal) shows what one contains (`--raw` for the plain protobuf fields).

**When you're done:** set the iPhone's proxy back to **Off** and remove the profile (VPN & Device Management → Remove Profile). A trusted certificate can read the phone's encrypted traffic.

## Website
The tool can also check a **website's `window.dataLayer`** against the same sheet. It opens the site in the Google Chrome installed on this computer, run by the tool, and reads every `dataLayer.push` the moment it happens. Nothing has to be installed on the site.

1. Choose **Website** on the platform choice, then follow [Website: Open site → QA sheet → Test](#website-open-site--qa-sheet--test).
2. The site's **panel** (in the Open site preview, then beside the events) works like a normal browser: click, scroll and type in it. While the panel has focus (blue outline), keys and Ctrl+V go to the site; click outside it to stop. The bar above the panel has Back, Forward, Reload, the address (type a new one and press Enter), **New visitor** and **Use My Chrome** (continues on the same page in your own Chrome, through the extension).
3. Test each event as described in step 4 above: tables, **Use for report**, Event status, marks, **Mark as Done**. A screenshot of the page is taken when a sheet event fires. It is hidden so the table uses the full width: the **Screenshot ▾** button next to **Show event data** shows whether there is one (Auto / Manual and the time, or *none*) and opens it with its buttons. **Take screenshot** captures the part of the page you see; **Full page** captures the whole page.
4. **Download** gives the report as usual: only the main sheet.

Good to know:
- For a full-size view, payment pages or bot checks, use **My Chrome (extension)** instead: the site opens in your own Chrome.
- Chrome keeps **its own cookies and logins for each session** (in the session's `browser-profile\` folder), separate from your normal Chrome. Sign in once and you stay signed in, also when you open the session again later. **New visitor** clears cookies and the site's storage, to test first-visit and signed-out events.
- **Ecommerce pushes are read unwrapped**: `{ event: 'add_to_cart', ecommerce: { value, currency, items } }` is checked as `value`, `currency` and the item-level rows, so the same sheet works for app and web. A dotted Parameter Name reads a nested value (`user.id`, or `ecommerce.value`).
- **Types are exact**: the type tag shows what the site pushed (`string`, `number`, `boolean`, `array`, `bundle`), so `value: "125000"` fails a `number` row as `Invalid type: expected number, got string`.
- **GTM's own events** (`gtm.js`, `gtm.dom`, `gtm.load`, `gtm.click`…) and `{ ecommerce: null }` clears are ignored unless the sheet lists them. `gtag('event', …)` calls count as events.
- **Pushes without an `event`** (e.g. `{ user_id: 'u1', login_status: 'logged_in' }`) are kept like GTM keeps them and play the part of Firebase's user properties: the sheet's **User Properties** event checks them, and `global_variables` parameters not on an event fall back to them.
- Pushes from **embedded frames** (ads, chat widgets) are listed in Live events marked *(iframe)* but never count for the sheet.
- Every push is saved in the session's `datalayer.jsonl` (the website counterpart of `logcat.txt`).
- Chrome not found: install Google Chrome, or start the tool from a terminal with `DataLayer-QA.exe ui --chrome "C:\path\to\chrome.exe"`.
- Sites with strong bot protection (Cloudflare Turnstile, some captchas) refuse the Chrome the tool runs: the check fails and the form stays locked. Use **My Chrome (extension)** for those.
- In the panel, clicking a dropdown (`<select>`) lists its options in the panel itself (Chrome draws none without a window). Pick one with the mouse, or with the arrow keys and Enter.

### My Chrome (extension)
Captures from **your own Chrome** instead of a Chrome the tool runs. Nothing remote-controls the browser, so sites see a normal visitor and bot checks pass. Pushes go through the same checks, tables and report.

Install once: on **Open site**, choose **My Chrome (extension)**. Until the extension is installed, **Open site** stays locked and a note under it offers **Install the extension** or **open it Inside the tool instead**. **Install the extension** opens a window that walks you through it:
1. **Download extension**, and unzip it to a folder you'll keep (e.g. next to the exe). Chrome loads the extension from that folder.
2. In a normal Chrome window, paste `chrome://extensions` in the address bar (**Copy chrome://extensions** copies it; Chrome doesn't let a page open it).
3. Turn on **Developer mode** (top right), press **Load unpacked** and choose the unzipped `datalayer-qa-extension` folder.
4. Back in DataLayer QA, the window ticks *Installed* and closes by itself: no reload needed.

Install it in the Chrome profile the DataLayer QA window uses: Chrome's last-used profile. If you have several profiles, use that one last before starting DataLayer QA.

Use: on **Open site**, pick **Open in: My Chrome (extension)**. **Ready to test?** shows *DataLayer QA extension*: Installed in this Chrome when the page can reach it (**Open site** stays locked until then). Press **Open site**: the extension opens the site in a new tab (its icon shows **REC** on captured tabs). Test in that tab; the events appear in the tool as usual.

Good to know:
- Only the site you opened is captured (its address and subdomains, e.g. `tank.sa` and `www.tank.sa`), in every tab of it, until **Stop**, **Change platform** or another mode. Other sites are never read. Pushes go only to the tool on this computer.
- Screenshots: a sheet event's automatic screenshot and **Take screenshot** capture the visible part of the site tab (the tab is shown for a moment if it is behind the tool). **Full page** is not available.
- There is no panel: use Chrome's own Back and address bar. **Switch to Inside the tool** (in the tool, where the panel would be) moves capture back to the preview on the same page, and **brings your sign-in along**: the extension copies the site's cookies (its domain and subdomains) and its localStorage from your Chrome into the preview's Chrome, so a login made in your Chrome (for example past a Cloudflare Turnstile form) carries on in the preview. Nothing else from your Chrome is copied, and it goes only to the tool on this computer; it is then kept in the session's own Chrome profile. A sign-in kept in sessionStorage does not come along, and the bot check itself may show again in the preview. To test as a new visitor, use **New visitor** in the preview, a new profile, or clear the site's cookies.
- Your own Chrome's cookies and logins are used.
- After updating the tool, download the extension again, unzip it over the old folder and press the reload icon on the extension in `chrome://extensions`. The tool notices the new version by itself; the install window says when the extension is older than the tool needs.

## Sheet layout
Columns are found by header name (title rows above the header are fine):

| Column | Filled by | Notes |
|---|---|---|
| Event Name | you | Can be merged over the event's rows. `*` = non-GA4 |
| Parameter Name | you | `* name` (star in front) = non-GA4. `name*` (star at the end) = **optional**: Passed when not sent, still checked when sent |
| Parameter Value | you | Sample values. Never changed by the tool |
| Received Value | tool | The captured value, with its type: text in quotes (`"7355.00"`), numbers plain (`7355`). The type comes from Firebase's upload log; with no log yet, a value that isn't a number is shown as text. Not written if the sheet has no such column. Item-level rows (view_promotion, view_item_list…): one item per fire, the one with the most issues (`items[0]` if none has any), the same item for all the event's rows. Several fires: `A \| B` |
| Parameter Type | you | `string`, `number` or `date` |
| Description | you, optional | Shown next to the captured value |
| Parameter Level | you | `Event-level` or `Item-level` |
| Event Trigger | you | Bulleted steps, one cell per event. Shown to the tester on the event's page |
| QA Status | tool | Your dropdown and colours are kept |
| Auditors Notes | tool | The reason (Failed rows), and `Tester's consideration` where the tester overrode the tool (see below) |
| Screenshot | tool | One picture per event (see Screenshots above), placed inside the cell of the event's first row (Excel "Place in Cell"), not floating over the sheet; that row is made taller to show it. Added at the end if the sheet has none. Older reports' "Steps to Reproduce" column is renamed back to Screenshot |

`global_variables` is an event like any other: the app sends its own `global_variables` event, and only those fires are checked (fire count, screenshot, Use for report). A global parameter the event does not carry still passes if the app set it as a user property (e.g. `user_id` via setUserId).

### User Properties (optional)
To also check Firebase user properties, add an event named **User Properties** to the sheet, with one row per property in Parameter Name (e.g. `city`, `login_status`, `frequent_depositor`) and its Parameter Type. Without that event nothing changes.

User properties are not an event: Firebase sends them with every event (DebugView → an event → *User properties*). So every captured event gives a **User Properties** table, labelled **Sent with: `<event>`** (e.g. `login`), holding the properties that were set when that event fired. Everything else works as for other events: Use for report, marks, Mark as Done, report rows and Screenshot.
- **Received** and **Needed by the sheet** show only the properties. There is no `event` key, since it is not an event.
- Types come from Firebase's upload log (`string_value` / `int_value`), so a property sent as text while the sheet says `number` fails.
- Properties Firebase sets itself (`first_open_time`, `ga_session_id`…) are read from the upload log too.
- **Take screenshot** on a User Properties table stores the picture on the event it was sent with, so that event's table shows it too.
- Sessions saved before this feature have no user properties per event, so their User Properties tables stay empty.

## Failure reasons
| Check | Note |
|---|---|
| Event did not fire | `Event not triggered` (a different spelling is pointed out) |
| Param absent | `Parameter is Missing` / `Parameter is Missing in items[1] (1 of 3 items)` |
| Wrong type | `Invalid type: expected number, got string` (the value itself is in Received Value) |
| Empty, `null`, `undefined`, `{{placeholder}}` | `Incorrect value: …` |
| Bad date | `Incorrect value: not a valid date (…)` |
| Fails only sometimes | `Failed in 2 of 5 occurrences: …` |
| Tester marked Failed, tool also found it Failed | `<note>` |
| Tester marked Failed, tool found it Passed | `Tester's consideration: <note>` |
| Tester marked Passed, tool found it Failed | `Tester's consideration` |
| Tester marked Not Applicable (row or whole event), or Not Tested (whole event) | `Tester's consideration` |
| Event status Notes | On the event row: `Tester's consideration: <note>` (or just `<note>` when the tool found the same status). Sheet with no event row: `Event: <note>` on the event's first parameter row |
| Firebase reports an error ([codes](https://firebase.google.com/docs/analytics/errors)) | `Firebase error 4: Parameter value too long (item_name), parameter was dropped [items[1]]`, on the row it names. If Firebase rejected the event itself: `Event rejected by Firebase. Firebase error 13: Reserved event name …` |

## Terminal mode
The same program also runs from a terminal (Command Prompt or PowerShell, in the exe's folder):
```
DataLayer-QA.exe ui [--port 4322] [--adb <path>] [--chrome <path>] [--proxy-port 8889] [--no-open] [--no-app]
DataLayer-QA.exe devices           # list the phones adb sees
DataLayer-QA.exe setup -p com.company.app --launch   # Firebase debug mode on, relaunch the app
DataLayer-QA.exe run -p com.company.app --spec sheet.xlsx --launch
DataLayer-QA.exe report --spec sheet.xlsx --session "DataLayer QA data\sessions\<ts>\session.json"
DataLayer-QA.exe teardown          # turn Firebase debug mode off
DataLayer-QA.exe decode <file>.bin # iPhone: show a saved upload
DataLayer-QA.exe --help
```

## Checks and limits
- Fields are checked as you type: a red outline and a note under the field say what to fix (IP address, port and 6-digit code when pairing, bundle IDs, server-side GTM hosts, website addresses, report font size), and nothing is sent until it is right.
- QA sheets: `.xlsx`, up to 25 MB. Screenshots: PNG or JPEG, up to 15 MB.
- While a button's action runs it shows a spinner and ignores further clicks.
- The tool only answers its own page on this computer (`http://localhost:4321`): other websites open in the browser can't use it.
- With Windows *Animation effects* off (Settings → Accessibility → Visual effects), the screen appears without animations.

## For developers
### Run from source
Needs Node.js 22 or newer. The platform you test also needs its tools: `adb` on PATH for Android, Google Chrome for Website. iPhone needs nothing extra.
```
git clone <repo-url> "DataLayer QA"
cd "DataLayer QA"
npm ci                    # exact versions from package-lock.json
npm run qa -- ui          # the tester screen; same commands as Terminal mode: npm run qa -- <command>
npm test                  # node --test test/*.test.js
npm run build:exe         # → dist\DataLayer-QA.exe (Windows only)
npm run build:icons       # regenerate the icons from brand/
```

### Project layout
| Folder | What's in it |
|---|---|
| `src/` | The engine (Node.js, ES modules):<br>• `cli.js`: commands<br>• `server.js`: local web server for the tester screen<br>• `validator.js`: checks events against the sheet<br>• `session.js`: captured events<br>• `specReader.js` / `reportWriter.js`: reading and writing the QA sheet<br>• `logcatParser.js` / `adb.js`: Android<br>• `iosProxy.js` / `measurementProto.js` / `proxyCa.js`: iPhone<br>• `webBrowser.js` / `dataLayer.js`: Website<br>• `googleDrive.js`: Send to Google Sheets |
| `web/` | The tester screen (`index.html`, `app.js`, `style.css`), served by `server.js` |
| `extension/` | The DataLayer QA Chrome extension (Website: *My Chrome (extension)*) |
| `scripts/` | Exe build (`build-exe.mjs`, `launcher.cjs`, `start.cjs`) and icon build |
| `test/` | `node:test` suites; `test/fixtures/` builds sample sheets and logs in code |
| `brand/`, `illustrations/` | Logo, icons and welcome-screen artwork |
| `docs/` | Pitch decks |

### Local files (not in git)
From source, data goes in `sessions\` and `certs\` of the project folder. Both are created on first use and kept out of git (see [Security](#security-and-files-not-in-git)).
- **Send to Google Sheets** needs a Google Cloud OAuth client. Without one the button is hidden; everything else works. To set it up:
  1. In [Google Cloud Console](https://console.cloud.google.com/), create or pick a project and enable the **Google Drive API**.
  2. Set up the OAuth consent screen. While it is in *Testing*, add the testers' Google accounts as test users.
  3. Go to Credentials → Create credentials → OAuth client ID → **Desktop app**, and download the JSON.
  4. Save it as `google-oauth-client.json` in the project folder. `google-oauth-client.example.json` shows the expected shape. To keep it somewhere else, set `DLQA_GOOGLE_CLIENT` to its path.
- **Sample sheet:** `Data Layer QA Sample/Datalayer QA Sample.xlsx` is not in the repo, because QA sheets can hold client data. Put a copy there to get the **Sample sheet** button working. Without it the button reports the file missing, and the exe is built without it.
- Other environment variables:
  - `DLQA_SESSIONS`: sessions folder.
  - `DLQA_CERT_DIR`: iPhone certificate folder.
  - The exe's launcher sets both to its `DataLayer QA data` folder.

### Building the exe
`npm run build:exe` packs `src`, `web`, `extension`, the production `node_modules`, and, when present, the sample sheet and `google-oauth-client.json` into one Node.js single executable (`scripts/build-exe.mjs`; the exe's start-up is `scripts/launcher.cjs`). On first start the exe unpacks that copy to `%LOCALAPPDATA%\DataLayerQA\app-<build>\` (sharp and Playwright need real files) and removes older builds' copies. The exe is built from the `node.exe` that runs the build, so build with the Node.js version you want to ship. It is not code-signed; signing it (e.g. `signtool`) removes the SmartScreen prompt.

> **Note:** a packaged exe built with `google-oauth-client.json` carries that client inside it. Share the exe only with your own testers; as with any *Desktop app* OAuth client, Google doesn't treat that client secret as confidential.

## Security and files not in git
Secrets and client data stay on your computer. `.gitignore` keeps out:
- `google-oauth-client.json` and the Google sign-in token;
- the iPhone proxy certificate authority (`certs/`);
- `sessions/`, with its captured events, screenshots, reports and Chrome profiles;
- QA sheets (`*.xlsx`);
- build output (`dist/`, `build/`).

Never commit them, even to a private repo. [SECURITY.md](SECURITY.md) lists each file, how the tool limits who can use it while running (localhost only, Origin and Host checks), and what to do if one leaks.
