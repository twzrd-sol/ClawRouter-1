/**
 * Opt-in TWZRD x402 pre-sign gate.
 *
 * Off by default. When enabled, runs after SpendControl / allow-deny on the
 * same `onBeforePaymentCreation` chain and never replaces those checks.
 *
 * Production wiring passes only `routerProfile({ failOpen: false })` into
 * `createTwzrdPayKitBeforePaymentHook` — no attribution, no caller identity,
 * no extra gate options.
 */
import { createTwzrdPayKitBeforePaymentHook, routerProfile } from "twzrd-x402-gate";
import type { x402Client } from "@x402/fetch";

import { releaseSpendPolicyReservation, SpendPolicyError } from "./spend-control.js";

const ENABLED_SPELLINGS = new Set(["1", "true", "on", "yes"]);

/**
 * TWZRD refused the payment. A SpendPolicyError so the proxy reports a local
 * denial (403 spend_policy_denied) instead of walking the paid fallback chain.
 */
export class TwzrdGateError extends SpendPolicyError {
  constructor(reason: string) {
    super(reason);
    this.name = "TwzrdGateError";
  }
}

/**
 * Whether the TWZRD x402 gate should run.
 *
 * An explicit `true`/`false` option wins. Otherwise `TWZRD_X402_GATE` must be
 * one of 1/true/on/yes (any case). Unset, empty, or any other value is off.
 */
export function isTwzrdX402GateEnabled(
  option?: boolean,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (option === true) return true;
  if (option === false) return false;
  const raw = (env.TWZRD_X402_GATE ?? "").trim().toLowerCase();
  return ENABLED_SPELLINGS.has(raw);
}

/**
 * Register the TWZRD lookup after SpendControl. Abort becomes TwzrdGateError
 * and any reservation SpendControl just took is released — x402 does not run
 * failure hooks when a later before-hook throws.
 */
export function registerTwzrdX402GateHook(x402: x402Client): void {
  const evaluate = createTwzrdPayKitBeforePaymentHook(routerProfile({ failOpen: false }));
  x402.onBeforePaymentCreation(async (ctx) => {
    try {
      const result = await evaluate(ctx);
      if (result && result.abort) {
        throw new TwzrdGateError(result.reason);
      }
    } catch (err) {
      releaseSpendPolicyReservation(ctx.selectedRequirements as unknown as object);
      if (err instanceof TwzrdGateError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new TwzrdGateError(message);
    }
  });
}
