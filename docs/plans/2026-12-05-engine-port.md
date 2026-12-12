# Engine port: a11-adgen into Papa engine v1 and v2

Status: Phases 1 to 3 merged and deployed to a11-dev: the picture tools (PR 56), the house recipe prompts and looks (PR 57), the a11-adgen finish and headline setting in the pixel steps (PR 60), the brand font (PR 61), and `rules_get` with the house rules, role briefs, flow steps and the `rulesVersion` gate (PR 62). Later owner PRs moved the flow to 2 drafts per scene and gated `creative_refine`. Phase 4 in work (11-12-2026): the owner's Claude runs test batches in his a11-dev workspace, two products, fal.ai cap US$6, a pause after product 1 (see `docs/progress.md`). The measure tools for an AI (lock, pack, cap) come later. Owner approved the plan on 05-12-2026. This file is the contract for the port. Update 12-12-2026: the owner rejected every Phase 4 draft and moved engine v2 to Nano Banana 3; §8 is the new plan, and the fal.ai test cap is US$10.

## 1. Goal and decisions

Papa's engine v1 (`WILD`) and engine v2 (`HEADLINE`) must make ads of the same quality as a11-adgen, the owner's internal tool (`han669669/a11-adgen`, read-only source). a11-adgen engine 1 is wild (logo only); a11-adgen engine 2 is headline (top, middle and bottom of the funnel). Engine 3 (Concept) stays out: Concept Lab is deferred.

Owner decisions (05-12-2026):

| Point | Decision |
|---|---|
| Source | `han669669/a11-adgen` only. Do not read `a11-wild` for this work. |
| Thinking | Split. Papa runs no language model. Fixed steps go into the pixel service and the web app. The full instructions go to the customer's own AI through the Papa MCP server. |
| Taste | The owner's taste is Papa's fixed house bar for every workspace. Per-workspace learning is on the backlog, not in this port. |
| Test spend | Up to US$10 of fal renders in total for the port (owner, 12-12-2026; was US$6 for Phase 4 from 11-12-2026). Report each batch. |
| 1000-winning-ads | Not used. No licence; third-party ads; a different bar. |

## 2. Success criteria

1. Every a11-adgen part in section 4 is ported or excluded with a reason.
2. Each ported script passes its a11-adgen tests, and gives the same output as a11-adgen on the same input (maximum pixel difference 0, or a stated reason).
3. The web app builds every prompt from the house recipe (section 5), not from the one-line scene prompt.
4. An external AI that follows the Papa MCP instructions can run a full WILD batch and a full HEADLINE batch by the a11-adgen flow.
5. The owner judges test batches (Phase 4) next to a11-adgen output and says they meet his bar.

## 3. Where each kind of part goes

| Target | What goes there |
|---|---|
| **P: pixel service** (`services/pixels`, Python Lambda container) | Every deterministic picture step: product lock, reprint, label transfer, headline setting, photo finish, measures and checks. |
| **R: web recipe** (`services/api`, TypeScript) | Fixed prompt templates per treatment and stage, the look table, logo and type placement, the check gates that block a final. No language model. |
| **M: MCP instructions** (`services/api/src/mcp`) | `rules_get` with the house rules by role and a `rulesVersion` gate; the writer, critic and art-director role texts; the batch flow as steps. The customer's AI does the thinking. |
| **X: excluded** | Client data, owner-only steps, a11-adgen infrastructure. |

## 4. The map

Superseded in part on 12-12-2026 (§8): there is no final render and no paste or repair of the product, so the high-final path and the label, print and patch tools in §4.1 (`label_transfer.py`, `box_print.py`, `print_patch.py`, `patch_merge.py`, `detail_merge.py`, and the product-lock layouts of `product_lock.py`) are not to be built into the render path. The measures (`lock_measure.py`, `pack_check.py`, `cap_check.py`) stay as candidate checks.

### 4.1 Python scripts (a11-adgen `scripts/`)

| Script | What it does | Target | Notes |
|---|---|---|---|
| `product_lock.py` | Puts the real product pixels into a layout (skeleton, layout with plan and holes, cutout, reprint, swap, pad45, open-source, vary-food, relight) | P | Core of product truth. Replaces Papa's basic `check_product_lock_proportions`. |
| `headline.py` | Sets headline, subline, footnote and logo in the brand font; refuses bad margins, tone edges, logo gaps | P | Replaces Papa's `compose_ad`. Google Fonts fetch needs a cache in the Lambda (S3), or bundled fonts. |
| `photo_finish.py` | Real-camera finish | P | Replaces Papa's simpler `apply_photo_finish`. |
| `label_transfer.py` | Real label ink on a front-on product, render light kept | P | |
| `box_print.py` | Real box print at the real angle | P | Config per product becomes a product setting, not a repo file. |
| `food_grade.py` | Colour-grade packshot food toward a real close-up | P | |
| `shape_fix.py` | Measure and correct small shape drift | P | |
| `lock_measure.py` | Check a render kept the locked size and shape | P | A gate before final eligibility. |
| `pack_check.py` | Pack height and width against the real pack | P | Gate. |
| `cap_check.py` | Cap sits on the body centre (D11) | P | Gate. |
| `print_patch.py` | Put small printed areas back from the lock | P | |
| `patch_merge.py` | Keep a real photo, take only changed areas from a render | P | |
| `detail_merge.py` | Keep draft light, take fine detail from the high final | P | |
| `tone_match.py` | Real colour into one area, keep the light pattern | P | |
| `paper_clean.py` | Clean grey clouds and ink halos off matte paper | P | |
| `exposure.py` | One brightness gain | P | |
| `test_scripts.py` | Tests on synthetic pictures | P | Ported with the scripts; runs in CI. |
| `requirements.txt` | numpy 2.5.3, pillow 13.0.0, opencv 5.0.0.93 | P | Same as Papa's today. |

### 4.2 Rules and knowledge (a11-adgen `docs/` and `worker/houserules.ts`)

| Source | Target | Notes |
|---|---|---|
| `houserules.ts`: sections OW, CO, CP, TY, PR, LI, FO, ST, RE, WI | M (all), R (the fixed parts of TY, PR, LI, FO, ST, RE, WI) | OW (owner and process) is rewritten for a customer: "the owner" becomes "the person who approves". Brand names used as evidence are made generic. |
| `creative-playbook.md` §2 option B test, §3 funnel stages, §8 copy standard and length guide | M; R for the stage table and copy limits | HEADLINE only. |
| §5 batch process | M (steps); R (state gates) | Owner steps (copy review, draft pick) become the customer's steps in the app. |
| §6 real food, §7.1 three prompts, §7.2 looks, §7.3 to §7.12 product truth, real print, boxed products, brand font, display style, breathing space, real-camera finish, real size | R (templates and placement); P (the steps); M (the full text) | |
| §7.13 engine v1 wild | R, P, M | WILD. Angle sheet and holes. |
| `render-checklist.md` D1 to D11, F1 to F8, copy checks, prompt lines | M (judging); R (prompt lines); P (the measurable D items: D9, D10 partly, D11) | Any D item or two F items block final eligibility. |
| `taste-seed.md` loves, hates, owner gate | M; the hard parts into R | The house bar. |
| `v1-lessons.md` | M (short form) | Why rules are words, not code. |
| `canon-seed.json` | M (as part of the house bar) | Fixed, not learning. |

### 4.3 Agent roles and flow (a11-adgen `plugin/`)

| Source | Target | Notes |
|---|---|---|
| `agents/writer.md`, `critic.md`, `art-director.md` | M | Served as role texts. The critic runs in a fresh context with only the batch id. |
| `commands/batch.md` (engine 2), `wild.md` (engine 1) | M | As step lists. |
| `commands/brand.md` | M; R where Papa already has brands | Brand kit: fonts, logo placement, colours, food words, packshot box. |
| `commands/final.md`, `pack.md` | M; R | Papa already has finals, approvals and packs. |
| `commands/gold-test.md`, `learn.md`, `results.md`, `redesign.md` | X now | Learning and results are backlog (per-workspace learning). Redesign is later. |

### 4.4 Excluded

| Part | Why |
|---|---|
| `docs/box-print.cat-and-the-fiddle.json`, `docs/marks.md`, `docs/p0-*.jpg`, client batch evidence | Client and owner data. Papa is a public repository. |
| a11-adgen live address, emails, Cloudflare Worker, D1, R2, OAuth | Papa has its own AWS stack. |
| Engine 3 (`a11-engine-v3*.md`, `engine-3-overhaul.md`, concepts) | Concept Lab is deferred. |
| Exa research | Papa uses the customer's Parallel key. |
| Taste learning, gold set, calibration | Backlog. |

## 5. Papa today, and the gap

| Papa today | After the port |
|---|---|
| One scene prompt from the batch text (`render-worker.ts` `buildScenePrompt`) | Draft, final and finish templates per treatment, stage and look (§7.1, §7.2, §7.13) |
| Basic proportion check | Product lock skeletons with plans; lock, pack and cap measures as gates |
| `compose_ad` with Papa's font | `headline.py` in the brand's own font, display style, margin and tone refusals |
| Simple photo finish | a11-adgen real-camera finish |
| No house rules for agents | `rules_get` with role texts and a `rulesVersion` gate on creative tools |

## 6. Phases

| Phase | Work | Check |
|---|---|---|
| 1 | Port the scripts into `services/pixels` as modules with handler actions, plus their tests | Tests pass; same output as a11-adgen |
| 2 | House recipe in `services/api`: templates, looks, placement, gates; brand kit fields that the scripts need | Unit tests on built prompts; gates block a final with a failed check |
| 3 | `rules_get`, role texts and flow steps in the MCP server; `rulesVersion` gate | MCP tests; an external AI run |
| 4 | Test batches on a11-dev, within the test cap (US$10 since 12-12-2026) | Owner's judgement |

Each phase is its own PR or set of PRs. Nothing deploys to `a11-prod` without the owner's approval.

## 7. Risks

- The house bar was written for Singapore snack and wellness brands. Most of it is general; the Singapore-only lines stay as examples, not rules.
- Some steps need a person's eye (draft pick, copy approval). In Papa the customer does them; the app shows the house checks beside each draft.
- Google Fonts at render time: decided in Phase 2. The pixel function fetches the brand font by name from Google Fonts only (no VPC, so it has network) and keeps it in `/tmp` while warm. If the font cannot be loaded, the words are set in the house font with a `BRAND_FONT_NOT_USED` warning.
- `headline.py` has no minimum text size by default: long copy still fits as small text. The copy length limits (creative-playbook §8) go into Phase 3; `--min-head` is the tool's own guard.
- Papa is public, so the house rules are readable by anyone. a11-adgen is already public, so this adds no new exposure.

## 8. Engine v2 on Nano Banana 3 (owner, 12-12-2026)

### 8.1 Decisions

- Image model: fal `google/nano-banana-3/edit` only, at 2K, 4:5, minimal thinking. GPT Image 2.5 is dropped in both engines, Image only (v1) and Image with headline (v2) (owner, 12-12-2026).
- The picked draft is the final. No final render, no label lock and no paste.
- fal.ai test cap for this work: US$10 in total (was US$6). About US$2.76 spent by 12-12-2026.
- The bar: the Examples page (`apps/marketing/src/data/samples.ts`). The best GPT Image 2.5 high proof draft (water, draft 3) was judged "neither would pay for or proud of".

### 8.2 How to prompt Nano Banana 3

Sources: Google's prompting guide and developer guide for Nano Banana 3 (cloud.google.com, 08-12-2026), OmniaKey's 8 tested product prompts (02-11-2026), and Papa's own tests on 12-12-2026.

1. **System prompt** (fal `system_prompt`) holds the fixed house rule: the product is copied exactly from the reference; no other text, logos or watermarks; a real camera photograph.
2. **Image roles.** "Image 1 is the product photo. Copy only the product ... Do not copy image 1's background or its light." The reference is the packshot on white, about 1500 px wide.
3. **Quote every label line** in reading order. Papa's test: with the lines quoted, 3 of 3 labels were exact, letter by letter, at 2K minimal. This needs a label text field on the product.
4. **A narrative scene, not keywords:** subject, place, light, camera, composition, style.
5. **Name every light source** ("the only light") and say where the shadow falls.
6. **Composition in thirds**, and name the open area by what it is ("open sage paper for a headline"). Do not trust it: in the test the model followed it in 1 of 3 drafts. Papa measures the product after the render.
7. **A photographer's brief:** lens, camera height, medium, texture, then a short avoid list. Otherwise positive words.
8. **HEX colours** for backgrounds and props.
9. **One image per call.** Papa's contract stays: 3 scenes per picked idea, 2 drafts per scene (the second is the spare). The 3 scenes differ in camera, scale, position and light (a11-adgen art director).
10. **Never a masked patch on the product** (a test merged the model's cap into the real one).

### 8.3 Steps

| Step | Work | Check |
|---|---|---|
| 1 | Render: the Nano Banana 3 provider in `services/api/src/providers/fal.ts`, cost from fal's `usage`; drop the label lock; the picked 2K draft is the final: `creative_promote_final` stays, and its `creative_render` copies the draft's image and checks with no fal call and no charge | Unit tests; one live render on a11-dev |
| 2 | A label text field on the product; the prompt builder of §8.2 for both engines | Unit tests on built prompts |
| 3 | Layout from measurement: find the product box, then choose a left or right column or a top band with clear space; refuse a draft with no room | Tests on the Phase 4 drafts |
| 4 | Label check by reading the words (OCR) and comparing them with the label text; a word that differs is a critical defect | Must fail every garbled Phase 4 label and pass every correct one. Uses the Tesseract OCR engine (owner approved the new dependency, 12-12-2026): add the engine and its English and French language data to the pixel image, with a test that the Lambda can run it |
| 5 | MCP rules: the a11-adgen flow (buyer research, idea burst, critic in a fresh context, art director, checks) with the §8.2 method | MCP tests; a full run on product 1 |
| 6 | Site words: rows 9, 10 and 15 of `docs/promise-ledger.md` (row 10 is Devin's); row 15 becomes 2 review points, the words and the drafts | `npm run check` |

Each step is its own pull request. The owner judges the first full run against the Examples page before product 2.

### 8.4 Risks

- Nano Banana 3 came out on 08-12-2026. Its price and behaviour may change; Papa reads the cost from each answer. The owner accepts this (12-12-2026).
- Each image carries a SynthID watermark and C2PA Content Credentials. Meta may show an "AI info" label on such ads. GPT Image 2.5 output also carries C2PA, so this is not new, but customers may ask. The owner accepts this (12-12-2026).
- The web app has no AI of its own, so it cannot run the idea burst or the critic. In the app, the quality depends on the customer's scene text; the full process runs from the customer's AI. This is by design (owner, 12-12-2026).

