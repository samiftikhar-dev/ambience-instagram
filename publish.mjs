/**
 * Posts the next Reel to Instagram. Runs once a day from publish.yml.
 *
 * The next Reel is the first clip in clips.json that is not on hold, not posted
 * yet, and whose video is in the "queue" release (render.mjs makes it, queue.mjs
 * uploads it; nothing posts that a person has not been able to look at first).
 * The caption is rebuilt from catalog.json, so a fixed fact fixes every post.
 *
 * Instagram (Instagram Login API) takes a Reel only from a public URL with a
 * video/mp4 type, so the file is pushed alone to a throwaway branch, reel-media,
 * and served through jsDelivr, as the LuxyBasement poster does.
 *
 * MODE=check    verify the token, the account, the quota and the next Reel; post nothing.
 * MODE=publish  post the next Reel (the default).
 *
 * Exit 0 = posted or nothing to do, 1 = this Reel failed, 75 = quota or rate
 * limit (try later), 76 = blocked or token dead: a person must look (the
 * workflow writes blocked.txt and stops posting until it is removed).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { posix } from 'node:path';
import { catalog, captionFor, lintCaption } from './lib.mjs';

const API = 'https://graph.instagram.com/v23.0';
const TOKEN = process.env.IG_ACCESS_TOKEN;
const MODE = process.env.MODE || 'publish';
const REPO = process.env.GITHUB_REPOSITORY;
// One Christmas and one regular Reel a day (Sam, Dec 4 2026): the first from 8am
// Pacific, the second at least 4 hours later, so they don't bunch up in the
// morning when GitHub runs late. A burst run sets 0.
const MIN_GAP_HOURS = Number(process.env.MIN_GAP_HOURS ?? 4);
// Nothing posts before this time (ISO, from publish.yml); Sam, Dec 4: start the
// next morning around 8am.
const NOT_BEFORE = process.env.NOT_BEFORE ? Date.parse(process.env.NOT_BEFORE) : 0;
const RATE_LIMIT = new Set([4, 9, 17, 32, 613]);
const BLOCKED = new Set([368, 190, 10, 200]);

class ApiError extends Error {
  constructor(message, code, subcode) { super(message); this.code = code; this.subcode = subcode; }
}

async function api(path, { method = 'GET', params = {} } = {}) {
  const body = new URLSearchParams({ ...params, access_token: TOKEN });
  const url = method === 'GET' ? `${API}/${path}?${body}` : `${API}/${path}`;
  const res = await fetch(url, method === 'GET' ? {} : { method, body });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) {
    const e = json.error || {};
    throw new ApiError(`${method} ${path.split('?')[0]} failed: ${e.message || res.status} (code ${e.code ?? '?'}${e.error_subcode ? '/' + e.error_subcode : ''})`, e.code, e.error_subcode);
  }
  return json;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Names of the videos uploaded to the queue release (none before the first upload). */
function queued() {
  let out = '';
  try {
    out = execFileSync('gh', ['release', 'view', 'queue', '--repo', REPO, '--json', 'assets', '--jq', '.assets[].name'], { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  } catch (err) {
    if (!/release not found/.test(String(err.stderr))) throw err;
  }
  return new Set(out.split('\n').filter((n) => n.endsWith('.mp4')).map((n) => n.slice(0, -4)));
}

async function hostVideo(id) {
  const dir = posix.join('work', 'media');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  execFileSync('gh', ['release', 'download', 'queue', '--repo', REPO, '--pattern', `${id}.mp4`, '--dir', dir]);
  const bot = ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com'];
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'inherit'] }).toString().trim();
  git('init', '-q', '-b', 'reel-media');
  git(...bot, 'add', '.');
  git(...bot, 'commit', '-q', '-m', `Reel: ${id}`);
  git('push', '-q', '-f', `https://x-access-token:${process.env.GH_TOKEN}@github.com/${REPO}.git`, 'HEAD:refs/heads/reel-media');
  const sha = git('rev-parse', 'HEAD');
  const url = `https://cdn.jsdelivr.net/gh/${REPO}@${sha}/${id}.mp4`;
  for (let i = 0; i < 24; i++) {
    const res = await fetch(url, { method: 'HEAD' }).catch(() => null);
    if (res?.ok) return url;
    await sleep(5000);
  }
  throw new Error('hosted video never became reachable');
}

async function publishReel(igId, videoUrl, caption) {
  const container = await api(`${igId}/media`, {
    method: 'POST',
    params: { media_type: 'REELS', video_url: videoUrl, caption, share_to_feed: 'true', thumb_offset: '2400' },
  });
  for (let i = 0; i < 60; i++) {
    const { status_code: status, status: detail } = await api(container.id, { params: { fields: 'status_code,status' } });
    if (status === 'FINISHED') break;
    if (status === 'ERROR' || status === 'EXPIRED') throw new Error(`reel ${status}: ${detail || ''}`);
    await sleep(10000);
  }
  for (let i = 1; ; i++) {
    try {
      return (await api(`${igId}/media_publish`, { method: 'POST', params: { creation_id: container.id } })).id;
    } catch (err) {
      if (err.subcode !== 2207027 || i === 4) throw err;
      await sleep(20000);
    }
  }
}

async function main() {
  if (!TOKEN) { console.log('IG_ACCESS_TOKEN is not set yet; see README.md.'); return; }
  const videos = catalog();
  const clips = JSON.parse(readFileSync('clips.json', 'utf8'));
  const done = existsSync('published.json') ? JSON.parse(readFileSync('published.json', 'utf8')) : {};
  const inQueue = queued();

  // A dead or revoked token stops everything until a person renews it (76
  // makes the workflow write blocked.txt), wherever in the run it shows up.
  let me;
  try {
    me = await api('me', { params: { fields: 'user_id,username' } });
  } catch (err) {
    console.error(err.message);
    process.exit(BLOCKED.has(err.code) ? 76 : RATE_LIMIT.has(err.code) ? 75 : 1);
  }
  const igId = me.user_id || me.id;
  const ready = (c) => !c.hold && inQueue.has(c.id) && (!done[c.id] || done[c.id].status === 'failed');
  const laneOf = (c) => (videos[c.video]?.priority ? 'special' : 'regular');
  const pacificDay = (t) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(t);
  const today = pacificDay(new Date());
  const byId = new Map(clips.map((c) => [c.id, c]));
  const postedToday = { special: 0, regular: 0 };
  for (const [id, d] of Object.entries(done)) {
    if (d.status === 'published' && byId.has(id) && pacificDay(Date.parse(d.at)) === today) postedToday[laneOf(byId.get(id))]++;
  }
  // Sam (Oct 23, Oct 26): two Reels a day until Halloween, then one. While a priority
  // video is in season that is one Halloween and one regular; once the Halloween
  // Reels run out, the regular lane takes both. CLIP picks a Reel by hand.
  // Christmas (Sam, Dec 3): a priority video's `perDay` sets how many of its Reels
  // go out a day, plus one regular; when its Reels run out, the regular lane takes
  // the whole day's share until the `until` date.
  const live = Object.values(videos).filter((v) => v.priority && v.until && today <= v.until);
  const surgeEnd = live.map((v) => v.until).sort().pop() || '';
  const cap = { special: Math.max(1, ...live.map((v) => v.perDay || 1)), regular: 1 };
  const specialLeft = clips.some((c) => ready(c) && laneOf(c) === 'special');
  // Spread what is left so the last one lands on the final day (Dec 2026: two a day at
  // first, then one, so Christmas Eve and Christmas Day both get a Reel).
  if (surgeEnd) {
    const days = Math.round((Date.parse(surgeEnd) - Date.parse(today)) / 864e5) + 1;
    const pool = clips.filter((c) => ready(c) && laneOf(c) === 'special').length + postedToday.special;
    cap.special = Math.min(cap.special, Math.ceil(pool / days));
  }
  if (surgeEnd && !specialLeft) cap.regular = cap.special + 1 - postedToday.special;
  let next;
  if (process.env.CLIP) next = clips.find((c) => c.id === process.env.CLIP && ready(c));
  else for (const lane of ['special', 'regular']) {
    if (postedToday[lane] < cap[lane]) { next = clips.find((c) => ready(c) && laneOf(c) === lane); if (next) break; }
  }
  const posted = Object.values(done).filter((d) => d.status === 'published');
  const waiting = clips.filter((c) => !c.hold && inQueue.has(c.id) && !done[c.id]).length;
  console.log(`@${me.username}: ${posted.length} Reels posted, ${waiting} rendered and waiting.`);

  if (MODE === 'check') {
    const q = (await api(`${igId}/content_publishing_limit`, { params: { fields: 'quota_usage,config' } })).data?.[0] || {};
    console.log(`Quota used: ${q.quota_usage ?? 0}/${q.config?.quota_total ?? 100}. Next: ${next ? `${next.id} "${next.hook}"` : 'nothing queued'}.`);
    return;
  }
  if (!next) { console.log(process.env.CLIP ? `${process.env.CLIP} is not queued or already posted.` : 'Nothing to post right now: the day\'s Reels have gone out, or nothing is queued.'); return; }
  if (Date.now() < NOT_BEFORE) { console.log(`Posting starts ${process.env.NOT_BEFORE}; nothing goes out before then.`); return; }

  // Never overnight, Pacific time, whatever starts the run: night posts reach
  // nobody and read as a bot.
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23' }).format(new Date()));
  // ALLOW_NIGHT is set only by a burst Sam asks for by hand ("anytime").
  if ((hour < 7 || hour >= 23) && process.env.ALLOW_NIGHT !== '1') { console.log(`It is ${hour}:00 in Pacific time; Reels post between 7am and 11pm.`); process.exit(75); }

  const last = posted.map((d) => Date.parse(d.at)).sort().pop();
  if (last && Date.now() - last < MIN_GAP_HOURS * 3600e3) { console.log('A Reel went out too recently; waiting for the next slot.'); process.exit(75); }

  const v = videos[next.video];
  const caption = captionFor(next, v);
  const problems = lintCaption(caption, v);
  if (problems.length) { console.error(`Refusing ${next.id}: ${problems.join('; ')}`); process.exit(1); }

  try {
    const url = await hostVideo(next.id);
    const mediaId = await publishReel(igId, url, caption);
    const { permalink } = await api(mediaId, { params: { fields: 'permalink' } }).catch(() => ({}));
    done[next.id] = { status: 'published', video: next.video, hook: next.hook, mediaId, permalink, at: new Date().toISOString() };
    console.log(`Posted ${next.id}: ${permalink || mediaId}`);
  } catch (err) {
    if (RATE_LIMIT.has(err.code)) { console.error(err.message); process.exit(75); }
    if (BLOCKED.has(err.code)) { console.error(err.message); process.exit(76); }
    const prior = done[next.id];
    done[next.id] = { status: prior?.status === 'failed' ? 'skipped' : 'failed', error: err.message, at: new Date().toISOString() };
    console.error(`Reel ${next.id} failed: ${err.message}`);
    process.exitCode = 1;
  } finally {
    writeFileSync('published.json', `${JSON.stringify(done, null, 2)}\n`);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
