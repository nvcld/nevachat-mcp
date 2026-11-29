/**
 * Chatwoot JWT Authentication
 *
 * Chatwoot uses devise_token_auth which requires:
 * - uid (email)
 * - client
 * - access-token
 * - expiry
 */

export interface ChatwootAuthTokens {
  uid: string;
  client: string;
  accessToken: string;
  expiry: string;
}

export interface ChatwootLoginCredentials {
  email: string;
  password: string;
}

/**
 * Login to Chatwoot and get JWT tokens
 */
export async function loginToChatwoot(
  baseUrl: string,
  credentials: ChatwootLoginCredentials,
  options: { timeoutMs?: number; fetch?: typeof fetch } = {}
): Promise<ChatwootAuthTokens> {
  const doFetch = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await doFetch(`${baseUrl}/auth/sign_in`, {
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
      method: "POST",
      // Never forward the email/password to wherever a redirect points.
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email: credentials.email,
        password: credentials.password,
      }),
    });
  } catch (err) {
    const name = (err as Error)?.name;
    if (name === "TimeoutError" || name === "AbortError") throw err;
    throw new Error(
      "Login failed with status 3xx or network error (redirects are refused; check CHATWOOT_BASE_URL)"
    );
  }

  if (!response.ok) {
    // Never include the upstream body: it may echo credentials or internals.
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Login failed with status ${response.status}`);
  }

  // Extract tokens from response headers
  const uid = response.headers.get("uid");
  const client = response.headers.get("client");
  const accessToken = response.headers.get("access-token");
  const expiry = response.headers.get("expiry");

  if (!uid || !client || !accessToken || !expiry) {
    throw new Error("Missing authentication tokens in response headers");
  }

  return {
    uid,
    client,
    accessToken,
    expiry,
  };
}

/**
 * Check if tokens are still valid
 */
export function areTokensValid(tokens: ChatwootAuthTokens): boolean {
  const expiryTimestamp = parseInt(tokens.expiry, 10);
  const now = Math.floor(Date.now() / 1000);
  return expiryTimestamp > now;
}
