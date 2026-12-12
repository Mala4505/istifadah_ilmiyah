import { z } from 'zod'

/**
 * Zod 4 global config. Import this module for its side effect, BEFORE any
 * schema runs.
 *
 * jitless: zod 4 speeds up object parsing by compiling validators with
 * `new Function(...)`, and to find out whether it may, it probes
 * `new Function("")` on the first object parse. Our Content Security Policy
 * (middleware.ts: nonce + 'strict-dynamic', no 'unsafe-eval') forbids eval, so
 * that probe is reported as a `script-src` violation (Sentry: "Blocked unsafe
 * eval()") on every page load -- and once CSP is enforced the probe would
 * simply fail. jitless skips the probe and the compiled fast path; parsing
 * uses the normal interpreter, which is plenty fast for this app's payloads.
 */
z.config({ jitless: true })
