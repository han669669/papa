# Reject a draft, and a tidy Studio

Status: planned, 12-12-2026. Author: Claude Code. Asked by the owner after the Phase 4 review: "should there be a straight reject button or a way to reject a draft? our workspace feels pretty cluttered".

## Owner decisions (12-12-2026)

- Your team rejects (Owner, Admin, Member). A client on a review link keeps only Approve and Ask for changes, so a client's "no" always has a reason.
- A reason is optional: Reject is one tap. Reason chips show after it and can be skipped. Undo shows for a few seconds.
- The Studio opens on what waits for a person. Rejected drafts, failed checks and empty spare slots go behind their own filters, never in the main list. A brief where every draft is decided folds up as "Done".

## Rule: every step works from the customer's own AI (owner, 12-12-2026)

His words: "everything has to be doable via mcp connected to client's own ai agents too." Each pull request below changes the app and the MCP tools together, and its tests prove both. Nothing in this plan is app-only.

Two kinds of "client", kept apart: Papa.'s customer (the team, signed in) may reject in the app and through its own AI, because MCP signs in as a team member and keeps that person's role. The customer's own client, on a review link, never rejects: the link has no Reject button and no MCP access. A Viewer's AI cannot reject either.

| In the app | Through MCP |
|---|---|
| Reject, with optional reason chips | `creative_set_approval` with `rejected` and `rejectKinds` (the same chips) and an optional note |
| Undo, and "Move back to review" | `creative_set_approval` with `pending` on a rejected draft |
| See why a draft was rejected | `creatives_list` returns the state, the chips, the note and who decided |
| The Studio filters (To review, Approved, Finals, Rejected, Failed check, All) | `creatives_list` takes `filter` with the same values, and `review` (default for an AI: only what waits for a person) |
| A brief folded as "Done" | `batches_list` returns the counts per state, so an AI can say "Done: 2 approved, 4 rejected" |
| The "New" mark | `creatives_list` takes `since` (a time), so an AI shows only what is new since its last look |
| The refusals (a draft with a final, a draft still being made, a Viewer) | The same refusals, with the same plain reason |

The house rules (`rules_get`) tell an AI to show a person each draft and to save that person's own decision; an AI never rejects or approves on its own judgement.

## Facts today (read from the code on `main`, 12-12-2026)

| Fact | Where |
|---|---|
| The review screen offers Approve, Ask for changes and Delete. There is no Reject. | `apps/web/src/App.tsx`, the draft panel |
| The server and the AI tools already accept `rejected`. | `approvalState` in `packages/domain/src/index.ts`; `creative_set_approval` |
| The app shows a rejected draft as "To review" on its card and "Waiting for you" in its panel. It is left out of the "To review" count only because that count reads `pending`. | `App.tsx`, the card badge and the panel's "Decision" row |
| The client review page knows only "Approved" and "Changes asked". | `apps/web/src/ReviewPage.tsx`, `STATE_LABEL` |
| Delete moves an item to the deleted list in Settings. It is not a decision and teaches nothing. | `App.tsx`, `DeleteAsk` |
| The Studio opens on "All": every draft of every brief, with spares, failed checks and old rounds. | `studioFilter` |

## Plan: 3 pull requests, in this order

### PR A: show a rejected draft as rejected (small, first)

- Card badge "Rejected" (grey), the panel says "Rejected", with the note if there is one.
- The client page, share links and exports leave a rejected draft out.
- The AI tools say `rejected` plainly in `creatives_list`, and the house rules say: do not make a rejected idea again without a new reason; read its note.
- Proof: unit tests on the badge and the share and export filters; MCP tests that `creatives_list` returns `rejected` with its note and that `rules_get` holds the new rule; the live test rejects a draft through MCP and checks the share page.

### PR B: the Reject button

- Panel buttons: Approve, Ask for changes, Reject. One tap. Then a row of reason chips: Label wrong, Looks AI-made, Weak idea, Words, Product size or shape, Other (a short note). Skip is fine.
- Undo for 8 seconds. After that, "Move back to review" in the panel of any rejected draft.
- Activity: `creative.rejected`, with the chip and who did it. An act through an AI is logged the same way.
- MCP: `creative_set_approval` with `rejected` takes the same chips (`rejectKinds`).

### PR C: a tidy default view

- The Studio opens on "To review". Filters: To review, Approved, Finals, Rejected, Failed check, All.
- Main list: never a rejected draft, a draft with a critical defect, or a spare slot with no image.
- A brief where every draft with an image is decided folds into one row, "Done: 2 approved, 4 rejected", that opens on a tap.
- Each draft made since the person's last visit has a small "New" mark (kept in the browser).
- Each test round is its own brief; an AI is told in the house rules not to add drafts to an old brief for a new round.

## Edge cases and how each is handled

| Case | Rule |
|---|---|
| Reject a draft that has a final | Not allowed. The panel says: "This draft has a final. Ask for changes on the final, or delete it first." |
| Reject an approved draft | Allowed, with a one-line confirm: "It was approved. Reject it?" (the owner did this on 12-12-2026). |
| Reject a draft that is still being made | Not offered until the image is there. |
| A remake of a rejected draft | The new image starts as "To review"; the old reason stays in its history. |
| All drafts of an idea are rejected | The folded row offers "Make a new draft", which runs the normal render and its checks. |
| Two people decide at once | Today the server refuses an approval, and an Ask for changes with points, on an image the person did not see (`reviewedMediaKey`). PR B adds the same guard, in the same transaction, to Reject and to Move back to review, in the app and through MCP. |
| Viewer role | Sees Rejected, cannot reject or undo. |
| Client link | Never shows a rejected draft, and has no Reject button. |
| Export and share | Approved finals only, as today; a rejected draft can never get in. |
| Phone | Three buttons fit at 320 px as a column; each is 44 px or taller. |
| Reduced motion | The fold and Undo do not animate. |
| Rejected versus Delete | Reject keeps the draft and its reason for learning. Delete stays in the panel menu for mistakes and test data. |

## Gaps this closes

- A rejected draft that looks undecided (found on 12-12-2026 after two drafts were rejected through MCP).
- No way to say "no" without asking for a change that nobody wants.
- The Studio does not show which drafts are new.

## Not in this plan

- Learning from the reasons (house rules that change by themselves). The reasons are only recorded here.
- Billing: no change.
