const API = 'https://discord.com/api/v10';

export interface OAuthProvider {
  authorizeUrl(state: string): string;
  /** Trades an authorization code for the Discord user id. */
  identify(code: string): Promise<string>;
}

export function discordOAuth(opts: {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}): OAuthProvider {
  const basic = Buffer.from(`${opts.clientId}:${opts.clientSecret}`).toString('base64');
  const form = (path: string, body: Record<string, string>) =>
    fetch(`${API}${path}`, {
      method: 'POST',
      headers: { authorization: `Basic ${basic}` },
      body: new URLSearchParams(body),
      signal: AbortSignal.timeout(10_000),
    });

  return {
    authorizeUrl(state) {
      const url = new URL('https://discord.com/oauth2/authorize');
      url.search = new URLSearchParams({
        client_id: opts.clientId,
        response_type: 'code',
        redirect_uri: opts.redirectUri,
        scope: 'identify',
        state,
      }).toString();
      return url.toString();
    },

    async identify(code) {
      const tokenRes = await form('/oauth2/token', {
        grant_type: 'authorization_code',
        code,
        redirect_uri: opts.redirectUri,
      });
      if (!tokenRes.ok) throw new Error(`Discord token exchange failed: ${tokenRes.status}`);
      const { access_token } = (await tokenRes.json()) as { access_token: string };

      const userRes = await fetch(`${API}/users/@me`, {
        headers: { authorization: `Bearer ${access_token}` },
        signal: AbortSignal.timeout(10_000),
      });
      // The identity is all we need, so the Discord token is not kept.
      await form('/oauth2/token/revoke', {
        token: access_token,
        token_type_hint: 'access_token',
      }).catch(() => undefined);
      if (!userRes.ok) throw new Error(`Discord user lookup failed: ${userRes.status}`);
      return ((await userRes.json()) as { id: string }).id;
    },
  };
}
