# AP KAVACH — User Guide

For police users (analysts, SHOs, CIs, SDPOs/ACPs, SPs/CPs, Range IG/DIGs, DGP office), supervisors, platform
administrators and the demo operator. Written for the build on branch `feat/ap-kavach-p01` (December 2026).

Screen labels below are the real English labels. The Telugu label for each main menu item is given in brackets.

---

## 1. What KAVACH is

AP KAVACH is an AI assistant for crime analysis. It runs inside the AP Police integrated policing platform. You open
it from the platform shell. You do not sign in to it separately. With KAVACH you can:

- ask questions about CCTNS crime data in English or Telugu and get an answer with its sources;
- have a photo analysed (people, weapons, vehicles, text, number plates);
- see crimes on a map, with hotspots;
- get alerts when crimes cluster, and set the rules for those alerts;
- read dashboards for your own unit;
- get patrol plans;
- sign off AI outputs before anyone acts on them;
- check how well the AI models perform.

KAVACH only shows data from your own jurisdiction. Your jurisdiction is set by your posting.

> **Status — please read**
>
> - **KAVACH is not deployed yet.** It is planned to run as a demo bundle on one virtual machine
>   (`deploy/kavach-demo`). The demo VM has not been set up. `deploy/kavach-demo/RELEASE-CHECKLIST.md` currently says
>   **"NOT RELEASABLE"**: the VM, TLS certificate, disk encryption, LLM key, rehearsals, Telugu review and other
>   operator items are still open.
> - **The policing platform you can sign in to today does not include KAVACH.** That platform was deployed before the
>   KAVACH work started. KAVACH lives on an unmerged branch.
> - **Synthetic data only.** All CCTNS records, people, stations and station strengths are generated test data. They
>   are not real cases. Screens show a "Synthetic data" badge.
> - **AI answers come from a cloud AI model.** Personal details are masked before a question or its data is sent.
>   The answers can still be wrong. **A person must check every AI answer before relying on it.** Images are the
>   exception: they are sent **without** masking (see §8).
> - The Telugu screen text is a **draft** until a native Telugu speaker reviews it.

---

## 2. Getting access

| Where | Address | What is there |
|---|---|---|
| Policing platform (live today) | https://platform-web-ik2uvb7epq-as.a.run.app | The platform shell, plus DOPAMS, Forensic, Social Media and the other apps registered to it. These are the versions from **before** KAVACH. **No KAVACH tile and no KAVACH feature is available here yet.** |
| KAVACH demo deployment (planned) | `https://<demo-host>/` — the platform shell<br>`https://<demo-host>/kavach/` — KAVACH (always opened from the shell) | The full KAVACH bundle on one VM. The address is **(to be confirmed)** when the demo VM is set up. |
| KAVACH on the live platform (future) | (to be confirmed) | Once deployed, KAVACH will show as an **AP KAVACH** tile in the platform shell under "Your applications". |
| Local developer instance | `http://localhost:5180/kavach/` (see below) | For developers only. |

**About the local developer instance.** The repository documents only part of a local KAVACH setup:

- `npm --workspace apps/kavach-ui run dev` starts the KAVACH screens on port 5180 at `/kavach/`. It sends API calls to
  kavach-api on `localhost:8086` and to platform-api on `localhost:8080` (`apps/kavach-ui/vite.config.ts`).
- kavach-api has no `dev` script. It has only `build` and `start`.
- `deploy/kavach-demo/docker-compose.test.yml` starts only test infrastructure: database, Kafka, CCTNS simulator and
  MinIO, bound to 127.0.0.1. It does not start the KAVACH API, the KAVACH UI or the platform.
- The browser tests (`npm run test:e2e:kavach`) serve the built UI on port 56921 against a mocked API, with no backend.

A documented, complete local KAVACH stack with sign-in is **(to be confirmed)**. For a full run, use the demo bundle.

**Phone or desktop.** KAVACH works in a modern browser on Android or iOS phones and on desktop. See §15.

---

## 3. Login details

### 3.1 Accounts

**This guide never lists passwords, authenticator secrets or keys.** The table says only where each one comes from.

#### KAVACH demo bundle (`deploy/kavach-demo`)

| Username | Role | Scope | What they can do | Where the password / authenticator secret comes from |
|---|---|---|---|---|
| `platform-admin` (the value of `PLATFORM_ADMIN_USERNAME`) | Platform administrator (bootstrap admin) | No data scope | Create users, assign postings, reset authenticators. In KAVACH: **Model evaluation** only, including running evaluations. | `gen-env.sh` writes `.env`: the password is `PLATFORM_ADMIN_BOOTSTRAP_PASSWORD` and the authenticator secret is `PLATFORM_ADMIN_TOTP_SECRET`. The operator adds that secret to an authenticator app. The account is created only when the platform user table is empty. |
| `rehearsal.analyst` | Analyst (template "AP analyst") | State node `ap` | Ask CCTNS, Image analysis, Patrol plans, Model evaluation. Used by the rehearsal tool. | The operator creates it in the platform **Users** panel (README §9). The password is chosen by the operator. The authenticator secret is shown once at creation. Both are stored only in `run/rehearsal-credentials.json` (mode 600, never committed). |
| Officer and analyst accounts (SP, SDPO, SHO, …) | Template "AP Police officer" or "AP analyst", plus a posting | Their posting's unit | See the role matrix in Appendix A. | Created by the platform administrator (§18). The admin sets the initial password. The authenticator secret is shown once to the admin, who passes it to the user securely. |

The acceptance tests use **test personas**. These are descriptions for testing, not seeded accounts. Examples:
P-DGP (state), P-IG-R1 (range), P-SP-GNT (SP Guntur), P-SDPO-GNT1, P-CI-GNT1A, P-SHO-PS1, P-AN-GNT (analyst, Guntur)
and P-ADMIN (no posting). In a demo, the administrator must create equivalent accounts by hand. A seed script that
creates them is **(to be confirmed)**.

#### Existing policing platform (live, and local developer stacks)

| Username | Role / template | Opens | Where the password comes from |
|---|---|---|---|
| `platform-admin` (or `PLATFORM_ADMIN_USERNAME`) | Platform Administrator (bootstrap) | Admin functions | Environment variables `PLATFORM_ADMIN_BOOTSTRAP_PASSWORD` + `PLATFORM_ADMIN_TOTP_SECRET` (platform-api `migrate-runner`) |
| `admin` | Pilot Operator (Punjab) + user management | DOPAMS, IQW, Knowledge | `PLATFORM_DEMO_ADMIN_PASSWORD` (created only when that variable is set when migrations run) |
| `admin-kerala`, `admin-telangana` | State pilot operators + user management | That state's apps | `PLATFORM_DEMO_ADMIN_PASSWORD` |
| `dopams.operator` | Pilot Operator | DOPAMS, IQW | `PLATFORM_DEMO_ADMIN_PASSWORD` |
| `forensic.analyst` | Forensic Analyst | Forensic Lab | `PLATFORM_DEMO_ADMIN_PASSWORD` |
| `intel.analyst` | Intelligence Analyst | Social Media Intelligence | `PLATFORM_DEMO_ADMIN_PASSWORD` |
| `io.officer` | Investigating Officer | Knowledge | `PLATFORM_DEMO_ADMIN_PASSWORD` |

None of these platform personas has the KAVACH entitlement. Only the AP templates "AP Police officer" and "AP analyst"
grant it. Each persona needs its own authenticator enrolment through the administrator's "Reset authenticator". There
is no shared demo code. Whether the live deployment still allows password-only demo sign-in (an earlier option,
`PLATFORM_DEMO_ALLOW_PASSWORD_ONLY`) is **(to be confirmed)**. On this branch, sign-in always needs the authenticator
code.

### 3.2 Set up your authenticator (first time)

1. Your administrator creates your account. A panel titled **"Authenticator secret for <your username>"** appears on
   the administrator's screen, once only. It shows a setup link that starts with `otpauth://`.
2. The administrator gives you that secret over a secure channel. Never use email or chat.
3. Add it to an authenticator app on your phone, such as Google Authenticator, Microsoft Authenticator or FreeOTP.
   Use "enter a setup key" or open the link. The app then shows a 6-digit code that changes every 30 seconds.
4. If you lose your phone, ask the administrator to **Reset authenticator**. You will get a new secret.

### 3.3 Sign in and open KAVACH

1. Open the platform address (§2). The **Platform sign in** form appears.
2. Enter your **Username**, your **Password** and the current **Authenticator code** from your app. Tap **Sign in**.
   - All three fields are required. Without the code you see "Enter your username, password, and authenticator code."
   - If any of them is wrong you see "Invalid username, password, or authenticator code."
   - After too many failed attempts you see "Too many failed attempts. Try again in a few minutes." Wait about 5
     minutes.
3. The platform shell shows **Your applications**. Tap the **AP KAVACH** tile ("Open AP KAVACH").
4. KAVACH shows **"Signing you in…"** ("Completing sign-in from the AP Police platform."). Then you land on your
   **home screen**:
   - officers: **Dashboard**;
   - analysts: **Ask CCTNS**;
   - platform administrator: **Model evaluation**.
5. KAVACH never shows its own password form. If anything asks for your password inside KAVACH, do not enter it and
   report it.

### 3.4 Sign-in problems at launch

If the launch fails you see **"Sign-in didn't complete"** with one of these messages and a **Return to the platform**
button:

| Message | What to do |
|---|---|
| The launch link is invalid or has expired. | Go back to the platform and tap the KAVACH tile again. |
| This launch link was already used. Launch the app again from the platform. | Same as above. Do not reuse old links or bookmarks that contain a launch token. |
| Your platform account is not set up in this app yet. Contact your administrator. | Ask the admin to check your role template (KAVACH entitlement). |
| Your posting could not be found, so no data can be shown. | Ask the admin to check your posting. |
| Sign in with your authenticator code on the platform to continue. | Sign in to the platform again with your code. |
| Too many requests. Wait 60 seconds and try again. | Wait one minute, then launch again. |
| Something went wrong on the server… report reference … | Try again. If it repeats, give the reference to support. |

### 3.5 Session length and signing out

- A KAVACH session lasts at most **15 minutes**. If you are active, KAVACH renews it quietly about a minute before it
  ends. You may see the "Signing you in…" card for a moment.
- The platform session lasts up to 8 hours.
- When a KAVACH session ends (time-out, sign-out elsewhere, or ended by an administrator), the next screen you open
  shows **"Your session has ended — Open KAVACH again from the platform to continue."** Tap **Return to the platform**
  and launch KAVACH again.
- **To sign out:** tap your initial (the round avatar, top right), then **Sign out**. Also sign out of the platform
  shell (**Sign out**) on shared devices.

---

## 4. The KAVACH screen

- **Top bar:** "AP KAVACH" (tap it to go to your home screen), the **Language** switcher and your avatar menu ("Signed
  in as …", **Sign out**).
- **Desktop (wider than about 768 px):** a left menu in three groups:
  - **Monitor** (పర్యవేక్షణ): Dashboard, Crime map, Alerts, Alert rules;
  - **Decide** (నిర్ణయాలు): Sign-off, Patrol plans;
  - **Analyse** (విశ్లేషణ): Ask CCTNS, Image analysis, Model evaluation.
- **Phone:** a bottom bar with up to 4 items plus **More** (మరిన్ని), which opens the rest in a panel.
- You only see the items your role allows (Appendix A). If you open a screen you are not allowed to see, for example
  from an old link, you get **"You don't have access to this page"** and a **Go to my home screen** button.
- If you have a role but **no active posting**, data screens show **"No active posting"**. Ask your administrator to
  add one.

| Menu item | Telugu |
|---|---|
| Dashboard | డాష్‌బోర్డ్ |
| Crime map | నేర మ్యాప్ |
| Alerts | హెచ్చరికలు |
| Alert rules | హెచ్చరిక నియమాలు |
| Sign-off | ఆమోద సంతకం |
| Patrol plans | గస్తీ ప్రణాళికలు |
| Ask CCTNS | CCTNSను అడగండి |
| Image analysis | చిత్ర విశ్లేషణ |
| Model evaluation | మోడల్ మూల్యాంకనం |

---

## 5. Language (English / తెలుగు)

**Who:** everyone, in KAVACH and in the platform shell.

1. Tap **Language** in the top bar.
2. Choose **English** or **తెలుగు**. The whole screen switches at once, without reloading.
3. Your choice is remembered on this device. If the browser blocks storage, it applies until you close the tab.

You can type questions and sign-off reasons in Telugu script whichever language the screen is in. Data values such as
FIR numbers, codes and names appear as recorded.

---

## 6. Ask CCTNS (CCTNSను అడగండి) — questions in English or Telugu

**Who:** analysts and every officer role with a posting. Not the platform administrator.

**What it answers from:**
- **Data:** the CCTNS database. KAVACH writes a database query (SQL), runs it inside your jurisdiction and explains
  the result.
- **Documents:** loaded reference documents such as Acts and circulars, with numbered citations.
- **Data + documents:** both, for mixed questions.

### 6.1 Ask a question

1. Open **Ask CCTNS**. The page says "Ask in English or Telugu. Answers cover only your jurisdiction."
2. Type in **Your question** (3 to 1000 characters). Or tap one of the examples under "Ask your first question", such
   as "Theft FIRs in my district in the last 30 days" or the Telugu example.
3. Optional: to force where the answer comes from, open **More options → Answer from** and choose **Auto** (default),
   **Data**, **Documents** or **Data + documents**.
4. Tap **Ask**. Progress lines appear: "Understanding your question…", "Writing the database query…", "Running the
   query…", "Explaining the result…". After 8 seconds you may see "Still working — some questions take up to 25
   seconds." **Ask** stays disabled until the answer arrives.

### 6.2 What the answer looks like

**Rows first (database questions).** For a data question the answer card appears in two stages:

1. **"Results — explanation in progress"** shows first. It has **Show SQL** and the records, captioned "Provisional
   records (N) — explanation in progress". The note says: *"These are the records the query returned. The answer and
   its explanation are still being written; do not rely on these rows until they appear."* Screen readers announce
   "Results ready, explanation in progress".
2. Then the full answer replaces it, and "Answer ready" is announced:
   - **Answer:** the answer text. Document answers have citation buttons such as **[1]**, **[2]**.
   - **How this was worked out:** the reasoning behind the answer.
   - **Show SQL / Hide SQL:** the exact database query, collapsed by default. **Copy SQL** copies it.
   - **Records used (N):** the rows, shown as cards on a phone. If there are more than 200: "Showing the first 200 of
     N rows."
   - a route badge (data, documents or both), the **Synthetic data** badge, and a line with the time taken, the model
     and the prompt version.
   - **View sources and steps:** opens the trace (§6.3).

If no explanation can be produced, the provisional rows are **taken away** and you see: *"The results shown earlier
have been withdrawn because no explanation could be produced."* Tap **Try again**. Do not use rows you saw before
they were withdrawn.

### 6.3 Citations and the trace ("Sources and steps")

- Tap a citation such as **[2]**. A panel opens at source 2 with its title, page and excerpt (**Read full excerpt**).
  On a phone it opens as a sheet from the bottom. Press **Esc** or **Close** to return. On desktop, the browser Back
  button also closes it.
- **View sources and steps** shows:
  - **How the question was routed.** For example: "You chose where the answer should come from." or "No documents
    are loaded, so only data was used."
  - **Steps**, each with its time, for example: "Choose data, documents or both", "Hide personal details before
    sending to AI", "Write the query", "Check the query is safe", "Run the query", "Results shown (explanation
    pending)", "Explain the result", "Search documents", "Answer from documents".
  - **Sources**, and **Total time**.
- If a question was refused, the steps end with **"Stopped: <reason>"**.

### 6.4 Recent questions

**Recent questions** (a side list on desktop, **Recent** on a phone) shows your earlier questions and answers. Offline,
the saved list is shown with "Saved <time>".

### 6.5 Messages and what to do

| You see | Meaning / what to do |
|---|---|
| The AI service did not respond. Your question is kept — try again. | The cloud AI did not answer. Tap **Try again**. No partial answer is shown. |
| This question could not be answered safely, so no data was returned. + a reason | KAVACH refused the generated query. Reasons include "Only read-only questions are allowed.", "The question asks about an area outside your jurisdiction.", "The query took too long. Narrow the area or time period." Tap **Rephrase**. |
| No matching records in your jurisdiction. | Nothing matched, or the area is outside your jurisdiction. KAVACH never shows rows from outside your jurisdiction. |
| Document search is unavailable, so this answer uses CCTNS data only. | The answer is from data only. Ask again later if you need document sources. |
| Document search is not available right now. | A documents-only question cannot be answered now. Try later. |
| The CCTNS database is not reachable right now. Try again in a minute. | Wait and try again. |
| Enter between 3 and 1000 characters. | Shorten or lengthen the question. |

**Always check the answer.** Open **Show SQL** and the records to confirm they match your question. Read the cited
pages for document answers.

---

## 7. Sources you can trust: what "synthetic" means

Numbers, maps, dashboards, plans and evaluation metrics are computed on **synthetic** (generated) CCTNS data. Every such
screen carries a "Synthetic data" or "synthetic" label. Do not quote these figures as real crime statistics.

---

## 8. Image analysis (చిత్ర విశ్లేషణ)

**Who:** analysts and every officer role with a posting. Not the platform administrator.

**Read the notice first.** The screen always opens with a notice that cannot be dismissed: **"Testing policy: this image
leaves KAVACH"**. It says that images you upload are sent **without masking** to an external vision service. Faces and
number plates are **not** hidden. The upload, its fingerprint (SHA-256) and your name are recorded. Upload only
synthetic or licensed test images.

### Steps

1. Open **Image analysis**.
2. Tap **Take photo** (phone camera) or **Choose file**. On desktop you can also drop an image onto the box. Allowed
   files: **JPEG, PNG or WebP, up to 10 MB**.
3. Check the preview. Tap **Remove image** to choose again.
4. Optional: type a **Question about this image**, for example "Is any weapon visible?"
5. Optional during testing: fill **Where is this image from?**, for example "test photo taken at training centre".
6. Tap **Analyse image**. You see "Uploading… N%", then "Analysing — this can take up to 25 seconds."

### Results

- **What the image shows:** a description.
- **Answer to your question**, if you asked one.
- **Objects found**, grouped as People, Weapons, Vehicles, Possible drug packets and Other. Each has a confidence in
  words and as a percentage, for example "High confidence (92%)".
- **Text found** and **Number plates**, or "None found".
- **Record:** the **Fingerprint (SHA-256)** (**Copy fingerprint**), and "Analysed by <model> at <time>".
- The caution **"AI reading — verify before acting on it."**
- **Analyse another image** starts again. Results are not kept after you leave the screen.

### Messages

| You see | What to do |
|---|---|
| Use a JPEG, PNG or WebP image. / The image is larger than 10 MB. / The file is empty. | Choose another file. Nothing is sent. |
| This image was not accepted and nothing was stored. — The file is not really the image type its name says. | The file is not a real image of that type. Use a genuine image. |
| The AI service did not respond… | Your image, question and note stay filled in. Tap **Try again**. |
| Image analysis is switched off by the current image policy. No image can be uploaded. | The server's image policy is "restricted". Ask the operator. |

---

## 9. Crime map (నేర మ్యాప్)

**Who:** every officer role with a posting (DGP down to SHO). Not analysts, not the platform administrator.

### Steps

1. Open **Crime map**. It opens at your own unit.
2. **Area:** search units (type 2 or more letters). You can only choose your unit and units under it.
3. **Time window:** Last 7 days, Last 30 days, Last 90 days or Last 12 months.
4. **Layers** (each button turns on or off):
   - **Live incidents (24 h):** new FIRs appear within about a minute; "N new incidents".
   - **Heatmap.**
   - **Hotspots (density clusters)** and **Hotspots (K-means):** numbered clusters.
   - **FIR counts by area cell.**
   - **Boundaries.**
5. **Legend** explains the active layers. A solid marker means an incident at its reported location. A different shape
   means "Incident placed at police station (approximate)", used when the FIR has no exact location.
6. Tap a feature and choose **Details** for crime head, station and time.
7. **List view** shows the same incidents and hotspots as a table. Use it for keyboard or screen-reader access, or when
   the device cannot draw the map.
8. **FIRs without location** shows how many FIRs have no location (not drawn) and how many are placed at their police
   station.
9. **Recompute hotspots** (DGP, Addl. DGP, Range IG/DIG, CP/SP, SDPO/ACP only): "Recomputing hotspots…" then
   "Hotspots updated".

### Boundary caption

The map shows: *"© OpenStreetMap contributors (ODbL). Boundary depiction not yet verified against Survey of India
maps."* The boundaries are not official until that check is done.

### Messages

| You see | Meaning |
|---|---|
| Analytics is unavailable. Showing layers computed at <time>. | The last computed hotspots are shown. Recompute is disabled. |
| Could not load this layer. | Turn the layer off and on again. |
| No FIRs registered in the last 24 hours in this area. / No hotspots found for this area and period. | Nothing to show. Widen the area or window. |
| The map cannot be drawn on this device. Use the list view… | Use **List view**. |
| That area is outside your jurisdiction. | A link pointed outside your area. The map returns to your unit. |
| Live updates paused while offline. | Reconnect. The offline map background keeps working. |

---

## 10. Alerts (హెచ్చరికలు) and Alert rules (హెచ్చరిక నియమాలు)

### 10.1 Alerts

**Who:** every officer role with a posting. Not analysts.

1. Open **Alerts**. Filter by status (**Open**, **Acknowledged**, **Closed**) and source (**Rule**, **Unusual
   pattern**). **More filters** adds crime head and area. **Clear filters** resets them.
2. Each alert shows what triggered it, for example "Alert rule triggered — Observed 3 (rule: 3) in 24 hours", or
   "Unusual Theft count at <station>". It also shows when it was raised.
3. New alerts appear as a pill, "N new alerts — show". The list does not jump.
4. Tap **Acknowledge** to show you are handling it. The alert then shows "Acknowledged by you".
5. Tap **Close alert** and confirm ("It will move to Closed for everyone in <area>"). Alerts with no activity close
   automatically after 7 days.
6. **View on map** opens the map at that area and time. **Manage rules** (rule-setting ranks only) opens Alert rules.

If another officer acted first, you see "Another officer has already acknowledged or closed this alert. The list has
been refreshed."

### 10.2 Alert rules

**Who:** DGP, Addl. DGP, Range IG/DIG, CP/SP, SDPO/ACP. CIs, SHOs and analysts see "Alert rules are set by sub-division
officers and above."

1. Open **Alert rules** and tap **New rule**.
2. Fill in:
   - **Rule name** (3–200 characters);
   - **Area** ("Only your jurisdiction and units under it.");
   - **Crime heads** (at least one);
   - **Within** (a number plus a unit: minutes, hours or days, from 15 minutes to 30 days);
   - **Alert when at least** (a whole number of 1 or more).
3. Read the preview sentence, for example "Alert when 3 or more Theft FIRs are registered in GNT1 within 24 hours."
4. Tap **Save rule**. You see "Alert rule saved", and the rule appears with its condition and an on/off switch
   (**Rule is on**).
5. Use **Edit** to change a rule. Rules set by a senior office show "Set by a senior office — view only".

If anything is wrong, a summary such as "Fix 2 problems to save this rule" appears and each field shows its error.

---

## 11. Dashboard (డాష్‌బోర్డ్)

**Who:** every officer role with a posting. Its level follows your posting: State, Range, District, Sub-division,
Circle or Police station dashboard.

1. Open **Dashboard** (officers' home screen).
2. **Period:** set **Start date** and **End date** (up to 12 months) and tap **Apply period**.
3. **View a unit below** lets you look at a unit under you. **Back to <unit>** returns to your own.
4. Tiles include:
   - FIRs registered; Top crime heads;
   - Pending over 60 / 90 days; Arrests;
   - Open alerts; Unusual station-weeks; Active hotspots;
   - Next 4 weeks forecast;
   - Awaiting your sign-off; Patrol plans this shift;
   - FIRs without location.

   Each tile shows a change against the previous period (for example "▲ 12% vs previous 30 days") and a synthetic
   label.
5. Tap a tile to drill down. For example, FIR count opens the map and Open alerts opens Alerts, both for the same area
   and window. On pendency tiles, **Ask about this** opens Ask CCTNS with a ready-made question.
6. **Weekly FIRs and 4-week forecast:** the forecast is drawn dashed with an "80% range". There is a text summary, and
   **Show as table** / **Show as chart**. Below district level: "Forecasts are made per district. Showing <district>."
7. **SHO dashboards** begin with **Today's patrol plan (<shift>)**, showing areas, officers, vehicles, who issued it and
   until when it is valid. If there is none: "No patrol plan has been issued to your station for this shift."

---

## 12. Patrol plans (గస్తీ ప్రణాళికలు)

**Who:**
- **District analysts** generate plans.
- **SP/CP and above** with jurisdiction view, sign (through Sign-off) and issue them.
- **SDPO, CI and SHO** have no Patrol plans screen. Stations see their issued plan on the Dashboard.

Plans can also be generated automatically by the scheduler (shown as "System (scheduled)").

### Analyst: generate a plan

1. Open **Patrol plans**. Choose **District**, **Date** and **Shift** (Morning, Evening or Night).
2. Tap **Generate plan** and confirm. The confirmation says the plan goes to SP/CP or above, that you cannot sign your
   own request, and that it expires at the end of the shift if unsigned.
3. "Working out priority areas…", then **"Plan sent for sign-off"**. Status: **Pending sign-off**.

### SP/CP or above: review, sign, issue

1. Open **Patrol plans**, or **Open in sign-off queue**. Check each **Priority area**:
   - rank and station;
   - **Predicted risk** in words and as a value, for example "High (0.82)";
   - **Beat officers** and **Vehicles**;
   - **Reasons**, for example "12 FIRs in this cell during this shift in the last 56 days" or "Inside hotspot 3".

   Totals appear as "x of y available". Strength figures are labelled **Synthetic station strength**.
2. Tap **Sign**. This takes you to the sign-off form (§13). You can concur, concur with changes (adjust officers and
   vehicles) or reject.
3. Once signed, tap **Issue to stations** and confirm the list of stations. Status: **Issued**. Issued plans cannot be
   changed.

### Messages

| You see | Meaning |
|---|---|
| A plan for this district and shift already exists. | Open the existing plan. |
| This shift has already ended… / Plans can be made only for shifts starting within the next 24 hours. | Pick another shift. |
| No located FIRs for this shift in the last 56 days… | Nothing to base a plan on. |
| Analytics is not available right now, so no plan can be generated. | Try again shortly. |
| This plan expired unsigned at the end of the shift. | Use **Generate again**. |
| This plan has not been signed off (or the shift has ended), so it cannot be issued. | Sign first, within the shift. |

---

## 13. Sign-off (ఆమోద సంతకం) — deciding on AI outputs

AI outputs that could support action against a person, or that direct resources, must be **signed off by an officer**
before use. The officer records a decision and a written reason in their own words. These outputs include risk flags,
suspect links, patrol plans, legal-section suggestions, AI-drafted documents and escalations. Nobody can bypass a
sign-off or backdate it.

**Who can sign** an item:
- the item is still pending and not expired;
- you did **not** request it yourself;
- it is inside your jurisdiction;
- you hold an active ranked posting at or above the **minimum rank for that output type**. Patrol plans need SP/CP or
  above. The other minimums are set per output type **(to be confirmed for each type)**.

Analysts have no Sign-off screen.

### Steps

1. Open **Sign-off**. **Awaiting sign-off** lists items from KAVACH and, when connected, DOPAMS, Forensic and Social
   Media. Filter by app, **Output type** or **Area**.
2. Each card shows who requested it and when it expires. Some cards are view only:
   - "You requested this — another officer must sign";
   - "Needs <rank> or above — view only".
3. Tap **Review**. Read the **AI output**, **Why the AI suggested this** (which factors raise or lower the score) and
   the **Sources**.
4. Under **Your decision**, choose one (nothing is preselected):
   - **Concur:** the output is right and can be used as it is;
   - **Concur with changes:** make your changes below;
   - **Reject:** it must not be used.
5. Write **Your independent basis**: why you decided this and what you checked beyond the AI. Use at least 20
   characters and 2 words. Telugu is accepted. A counter shows characters and words.
6. Tap the button (**Concur and sign**, **Sign with changes** or **Reject and sign**). Then confirm in **"Record this
   sign-off?"** with **Record sign-off**. A sign-off is **permanent**. Your name, rank, designation and the server
   time are recorded.
7. **Sign-off recorded** shows the decision, your name, rank, designation and the server time.
   - For some types, signing also acts in the owning app. For example: "Signing will also escalate the alert in DOPAMS."

Risk flags appear in the queue automatically. A nightly risk-scoring job, around 02:00 IST, raises one for each
high-scoring person.

### Messages

| You see | What to do |
|---|---|
| Another officer has already signed this item. / This item has already been decided. | The recorded decision is shown read-only. Your unsent note is kept under "Your unsent note". |
| This item expired before it was signed. | It can no longer be used. For plans: **Generate a new patrol plan**. |
| The sign-off could not be saved. Nothing was recorded; the item is still pending. | Your decision and basis are kept. Tap **Try again**. |
| <app> is not responding. Its items are not shown. | That app's items are temporarily missing. |
| Write at least 20 characters with two words of three or more letters. | Expand your basis. |

---

## 14. Model evaluation (మోడల్ మూల్యాంకనం)

**Who:** everyone can view it, even without a posting. Only the **platform administrator** can run or cancel an
evaluation. Others see "Only a platform administrator can run an evaluation."

The page banner says: "All metrics are computed on synthetic data, not real cases."

1. Open **Model evaluation**. Use the tabs **All**, **Candidate**, **Approved**, **Rejected** and **Retired** to filter
   model versions. Each version shows its type and **Latest run**. Types are Classifier, Hotspot clustering, Forecast,
   Anomaly detection and AI query route.
2. **View metrics** shows each metric with its **Value**, **Simple baseline** and **Required** threshold, and a
   **Pass** or **Fail** result. Metrics include Precision, Recall, AUC, Forecast error (MASE), Query accuracy and Both
   sources cited.
   - Classifiers also show **Fairness by district and gender**.
3. **Open UAT report** opens the acceptance-test report in a new tab.
4. **Administrator:** tap **Run evaluation** and confirm. The status goes from Running to **Passed** or **Below
   threshold**. A version below threshold is marked Rejected, and the note "Approved version <v> is still in use."
   appears. **Cancel run** stops a run without recording a result.

---

## 15. Using KAVACH on a phone

- On a phone, the menu is at the bottom, and **More** opens the rest.
- Ask, Analyse and the sign-off buttons sit in a bar at the bottom of the screen. This bar stays visible above the
  keyboard.
- Tables become cards. The map has a **List view**.
- Pop-up panels (trace, rule form, confirmations) open as sheets from the bottom.
- **Take photo** opens the camera directly.
- **Offline:** a banner says "You are offline. Showing saved data from <time>. Changes are disabled until you
  reconnect." Saved dashboards, alerts, recent questions and the sign-off list stay readable. Buttons that change
  data, and Ask, show "Needs a connection". The map background still draws, but live updates pause.

---

## 16. Accessibility

- **Skip to main content** is the first link on every page. Moving to a new screen puts focus on its heading.
- Everything works by keyboard. **Esc** closes panels and menus. Focus returns to where you were.
- Status changes are announced to screen readers ("Answer ready", "Results ready, explanation in progress").
- Every chart has a text summary and **Show as table**. The map has **List view**. Approximate incident locations are
  told apart by shape and text, not only colour.
- Touch targets are at least 44 px. Animations respect the "reduce motion" setting.
- A full manual keyboard and screen-reader check is still pending as a release item (RB-P16).

---

## 17. Changes in DOPAMS, Forensic and Social Media

These changes are built on the branch. They are **not** in the live platform and **not** in the demo bundle, which
leaves the domain apps out.

- **Sign-in only through the platform.** These apps no longer have their own password screen. They send you to
  platform sign-in.
- **Forensic case detail:** an AI-suggested legal mapping has a **Review** button. Approve or reject it with your
  basis. The row then shows **Confirmed** (or Rejected), with the signer and the time.
- **DOPAMS escalations** and **Social Media legal mappings:** approving them asks for a decision and a basis ("This
  action needs a decision with a basis.").
- **Social Media AI-draft alerts:** an alert created from an AI classification that no officer has reviewed shows
  **"AI suggestion — pending review"**. It cannot be assigned, escalated, converted to a case or exported until
  someone signs it off. Tap **Review and sign off**: concur to make it a normal alert, or **Reject AI suggestion** to
  dismiss it with your basis recorded.
- **Report PDFs** (Social Media, DOPAMS): every page of a generated PDF carries a bilingual **DRAFT** notice with the
  requester and a timestamp. The exception is a PDF of an AI-drafted document that has been signed off. Generation is
  limited by role and rate (10 per minute per user) and is audited.
- The same sign-off items also appear in KAVACH's **Sign-off** queue when KAVACH and those apps are deployed together.

---

## 18. Administrator tasks (platform shell)

**Who:** platform administrators (user management permission).

### 18.1 Create a user

1. In the platform shell, open **Users** and then **Create user**.
2. Enter:
   - **Username:** 3–64 characters, lowercase letters, digits, dots and dashes;
   - **Display name**;
   - **Initial password:** at least 12 characters;
   - **Role template:** **AP Police officer** for officers or **AP analyst** for analysts. These templates carry the
     **KAVACH entitlement**; the other templates do not.
3. Tap **Create user**. The **Authenticator secret** panel appears **once**. Pass the secret to the user securely, then
   tap **I have saved it — dismiss**.
4. The new user sees **no data** until you add a posting ("No postings — this user sees no data.").

### 18.2 Add or change a posting (role and scope)

1. On the user's row tap **Postings** and then **Add posting**.
2. **Unit:** search by code or name, in English or Telugu (for example గుంటూరు).
3. **Role:** only roles valid for that unit level are offered:
   - DGP / Addl. DGP at state;
   - Range IG/DIG at range;
   - SP/CP at district;
   - SDPO/ACP at sub-division;
   - CI at circle;
   - SHO at station;
   - Analyst at any level.
4. Set **Effective from** and optionally **Effective to**. Tick **Additional charge** for a temporary extra charge
   beside the main posting. Main postings cannot overlap. If they do, the error offers **Mark as additional charge**.
5. Tap **Save posting**. "Data access changes within 15 minutes."
6. **End posting** sets a last day. To remove access now, choose yesterday. Past postings cannot be edited. They appear
   under **Posting history**.

### 18.3 Other user actions

- **Reset authenticator:** issues a new secret, shown once. **Reset password:** at least 12 characters.
- **Disable** / **Enable** an account. You cannot disable your own account.
- Some sensitive actions ask you to **Confirm it's you** with a fresh authenticator code.
- **Audit:** the shell's Audit view shows recent allow/deny decisions.
- Switching connectors between simulator and real mode is listed as an administrator duty in the requirements. A screen
  for it is **(to be confirmed)**; none was found in the platform shell.

### 18.4 Demo operator checklist (summary)

Full steps are in `deploy/kavach-demo/README.md` and `RELEASE-CHECKLIST.md`.

1. `./gen-env.sh <public-host>`. Set the AI key in `.env` and add `PLATFORM_ADMIN_TOTP_SECRET` to an authenticator app.
2. `./install.sh --with-alt --dry-run-no 1`, then `./health-report.sh` (must say `HEALTHY`).
3. In a browser, go to `https://<host>/`, sign in as the platform admin with password and code, launch KAVACH and ask a
   question.
4. Create `rehearsal.analyst` (AP analyst, posting Analyst at `ap`, with an authenticator) and write
   `run/rehearsal-credentials.json`.
5. Freeze the question sets, run two rehearsal dry runs within 48 hours, have the reviewers score them, and commit the
   report.

---

## 19. Troubleshooting / FAQ

**"The AI service did not respond."** The cloud AI timed out or failed. Your question or image is kept. Tap **Try
again**. If it keeps failing, the operator should check the AI key and service.

**My results disappeared and it says they were withdrawn.** For a data question KAVACH shows the rows first. If it then
cannot produce an explanation, it withdraws the rows on purpose. Do not use them. Ask again.

**The answer has no citations.** Citations appear only for document answers. A data-only answer has none. Its
evidence is **Show SQL** and **Records used**. If you expected documents, set **Answer from → Documents** or **Data +
documents**. Check whether "Document search is unavailable…" or "No documents are loaded…" appears in the trace.

**"The question asks about an area outside your jurisdiction" / "No matching records in your jurisdiction".** KAVACH
answers only for your posting's area. Ask about your own area, or ask the administrator to check your posting.

**"No active posting" / "You don't have access to this page".** Your account has no current posting, or your role does
not include that screen (Appendix A). Contact the platform administrator.

**I'm offline.** See §15. Saved data stays readable. Reconnect to ask, upload, acknowledge or sign.

**"Your session has ended".** Tap **Return to the platform** and open KAVACH again. If the platform also asks you to
sign in, use your password and authenticator code.

**"Too many requests" / "Too many failed attempts".** Wait one minute in KAVACH, or a few minutes on the platform
sign-in screen.

**My authenticator code is always rejected.** Check that your phone's clock is set automatically. Ask the administrator
to **Reset authenticator** if needed.

**"The service is briefly unavailable."** The server could not check your session. Wait a few seconds and retry.

**The map says boundaries are not verified.** That is expected until the Survey of India check is done.

---

## Appendix A — Role → screens

✓ = in menu; — = not shown (opening it shows "You don't have access"). "Home" = the screen you land on.

| Screen | DGP / Addl. DGP / Range IG/DIG / CP / SP | SDPO / ACP | CI | SHO | Analyst | Platform admin |
|---|---|---|---|---|---|---|
| Dashboard | ✓ Home | ✓ Home | ✓ Home | ✓ Home | — | — |
| Crime map | ✓ (+ Recompute) | ✓ (+ Recompute) | ✓ | ✓ | — | — |
| Alerts | ✓ | ✓ | ✓ | ✓ | — | — |
| Alert rules | ✓ | ✓ | — | — | — | — |
| Sign-off | ✓ (signs within rank) | ✓ (signs within rank) | ✓ (signs within rank) | ✓ (signs within rank) | — | — |
| Patrol plans | ✓ (view, sign, issue) | — | — | — (plan on Dashboard) | ✓ (generate) | — |
| Ask CCTNS | ✓ | ✓ | ✓ | ✓ | ✓ Home | — |
| Image analysis | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| Model evaluation | ✓ (view) | ✓ (view) | ✓ (view) | ✓ (view) | ✓ (view) | ✓ Home (run / cancel) |

Phone bottom bar:
- officers above SHO: Dashboard, Crime map, Alerts, Sign-off and More;
- SHO: Dashboard, Crime map, Alerts, Ask CCTNS and More;
- analyst: Ask CCTNS, Image analysis, Patrol plans, Model evaluation.

If you hold several postings, the highest one decides your menu.

## Appendix B — Glossary

| Term | Meaning |
|---|---|
| **CCTNS** | Crime and Criminal Tracking Network & Systems, the police crime records system. KAVACH uses a **simulator** with synthetic data. |
| **FIR** | First Information Report, the record that registers a case. |
| **Crime head** | Category of crime, for example theft. |
| **SHO / CI / SDPO / ACP / SP / CP / Range IG/DIG / DGP** | Station House Officer; Circle Inspector; Sub-Divisional Police Officer; Assistant Commissioner of Police; Superintendent of Police; Commissioner of Police; Range Inspector General / Deputy Inspector General; Director General of Police. |
| **Posting** | Your assignment to a unit with a role and dates. A posting gives you your **scope**. |
| **Scope / jurisdiction** | The units you may see data for: your posting's unit and everything under it. |
| **Additional charge** | A temporary second posting held beside your main one. |
| **Sign-off** | An officer's recorded, permanent decision (concur, concur with changes, reject) on an AI output, with a written basis. |
| **Basis** | Your own reason for a sign-off decision: at least 20 characters and 2 words. |
| **Rows first** | Database answers show the records first ("Results — explanation in progress"), then the explanation. The records are withdrawn if no explanation can be produced. |
| **Citation / trace** | Numbered links to the document passages used; "Sources and steps" shows how an answer was produced. |
| **Hotspot** | A cluster of FIRs found by density (DBSCAN) or K-means. |
| **Synthetic data** | Generated test data. No real cases or people. |
| **TOTP / authenticator code** | The 6-digit, 30-second code from your authenticator app, needed at every platform sign-in. |
| **SSO / launch** | Opening KAVACH from the platform shell, which signs you in to KAVACH automatically. |
| **Entitlement** | Permission to open an app. KAVACH needs the "kavach:use" entitlement from the AP templates. |
| **UAT report** | User-acceptance test report generated from an evaluation run. |
