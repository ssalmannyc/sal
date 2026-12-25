# EduPulse v1.4.0 audit

Every source file was read in full. Suspected bugs were reproduced where
possible before being fixed, then covered by a regression test.

## Finding leads
- Start Run and Scan used the old plan when the prompt had been edited.
- Custom subjects, boards and regions were never matched, so those runs found nothing.
- "No agencies please" in a parent's post got the post excluded; "agency" did not match "agencies".
- Only the first item of "skip agencies and marketplaces" was applied, and "wanting piano lessons" became an exclusion.
- Budgets such as "5000 AED" were read as syllabus codes; "English medium", "son-in-law" and "he sat his exam" as subjects or boards.
- Ordinary pages were discarded as blocked or login-only because of a reCAPTCHA footer or sign-up banner. HTTP 403/429/503 is now read directly.
- Sites wrapped in one big form, nested web components and pages that never finish loading were not read.
- Posts about another subject were accepted because of the page title.
- Full dates such as "12 Nov 2021" were ignored, so old posts looked undated.

## Contacts
- Normal sentences were turned into invented email addresses ("available at home. Call" became available@home.call).
- Local mobile numbers (050 123 4567) were missed; digits after a number could be glued on.
- One business was saved as several leads, one for each contact.
- Any facebook.com/profile.php page was treated as the user's own.

## Runs
- A crash of the background worker lost the run. It now resumes, with a limit of 5 automatic restarts.
- Any storage error left the run stuck on "running".
- Resume after the session cap stopped again at once. The daily cap reset at midnight UTC, not local time.
- Double-clicking Start could start two runs; Stop then Start could close the wrong tab.
- A page scanned by hand during a run was ignored.
- A slow remote selector file could hold up the whole extension.
- The run-to-run comparison reported leads seen again as gone.

## Data and privacy
- Restore wiped current data before checking the file. It is now checked first and written all-or-nothing, and asks for a second press.
- Do-Not-Contact missed differently written phone numbers and links, did not touch saved leads, and could be bypassed by restoring from Trash.
- Scripts running inside web pages could send any internal command. They can now only fetch the plan and report results.

## Screens
- Saving a pitch replaced the {{tokens}} with one person's details.
- New leads arriving closed open menus and jumped the list to the top.
- Drafts could be lost when the popup closed. Long lists are drawn 150 at a time.
- Failed saves were reported as successful. Exports now say when filters are limiting them.

## Not verified
The live sites (Bing, DuckDuckGo, Reddit, TeacherOn, Dubizzle and the social
platforms) could not be reached from the test environment. Tests use local pages.
