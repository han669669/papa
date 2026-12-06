# app.heypapa.pro revamp plan (owner pre-approved 04-12-2026)

## The one decision the revamp must improve
"What do I do next?" On every screen the user sees one next step, in plain words, with one button.

## Four answers
1. Move beyond the request: a computed "Next step" on Studio that walks a user from an empty account to a downloaded final (setup, review, final, send, download), plus a review queue that moves to the next draft after each decision.
2. Raw material: App.tsx and ReviewPage.tsx (every state and every error string), the domain state machine (@papa/domain: canPromoteToFinal, states), the demo data, baseline screenshots at 1440 and 390 (shots/app0). No analytics or user recordings exist yet (owner, 04-12-2026).
3. Methods: Nielsen's 10 heuristics and Rams' principles for the audit; a state matrix per screen; Shneiderman's mantra (overview, zoom and filter, details on demand); Playwright scripts for timed tasks and responsive checks at 320/390/768/1024/1440; WCAG AA contrast.
4. Proof: scripted baseline vs after, clicks to the first correct action on 5 tasks; no sideways scroll at 5 widths; a blind reviewer (not the author) states each screen's purpose and next action from screenshots. Real 5-person think-aloud is not run (no users yet): not verified.

## Users and decisions
| Screen | Decision | Who | How often | Cost if wrong |
|---|---|---|---|---|
| Studio | Which ad needs me now | Producer at agency / in-house | Daily | Late or wrong ads to client |
| Ad (inspector) | Approve, ask for changes, make final | Producer, creative lead | Per draft | A bad ad ships, or spend on a bad final |
| Brand | Is this brand ready to make ads | Producer | Per brand setup | Drafts fail or claims are wrong |
| Share | Send approved work to the client, download finals | Producer / account lead | Per round | Client sees wrong ads |
| Settings | Add the image key, connect an AI | Workspace owner | Once | Nothing can be made |

## Screen map: keep, merge, move, cut
| Element | Verdict | Reason |
|---|---|---|
| Top bar: logo, brand switch, 4 tabs, Live/Demo, sign in | Keep | Rounded canvas edges stay (owner) |
| Tab "Shares" | Rename "Share" | One verb per tab |
| Studio headline counts | Merge into a Next step card | One primary action per screen |
| Setup checklist (in Brands) | Move to Studio Next step when incomplete; keep in Brand | Blocker must be at the top of the first screen |
| Filter pills All/To review/Approved/Finals | Merge into a stage strip with counts | Overview first, then filter |
| "4:5" label | Cut | Carries no decision |
| Card status pill | Keep, plus plain next-step line | Recognition over recall |
| Inspector: 6 equal buttons | One primary by state, the rest secondary | One primary action |
| Inspector: demo pass/fail buttons | Move into a small demo row | Demo only, not a real step |
| Inspector: "Text contrast Clear (78)", raw states | Reword as a checks list | Match the real world |
| "Make final" disabled with no reason | Say why | Help users recognise errors |
| Auto-advance after a decision | Add | Removes a close-and-open per draft |
| Activity (Settings) | Move to Studio, recent 5 | Client decisions are next-step information |
| Share: brief picker in header | Move into the link form | Grouping |
| Exports: two equal buttons | Download approved finals primary, workspace data secondary | Primary action |
| Settings keys | Mark fal "Needed to make images", Parallel "Optional" | Clarity |
| Brand > Search tab | Keep | Low cost, used to find facts |

## State matrix (designed per screen)
| State | Studio | Inspector | Brand | Share | Settings |
|---|---|---|---|---|---|
| First use / empty | Next step: finish setup, 4 steps | n/a | Setup steps with the next one marked | "Nothing to send yet" + go to Studio | "Add your fal.ai key" first |
| One / many items | Grid 1 to 4 columns, stage counts | n of N, arrows, swipe | Lists wrap, long text wraps | List | List |
| Loading / slow | Existing live refresh | "No image yet" + Make image | n/a | n/a | n/a |
| Error / offline / signed out | Banners at top (kept) | Banner in panel (kept) | Banner | Banner | Banner |
| Long text, RTL | dir=auto, line clamp (kept) | dir=auto | overflow-wrap | truncate + title | truncate |
| Narrow, zoom, keyboard, reader | Stage strip scrolls, 44px taps, focus rings, aria-current | Esc, arrows | Labels | Labels | Labels |
| Colour-blind | Status uses words, not colour only | Words | Words | Words | Words |

## Test script (5 tasks)
1. New user, empty brand: get to "ready to make ads". 2. Review all drafts waiting. 3. Make a final from an approved draft. 4. Send finals to a client. 5. Edge: an approved draft that failed a check; find out why it cannot become final.
Baseline and after: clicks to first correct action, measured by script (demo data).

## Assumptions
- Demo data stands in for real accounts. Wording follows the marketing site rules (plain words, British spelling, no em dashes).
- No new backend features; only what the audit justifies in the front end.

## Open risks
- No real-user test yet: success is not verified with people.
- Live-only states (queued, generating) are checked by code reading, not by a live render (no spend).

## Progress (update after every step)
Branch: `feat/app-next-step`. Owner pre-approved the plan and merges when CI, the code review and the 5-width check are clean.

- [x] Baseline screenshots of every screen (demo data) at 1440 and 390.
- [x] Studio: "Next step" header with one primary action (setup, review, final, send, new brief), setup steps row, stage cards with counts replace the filter pills, "4:5" label cut.
- [x] Inspector: plain checks list, one primary action per state, says why a draft cannot become final, next draft opens after a decision (`decide()`), demo pass/fail moved to a small row.
- [x] Recent activity moved from Settings to Studio (5 items).
- [x] Share: tab renamed, header says what to do; download buttons reworded. Settings: key labels say which is needed.
- [x] Screenshots at 320/390/768/1024/1440, no sideways scroll (scripted: review, final and empty-brand flows pass at all 5 widths).
- [ ] Scripted task timings vs baseline; blind reviewer check.
- [x] PR, CI, code review, merge, deploy check.
- [x] #32 logo live on heypapa.pro (published by hand by the main session, 04-12-2026). app.heypapa.pro gets it on the next deploy.
- [x] Settings: state-aware header; Connected AI shows 3 steps and the connector address (`${apiUrl}/mcp`) with Copy. Brands: a sourced fact is optional for "Ready" (render does not need one).
- [ ] HOLD: do not merge #36 or rerun the deploy until the main session says #35 (SES identity) is on main.
- [x] Client review page: after a decision it opens the next undecided ad; shows "All N decided" when done.
- [x] Brands: setup items are buttons that open the right tab; "Start a brief" appears when ready.
- [ ] Later: simpler photo upload form; scripted task timings vs baseline.
