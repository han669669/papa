# Promise ledger: what the site says, and what Papa. does

Last check: 13-12-2026, by Claude Code. Source of each claim: the live site (heypapa.pro: home, How it works, Use with AI) and `apps/marketing/src/pages/llms.txt.ts`. Each row says whether Papa. does it today, the proof, and who fixes the gap.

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
| 1 | "Production-ready ads" and "40 sample ads ... made with the same steps" (home) | **No** | The samples were made by the a11-adgen pipeline. Papa.'s engine does not reach that bar yet: the owner rejected every Phase 4 draft (11 and 12-12-2026). | The full port of engine v2 on Nano Banana 3 (`docs/plans/2026-12-05-engine-port.md` §8). Claude Code. |
| 2 | "Photo locked" and "Product matches the photo" (home, How it works) | **Partly** | A shape check runs: `check_product_lock_proportions` in `services/pixels/handler.py` compares the width-to-height ratio of the product's outline with the photo's, within 35%. The finer measure `tools/lock_measure.py` is ported but not wired into the render path. The label is not checked by reading its words: the code score cannot tell a garbled label from a correct one (test of 12-12-2026, ranges overlap). Redrawn labels reached the owner on 11-12-2026. | A label check that reads the words and compares them with the packshot's words (§8, step 4). Until then a person checks each label at 4x. Claude Code. |
| 3 | "A bent box or hard-to-read text is caught for you" | **Partly** | Hard-to-read words: yes, the contrast check refuses them (`headline.py`, Lc limit). Bent box: the ratio check above is coarse (35%), and when the outline touches the frame edge it gives a warning, not a block. | Same as row 2, plus a box face check for boxed products (Twinings test). Claude Code. |
| 4 | "Logo is the real logo" | **Partly** | Papa. places the uploaded logo in code (`services/pixels/handler.py`) and tells the model to draw none. But when the logo cannot be placed, the ad gets only a `LOGO_NOT_PLACED` warning and can still go on. Not checked for Image only on the new model. | Recheck after the switch to Nano Banana 3. Claude Code. |
| 5 | "Text matches your words" and "We never change them" | **Partly** | Papa. sets the approved words in code with the brand font (`headline.py`), and the model draws no words. But the house display style sets every headline in capitals (`--case upper`), so the letters' case changes. | Owner's choice: keep capitals and say so, or keep the customer's case. Claude Code. |
| 6 | "Describe the scene. Get 2, 6, or 10." | **Yes** | `DRAFT_COUNTS = [2, 6, 10]` in `packages/domain/src/index.ts`. | None. |
| 7 | "A draft that fails never reaches your client" and "cannot become a final, and a client cannot approve it" | **Partly** | A critical defect blocks a final and client approval. But a check that cannot see a fault (row 2) lets the draft through. | Rows 2 and 3. Claude Code. |
| 8 | "Your client approves or asks for changes on one link. No account needed." | **Partly** | The owner opened a link and tested its Copy button on a11-dev (12-12-2026, PR 164). A client's approve and ask-for-changes on a link were not tested in this pass. | Test in the claims-and-journey check. A client cannot reject; that is by design (owner, 12-12-2026). Claude Code. |
| 9 | "Each draft is made at full size, 1817 x 2272, so the one you approve is the file" (home step 5, How it works step 5, Use with AI, `/llms.txt`) | **Yes**, not yet seen on a real render | Engine-port step 1 (PR #173, deployed to a11-dev, which serves heypapa.pro): Nano Banana 3 at 2K gives 1817 x 2272, and a final copies its draft with no new render. The live test checks the size. The words changed on 13-12-2026 (branch `feat/site-two-review-points`). | None. The cost line is row 10 (Devin). |
| 10 | "On fal.ai, an image costs about US$0.02 per draft and US$0.07 per full-size final" (Pricing, `/llms.txt`) | **Changes** | A Nano Banana 3 draft at 2K costs US$0.066 to 0.071 (measured 12-12-2026), and there is no final render. | Devin (billing and pricing). |
| 11 | "Connect Claude, ChatGPT, Grok Bot, or Devin" | **Partly** | Claude web and desktop: proven by the owner (11-12-2026). ChatGPT, Grok Bot and Devin: not proven. | The "Proof inside the real AI apps" row in `docs/progress.md`. |
| 12 | "Your AI builds the brand, writes the brief, makes drafts, and sends the review link" | **Yes** | Claude Code ran product 1 end to end over MCP on a11-dev (11 and 12-12-2026). | None. |
| 13 | "The workspace owner approves each one and can cut it off in one click. Every action an AI takes is logged." | **Not checked** in this pass | The approval screen and "AI connected" in Activity were seen by the owner (11-12-2026). The one-click cut-off was not tested in this pass. | Test in the claims-and-journey check. Claude Code. |
| 14 | "No AI can see a key" | **Yes** | Keys use KMS envelope encryption and never enter MCP payloads (AGENTS.md §2). The Phase 4 work could not read the workspace fal key. | None. |
| 15 | "A person reviews, always", at 2 points: the words, and which drafts go on (`/llms.txt`; AGENTS.md section 4) | **Yes** | Owner decision 12-12-2026: with no final render, approving the draft is the last decision. The site and AGENTS.md changed on 13-12-2026. The MCP house rules changed with it (PR #178): an AI asks for no verdict on a final, which is approved with its draft. | None. |

## The two largest gaps

1. **Ad quality (row 1).** This is the product. The port of a11-adgen engine v2 to Nano Banana 3 closes it.
2. **Label accuracy (rows 2, 3, 7).** Papa. sells "real labels". A label check that reads the words is needed before a draft reaches a person.
