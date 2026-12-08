import type { APIRoute } from "astro";
import { PAID_PLANS_OPEN } from "../data/launch";

// /llms.txt: a short, true summary of Papa. for AI apps. Every line must already be true on the site.
// The plans part has two wordings and PAID_PLANS_OPEN picks one, so the file changes with the Pricing page.
// The launch wording states only what the Pricing page states with the switch on.
const SITE = "https://heypapa.pro";

const plansToday = `Plans and cost today:

- Paid plans open soon. Until then, the demo is free.
- You bring your own fal.ai and Parallel keys and pay them direct. Papa. adds nothing on top.
- Read the Pricing page for current plans and prices.`;

const plansAtLaunch = `Plans and cost:

- Monthly plans by active brand, in US dollars. No seat fees: your team and your clients are always free. Every plan has every feature, including use from your AI.
- Solo, US$49 a month: 1 active brand, 1 brief at a time. First 30 days free, then US$49 a month. Card needed. Team and Agency start paid.
- Team, US$129 a month: 3 active brands, 3 briefs at a time.
- Agency, US$299 a month: 10 active brands, 8 briefs at a time.
- Agency Scale, custom: 25 or more active brands.
- One more brand on any plan: US$25 a month.
- Papa. charges nothing per image; fal.ai bills you direct. You bring your own fal.ai and Parallel keys.
- A workspace with no active plan is read-only: you can see, download and delete. Billing never deletes your work.
- Read the Pricing and Refunds pages for the full terms.`;

const body = `# Papa.

> Papa. is a creative production workspace for static 4:5 paid-social ads. It is built for agencies and in-house teams in food, drink, beauty and wellness: packaged products with real labels and claims you can check. Run it in the app or from your AI.

Papa. is operated by a11 Studio & han, Singapore. Data is stored in Sydney, Australia.

What Papa. does:

- One workflow, from brand to final file: build brand context, develop creative directions, check each one, review and approve, download the finals.
- Two kinds of ad. Image only: your product in a scene, with your logo and no words. Image with headline: the same, with your words on top; Papa. never changes them.
- Each brand is kept apart from the others. A client can review ads through a review link.
- Agent native: connect Claude, ChatGPT, Grok Bot or Devin over remote MCP and do the work from your AI. A person still approves every ad.

What Papa. is not:

- Not a general AI marketing tool or "AI marketing brain". It makes static ads only.
- It does not buy media and does not publish to ad accounts.
- The ads on the site are samples made by a11 Studio. They are not client work, and the brands shown are not Papa. customers.

${PAID_PLANS_OPEN ? plansAtLaunch : plansToday}

## Product

- [How it works](${SITE}/product): the five steps from brand setup to finished 4:5 ads.
- [Examples](${SITE}/examples): sample ads for snacks, cakes, drinks, skincare and supplements.
- [For agencies](${SITE}/agencies): static ad production for many client brands.
- [For in-house teams](${SITE}/in-house): new ads every week, always on brand.
- [Use with AI](${SITE}/mcp): how to connect an AI app, what it can do, and how to revoke it.
- [Pricing](${SITE}/pricing): monthly plans by active brand, with no seat fees.
- [Docs](${SITE}/docs): the quick-start guide.

## Company and legal

- [About](${SITE}/about)
- [Security](${SITE}/security): how work is kept safe, and how to report an issue.
- [Terms](${SITE}/terms)
- [Privacy](${SITE}/privacy)
- [Acceptable use](${SITE}/acceptable-use)
- [Refunds](${SITE}/refund-policy)
- [Subprocessors](${SITE}/subprocessors)
- [Contact](${SITE}/contact): han@heypapa.pro
`;

export const GET: APIRoute = () => new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
