import { useEffect, useState } from "react";
import { LockKeyhole } from "lucide-react";
import { Logo } from "./components/Logo";
import { Button } from "./components/ui/button";
import { SITE_URL, startCognitoPkceLogin, type LiveAuthConfig } from "./lib/api-client";
import oatside from "../../marketing/public/samples/oatside-last-one-480.webp";
import cheesecake from "../../marketing/public/samples/catfiddle-cat-slice-480.webp";
import drora from "../../marketing/public/samples/drora-pomegranate-480.webp";
import allies from "../../marketing/public/samples/allies-stopped-checking-480.webp";
import claude from "../../marketing/public/logos/claude.svg";
import openai from "../../marketing/public/logos/openai.svg";
import devin from "../../marketing/public/logos/devin.svg";
import grokBot from "../../marketing/public/logos/grok-bot.svg";
import meta from "../../marketing/public/logos/meta.svg";

const samples = [
  { src: oatside, alt: "Oatside oat milk in an empty fridge" },
  { src: cheesecake, alt: "A cat looking at a slice of Cat & Fiddle strawberry cheesecake" },
  { src: drora, alt: "Dr Ora supplement beside a pomegranate" },
  { src: allies, alt: "Allies of Skin serum beside a mirror" },
];

// Allow for the different amounts of empty space in each SVG viewBox.
const agents = [
  { name: "Claude", logo: claude, size: 28 },
  { name: "ChatGPT", logo: openai, size: 28 },
  { name: "Devin", logo: devin, size: 36 },
  { name: "Grok Bot", logo: grokBot, size: 32 },
  { name: "Meta Muse", logo: meta, size: 34 },
];

export function SignInPage({ liveConfig, signup }: { liveConfig: LiveAuthConfig | null; signup: boolean }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const heading = signup ? "Create your workspace" : "Welcome back";

  useEffect(() => {
    // Back from Cognito can restore the page with the buttons still disabled.
    const resume = () => setBusy(false);
    window.addEventListener("pageshow", resume);
    return () => window.removeEventListener("pageshow", resume);
  }, []);

  async function start(create: boolean) {
    if (!liveConfig || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await startCognitoPkceLogin(liveConfig, create ? { screen: "signup" } : undefined);
    } catch {
      setBusy(false);
      setFailed(true);
    }
  }

  return (
    <main className="grid min-h-screen bg-background text-foreground lg:grid-cols-2">
      <title>{`${heading} | Papa.`}</title>
      <section aria-labelledby="signin-heading" className="flex justify-center px-5 pt-7 pb-4 sm:px-12 sm:pt-10 sm:pb-6">
        <div className="flex w-full max-w-[400px] flex-col">
          <a className="flex min-h-11 w-fit items-center text-[#0B0C0B]" href={SITE_URL} aria-label="Papa. home">
            <Logo className="w-[94px]" />
          </a>
          <div className="my-auto py-10 sm:py-16">
            <h1 id="signin-heading" className="text-[clamp(1.75rem,5vw,2.25rem)] leading-[1.15] font-bold tracking-[-0.05em]">
              {heading}
            </h1>
            <div className="mt-8 grid gap-3">
              {[signup, !signup].map((create, index) => (
                <Button
                  key={create ? "signup" : "login"}
                  variant={index === 0 ? "primary" : "tertiary"}
                  className="min-h-12 w-full rounded-xl text-[15px] font-semibold [--border:#D5D1C7]"
                  disabled={busy || !liveConfig}
                  onClick={() => void start(create)}
                >
                  {create ? "Create" : "Sign in"}
                </Button>
              ))}
            </div>
            <a href="https://aws.amazon.com/cognito/" target="_blank" rel="noopener noreferrer"
              className="mx-auto mt-2 flex min-h-11 w-fit items-center gap-2 text-[13px] font-medium text-[#1F7A7E] hover:underline">
              <LockKeyhole size={15} aria-hidden="true" />
              Secured by Amazon Cognito
            </a>
            {(!liveConfig || failed) && (
              <p role="alert" className="mt-2 text-center text-sm text-destructive">
                {liveConfig ? "Could not open Amazon Cognito. Check your browser settings and try again." : "Sign-in is unavailable in this build."}
              </p>
            )}
          </div>
          <nav aria-label="Help and policies" className="flex flex-wrap justify-between gap-x-2 text-xs font-medium text-[#61635C] sm:text-[13px] [&_a]:flex [&_a]:min-h-11 [&_a]:min-w-11 [&_a]:items-center [&_a]:justify-center [&_a:hover]:underline">
            <a href={`${SITE_URL}/terms`}>Terms</a>
            <a href={`${SITE_URL}/privacy`}>Privacy</a>
            <a href={`${SITE_URL}/security`}>Security</a>
            <a href="/recover">Recover access</a>
          </nav>
        </div>
      </section>
      <aside aria-label="Sample ads and AI apps" className="flex flex-col items-center bg-[#0B0C0B] px-5 pt-8 pb-4 text-[#FBFAF7] sm:px-10 sm:pb-6">
        <div className="my-auto flex w-full flex-col items-center">
          <div className="grid w-full max-w-[660px] grid-cols-4 gap-2 sm:gap-3 lg:max-w-[clamp(330px,50vh,520px)] lg:grid-cols-2 lg:gap-4">
            {samples.map(({ src, alt }) => (
              <img key={src} src={src} alt={alt} width="480" height="600" className="h-auto w-full rounded-lg sm:rounded-xl lg:rounded-2xl" />
            ))}
          </div>
          <h2 id="ai-heading" className="mt-6 text-[13px] font-semibold text-[#85CED1]">Connect your AI</h2>
          <ul aria-labelledby="ai-heading" className="mt-3 flex w-full max-w-[480px] flex-wrap justify-center gap-2">
            {agents.map(({ name, logo, size }) => (
              <li key={name} className="flex w-[calc((100%-1rem)/3)] flex-col items-center gap-1.5 rounded-xl bg-[#191B19] py-2.5 min-[472px]:flex-1">
                <span className="flex h-9 items-center">
                  <img src={logo} alt="" width={size} height={size} className="invert" />
                </span>
                <span className="text-xs font-medium tracking-[-0.01em]">{name}</span>
              </li>
            ))}
          </ul>
        </div>
        <p className="mt-auto max-w-[420px] pt-8 text-center text-[10px] leading-[1.35] text-[#FBFAF7]/40 contrast-more:text-[#FBFAF7]/80">
          Not our clients. Sample ads only, made by a11 Studio, the team behind Papa. Want yours removed? Email{" "}
          {/* Vertical padding on an inline link extends the tap target without changing line height. */}
          <a className="whitespace-nowrap underline underline-offset-2 hover:text-[#FBFAF7]/80 focus-visible:outline-[#85CED1] max-sm:pt-[18px] max-sm:pb-4" href="mailto:han@heypapa.pro">han@heypapa.pro</a>.
        </p>
      </aside>
    </main>
  );
}
