# KHDA Visual QA Capture — Chrome extension (v1.2)

Inspect a live KHDA screen like Figma Dev Mode, flag what is wrong, and export a report Claude Code
can fix from (`/khda-qa-fix`). Everything stays on this computer — no server, no cloud.

## Install / update

1. Open `chrome://extensions` → turn on **Developer mode**.
2. **Load unpacked** → select this `extension` folder. (Updating: click the ↻ reload icon on the
   extension card, then refresh the KHDA page.)
3. Pin **KHDA Visual QA** from the puzzle-piece menu.

## Use

Click the toolbar icon (or **Alt+Shift+Q**) on a KHDA page. A small floating toolbar appears in
the bottom-right corner — the page keeps its full width. Drag it by the ⋮⋮ grip.

| Toolbar | Does |
|---|---|
| **Inspect** | Hover any element: padding (green) and margin (orange) are shaded with their values, and a card shows size, font, colour, fill, padding, radius. **Click** to select. |
| 🖥 | Report a whole-screen issue (no element) |
| ☰ *n* | Issues list, Export ZIP, Import, Settings (⚙) |
| ✕ | Hide the toolbar |

### With an element selected

- The **inspector panel** shows a box-model diagram and Layout / Typography / Fill / Border values,
  with matching design tokens in blue.
- **Click any value to flag it** (optional — it turns red). Flagged values are pre-filled in the
  description and listed for the developer with their live values. Everything goes into **one issue**.
- Hold **Alt** and hover another element to **measure the distance** between them.
- **↑ / ↓** select the parent / go back to the child. **Esc** deselects; Esc again exits Inspect.
- **Report issue** (or Enter) opens the editor.

### Editor (opens over the page)

Just four things:

1. **Describe** everything that's wrong in one box. Flagged values are already listed
   (`padding-top: 8px → `) — type what they should be. Mention marks as "(1)", "(2)".
2. **Severity** — one click.
3. **Fix** — *Only this* · *This component* · *All like this* (e.g. every table) · *Everywhere*
   (design token). The suggested one has a green dot.
4. **Figma link** — optional.

On the screenshot: **Box** / **Arrow** add numbered marks, **Blur** hides sensitive data (emails,
phones, Emirates IDs and filled inputs are blurred for you), **↶** undoes. The title is generated
from the first line of your description. **Ctrl+Enter** saves, **Esc** cancels.

Each issue exports **two images**: the annotated screenshot (WebP, max 1920 px wide) and a
full-resolution crop of the selected element (PNG) — usually 30–150 KB per issue.

### Issues panel (☰)

- **Issues** tab — one line per issue: severity dot, title (click to open the **issue details popup**: the screenshot and element crop full size, description, Redmine, developer result, history — with **Edit**, status and Close / Reopen), **↗** to go to the page
  where it was reported, and a status pill — click it to change the status right there.
  Shows **Open** issues by default (Open first, then Reopened); switch to **With dev / Closed / All** with the chips, or type in **Search** (matches titles and
  descriptions).
- **↗** switches pages inside the KHDA app without reloading, so the list keeps its scroll position.
  Ctrl+click opens the page in a new tab instead.
- **Retest** tab — issues the developer marked *Fixed*, *Partly fixed* or *Couldn't fix*, each with a
  one-line summary ("2 of 3 fixed · 4 pages to check · not fixed: …"). Click one to open the
  **retest view**: a checklist of what the developer fixed (tick each as you verify it; points they
  did *not* fix are highlighted), the pages to check (one click, no reload), and the developer's
  technical notes folded away. Click **↗**, check the page, then **Close** or **Reopen**. Reopening asks what is
  still wrong; that note goes to the developer in the next export.

Statuses: **Open** → (developer) **Fixed / Partly fixed / Couldn't fix** → (you) **Closed** or
**Reopened**. Issues marked *verified* by older versions show as **Closed**.

### Redmine

**Settings → Redmine**: enter the Redmine address (e.g. `https://tracker.example.com`) and your API key
(Redmine → *My account* → *API access key*), then **Test & save**. Link each project to a Redmine
project, tracker, optional assignee and the **Severity** custom field (detected from existing bugs).
Status and priority mappings are pre-filled by name and can be changed.

- **Each bug goes to its own project's Redmine.** A new bug belongs to the project whose **Site**
  matches the page it was reported on (else the active project). The editor shows *Goes to:
  Project → Redmine project* before you save.
- **Required Redmine fields** (e.g. *Pmo module*): Settings → Redmine lists the project's other
  fields. *Ask for each bug* adds a picker to the editor (it remembers the last value); or pick one
  value for every bug, or *Don't send*. If Redmine refuses a bug because a field "cannot be blank",
  the field is detected automatically and asked for from then on.
- **What each Redmine project requires is checked with Redmine itself.** Every project can demand
  different fields — custom ones (Severity, Pmo module, Module…) and built-in ones its workflow makes
  compulsory (Category, Target version, Assignee, Start/Due date…). When a project is linked, when its
  page in Settings is opened (or **Check again** is clicked), and before its first bug is sent, the
  extension sends Redmine a request with an empty title — which Redmine always refuses, so **nothing is
  created** — and reads the list of fields it says are missing. It then fills in what it can (severity,
  a list with a single choice, today's date) and asks for the rest in the editor
  (*Required by Redmine*). If a project's rules change later, a refused bug triggers the same check and
  is sent again when possible.
- **Saving an issue** creates the Redmine issue with the description, page, technical details and
  both screenshots (and updates the description when you edit it later).
- **Redmine is the source of truth for status.** Issues in Redmine show Redmine's own status
  (*New*, *Dev Fixed*, *Reopen*, *Passed*…). Click the pill to pick any Redmine status: it is changed
  in Redmine first, then read back, so the list always shows what Redmine really has. If Redmine is
  unreachable nothing changes; if its workflow refuses the change you get a warning.
- **Each Redmine status counts in one bucket** — Open, Reopened, Fixed, Partly fixed, Couldn't fix /
  rejected, Closed — which decides the tab, the filters and the round stats. Pre-filled by name
  (Settings → Redmine → *How each Redmine status counts here*), changeable.
- **Close / Reopen** in Retest set the Redmine status chosen in Settings and add a comment (your
  reopen note). Closing an issue Redmine already closed (e.g. *Rejected*) accepts it without changing
  Redmine.
- Statuses refresh from Redmine when you open the issues panel (at most every 2 minutes), or with
  **Redmine ▾ → Get updates from Redmine**; the developer's latest comment appears in Retest.
- **Redmine ▾ → Send to Redmine…** sends issues saved before Redmine was set up (or that failed).
  A preview lists each issue with the Redmine status it will get (Open → *New*, Reopened → *Reopen*,
  Fixed → *Dev Fixed*, Closed → *Closed*…); open and reopened ones are ticked by default. Each issue
  is created, then moved to that status with a comment. If the Redmine workflow refuses a move, the
  issue keeps its status here and you are told which ones.
- Each row shows the Redmine number (`#123`), which opens the issue in Redmine.

The API key is stored only in this browser. It is never exported, never put in backups, and is
never part of the code.

### Testing rounds

A round is one cycle: **Import** the developer's results → retest → test the whole app → **Export**.
Exporting ends the round; the next thing you do starts the next one. The strip at the top of the
issues panel shows the round in progress (new · closed · reopened). **All rounds ›** opens the
Rounds page: tiles for the current round (new issues, from developer, closed, reopened, pass rate)
and a table of every round, including how many issues were sent to the developer. Testing done
before rounds existed is counted in Round 1.

**Round update to share:** click **Copy** on the round strip in the toolbar (or on any round in
Settings → Testing rounds) to copy the update, ready to paste into Teams or email:

```
UX Testing Update
Bug Summary:

* Total Bugs: 9
* Fixed: 9
* Closed: 8
* Reopened: 1
* New Issues: 0

Total Open Bugs: 1 (1 Reopened)
```

*Total Bugs* = every bug touched in the round (reported, returned by the developer, closed or
reopened). *Fixed* = returned as fixed or partly fixed (a *Couldn't fix* line is added only when
there are any). *Total Open Bugs* = open + reopened at the end of the round (right now for the round
in progress). Right after **Export**, Copy gives the round you just finished.

### Export and retest

- **Export ZIP** saves `<PROJECT>-QA-<date>-<ENV>-<INITIALS>.zip` to Downloads for the current project.
  Only **open and reopened** issues are exported in full; the rest are listed by title. Images are
  resized for Claude (see `../EXPORT_FORMAT.md`).
- Developers unzip it into `qa/` and run `/khda-qa-fix` (see `../developer-kit`).
- When they send back `issues.json`: **Import** → the Retest tab opens with what to check.

### Projects

Every issue belongs to a project (e.g. *KHDA CRM*, *KHDA PMS*). Click the project name at the top of
the issues panel to switch, create a **New project**, or **Manage projects**. A project can remember
its site, so opening the toolbar there switches to it automatically. Export and *Delete all* work on
the current project only.

### Settings page (☰ → ⚙)

Opens in its own tab. Everything saves automatically.

- **Projects** — one card per project showing its site, where its bugs go in Redmine, and anything
  that needs attention (no site, not linked, missing Severity values). Click a project to edit
  **everything about it on one page**: name, environment, site, ID prefix, and its Redmine project,
  tracker, assignee, Severity value per level and other required fields (e.g. *Pmo module*).
- **Redmine** — connection (address + API key), the sync switches, and an **Advanced** area
  (folded) for the Close/Reopen statuses, how each Redmine status counts here, and Severity →
  priority.
- **Testing rounds**, **Preferences** (initials, blurring, outline) and **Backup**.

## Keeping your issues safe

Issues live inside the extension in this Chrome profile. They survive **reloading** the extension
(↻ on `chrome://extensions`) and updating its files. They are lost if you **remove** the extension,
load it from a **different folder**, or clear browser data — so before any of those, use
**⚙ → Download backup**, and **Restore backup** afterwards (restore only adds or updates, never
deletes).

## Notes

- Chrome warns the extension can "read and change data on all websites" because it must inspect and
  screenshot whichever KHDA environment you open. It only acts when you use the toolbar. To limit it,
  replace `<all_urls>` in `manifest.json` with your KHDA hosts and reload.
- Source file:line appears when the app build stamps elements (see `../developer-kit/README.md`).
- Only the visible part of the page is captured. Elements inside iframes cannot be inspected.
  Personal names are not blurred automatically.
