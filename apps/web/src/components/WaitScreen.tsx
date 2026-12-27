import { useEffect, useState, type ReactNode } from "react";
import { Logo } from "@/components/Logo";

/** The page for a single message or question, before the workspace shows. A message is centred. A form is not. */
export function PlainScreen({ children, centred = false }: { children: ReactNode; centred?: boolean }) {
  return (
    <div className="flex min-h-screen flex-col bg-[#0B0C0B]">
      <header className="mx-auto flex min-h-16 w-full max-w-[1320px] items-center px-4 py-3 text-[#FBFAF7] sm:px-8">
        <Logo className="h-5 w-auto" dot="#85CED1" />
      </header>
      <div className="flex flex-1 flex-col rounded-t-[28px] bg-background">
        <main className={`mx-auto w-full max-w-[440px] flex-1 px-4 py-10 sm:py-14 ${centred ? "text-center" : ""}`}>{children}</main>
      </div>
    </div>
  );
}

/** True once `ms` have passed since the component appeared. */
export function useWaited(ms: number, waiting = true): boolean {
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(() => setWaited(true), ms);
    return () => window.clearTimeout(timer);
  }, [ms, waiting]);
  return waited;
}

/** The database sleeps when nobody uses it and needs up to 30 seconds to wake. Say so when the wait gets long. */
export function Waiting({ children }: { children: ReactNode }) {
  const slow = useWaited(5000);
  return (
    <div role="status" className="text-sm text-muted-foreground">
      <p>{children}</p>
      {slow && <p className="mt-2">This can take a minute.</p>}
    </div>
  );
}
