# Promise ledger: what the site says, and what Papa. does

Last check: 13-12-2026 (rows 1, 2, 7, 8, 9 and 13 again after the port merges and a real render), by Claude Code. Source of each claim: the live site (heypapa.pro: home, How it works, Use with AI) and `apps/marketing/src/pages/llms.txt.ts`. Each row says whether Papa. does it today, the proof, and who fixes the gap.

How to keep this file: when a claim or the product changes, change its row in the same pull request. A row turns "Yes" only with proof (a test, a live run, or a check at 4x). Billing and pricing rows belong to Devin.

## Status words

- **Yes**: Papa. does it today, with proof.
- **Partly**: it works in some cases, or only part of the claim is true.
- **No**: Papa. does not do it today.
- **Changes**: an owner decision changes the product, so the site words must change with it.
- **Not checked**: no proof either way yet.

## The ledger

| # | Claim on the site | Status | Proof or gap | Fix and owner |
|---|---|---|---|---|
| 1 | "Production-ready ads" and "40 sample ads ... made with the same steps" (home) | **No** | The samples were made by the a11-adgen pipeline. The owner rejected every Phase 4 draft (11 and 12-12-2026). The port to Nano Banana 3 is merged (steps 1 to 6, PRs #173 to #183) and a first real draft passed its checks on a11-dev (13-12-2026), but the owner has not yet judged a full run made with the whole method. | The first full run of product 1 under the merged method, for the owner's review. Claude Code. |
| 2 | "Photo locked" and "Product matches the photo" (home, How it works) | **Partly** | A shape check runs (`check_product_lock_proportions`, within 35%; a warning when the outline touches the frame). Papa. can also read the label's words by OCR and compare them with the product's saved label words (PR #180, merged and deployed to a11-dev; not yet proven on a real draft, because no product has saved label words yet): wrong words make the image once more, then fail the draft (`LABEL_TEXT_MISMATCH`). But the check runs only when the label words are saved on the product; with none saved the draft gets `LABEL_UNCHECKED` and a person must check by eye. On 13-12-2026 the first real draft read correctly word for word at full size, checked by eye. | Fill the label words for every product: automatic setup from a product link (`docs/progress.md`, Next item 2). Claude Code. |
| 3 | "A bent box or hard-to-read text is caught for you" | **Partly** | Hard-to-read words: yes, the contrast check refuses them (`headline.py`, Lc limit). Bent box: the ratio check above is coarse (35%), and when the outline touches the frame edge it gives a warning, not a block. | Same as row 2, plus a box face check for boxed products (Twinings test). Claude Code. |
| 4 | "Logo is the real logo" | **Partly** | Papa. places the uploaded logo in code (`services/pixels/handler.py`) and tells the model to draw none. But when the logo cannot be placed, the ad gets only a `LOGO_NOT_PLACED` warning and can still go on. Not checked for Image only on the new model. | Recheck after the switch to Nano Banana 3. Claude Code. |
| 5 | "Text matches your words" and "We never change them" | **Partly** | Papa. sets the approved words in code with the brand font (`headline.py`), and the model draws no words. But the house display style sets every headline in capitals (`--case upper`), so the letters' case changes. | Owner's choice: keep capitals and say so, or keep the customer's case. Claude Code. |
| 6 | "Describe the scene. Get 2, 6, or 10." | **Yes** | `DRAFT_COUNTS = [2, 6, 10]` in `packages/domain/src/index.ts`. | None. |
| 7 | "A draft that fails never reaches your client" and "cannot become a final, and a client cannot approve it" | **Partly** | A critical defect blocks a final and client approval. A failed render does not show on a review link: on 13-12-2026 a link to a brief with one failed and one made draft showed "1 of 1". A wrong label read by OCR now fails the draft (row 2). But a check that cannot see a fault, or a label with no saved words, still lets the draft through. | Rows 2 and 3. Claude Code. |
| 8 | "Your client approves or asks for changes on one link. No account needed." | **Yes** | Tested on a11-dev on 13-12-2026 by Claude Code, in a browser with no account, at 390px: the link showed the draft with Approve and Ask for changes; Ask for changes (Lighting, with a note) saved a change request with source `review_link` that names the exact image; Approve set the draft to approved in the workspace; once revoked, the link said "This link is not active." The test draft was set back to pending and the link revoked. The owner tested Copy link again on 12-12-2026. | None. A client cannot reject; that is by design (owner, 12-12-2026). |
| 9 | "Each draft is made at full size, 1817 x 2272, so the one you approve is the file" (home step 5, How it works step 5, Use with AI, `/llms.txt`) | **Yes** | Engine-port step 1 (PR #173): Nano Banana 3 at 2K, and a final copies its draft with no new render. Seen on a real render on a11-dev on 13-12-2026: 1817 x 2272. The live test checks the size. | None. The cost line is row 10 (Devin). |
| 10 | "On fal.ai, an image costs about US$0.02 per draft and US$0.07 per full-size final" (Pricing, `/llms.txt`) | **Changes** | A Nano Banana 3 draft at 2K costs US$0.066 to 0.071 (measured 12-12-2026), and there is no final render. | Devin (billing and pricing). |
| 11 | "Connect Claude, ChatGPT, Grok Bot, or Devin" | **Partly** | Claude web and desktop: proven by the owner (11-12-2026). ChatGPT, Grok Bot and Devin: not proven. | The "Proof inside the real AI apps" row in `docs/progress.md`. |
| 12 | "Your AI builds the brand, writes the brief, makes drafts, and sends the review link" | **Yes** | Claude Code ran product 1 end to end over MCP on a11-dev (11 and 12-12-2026). | None. |
| 13 | "The workspace owner approves each one and can cut it off in one click. Every action an AI takes is logged." | **Partly** | The approval screen and "AI connected" in Activity were seen by the owner (11-12-2026). The live test step "revoke takes effect at once" passed in the full runs with keys (for example 55 of 55 on 08-12-2026); on 13-12-2026 it could not run from a cloud container (the `house-plan.mjs` gap). Not tested by hand in this pass: revoking the owner's own Claude connection would cut off the agent doing the check. | A full live test run from a computer that can reach the database, or by Devin's Data API fix. |
| 14 | "No AI can see a key" | **Yes** | Keys use KMS envelope encryption and never enter MCP payloads (AGENTS.md §2). The Phase 4 work could not read the workspace fal key. | None. |
| 15 | "A person reviews, always", at 2 points: the words, and which drafts go on (`/llms.txt`; AGENTS.md section 4) | **Yes** | Owner decision 12-12-2026: with no final render, approving the draft is the last decision. The site and AGENTS.md changed on 13-12-2026. The MCP house rules changed with it (PR #178): an AI asks for no verdict on a final, which is approved with its draft. | None. |

## The two largest gaps

1. **Ad quality (row 1).** This is the product. The port of a11-adgen engine v2 to Nano Banana 3 closes it.
2. **Label accuracy (rows 2, 3, 7).** Papa. sells "real labels". The check that reads the words is merged (PR #180), but it runs only on a product whose label words are saved. Saving them from the product photo and page is the next step to close this gap.
