import { PAPA_TOKENS } from "@papa/ui";
import { OUTPUT_TARGETS } from "@papa/domain";

export function App() {
  return (
    <div
      style={{
        minHeight: "100vh",
        background: PAPA_TOKENS.colors.warmChalk,
        color: PAPA_TOKENS.colors.deepInk,
        fontFamily: PAPA_TOKENS.typography.fontFamily,
        padding: "3rem 1.5rem",
      }}
    >
      <main style={{ maxWidth: 880, margin: "0 auto" }}>
        <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <strong style={{ fontSize: "1.25rem", letterSpacing: "-0.02em" }}>Papa.</strong>
          <span
            style={{
              fontSize: "0.875rem",
              padding: "0.25rem 0.75rem",
              borderRadius: 999,
              border: `1px solid ${PAPA_TOKENS.colors.stone}`,
            }}
          >
            Phase 1 Workspace Shell
          </span>
        </header>

        <section
          style={{
            marginTop: "2.5rem",
            background: PAPA_TOKENS.colors.surface,
            border: `1px solid ${PAPA_TOKENS.colors.stone}`,
            borderRadius: 12,
            padding: "2rem",
          }}
        >
          <h1 style={{ marginTop: 0 }}>Creative Production Workspace</h1>
          <p style={{ color: PAPA_TOKENS.colors.mutedInk }}>
            Multi-tenant workspace for WILD and HEADLINE 4:5 static ad production. Draft target:{" "}
            {OUTPUT_TARGETS.draft.width} × {OUTPUT_TARGETS.draft.height}. Final target:{" "}
            {OUTPUT_TARGETS.final.width} × {OUTPUT_TARGETS.final.height}.
          </p>
        </section>
      </main>
    </div>
  );
}
