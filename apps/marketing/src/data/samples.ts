/**
 * Sample ads made by a11 Studio, the team behind Papa., for real products, for outreach and practice.
 * None of these brands is a client. Paid client work is never shown here without written permission.
 */
export type Category = "snacks" | "desserts" | "drinks" | "skincare" | "wellness";

export const categoryNames: Record<Category, string> = {
  snacks: "Snacks and packaged food",
  desserts: "Cakes and desserts",
  drinks: "Drinks",
  skincare: "Skincare and hair care",
  wellness: "Supplements and wellness",
};

export const samples = [
  { image: "irvins-once-you-start", brand: "IRVINS", category: "snacks", kind: "headline", alt: "Sample ad: IRVINS Salted Egg Fish Skin pack with crumbs, headline ONCE YOU START." },
  { image: "irvins-saving-the-rest", brand: "IRVINS", category: "snacks", kind: "headline", alt: "Sample ad: IRVINS pack held shut with a binder clip, headline SAVING THE REST FOR TOMORROW." },
  { image: "irvins-saved-a-bag", brand: "IRVINS", category: "snacks", kind: "headline", alt: "Sample ad: Two IRVINS packs, one torn open, headline YOU SAVED A BAG FOR LATER." },
  { image: "irvins-started-it-all", brand: "IRVINS", category: "snacks", kind: "headline", alt: "Sample ad: IRVINS pack on a museum plinth, headline THE ONE THAT STARTED IT ALL." },
  { image: "wongi-snowflake-crisps", brand: "WonGi", category: "snacks", kind: "image", alt: "Sample ad: WonGi snowflake crisps stacked beside a small penguin, logo only" },
  { image: "durian-gallery", brand: "Durian Delivery", category: "snacks", kind: "image", alt: "Sample ad: Durian Delivery: a framed durian in a gallery, logo only" },
  { image: "durian-gold", brand: "Durian Delivery", category: "snacks", kind: "image", alt: "Sample ad: Durian Delivery: golden durian flesh on black, logo only" },
  { image: "catfiddle-theres-ten", brand: "Cat & Fiddle", category: "desserts", kind: "headline", alt: "Sample ad: Cat & Fiddle ten-flavour cheesecake on its box, headline WAIT, THERE'S TEN?" },
  { image: "catfiddle-ten-opinions", brand: "Cat & Fiddle", category: "desserts", kind: "headline", alt: "Sample ad: Cat & Fiddle ten-flavour cheesecake, headline YOUR FAMILY HAS TEN OPINIONS." },
  { image: "catfiddle-price", brand: "Cat & Fiddle", category: "desserts", kind: "headline", alt: "Sample ad: Cat & Fiddle ten-flavour cheesecake on lavender, headline S$58.90 ENDS THE DEBATE." },
  { image: "catfiddle-cat-slice", brand: "Cat & Fiddle", category: "desserts", kind: "image", alt: "Sample ad: Cat & Fiddle: a cat staring at a strawberry cheesecake slice, logo only" },
  { image: "catfiddle-cat-shadow", brand: "Cat & Fiddle", category: "desserts", kind: "image", alt: "Sample ad: Cat & Fiddle cheesecake with a cat shadow, logo only" },
  { image: "catfiddle-strawberry", brand: "Cat & Fiddle", category: "desserts", kind: "image", alt: "Sample ad: Cat & Fiddle strawberry cheesecake slice on yellow, logo only" },
  { image: "annabella-macarons", brand: "Annabella Patisserie", category: "desserts", kind: "image", alt: "Sample ad: Annabella Patisserie: five pastel macarons in a row, logo only" },
  { image: "ding-wrap-nothing", brand: "Ding Bakery", category: "desserts", kind: "headline", alt: "Sample ad: Ding Bakery pineapple tart gift box, headline WRAP NOTHING." },
  { image: "oatside-last-one", brand: "Oatside", category: "drinks", kind: "headline", alt: "Sample ad: One Oatside carton in an empty fridge, headline Last one already?" },
  { image: "oatside-cafe", brand: "Oatside", category: "drinks", kind: "headline", alt: "Sample ad: Oatside carton and a coffee cup, headline Why your favorite café switched to OATSIDE." },
  { image: "oatside-six", brand: "Oatside", category: "drinks", kind: "headline", alt: "Sample ad: Six Oatside cartons stacked, headline Was S$36, now S$30 for six." },
  { image: "intact-underwater", brand: "Intact Water", category: "drinks", kind: "image", alt: "Sample ad: Intact Water dispenser under bright blue water, logo only" },
  { image: "allies-touch-me-not", brand: "Allies of Skin", category: "skincare", kind: "headline", alt: "Sample ad: Allies of Skin serum beside a mimosa plant, headline MY SKIN IS A TOUCH-ME-NOT." },
  { image: "allies-stopped-checking", brand: "Allies of Skin", category: "skincare", kind: "headline", alt: "Sample ad: Allies of Skin serum beside a face-down mirror, headline STOPPED CHECKING EVERY HOUR." },
  { image: "allies-chilli-padi", brand: "Allies of Skin", category: "skincare", kind: "headline", alt: "Sample ad: Allies of Skin serum and one small chilli, headline EVERYTHING ELSE STUNG LIKE CHILLI PADI." },
  { image: "bskin-light-enough", brand: "B/SKIN", category: "skincare", kind: "headline", alt: "Sample ad: B/SKIN bottle beside a handheld fan, headline LIGHT ENOUGH FOR THIS WEATHER." },
  { image: "bskin-glow", brand: "B/SKIN", category: "skincare", kind: "headline", alt: "Sample ad: B/SKIN bottle in sunlight, headline GLOW UNDER MAKEUP." },
  { image: "bskin-six-weeks", brand: "B/SKIN", category: "skincare", kind: "headline", alt: "Sample ad: B/SKIN bottle on a sunlit surface, headline GIVE IT SIX WEEKS." },
  { image: "rehues-purple", brand: "Rehues", category: "skincare", kind: "image", alt: "Sample ad: Rehues purple shampoo bottle leading a violet gradient, logo only" },
  { image: "zaccha-not-magic", brand: "Zaccha", category: "wellness", kind: "headline", alt: "Sample ad: Zaccha T-Cell Activator jar, headline NOT A MAGIC PILL. I KNOW." },
  { image: "popomama-reset", brand: "PopoMama", category: "wellness", kind: "headline", alt: "Sample ad: Two PopoMama boxes, headline Your period ends. Your 7-day reset begins." },
  { image: "popomama-red-purple", brand: "PopoMama", category: "wellness", kind: "headline", alt: "Sample ad: PopoMama red and purple boxes, headline Red box during your period, purple box after." },
  { image: "nano-armour", brand: "Nano Singapore", category: "wellness", kind: "image", alt: "Sample ad: Nano Singapore men's formula bottle beside steel armour, logo only" },
  { image: "drora-pomegranate", brand: "Dr. Ora SG", category: "wellness", kind: "image", alt: "Sample ad: Dr. Ora Aura White Ultra box beside a halved pomegranate, logo only" },
] as const satisfies readonly { image: string; brand: string; category: Category; kind: "headline" | "image"; alt: string }[];

export type SampleImage = (typeof samples)[number]["image"];

export const sample = (image: SampleImage) => samples.find((s) => s.image === image)!;

export const sampleNote = "Not our clients. Sample ads only, made by a11 Studio, the team behind Papa.";
