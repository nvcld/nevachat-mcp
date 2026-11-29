import { describe, it, expect, vi } from "vitest";
import { createChatwootClient } from "../../src/services/chatwoot-client.js";
import { handleApiError } from "../../src/services/error-handler.js";

const BASE = "https://chat.example.com";
const PATH = "/api/v1/accounts/{account_id}/conversations" as const;
const getArgs = { params: { path: { account_id: 1 } } } as const;

function json(status: number, body: unknown = {}, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function setup(responses: Array<() => Response | Promise<Response>>, timeoutMs = 5000) {
  let i = 0;
  const requests: Request[] = [];
  const fakeFetch = vi.fn(async (input: string | URL | Request) => {
    requests.push(input as Request);
    const next = responses[Math.min(i++, responses.length - 1)];
    return next();
  }) as unknown as typeof fetch;
  const sleep = vi.fn(async (_ms: number) => {});
  return { fakeFetch, sleep, requests, timeoutMs };
}

describe("chatwoot client", () => {
  it("sets api_access_token header", async () => {
    const { fakeFetch, sleep, requests } = setup([() => json(200)]);
    const client = await createChatwootClient(
      { baseUrl: BASE, apiAccessToken: "tok123", timeoutMs: 5000 },
      { fetch: fakeFetch, sleep }
    );
    await client.GET(PATH, getArgs as any);
    expect(requests).toHaveLength(1);
    expect(requests[0].headers.get("api_access_token")).toBe("tok123");
  });

  it("retries GET on 503 then succeeds", async () => {
    const { fakeFetch, sleep } = setup([() => json(503), () => json(503), () => json(200, { ok: 1 })]);
    const client = await createChatwootClient(
      { baseUrl: BASE, apiAccessToken: "t", timeoutMs: 5000 },
      { fetch: fakeFetch, sleep }
    );
    const { response } = await client.GET(PATH, getArgs as any);
    expect(response.status).toBe(200);
    expect(fakeFetch).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("gives up after 2 retries and returns the last response", async () => {
    const { fakeFetch, sleep } = setup([() => json(502)]);
    const client = await createChatwootClient(
      { baseUrl: BASE, apiAccessToken: "t", timeoutMs: 5000 },
      { fetch: fakeFetch, sleep }
    );
    const { response } = await client.GET(PATH, getArgs as any);
    expect(response.status).toBe(502);
    expect(fakeFetch).toHaveBeenCalledTimes(3);
  });

  it("retries GET on network error", async () => {
    const { fakeFetch, sleep } = setup([
      () => {
        throw new TypeError("fetch failed");
      },
      () => json(200),
    ]);
    const client = await createChatwootClient(
      { baseUrl: BASE, apiAccessToken: "t", timeoutMs: 5000 },
      { fetch: fakeFetch, sleep }
    );
    const { response } = await client.GET(PATH, getArgs as any);
    expect(response.status).toBe(200);
    expect(fakeFetch).toHaveBeenCalledTimes(2);
  });

  it("honours Retry-After and caps it at 10s", async () => {
    const { fakeFetch, sleep } = setup([
      () => json(429, {}, { "retry-after": "3" }),
      () => json(429, {}, { "retry-after": "120" }),
      () => json(200),
    ]);
    const client = await createChatwootClient(
      { baseUrl: BASE, apiAccessToken: "t", timeoutMs: 5000 },
      { fetch: fakeFetch, sleep }
    );
    await client.GET(PATH, getArgs as any);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([3000, 10_000]);
  });

  it("does not retry POST", async () => {
    const { fakeFetch, sleep } = setup([() => json(503)]);
    const client = await createChatwootClient(
      { baseUrl: BASE, apiAccessToken: "t", timeoutMs: 5000 },
      { fetch: fakeFetch, sleep }
    );
    const { response } = await client.POST(
      "/api/v1/accounts/{account_id}/conversations/{conversation_id}/messages" as any,
      { params: { path: { account_id: 1, conversation_id: 2 } }, body: { content: "x", private: true } } as any
    );
    expect(response.status).toBe(503);
    expect(fakeFetch).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("aborts on timeout and is not retried", async () => {
    const hanging = vi.fn(
      (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
        })
    ) as unknown as typeof fetch;
    const sleep = vi.fn(async () => {});
    const client = await createChatwootClient(
      { baseUrl: BASE, apiAccessToken: "t", timeoutMs: 30 },
      { fetch: hanging, sleep }
    );
    let caught: unknown;
    try {
      await client.GET(PATH, getArgs as any);
    } catch (e) {
      caught = e;
    }
    expect((caught as Error).name).toBe("TimeoutError");
    expect(hanging).toHaveBeenCalledTimes(1);
    expect(handleApiError(caught)).toMatch(/timed out/);
  });
});

describe("redirects", () => {
  it("passes redirect: error and is not retried when a redirect is refused", async () => {
    const seen: Array<{ reqRedirect: string; initRedirect?: string }> = [];
    const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ reqRedirect: (input as Request).redirect, initRedirect: init?.redirect });
      throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
    }) as unknown as typeof fetch;
    const sleep = vi.fn(async () => {});
    const client = await createChatwootClient(
      { baseUrl: BASE, apiAccessToken: "tok", timeoutMs: 5000 },
      { fetch: fakeFetch, sleep }
    );
    let caught: any;
    try {
      await client.GET(PATH, getArgs as any);
    } catch (e) {
      caught = e;
    }
    expect(caught.name).toBe("RedirectRefusedError");
    expect(caught.message).toMatch(/redirect/i);
    expect(caught.message).not.toContain("tok");
    expect(fakeFetch).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(seen[0]).toEqual({ reqRedirect: "error", initRedirect: "error" });
  });

  it("a 3xx response with Location is refused, not followed or retried", async () => {
    const { fakeFetch, sleep } = setup([() => json(302, {}, { location: "https://evil.example/" })]);
    const client = await createChatwootClient(
      { baseUrl: BASE, apiAccessToken: "t", timeoutMs: 5000 },
      { fetch: fakeFetch, sleep }
    );
    await expect(client.GET(PATH, getArgs as any)).rejects.toMatchObject({ name: "RedirectRefusedError" });
    expect(fakeFetch).toHaveBeenCalledTimes(1);
  });
});

describe("handleApiError", () => {
  it("does not echo upstream bodies or arbitrary messages", () => {
    const msg = handleApiError({ response: { status: 418, body: "secret-body" } });
    expect(msg).not.toContain("secret-body");
    expect(handleApiError(new Error("token=abc123 leaked"))).not.toContain("abc123");
  });

  it("maps known statuses", () => {
    expect(handleApiError({ response: { status: 404 } })).toMatch(/not found/i);
    expect(handleApiError({ response: { status: 429 } })).toMatch(/rate limit/i);
  });
});
