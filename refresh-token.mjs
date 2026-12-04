/**
 * Extends the Instagram token for another 60 days, without anyone seeing it.
 * Runs from refresh-token.yml. Instagram refreshes a long-lived token that is
 * still valid and at least a day old, and hands back a new token, which is
 * written straight into the IG_ACCESS_TOKEN secret (never printed: it is
 * masked first and passed to gh on stdin).
 *
 * SECRETS_WRITE_TOKEN is a fine-grained GitHub token, this repository only,
 * Secrets: read and write (Sam made it Dec 3 2026). It renews too: check its
 * expiry on GitHub (Settings, Developer settings, Fine-grained tokens).
 *
 * Exit 0 = refreshed and stored. Exit 1 = refused or not stored: the old token
 * stays in place; a person generates one on the Meta page instead.
 */
import { execFileSync } from 'node:child_process';

const TOKEN = process.env.IG_ACCESS_TOKEN;
const REPO = process.env.GITHUB_REPOSITORY;
if (!TOKEN) { console.error('IG_ACCESS_TOKEN is not set.'); process.exit(1); }
if (!process.env.GH_TOKEN) { console.error('SECRETS_WRITE_TOKEN is not set, so a new token could not be stored.'); process.exit(1); }

const url = `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(TOKEN)}`;
const res = await fetch(url);
const json = await res.json().catch(() => ({}));
if (!res.ok || json.error || !json.access_token) {
  const e = json.error || {};
  console.error(`Instagram refused the refresh: ${e.message || res.status} (code ${e.code ?? '?'})`);
  process.exit(1);
}
const fresh = json.access_token;
console.log(`::add-mask::${fresh}`);

const until = new Date(Date.now() + (json.expires_in || 0) * 1000).toISOString().slice(0, 10);
if (fresh !== TOKEN) {
  try {
    execFileSync('gh', ['secret', 'set', 'IG_ACCESS_TOKEN', '--repo', REPO], { input: fresh, stdio: ['pipe', 'ignore', 'pipe'] });
  } catch (err) {
    console.error(`Instagram gave a new token, but saving it failed: ${String(err.stderr || err.message).trim()}`);
    process.exit(1);
  }
}
console.log(`Refreshed and stored. The token now lasts ${Math.round((json.expires_in || 0) / 86400)} days, until about ${until}.`);
