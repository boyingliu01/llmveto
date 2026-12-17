import type { Direction } from "../shared/types.ts";

export type CoverageDiagnosticSink = (line: string) => void;

const DIAGNOSTIC_CLIP = 12;

/** Opt-in local diagnostics: only explicit 1/true enables; inactive by default. */
export function coverageDiagnosticsEnabledFromEnv(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = env.LLMVETO_COVERAGE_DIAGNOSTICS?.trim().toLowerCase();
  return value === "1" || value === "true";
}

/** Bound the value echoed in diagnostics; never log the full credential. */
function clip(value: string): string {
  return value.length <= DIAGNOSTIC_CLIP ? value : `${value.slice(0, DIAGNOSTIC_CLIP)}…`;
}

/** Render one bounded, redacted shape-coverage diagnostic line. */
export function renderCoverageDiagnostic(p: {
  readonly direction: Direction;
  readonly scanIndex: number;
  readonly offset: number;
  readonly hit: string;
  readonly found: string;
  readonly projectionChars: number;
}): string {
  return `[llmveto] shape_partial_coverage ${p.direction}/scan#${p.scanIndex}@${p.offset} hit=${clip(p.hit)} projection=${p.found} projectionChars=${p.projectionChars}`;
}
