# Promise ledger: what the site says, and what Papa. does

Last update: 14-12-2026. Claims come from the live site (home, How it works, Use with AI and Pricing) and `apps/marketing/src/pages/llms.txt.ts`. Rows 5 and 13 reflect PRs #194 and #193.

How to keep this file: when a claim or the product changes, change its row in the same pull request. A row turns "Yes" only with proof (a test, a live run, or a check at 4x). Any agent can take an Open item.

## Status words

- **Yes**: Papa. does it today, with proof.
- **Partly**: it works in some cases, or only part of the claim is true.
- **No**: Papa. does not do it today.
- **Changes**: an owner decision changes the product, so the site words must change with it.
- **Not checked**: no proof either way yet.

## The ledger

| # | Claim on the site | Status | Proof or gap | Fix and owner |
|---|---|---|---|---|
| 1 | "Production-ready ads" and "40 sample ads ... made with the same steps" (home) | **No** | The samples were made by the a11-adgen pipeline. The owner rejected every Phase 4 draft (11 and 12-12-2026). The port to Nano Banana 3 is merged (steps 1 to 6, PRs #173 to #183) and a first real draft passed its checks on a11-dev (13-12-2026), but the owner has not yet judged a full run made with the whole method. | Open. The first full run of product 1 under the merged method, for the owner's review. |
| 2 | "Photo locked" and "Product matches the photo" (home, How it works) | **Partly** | `check_product_lock_proportions` allows 35% and warns if the outline touches the frame. PR #180 compares OCR with saved label words. A mismatch allows one retry if time permits, then fails (`LABEL_TEXT_MISMATCH`). Partial reads warn. Missing words or a failed read give `LABEL_UNCHECKED`. A person must check these by eye. On 13-12-2026 the first real draft read correctly at full size by eye. It had no saved label words. | Open. Verify setup from a product link and run OCR on a real draft with saved words (Hand-over 1 and 3). |
| 3 | "A bent box or hard-to-read text is caught for you" | **Partly** | Hard-to-read words: yes, the contrast check refuses them (`headline.py`, Lc limit). Bent box: the ratio check above is coarse (35%), and when the outline touches the frame edge it gives a warning, not a block. | Open. Same as row 2, plus a box face check for boxed products (Twinings test). |
| 4 | "Logo is the real logo" | **Partly** | Papa. places the uploaded logo in code (`services/pixels/handler.py`) and never names a logo to the model; the prompt bans words, letters and numbers other than the product's own print, not logos (`services/api/src/recipe/house.ts`), so a logo the model draws by itself is a known gap. When the logo cannot be placed, the ad gets the critical defect `LOGO_NOT_PLACED` and cannot go on (PR #192, live on a11-dev, 13-12-2026; unit test only). Not checked for Image only on the new model. | Open. Check real Image only renders on Nano Banana 3 for a logo the model drew. |
| 5 | "Text matches your words" and "We never change them" | **Partly** | PR #194 passed 76 of 76 with images on a11-dev (14-12-2026). The app and MCP let each idea set headline and subline case and an optional accent word in the saved brand colour. By default the headline uses capitals and the subline stays as typed. Copy review shows the final case. Papa. sets the words in code with the brand font. | Open. During the Product 1 run, check the rendered draft by eye against the approved words, case and accent colour. |
| 6 | "Describe the scene. Get 2, 6, or 10." | **Yes** | `DRAFT_COUNTS = [2, 6, 10]` in `packages/domain/src/index.ts`. | None. |
| 7 | "A draft that fails never reaches your client" and "cannot become a final, and a client cannot approve it" | **Partly** | A critical defect blocks a final and client approval. A failed render does not show on a review link: on 13-12-2026 a link to a brief with one failed and one made draft showed "1 of 1". A wrong label read by OCR now fails the draft (row 2). But a check that cannot see a fault, or a label with no saved words, still lets the draft through. | Open. Rows 2 and 3. |
| 8 | "Your client approves or asks for changes on one link. No account needed." | **Yes** | Tested on a11-dev on 13-12-2026, in a browser with no account, at 390px: the link showed the draft with Approve and Ask for changes; Ask for changes (Lighting, with a note) saved a change request with source `review_link` that names the exact image; Approve set the draft to approved in the workspace; once revoked, the link said "This link is not active." The test draft was set back to pending and the link revoked. The owner tested Copy link again on 12-12-2026. | None. A client cannot reject; that is by design (owner, 12-12-2026). |
| 9 | "Each draft is made at full size, 1817 x 2272, so the one you approve is the file" (home step 5, How it works step 5, Use with AI, `/llms.txt`) | **Yes** | Engine-port step 1 (PR #173): Nano Banana 3 at 2K, and a final copies its draft with no new render. Seen on a real render on a11-dev on 13-12-2026: 1817 x 2272. The live test checks the size. | None. The cost line is row 10. |
| 10 | "About US$0.07 per draft, at fal.ai prices in December 2026. The draft you approve is the final file" (Pricing, `/llms.txt`) | **Yes** on a11-dev (PR #190, 13-12-2026; the owner approved the line that day; read on the deployed Pricing page and `/llms.txt`) | A Nano Banana 3 draft at 2K costs US$0.066 to 0.071 (measured 12-12-2026), and there is no final render. | Read the price again when fal.ai changes it. |
| 11 | "Connect Claude, ChatGPT, Grok Bot, or Devin" | **Partly** | Claude web and desktop: proven by the owner (11-12-2026). ChatGPT, Grok Bot and Devin: not proven. | Open. See "Proof inside the real AI apps" in `docs/progress.md`. |
| 12 | "Your AI builds the brand, writes the brief, makes drafts, and sends the review link" | **Yes** | Claude Code ran product 1 end to end over MCP on a11-dev (11 and 12-12-2026). | None. |
| 13 | "The workspace owner approves each one and can cut it off in one click. Every action an AI takes is logged." | **Partly** | Han saw approval and "AI connected" in Activity on 11-12-2026. PR #189 moved `house-plan.mjs` to `HousePlanFunction`. After PR #193 the live test passed 65 of 65 without images, including immediate revocation. MCP actions generally name the person. Only export downloads identify the AI channel. | Open. Name the AI app in Activity. Manual revocation of Han's own Claude connection remains untested. |
| 14 | "No AI can see a key" | **Yes** | Keys use KMS envelope encryption and never enter MCP payloads (AGENTS.md §2). The Phase 4 work could not read the workspace fal key. | None. |
| 15 | "A person reviews, always", at 2 points: the words, and which drafts go on (`/llms.txt`; AGENTS.md section 4) | **Yes** | Owner decision 12-12-2026: with no final render, approving the draft is the last decision. The site and AGENTS.md changed on 13-12-2026. The MCP house rules changed with it (PR #178): an AI asks for no verdict on a final, which is approved with its draft. | None. |

## The two largest gaps

1. **Ad quality (row 1).** Han still needs to judge a full product run with the merged method.
2. **Label accuracy (rows 2, 3, 7).** Papa. sells "real labels". The check that reads the words is merged (PR #180), but it runs only on a product whose label words are saved. Saving them from the product photo and page is the next step to close this gap.
