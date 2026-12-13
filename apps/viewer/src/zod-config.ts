import { z } from "zod";

/**
 * Imported first by main.tsx, before any schema module is evaluated. Zod 4 probes for eval
 * (`Function("")`) to compile faster parsers; the viewer's CSP forbids eval, so the probe would only
 * raise a violation report. Interpreted parsing gives identical results.
 */
z.config({ jitless: true });
