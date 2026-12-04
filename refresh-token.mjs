/**
 * Extends the Instagram token for another 60 days, without anyone seeing it.
 * Runs from refresh-token.yml. Instagram refreshes a long-lived token that is
 * still valid and at least a day old; it never prints the token.
 *
 * Exit 0 = refreshed and the stored token is still the one in use.
 * Exit 2 = Instagram returned a different token: a person must store it
 *          (Generate token on the Meta page, then gh secret set IG_ACCESS_TOKEN).
 * Exit 1 = refused: the token is dead or too new; generate a new one by hand.
 */
const TOKEN = process.env.IG_ACCESS_TOKEN;
if (!TOKEN) { console.error('IG_ACCESS_TOKEN is not set.'); process.exit(1); }

const url = `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(TOKEN)}`;
const res = await fetch(url);
const json = await res.json().catch(() => ({}));
if (!res.ok || json.error || !json.access_token) {
  const e = json.error || {};
  console.error(`Instagram refused the refresh: ${e.message || res.status} (code ${e.code ?? '?'})`);
  process.exit(1);
}
const days = Math.round((json.expires_in || 0) / 86400);
const until = new Date(Date.now() + (json.expires_in || 0) * 1000).toISOString().slice(0, 10);
console.log(`Refreshed. The token now lasts ${days} days, until about ${until}.`);
if (json.access_token === TOKEN) {
  console.log('Instagram kept the same token, so the stored secret needs no change.');
} else {
  console.error('Instagram returned a different token. It was not printed or saved; store a new one by hand.');
  process.exit(2);
}
