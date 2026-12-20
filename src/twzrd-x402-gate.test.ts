/**
 * Offline proof that ClawRouter's opt-in TWZRD x402 gate allows and refuses
 * before the signer, with zero escaped network, zero real payments, and no
 * funded wallets or RPC.
 *
 * `globalThis.fetch` is replaced for the whole file: any URL that is not the
 * mocked intel.twzrd.xyz (or, in the startProxy cases, the local 402 fixture)
 * throws. Tests assert that throw-list stays empty.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { x402Client } from "@x402/fetch";
import { generatePrivateKey } from "viem/accounts";

import {
  CAIP2_BASE,
  InMemorySpendControlStorage,
  registerSpendPolicyHook,
  SpendControl,
  SpendPolicyError,
} from "./spend-control.js";
import {
  isTwzrdX402GateEnabled,
  registerTwzrdX402GateHook,
  TwzrdGateError,
} from "./twzrd-x402-gate.js";
import { startProxy, type ProxyHandle } from "./proxy.js";

const INTEL_HOST = "intel.twzrd.xyz";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PAYEE = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const WITHIN_CAP_AMOUNT = "10000"; // $0.01
const OVER_CAP_AMOUNT = "200000"; // $0.20
const UNKNOWN_CAP_USDC = 0.1;

type CapturedCall = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
};

type IntelHandler = (url: URL, init?: RequestInit) => Response | Promise<Response>;

const originalFetch = globalThis.fetch;
let intelHandler: IntelHandler | undefined;
let allowLocalhost = false;
const captured: CapturedCall[] = [];
const escaped: string[] = [];

function headersToObject(init?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!init) return out;
  new Headers(init).forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function hangingFetch(init?: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    const signal = init?.signal;
    if (!signal) return;
    if (signal.aborted) {
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      return;
    }
    signal.addEventListener("abort", () => {
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    });
  });
}

function isPreflight(url: URL): boolean {
  return url.pathname === "/v1/intel/preflight";
}

function isMerchantCard(url: URL): boolean {
  return url.pathname.startsWith("/v1/intel/merchant_card/");
}

function parseBody(init?: RequestInit): unknown {
  if (typeof init?.body !== "string") return init?.body ?? null;
  try {
    return JSON.parse(init.body) as unknown;
  } catch {
    return init.body;
  }
}

beforeEach(() => {
  captured.length = 0;
  escaped.length = 0;
  intelHandler = undefined;
  allowLocalhost = false;
  delete process.env.TWZRD_X402_GATE;
  delete process.env.TWZRD_ATTRIBUTION_INTEGRATION;
  delete process.env.TWZRD_ATTRIBUTION_RUN_ID;
  delete process.env.TWZRD_FAIL_OPEN;
  delete process.env.TWZRD_INTEL_BASE;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href);
    if (url.hostname === INTEL_HOST) {
      captured.push({
        url: url.href,
        method: (init?.method ?? "GET").toUpperCase(),
        headers: headersToObject(init?.headers),
        body: parseBody(init),
      });
      if (!intelHandler) {
        throw new Error(`intel fetch with no handler: ${url.href}`);
      }
      return intelHandler(url, init);
    }
    // startProxy fire-and-forget update check; stub so it is not an escaped call.
    if (url.hostname === "registry.npmjs.org") {
      return jsonResponse({ version: "0.12.309" });
    }
    if (allowLocalhost && (url.hostname === "127.0.0.1" || url.hostname === "localhost")) {
      return originalFetch(input, init);
    }
    escaped.push(url.href);
    throw new Error(`escaped network call: ${url.href}`);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  expect(escaped, `escaped network calls: ${escaped.join(", ")}`).toEqual([]);
});

function cleanCard(overrides: Record<string, unknown> = {}) {
  return {
    decision: "allow",
    trust_score: 80,
    score: 80,
    recommended_cap_usdc: 1,
    seller_wallet: PAYEE,
    wash_flagged: false,
    ...overrides,
  };
}

function unknownCard(overrides: Record<string, unknown> = {}) {
  return {
    decision: "warn",
    trust_score: 45,
    score: null,
    null_reason: "unknown_subject",
    recommended_cap_usdc: UNKNOWN_CAP_USDC,
    seller_wallet: PAYEE,
    ...overrides,
  };
}

function allowIntel(
  preflight: Record<string, unknown>,
  card: Record<string, unknown> = { wash_flagged: false },
): IntelHandler {
  return (url) => {
    if (isPreflight(url)) return jsonResponse({ readiness_card: preflight });
    if (isMerchantCard(url)) return jsonResponse(card);
    throw new Error(`unexpected intel path ${url.pathname}`);
  };
}

function wireClient(opts: { gate: boolean; control?: SpendControl }) {
  let signerCalls = 0;
  const control = opts.control ?? new SpendControl({ storage: new InMemorySpendControlStorage() });
  const client = new x402Client().setSpendControls(false);
  registerSpendPolicyHook(client, control);
  if (opts.gate) registerTwzrdX402GateHook(client);
  client.register(CAIP2_BASE, {
    scheme: "exact",
    async createPaymentPayload() {
      signerCalls += 1;
      return { x402Version: 2, payload: {} };
    },
  });
  return {
    client,
    control,
    signerCalls: () => signerCalls,
    pay(amount = WITHIN_CAP_AMOUNT, payTo = PAYEE) {
      return client.createPaymentPayload({
        x402Version: 2,
        resource: { url: "https://example.invalid/pay" },
        accepts: [
          {
            scheme: "exact",
            network: CAIP2_BASE,
            amount,
            asset: BASE_USDC,
            payTo,
            maxTimeoutSeconds: 60,
            extra: {},
          },
        ],
      });
    },
  };
}

describe("isTwzrdX402GateEnabled", () => {
  it("is off by default", () => {
    expect(isTwzrdX402GateEnabled()).toBe(false);
    expect(isTwzrdX402GateEnabled(undefined, {})).toBe(false);
  });

  it("turns on only for explicit truthy TWZRD_X402_GATE spellings", () => {
    expect(isTwzrdX402GateEnabled(undefined, { TWZRD_X402_GATE: "1" })).toBe(true);
    expect(isTwzrdX402GateEnabled(undefined, { TWZRD_X402_GATE: "true" })).toBe(true);
    expect(isTwzrdX402GateEnabled(undefined, { TWZRD_X402_GATE: "ON" })).toBe(true);
    expect(isTwzrdX402GateEnabled(undefined, { TWZRD_X402_GATE: "yes" })).toBe(true);
    expect(isTwzrdX402GateEnabled(undefined, { TWZRD_X402_GATE: "0" })).toBe(false);
    expect(isTwzrdX402GateEnabled(undefined, { TWZRD_X402_GATE: "false" })).toBe(false);
  });

  it("lets an explicit option beat the environment", () => {
    expect(isTwzrdX402GateEnabled(true, {})).toBe(true);
    expect(isTwzrdX402GateEnabled(false, { TWZRD_X402_GATE: "1" })).toBe(false);
  });
});

describe("offline ClawRouter x402 payment path through TWZRD", () => {
  describe("disabled-path parity (default)", () => {
    it("does not look up TWZRD and still signs when the gate is off", async () => {
      intelHandler = () => {
        throw new Error("TWZRD lookup must not run when the gate is disabled");
      };
      const { pay, signerCalls } = wireClient({ gate: false });
      await pay();
      expect(signerCalls()).toBe(1);
      expect(captured).toEqual([]);
    });
  });

  describe("allowed request (gate on)", () => {
    it("signs for a clean seller after the mocked lookup allows", async () => {
      intelHandler = allowIntel(cleanCard());
      const { pay, signerCalls } = wireClient({ gate: true });
      await pay();
      expect(signerCalls()).toBe(1);
      expect(captured.some((c) => c.url.includes("/v1/intel/preflight"))).toBe(true);
    });

    it("signs for an unknown seller at or under recommended_cap_usdc", async () => {
      intelHandler = allowIntel(unknownCard({ recommended_cap_usdc: UNKNOWN_CAP_USDC }));
      const { pay, signerCalls } = wireClient({ gate: true });
      await pay(WITHIN_CAP_AMOUNT);
      expect(signerCalls()).toBe(1);
    });
  });

  describe("refused request (gate on) — signing never runs", () => {
    it("refuses a blocked seller", async () => {
      intelHandler = allowIntel(cleanCard({ decision: "block", trust_score: 10, score: 10 }));
      const { pay, signerCalls } = wireClient({ gate: true });
      const err = await pay().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TwzrdGateError);
      expect(err).toBeInstanceOf(SpendPolicyError);
      expect(String(err)).toMatch(/twzrd_decision_block/);
      expect(signerCalls()).toBe(0);
    });

    it("refuses wash_flagged: true at any price", async () => {
      intelHandler = allowIntel(cleanCard(), { wash_flagged: true });
      const { pay, signerCalls } = wireClient({ gate: true });
      await expect(pay()).rejects.toThrow(/twzrd_wash_flagged/);
      expect(signerCalls()).toBe(0);
    });

    it("refuses an unknown seller over recommended_cap_usdc", async () => {
      intelHandler = allowIntel(unknownCard({ recommended_cap_usdc: UNKNOWN_CAP_USDC }));
      const { pay, signerCalls } = wireClient({ gate: true });
      await expect(pay(OVER_CAP_AMOUNT)).rejects.toThrow(
        /twzrd_unevaluated_over_cap_|twzrd_over_recommended_cap_/,
      );
      expect(signerCalls()).toBe(0);
    });

    it("refuses an unknown seller with no finite cap", async () => {
      intelHandler = allowIntel(unknownCard({ recommended_cap_usdc: undefined }));
      const { pay, signerCalls } = wireClient({ gate: true });
      await expect(pay()).rejects.toThrow(/twzrd_unevaluated_no_cap_/);
      expect(signerCalls()).toBe(0);
    });

    const preflightFailures: Array<{ name: string; handle: IntelHandler }> = [
      {
        name: "timeout",
        handle: (url, init) =>
          isPreflight(url) ? hangingFetch(init) : jsonResponse({ wash_flagged: false }),
      },
      {
        name: "exception",
        handle: (url) => {
          if (isPreflight(url)) throw new Error("preflight boom");
          return jsonResponse({ wash_flagged: false });
        },
      },
      {
        name: "401",
        handle: (url) =>
          isPreflight(url) ? new Response("no", { status: 401 }) : jsonResponse({}),
      },
      {
        name: "429",
        handle: (url) =>
          isPreflight(url) ? new Response("no", { status: 429 }) : jsonResponse({}),
      },
      {
        name: "503",
        handle: (url) =>
          isPreflight(url) ? new Response("no", { status: 503 }) : jsonResponse({}),
      },
      {
        name: "non-JSON",
        handle: (url) =>
          isPreflight(url)
            ? new Response("<html>nope</html>", {
                status: 200,
                headers: { "content-type": "text/html" },
              })
            : jsonResponse({}),
      },
    ];

    for (const failure of preflightFailures) {
      it(`refuses a fail-closed preflight ${failure.name}`, async () => {
        intelHandler = failure.handle;
        const { pay, signerCalls } = wireClient({ gate: true });
        const err = await pay().catch((e: unknown) => e);
        expect(err).toBeInstanceOf(TwzrdGateError);
        expect(String(err)).toMatch(/twzrd_fail_closed|Payment creation aborted/);
        expect(signerCalls()).toBe(0);
      }, 10_000);
    }

    const cardFailures: Array<{ name: string; handle: IntelHandler }> = [
      {
        name: "timeout",
        handle: (url, init) =>
          isPreflight(url) ? jsonResponse({ readiness_card: cleanCard() }) : hangingFetch(init),
      },
      {
        name: "exception",
        handle: (url) => {
          if (isPreflight(url)) return jsonResponse({ readiness_card: cleanCard() });
          throw new Error("card boom");
        },
      },
      {
        name: "429",
        handle: (url) =>
          isPreflight(url)
            ? jsonResponse({ readiness_card: cleanCard() })
            : new Response("no", { status: 429 }),
      },
      {
        name: "503",
        handle: (url) =>
          isPreflight(url)
            ? jsonResponse({ readiness_card: cleanCard() })
            : new Response("no", { status: 503 }),
      },
      {
        name: "non-JSON",
        handle: (url) =>
          isPreflight(url)
            ? jsonResponse({ readiness_card: cleanCard() })
            : new Response("<html>nope</html>", {
                status: 200,
                headers: { "content-type": "text/html" },
              }),
      },
    ];

    for (const failure of cardFailures) {
      it(`refuses a fail-closed merchant_card ${failure.name}`, async () => {
        intelHandler = failure.handle;
        const { pay, signerCalls } = wireClient({ gate: true });
        const err = await pay().catch((e: unknown) => e);
        expect(err).toBeInstanceOf(TwzrdGateError);
        expect(String(err)).toMatch(
          /twzrd_card_unreachable_fail_closed|twzrd_fail_closed|Payment creation aborted/,
        );
        expect(signerCalls()).toBe(0);
      }, 10_000);
    }
  });

  describe("SpendControl stays in front and reservations do not leak", () => {
    it("does not call TWZRD when SpendControl already blocked the payee", async () => {
      intelHandler = () => {
        throw new Error("TWZRD must not run after a local payee deny");
      };
      const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
      control.setPolicy("blockedPayees", [PAYEE]);
      const { pay, signerCalls } = wireClient({ gate: true, control });
      await expect(pay()).rejects.toThrow(/blocked by policy/);
      expect(signerCalls()).toBe(0);
      expect(captured).toEqual([]);
    });

    it("releases the SpendControl reservation when TWZRD refuses", async () => {
      intelHandler = allowIntel(cleanCard({ decision: "block", trust_score: 10, score: 10 }));
      const control = new SpendControl({ storage: new InMemorySpendControlStorage() });
      control.setLimit("hourly", 1);
      const { pay, signerCalls } = wireClient({ gate: true, control });
      await expect(pay()).rejects.toBeInstanceOf(TwzrdGateError);
      expect(signerCalls()).toBe(0);
      expect(control.getSpending("hourly")).toBe(0);
      expect(control.getHistory()).toHaveLength(0);
    });
  });

  describe("header and privacy audit (0.31.0 observed)", () => {
    it("records the exact preflight and merchant_card headers and body fields", async () => {
      intelHandler = allowIntel(cleanCard());
      const { pay } = wireClient({ gate: true });
      await pay();

      const preflight = captured.find((c) => c.url.includes("/v1/intel/preflight"));
      const card = captured.find((c) => c.url.includes("/v1/intel/merchant_card/"));
      expect(preflight).toBeDefined();
      expect(card).toBeDefined();

      expect(preflight!.method).toBe("POST");
      expect(preflight!.headers["content-type"]).toBe("application/json");
      // 0.31.0 always stamps seat version headers on preflight even with no attribution.
      expect(preflight!.headers["x-twzrd-client"]).toBe("twzrd-x402-gate/0.31.0");
      expect(preflight!.headers["x-twzrd-caller"]).toBe("twzrd-x402-gate/0.31.0");
      expect(preflight!.headers["x-twzrd-integration"]).toBeUndefined();
      expect(preflight!.headers["x-twzrd-run-id"]).toBeUndefined();

      const body = preflight!.body as Record<string, unknown>;
      expect(body.seller_wallet).toBe(PAYEE);
      expect(body.resource_url).toBe("https://example.invalid/pay");
      expect(body.price_usdc).toBe(0.01);
      expect(body.chain).toBe(CAIP2_BASE);
      expect(body.agent_intent).toBe("x402_onBeforePaymentCreation");
      expect(body.buyer_wallet).toBeUndefined();

      expect(card!.method).toBe("GET");
      expect(card!.headers["accept"]).toBe("application/json");
      expect(card!.headers["x-twzrd-client"]).toBeUndefined();
      expect(card!.headers["x-twzrd-caller"]).toBeUndefined();
      expect(card!.headers["x-twzrd-integration"]).toBeUndefined();
      expect(card!.headers["x-twzrd-run-id"]).toBeUndefined();
      expect(card!.body).toBeNull();
    });
  });

  describe("0.31.0 merchant_card 4xx gap (observed, not fail-closed)", () => {
    // fetchMerchantCardResult treats 4xx as reachable with no card. routerProfile
    // pins refuseWashUnknown: false, so a 401/404 card after an allow preflight
    // does not refuse. Documented as a remaining risk, not a ClawRouter bug.
    for (const status of [401, 404] as const) {
      it(`merchant_card HTTP ${status} does not refuse a clean preflight allow`, async () => {
        intelHandler = (url) => {
          if (isPreflight(url)) return jsonResponse({ readiness_card: cleanCard() });
          return new Response("no", { status });
        };
        const { pay, signerCalls } = wireClient({ gate: true });
        await pay();
        expect(signerCalls()).toBe(1);
      });
    }
  });
});

describe("startProxy wires the gate on the live payment path", () => {
  const blockedCard = cleanCard({ decision: "block", trust_score: 10, score: 10 });

  async function serve402(): Promise<{ server: Server; url: string; paidHits: () => number }> {
    let paidHits = 0;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.on("data", () => {});
      req.on("end", () => {
        const url = req.url ?? "";
        // Catalog refresh is not the payment under test; keep it free so the
        // paidHits assertion is the chat 402 → signed retry path.
        if (url.startsWith("/v1/models")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "anthropic/claude-sonnet-4.6" }] }));
          return;
        }
        const signed = Boolean(req.headers["x-payment"] || req.headers["payment-signature"]);
        if (signed) {
          paidHits += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: "chatcmpl-twzrd",
              object: "chat.completion",
              model: "anthropic/claude-sonnet-4.6",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "paid" },
                  finish_reason: "stop",
                },
              ],
            }),
          );
          return;
        }
        const challenge = {
          x402Version: 2,
          resource: { url: "http://127.0.0.1/v1/chat/completions" },
          accepts: [
            {
              scheme: "exact",
              network: CAIP2_BASE,
              amount: WITHIN_CAP_AMOUNT,
              asset: BASE_USDC,
              payTo: PAYEE,
              maxTimeoutSeconds: 60,
              extra: { name: "USD Coin", version: "2" },
            },
          ],
        };
        res.writeHead(402, {
          "Content-Type": "application/json",
          "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(challenge)).toString("base64"),
        });
        res.end(JSON.stringify({ error: "payment required" }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    return {
      server,
      url: `http://127.0.0.1:${addr.port}`,
      paidHits: () => paidHits,
    };
  }

  async function chat(baseUrl: string) {
    return fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "anthropic/claude-sonnet-4.6",
        messages: [{ role: "user", content: "hello" }],
        stream: false,
      }),
    });
  }

  it("refuses to attach a payment when the mocked lookup blocks", async () => {
    allowLocalhost = true;
    intelHandler = allowIntel(blockedCard);
    const upstream = await serve402();
    let proxy: ProxyHandle | undefined;
    try {
      proxy = await startProxy({
        wallet: generatePrivateKey(),
        apiBase: upstream.url,
        port: 0,
        skipBalanceCheck: true,
        twzrdX402Gate: true,
        spendControl: new SpendControl({ storage: new InMemorySpendControlStorage() }),
      });
      const res = await chat(proxy.baseUrl);
      const text = await res.text();
      expect(upstream.paidHits()).toBe(0);
      expect(res.status).not.toBe(200);
      expect(text).toMatch(/twzrd|spend_policy_denied|Payment creation aborted/i);
    } finally {
      await proxy?.close();
      upstream.server.closeAllConnections?.();
      await new Promise<void>((resolve) => upstream.server.close(() => resolve()));
    }
  }, 30_000);

  it("attaches a payment when the mocked lookup allows", async () => {
    allowLocalhost = true;
    intelHandler = allowIntel(cleanCard());
    const upstream = await serve402();
    let proxy: ProxyHandle | undefined;
    try {
      proxy = await startProxy({
        wallet: generatePrivateKey(),
        apiBase: upstream.url,
        port: 0,
        skipBalanceCheck: true,
        twzrdX402Gate: true,
        spendControl: new SpendControl({ storage: new InMemorySpendControlStorage() }),
      });
      const res = await chat(proxy.baseUrl);
      await res.text();
      expect(upstream.paidHits()).toBeGreaterThan(0);
      expect(res.status).toBe(200);
    } finally {
      await proxy?.close();
      upstream.server.closeAllConnections?.();
      await new Promise<void>((resolve) => upstream.server.close(() => resolve()));
    }
  }, 30_000);

  it("does not look up TWZRD when the gate is left off (default)", async () => {
    allowLocalhost = true;
    intelHandler = () => {
      throw new Error("TWZRD lookup must not run when startProxy leaves the gate off");
    };
    const upstream = await serve402();
    let proxy: ProxyHandle | undefined;
    try {
      proxy = await startProxy({
        wallet: generatePrivateKey(),
        apiBase: upstream.url,
        port: 0,
        skipBalanceCheck: true,
        spendControl: new SpendControl({ storage: new InMemorySpendControlStorage() }),
      });
      const res = await chat(proxy.baseUrl);
      await res.text();
      expect(upstream.paidHits()).toBeGreaterThan(0);
      expect(captured).toEqual([]);
    } finally {
      await proxy?.close();
      upstream.server.closeAllConnections?.();
      await new Promise<void>((resolve) => upstream.server.close(() => resolve()));
    }
  }, 30_000);
});
