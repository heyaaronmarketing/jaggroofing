/**
 * JAGG Roofing, Siding and Windows — estimate landing page.
 *
 * Serves the static landing page and takes the form submission, which it turns
 * into an AccuLynx Contact + Job (AccuLynx has no "create lead" endpoint; a lead
 * IS a job created in the Lead milestone, so it is a two-call sequence).
 *
 *   POST /api/v2/contacts  -> contact id
 *   POST /api/v2/jobs      -> job in the Lead milestone, linked to that contact
 *
 * Secrets / vars (see README):
 *   ACCULYNX_API_KEY   secret, required
 *   LEAD_SOURCE_NAME   var, optional (default "Website")
 *   CONTACT_TYPE_NAME  var, optional (default "Customer")
 *   RESEND_API_KEY     secret, optional — fallback notification if AccuLynx errors
 *   NOTIFY_EMAIL       var, optional — where that fallback goes
 */

import { handleStats } from './stats.js';

const ACCULYNX = 'https://api.acculynx.com/api/v2';

// Account-specific lookup ids, resolved once per isolate.
let lookupCache = null;
// Cached per isolate, which used to mean forever. JAGG adding a trade type in
// Trade Manager would then have no effect here until the worker happened to
// redeploy -- the setting would look applied and quietly not be. Ten minutes
// is long enough to spare the API on a burst and short enough that a settings
// change lands while somebody is still watching for it.
let lookupCacheAt = 0;
const LOOKUP_TTL_MS = 10 * 60 * 1000;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // go.jagg-roofing.com/<slug> — short links for the Facebook group posts
    if (url.hostname.startsWith('go.')) return handleShortLink(url, request, env, ctx);

    // The group board carries competitive data and the do-not-post list, and
    // the progress dashboard is internal, so both stay private. The week-1 page
    // is the client's own copy for review and must open without a password.
    // Gate narrowly by exact prefix — gating all of /review/* once locked the
    // client out of their own review page.
    for (const priv of ['/review/groups', '/review/stats', '/review/join', '/review/rules']) {
      if (url.pathname === priv || url.pathname.startsWith(priv + '/')
          || url.pathname.startsWith(priv + '.')) {
        const gate = reviewGate(request, env, priv);
        if (gate) return gate;
      }
    }

    // One click to the day Jacob is actually working. Posting runs on New York
    // time, so the date comes from there, not from UTC or the viewer's clock.
    if (url.pathname === '/review/today' || url.pathname === '/review/today/') {
      const day = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(new Date());
      let week = null;
      for (const e of Object.values(LINKS)) {
        if (e.at && e.at.slice(0, 10) === day) { week = e.week; break; }
      }
      if (!week) {
        return new Response(
          'Nothing is scheduled for ' + day + '. Open /review/week9 to see the plan.',
          { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
      }
      return Response.redirect(url.origin + '/review/week' + week + '?day=' + day, 302);
    }

    if (url.pathname === '/review/stats' || url.pathname === '/review/stats/') {
      return handleStats(url, env, LINKS);
    }

    if (url.pathname === '/api/geo') return handleGeo(url);
    if (url.pathname === '/api/lookups') return handleLookups(url, env);
    if (url.pathname === '/api/job-owner') return handleJobOwner(url, env);
    if (url.pathname === '/api/lead-source-report') return handleLeadSourceReport(url, env);
    if (url.pathname === '/api/sync-leads') return handleSyncLeads(url, env);
    if (url.pathname === '/api/schedule') return handleSchedule(request, env);
    if (url.pathname === '/api/joins') return handleJoins(request, env);
    if (url.pathname === '/api/funnel') return handleFunnel(request, env, ctx);
    if (url.pathname === '/api/lead') {
      if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405);
      return handleLead(request, env, ctx);
    }
    if (url.pathname === '/api/lead-address') {
      if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405);
      return handleLeadAddress(request, env, ctx);
    }

    // run_worker_first means every asset comes through here, and a Worker
    // response carries no caching of its own: the logo was answering
    // "max-age=0, must-revalidate", so a returning visitor paid a round trip
    // for a file that had not changed. Images, scripts and styles get a year;
    // index.html deliberately does not, or a copy change would never land.
    {
      const res = await env.ASSETS.fetch(request);
      if (res.ok && /\.(webp|png|jpe?g|svg|ico|js|css|woff2?|zip)$/i.test(url.pathname)) {
        const out = new Response(res.body, res);
        out.headers.set('cache-control', 'public, max-age=31536000, immutable');
        return out;
      }
      return res;
    }
  },
};

/* ---------------------------------------------------------------- helpers */

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function splitName(full) {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: '', lastName: '' };
  if (parts.length === 1) return { firstName: parts[0], lastName: parts[0] };
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
}

/* ------------------------------------------------- address autocomplete */

// Photon (keyless, OSM-backed). Nominatim explicitly forbids autocomplete use.
async function handleGeo(url) {
  const q = (url.searchParams.get('q') || '').trim();
  if (q.length < 4) return json({ results: [] });

  const endpoint =
    'https://photon.komoot.io/api/?limit=6&lang=en&lat=40.78&lon=-73.44&q=' + encodeURIComponent(q);

  try {
    const r = await fetch(endpoint, { headers: { accept: 'application/json' } });
    if (!r.ok) return json({ results: [] });
    const data = await r.json();

    const results = (data.features || [])
      .filter((f) => (f.properties || {}).countrycode === 'US')
      .map((f) => {
        const p = f.properties || {};
        const street = [p.housenumber, p.street || p.name].filter(Boolean).join(' ');
        const city = p.city || p.town || p.village || p.district || '';
        return {
          label: [street || p.name, city, p.state, p.postcode].filter(Boolean).join(', '),
          street: street || p.name || '',
          city,
          state: stateAbbr(p.state),
          zip: p.postcode || '',
        };
      })
      .filter((r2) => r2.street);

    // Photon returns the same address more than once for multi-polygon OSM data.
    const seen = new Set();
    const unique = results.filter((r2) => {
      if (seen.has(r2.label)) return false;
      seen.add(r2.label);
      return true;
    });

    return json({ results: unique });
  } catch (err) {
    return json({ results: [] });
  }
}

const STATE_ABBR = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO',
  connecticut: 'CT', delaware: 'DE', 'district of columbia': 'DC', florida: 'FL', georgia: 'GA',
  hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS',
  kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA',
  michigan: 'MI', minnesota: 'MN', mississippi: 'MS', missouri: 'MO', montana: 'MT',
  nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM',
  'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK',
  oregon: 'OR', pennsylvania: 'PA', 'puerto rico': 'PR', 'rhode island': 'RI',
  'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT',
  vermont: 'VT', virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI',
  wyoming: 'WY',
};

function stateAbbr(name) {
  if (!name) return '';
  if (name.length === 2) return name.toUpperCase();
  return STATE_ABBR[name.toLowerCase()] || '';
}

/* ------------------------------------------------------- AccuLynx calls */

async function acculynx(env, path, init = {}) {
  const r = await fetch(ACCULYNX + path, {
    ...init,
    headers: {
      authorization: 'Bearer ' + env.ACCULYNX_API_KEY,
      accept: 'application/json',
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });

  const text = await r.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }

  if (!r.ok) {
    const err = new Error('AccuLynx ' + path + ' -> ' + r.status + ' ' + text.slice(0, 500));
    err.status = r.status;
    throw err;
  }
  return body;
}

// AccuLynx list endpoints have used `records` and `items` across versions.
function listOf(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  return payload.records || payload.items || payload.data || payload.results || [];
}

function nameOf(row) {
  return String(row.name || row.description || row.displayName || row.title || '');
}

async function getLookups(env) {
  if (lookupCache && Date.now() - lookupCacheAt < LOOKUP_TTL_MS) return lookupCache;

  let usersErr = null;
  const wantLeadSource = (env.LEAD_SOURCE_NAME || 'Website').toLowerCase();
  const wantContactType = (env.CONTACT_TYPE_NAME || 'Customer').toLowerCase();

  const [contactTypes, leadSources, tradeTypes, users] = await Promise.all([
    acculynx(env, '/contacts/contact-types').then(listOf).catch(() => []),
    acculynx(env, '/company-settings/leads/lead-sources').then(listOf).catch(() => []),
    acculynx(env, '/company-settings/job-file-settings/trade-types').then(listOf).catch(() => []),
    // Active company users, for assigning a sales owner. AccuLynx's own guide
    // is explicit that a rep is assigned by Company User UUID and never by
    // name, so we resolve the names in SALES_OWNERS to ids here, once.
    // No query parameters: pageSize/pageStartIndex are optional and the
    // default is active users, which is what we want. The error is captured
    // rather than swallowed -- an empty user list and a 403 look identical
    // from the outside, and that cost a test submission.
    acculynx(env, '/users').then(listOf).catch((e) => { usersErr = e && e.message; return []; }),
  ]);

  // Exact match first, then a contains match. Deliberately NO "just take the
  // first row" fallback for the lead source: guessing silently mis-attributes
  // every lead, which is worse than sending none.
  const match = (rows, want) =>
    rows.find((r) => nameOf(r).toLowerCase() === want) ||
    rows.find((r) => nameOf(r).toLowerCase().includes(want)) ||
    null;

  // A contact does need a type, so there the first active one is a safe default.
  const contactType = match(contactTypes, wantContactType) || contactTypes[0] || null;
  const leadSource = match(leadSources, wantLeadSource);

  if (!leadSource) {
    console.error(
      'LEAD SOURCE NOT FOUND: no active AccuLynx lead source matches "' +
        (env.LEAD_SOURCE_NAME || 'Website') + '". Available: ' +
        leadSources.map(nameOf).join(' | ') +
        '. Leads will be created WITHOUT a source until this is fixed.');
  }

  const tradeByName = {};
  for (const t of tradeTypes) tradeByName[nameOf(t).toLowerCase()] = t.id;

  // Sales owners, in the order they are named, because leads are handed out
  // round robin and the order decides who gets the odd one. A name that does
  // not match any active user is dropped with a loud log rather than guessed:
  // assigning a lead to the wrong rep is worse than leaving it unassigned,
  // because the wrong rep's phone rings and the right one's does not.
  // AccuLynx display names are not clean: this company has "Christine  Demma"
  // and "Douglas  Carbajal" with two spaces. Matching on the raw string means
  // "Christine Demma" in SALES_OWNERS silently finds nobody, the lead goes
  // unassigned, and the automation never fires -- the exact failure we have
  // just spent an afternoon on, waiting to happen again the moment the live
  // rotation is restored. Collapse runs of whitespace on both sides.
  const squash = (v) => String(v || '').replace(/\s+/g, ' ').trim();
  const userLabel = (u) => squash(
    u.displayName || [u.firstName, u.lastName].filter(Boolean).join(' '));
  const findUser = (want) => {
    const w = squash(want).toLowerCase();
    return users.find((x) => userLabel(x).toLowerCase() === w) ||
           users.find((x) => userLabel(x).toLowerCase().includes(w)) || null;
  };
  const wantTest = String(env.TEST_SALES_OWNER || '').trim();
  const tu = wantTest ? findUser(wantTest) : null;
  if (wantTest && !tu) {
    console.error('TEST SALES OWNER NOT FOUND: no active AccuLynx user matches "' +
      wantTest + '". Available: ' + users.map(userLabel).join(' | '));
  }
  const testOwner = tu && tu.id ? { id: tu.id, name: userLabel(tu) } : null;

  const wantOwners = String(env.SALES_OWNERS || '')
    .split(',').map((x) => x.trim()).filter(Boolean);
  const salesOwners = [];
  for (const want of wantOwners) {
    const u = findUser(want);
    if (u && u.id) salesOwners.push({ id: u.id, name: userLabel(u) });
    else console.error('SALES OWNER NOT FOUND: no active AccuLynx user matches "' +
      want + '". Available: ' + users.map(userLabel).join(' | '));
  }

  lookupCacheAt = Date.now();
  lookupCache = {
    contactTypeId: contactType ? contactType.id : null,
    leadSourceId: leadSource ? leadSource.id : null,
    resolved: {
      leadSourceWanted: env.LEAD_SOURCE_NAME || 'Website',
      leadSourceMatched: leadSource ? nameOf(leadSource) : null,
      contactTypeMatched: contactType ? nameOf(contactType) : null,
      availableLeadSources: leadSources.map(nameOf),
      availableContactTypes: contactTypes.map(nameOf),
      availableTradeTypes: tradeTypes.map(nameOf),
    },
    tradeByName,
    salesOwners,
    testOwner,
  };
  lookupCache.resolved.salesOwnersWanted = wantOwners;
  lookupCache.resolved.salesOwnersMatched = salesOwners.map((o) => o.name);
  lookupCache.resolved.availableUsers = users.map(userLabel);
  // Whether each user can actually be texted. AccuLynx logs a text action as
  // SUCCESS whether or not every recipient had a number to send to, so a rep
  // with no mobile on their profile is invisible until somebody notices they
  // never get alerts. Presence only -- the numbers themselves are JAGG staff
  // personal data and have no business being in a diagnostic readout.
  lookupCache.resolved.usersMobileOnFile = users.map((u) => ({
    name: userLabel(u),
    id: u.id,
    mobile: Boolean(u.mobilePhone),
    phone: Boolean(u.phone),
    email: Boolean(u.email),
  }));
  lookupCache.resolved.usersError = usersErr;
  lookupCache.resolved.testOwnerWanted = wantTest || null;
  lookupCache.resolved.testOwnerMatched = testOwner ? testOwner.name : null;
  return lookupCache;
}

function tradeIdsFor(service, tradeByName) {
  const key = String(service || '').toLowerCase();
  const id = tradeByName[key];
  if (id !== undefined && id !== null) return [{ id }];
  // "Other" / free text has no matching trade type — leave it off the job and
  // let the note carry the detail.
  return [];
}

/* ------------------------------------------------ one job's sales owner

   Settles the only question that matters when an automation does not fire:
   did OUR assignment land, or is the problem on the AccuLynx side? Read only,
   token gated, one job at a time.
*/
async function handleJobOwner(url, env) {
  const token = url.searchParams.get('token') || '';
  if (!env.DIAG_TOKEN || token !== env.DIAG_TOKEN) return json({ ok: false, error: 'Not found' }, 404);
  const id = (url.searchParams.get('id') || '').trim();
  if (!id) return json({ ok: false, error: 'pass ?id=<jobId>' }, 400);
  try {
    const lk = await getLookups(env);
    const byId = {};
    for (const u of (lk.resolved && lk.resolved.usersMobileOnFile) || []) byId[u.id] = u.name;
    const nameOfId = (x) => (x && byId[x]) || x || null;

    let reps = [];
    try { reps = listOf(await acculynx(env, '/jobs/' + id + '/representatives')); }
    catch { reps = []; }

    // Both histories: AccuLynx keeps a lead-side and a job-side log and does
    // not say which records an assignment, so ask for both and let the answer
    // show up wherever it lives. createdBy carries only an id, hence the map.
    const hist = async (path) => {
      try {
        const r = await acculynx(env, path + '?includes=createdBy');
        return (r && r.items ? r.items : listOf(r)).map((h) => ({
          date: h.date, action: h.action,
          by: nameOfId(h.createdBy && h.createdBy.id),
        }));
      } catch (e) { return { error: (e && e.message || '').slice(0, 200) }; }
    };
    return json({
      ok: true,
      jobId: id,
      assigned: reps.length > 0,
      representatives: reps.map((r) => ({ type: r.type, user: nameOfId(r.user && r.user.id) })),
      jobHistory: await hist('/jobs/' + id + '/history'),
      leadHistory: await hist('/leads/' + id + '/history'),
    });
  } catch (e) {
    return json({ ok: true, jobId: id, assigned: false, error: e && e.message });
  }
}

/* --------------------------------------------------- lookup diagnostics */

// Shows what AccuLynx actually offers and what the config resolved to, so a
// mis-attributed lead source is visible instead of silent. Token-gated.
async function handleLookups(url, env) {
  const token = url.searchParams.get('token') || '';
  if (!env.DIAG_TOKEN || token !== env.DIAG_TOKEN) {
    return json({ ok: false, error: 'Not found' }, 404);
  }
  if (url.searchParams.get('fresh')) lookupCache = null;
  try {
    const l = await getLookups(env);
    return json({ ok: true, ...l.resolved, leadSourceId: l.leadSourceId });
  } catch (err) {
    return json({ ok: false, error: String(err && err.message) }, 502);
  }
}

/* ------------------------------------------------------- review gate */

const REVIEW_COOKIE = 'jagg_review';

/** Returns a Response when the visitor should be stopped, otherwise null. */
function reviewGate(request, env, scope) {
  const pw = env.REVIEW_PASSWORD || 'shingle';
  const url = new URL(request.url);

  if (url.searchParams.get('pw') === pw) {
    const to = new URL(url); to.searchParams.delete('pw');
    return new Response(null, {
      status: 302,
      headers: {
        location: to.pathname + to.search,
        'set-cookie': `${REVIEW_COOKIE}=${pw}; Path=${scope}; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000`,
      },
    });
  }

  const cookie = request.headers.get('cookie') || '';
  if (cookie.split(';').some((c) => c.trim() === `${REVIEW_COOKIE}=${pw}`)) return null;

  return new Response(`<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>JAGG</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#14213D;
color:#fff;font:15px/1.5 Inter,system-ui,sans-serif}
form{background:#fff;color:#14213D;padding:28px;border-radius:12px;width:min(92vw,330px);
display:flex;flex-direction:column;gap:12px}
label{font-size:12px;font-weight:700;color:#5A6678}
input{font:inherit;font-size:16px;padding:11px;border:1px solid #DCE1E9;border-radius:8px}
button{font:inherit;font-weight:700;font-size:15px;padding:12px;border:0;border-radius:8px;
background:#C2410C;color:#fff;cursor:pointer}</style>
<form method="GET"><label for="pw">Password</label>
<input id="pw" name="pw" type="password" autofocus autocomplete="current-password">
<button type="submit">View</button></form>`,
    { status: 401, headers: { 'content-type': 'text/html; charset=utf-8' } });
}

/** YYYY-MM-DD in Long Island local time, which is how the client thinks about days. */
function localDay(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(d);
}

/* --------------------------------------------------------- short links */

/**
 * One slug per (post x group) so a lead can be traced to the exact post and
 * group that produced it. Slugs live here rather than in a database so the
 * redirect is a single edge hop with nothing to go wrong on launch day.
 *
 * `members` and `at` exist so the dashboard can report reach and spot a post
 * that was scheduled but never actually went out. Week 2 times are provisional
 * until the VA confirms the groupposting.com queue.
 */
/**
 * One slug per (post x group) so a lead traces to the exact post and group that
 * produced it. Slugs live here rather than in a database so the redirect is a
 * single edge hop with nothing to go wrong on launch day.
 *
 * Group selection comes from Ride the Wave's own export: these are the groups
 * that accepted four or more of their posts and were still accepting in
 * October. Repeat tolerance is not proof of conversion - JAGG's ~10 leads a
 * month across 100 groups is far too thin to attribute - but it is the only
 * hard evidence there is, and it beats picking by member count.
 *
 * Three groups per post, six placements a day. Six a day was Ride the Wave's
 * observed ceiling across 258 posts; going past it on a warm account is an
 * untested risk for no measured gain.
 */
const LINKS = {
  w1a:   { post: 'Just finished - full roof',   group: 'Shirley and the Mastics. Our Town, Our Community, Our Home!',                      content: 'p1-justfinished',   term: 'g-shirleymastics',       members: 57000,  at: '2026-11-05T19:00', week: 1 },
  w1a2:  { post: 'Just finished - full roof',   group: 'Town of Babylon group',                        content: 'p1-justfinished',   term: 'g-babylontown',          members: 31100,  at: '2026-11-05T23:00', week: 1 },
  w1a3:  { post: 'Just finished - full roof',   group: 'Coram Community News',                         content: 'p1-justfinished',   term: 'g-coram',                members: 8000,   at: '2026-11-06T00:00', week: 1 },
  w1b:   { post: 'Once the crew leaves',        group: 'Centereach , NY Community Group, Post Your Ad Here, Post Your Business Here',                content: 'p2-aftercare',      term: 'g-centereach',           members: 21300,  at: '2026-11-06T11:00', week: 1 },
  w1b2:  { post: 'Once the crew leaves',        group: 'Center Moriches Community Posts',              content: 'p2-aftercare',      term: 'g-centermoriches',       members: 10500,  at: '2026-11-06T12:00', week: 1 },
  w1b3:  { post: 'Once the crew leaves',        group: 'Smithtown Moms and Dads Uncensored',           content: 'p2-aftercare',      term: 'g-smithtownmoms',        members: 12800,  at: '2026-11-06T13:00', week: 1 },
  w101:   { post: 'Ready for another LI winter', group: 'WHAT\'S UP MONTAUK',                           content: 'p3-winterready',    term: 'g-montauk',              members: 22600,  at: '2026-11-09T11:00', week: 1 },
  w102:  { post: 'Ready for another LI winter', group: 'Westhampton Beach Area Community LOCAL',       content: 'p3-winterready',    term: 'g-westhamptonbeach',     members: 4200,   at: '2026-11-09T12:00', week: 1 },
  w104:  { post: 'Ready for another LI winter', group: 'Wake Up Lake!',                                content: 'p3-winterready',    term: 'g-wakeuplake',           members: 6700,   at: '2026-11-09T14:00', week: 1 },
  w105:   { post: 'Most roofers say replace',    group: 'Bohemia. Ronkonkoma,Sayville, Oakdale And Surrounding Suffolk Communities',                content: 'p4-replacerepair',  term: 'g-bohemia',              members: 24100,  at: '2026-11-09T15:00', week: 1 },
  w106:  { post: 'Most roofers say replace',    group: 'The Deer Park We all remember',                content: 'p4-replacerepair',  term: 'g-deerpark',             members: 12800,  at: '2026-11-09T16:00', week: 1 },
  w108:  { post: 'Most roofers say replace',    group: 'Positively East Islip',                        content: 'p4-replacerepair',  term: 'g-positivelyeastislip',  members: 6300,   at: '2026-11-09T18:00', week: 1 },
  w110:    { post: 'Family / pumpkins',                   group: 'Bellmore/Merrick Uncensored',                             content: 'p5-family',                   term: 'g-bellmoremerrickunc',            members: 21800,   at: '2026-11-10T07:00', week: 1 },
  w111:    { post: 'Family / pumpkins',                   group: 'East Patchogue Community',                                content: 'p5-family',                   term: 'g-eastpatchoguecommu',            members: 28900,   at: '2026-11-10T09:00', week: 1 },
  w113:    { post: 'Family / pumpkins',                   group: 'Centereach , NY Community Group, Post Your Ad Here, Post Your Business Here', content: 'p5-family',                   term: 'g-centereachnycommun',            members: 21300,   at: '2026-11-10T15:00', week: 1 },
  w114:    { post: 'First company photo',                 group: 'Commack Community Forum',                                 content: 'p6-crew',                     term: 'g-commackcommunityfo',            members: 6000,    at: '2026-11-10T16:00', week: 1 },
  w115:    { post: 'First company photo',                 group: 'East Meadow Moms',                                        content: 'p6-crew',                     term: 'g-eastmeadowmoms',                members: 5700,    at: '2026-11-10T18:00', week: 1 },
  w117:    { post: 'First company photo',                 group: 'Melville City Chat',                                      content: 'p6-crew',                     term: 'g-melvillecitychat',              members: 27000,   at: '2026-11-10T20:00', week: 1 },
  w119:    { post: 'Four generations in Suffolk',         group: 'Plainview Moms',                                          content: 'p7-generations',              term: 'g-plainviewmoms',                 members: 8400,    at: '2026-11-11T07:00', week: 1 },
  w122:    { post: 'As a father',                         group: 'Dix Hills Moms / South Huntington Moms',                  content: 'p8-asafather',                term: 'g-dixhillsmomssouthh',            members: 13600,   at: '2026-11-11T15:00', week: 1 },
  w124:    { post: 'The socks photo',                     group: 'Everything Babylon',                                      content: 'p9-socks',                    term: 'g-everythingbabylon',             members: 6000,    at: '2026-11-11T18:00', week: 1 },
  w126:    { post: 'Four generations in Suffolk',         group: 'Shirley/Mastic/Mastic Beach/Manorville/Moriches Community Group', content: 'p7-generations',          term: 'g-shirleymasticmanor',            members: 14000,   at: '2026-11-11T20:00', week: 1 },
  w128:    { post: 'As a father',                         group: 'East Moriches Community Posts',                                    content: 'p8-asafather',                term: 'g-eastmorichesco4',            members: 20000,    at: '2026-11-12T07:00', week: 1 },
  w131:    { post: 'The socks photo',                     group: 'Bellport Village Residents',                                    content: 'p9-socks',                    term: 'g-bellportvillag3',            members: 9000,    at: '2026-11-12T15:00', week: 1 },
  w133:    { post: 'Four generations in Suffolk',         group: 'Holbrook Happenings',                             content: 'p7-generations',              term: 'g-holbrookhappenings',            members: 7000,    at: '2026-11-12T18:00', week: 1 },
  w135:    { post: 'As a father',                         group: 'LONG ISLAND MOMS',                          content: 'p8-asafather',                term: 'g-longislandmoms4',            members: 86000,    at: '2026-11-12T20:00', week: 1 },
  w137:    { post: 'The socks photo',                     group: 'Deer Park NY Community Page',             content: 'p9-socks',                    term: 'g-deerparknycomm5',            members: 13000,    at: '2026-11-13T07:00', week: 1 },
  w140:    { post: 'Four generations in Suffolk',         group: 'Malverne News and Views',                 content: 'p7-generations',              term: 'g-malvernenewsan2',            members: 5000,   at: '2026-11-13T15:00', week: 1 },
  w142:    { post: 'As a father',                         group: 'Glen Head-Glenwood-Sea Cliff-Brookville-Greenvale-Roslyn Harbor Neighbors',                                  content: 'p8-asafather',                term: 'g-glenheadglenwoodse',            members: 12000,    at: '2026-11-13T06:00', week: 1 },
  w144:    { post: 'The socks photo',                     group: 'Mastic, Shirley, Mastic beach our community page!',             content: 'p9-socks',                    term: 'g-masticshirleym7',               members: 12000,       at: '2026-11-13T13:00', week: 1 },
  w103:   { post: 'Just finished - full roof',   group: 'Huntington Matters Community Forum',           content: 'p1-justfinished',   term: 'g-huntingtonmattersc',   members: 61700,  at: '2026-11-09T13:00', week: 1 },
  w107:   { post: 'Just finished - full roof',   group: 'Kings Park Community',                         content: 'p1-justfinished',   term: 'g-kingsparkcommunity',   members: 28700,  at: '2026-11-09T17:00', week: 1 },
  w109:   { post: 'Just finished - full roof',   group: 'Massapequa Moms',                              content: 'p1-justfinished',   term: 'g-massapequamoms',       members: 10700,  at: '2026-11-09T19:00', week: 1 },
  w112:    { post: 'Once the crew leaves',                group: 'Bohemia. Ronkonkoma,Sayville, Oakdale And Surrounding Suffolk Communities', content: 'p2-aftercare',                term: 'g-bohemiaronkonkomas',            members: 24100,   at: '2026-11-10T12:00', week: 1 },
  w116:    { post: 'Once the crew leaves',                group: 'Wantagh Moms',                                            content: 'p2-aftercare',                term: 'g-wantaghmoms',                   members: 4800,    at: '2026-11-10T19:00', week: 1 },
  w118:    { post: 'Once the crew leaves',                group: 'Lake Grove/Centereach Long Island NY',                    content: 'p2-aftercare',                term: 'g-lakegrovecentereac',            members: 14700,   at: '2026-11-10T21:00', week: 1 },
  w120:    { post: 'The socks photo',                     group: 'What’s Happening East Meadow',                            content: 'p9-socks',                    term: 'g-whatshappeningeast',            members: 11500,   at: '2026-11-11T09:00', week: 1 },
  w121:    { post: 'The socks photo',                     group: 'Freeporters for Freeport',                                content: 'p9-socks',                    term: 'g-freeportersforfree',            members: 10900,   at: '2026-11-11T12:00', week: 1 },
  w123:    { post: 'The socks photo',                     group: 'Lynbrook, NY Local Business Bulletin Board',              content: 'p9-socks',                    term: 'g-lynbrooknylocalbus',            members: 4600,    at: '2026-11-11T16:00', week: 1 },
  w125:    { post: 'Ready for another LI winter',         group: 'Levittown moms group',                                    content: 'p3-winterready',              term: 'g-levittownmomsgroup',            members: 10000,   at: '2026-11-11T19:00', week: 1 },
  w127:    { post: 'Ready for another LI winter',         group: 'Huntington, New York',                                    content: 'p3-winterready',              term: 'g-huntingtonnewyork',             members: 8600,    at: '2026-11-11T21:00', week: 1 },
  w129:    { post: 'Most roofers say replace',            group: 'Massapequa Moms Group',       content: 'p4-replacerepair',            term: 'g-massapequamoms5',            members: 20000,   at: '2026-11-12T09:00', week: 1 },
  w130:    { post: 'Most roofers say replace',            group: 'Eastport, Manorville, Speonk, Center.East.Moriches  Community',                           content: 'p4-replacerepair',            term: 'g-eastportmanorv3',            members: 35000,   at: '2026-11-12T12:00', week: 1 },
  w132:    { post: 'Family / pumpkins',                   group: 'Oceanside NY  Business Network',                   content: 'p5-family',                   term: 'g-oceansidenybus4',            members: 3000,   at: '2026-11-12T16:00', week: 1 },
  w134:    { post: 'Family / pumpkins',                   group: 'North Lawrence Community',                                content: 'p5-family',                   term: 'g-northlawrencecommu',            members: 5600,    at: '2026-11-12T19:00', week: 1 },
  w136:    { post: 'First company photo',                 group: 'Lindenhurst Moms',                                        content: 'p6-crew',                     term: 'g-lindenhurstmoms',               members: 3100,    at: '2026-11-12T21:00', week: 1 },
  w138:    { post: 'First company photo',                 group: 'WHAT\'S UP MONTAUK',                                        content: 'p6-crew',                     term: 'g-whatsupmontauk3',                members: 22000,   at: '2026-11-13T09:00', week: 1 },
  w139:    { post: 'Four generations in Suffolk',         group: 'Center Moriches Community News',  content: 'p7-generations',              term: 'g-centermorichescomm',            members: 9000,    at: '2026-11-13T12:00', week: 1 },
  w141:    { post: 'Four generations in Suffolk',         group: 'Long Beach City',                content: 'p7-generations',              term: 'g-longbeachcity',            members: 41000,    at: '2026-11-13T14:00', week: 1 },
  w143:    { post: 'As a father',                         group: 'Long Island, NY Business Owners',                                        content: 'p8-asafather',                term: 'g-longislandnybu3',                members: 27000,    at: '2026-11-13T08:00', week: 1 },
  w145:    { post: 'As a father',                         group: 'Best of Hampton Bays, NY',                         content: 'p8-asafather',                term: 'g-bestofhamptonb2',            members: 7000,   at: '2026-11-13T10:00', week: 1 },
  w201:    { post: 'Just finished - full roof',           group: 'Center Moriches Community Posts',                          content: 'p1-justfinished',             term: 'b-261116-p1-justfinished-r',            members: 10000,    at: '2026-11-16T10:15', week: 2, batch: 'b-261116-p1-justfinished-r'},
  w202:    { post: 'Once the crew leaves',                group: 'You\'re probably from Sayville if',                                  content: 'p2-aftercare',                term: 'b-261119-p2-aftercare-r',            members: 3000,    at: '2026-11-19T14:20', week: 2, batch: 'b-261119-p2-aftercare-r'},
  w203:    { post: 'Ready for another LI winter',         group: 'Babylon Village uncensored',                              content: 'p3-winterready',              term: 'g-babylonvillageunce',            members: 1000,    at: '2026-11-19T12:33', week: 2, batch: 'b-261119-p3-winterready-r', via: 'r111687'},
  w204:    { post: 'Most roofers say replace',            group: 'Commack Connected',                             content: 'p4-replacerepair',            term: 'g-commackconnected',            members: 1000,   at: '2026-11-16T15:15', week: 2, batch: 'b-261116-p4-replacerepair-r', via: 'r111621'},
  w205:    { post: 'Family / pumpkins',                   group: 'Northport-East Northport Community Forum',                                         content: 'p5-family',                   term: 'g-northporteastnorth',                members: 3000,    at: '2026-11-16T17:15', week: 2 },
  w206:    { post: 'First company photo',                 group: 'Kings Park Community',                 content: 'p6-crew',                     term: 'b-261116-p6-crew-r',            members: 28000,   at: '2026-11-16T09:15', week: 2, batch: 'b-261116-p6-crew-r'},
  w207:    { post: 'Four generations in Suffolk',         group: 'Islip That & This', content: 'p7-generations',              term: 'g-islipthatthis',            members: 6000,   at: '2026-11-16T13:15', week: 2, batch: 'b-261116-p7-generations-r', via: 'r1116116'},
  w208:    { post: 'As a father',                         group: 'Westhampton Beach Area Community LOCAL',                                  content: 'p8-asafather',                term: 'g-westhamptonbeach',            members: 4000,   at: '2026-11-16T16:15', week: 2, batch: 'b-261116-p8-asafather-r', via: 'r1116126'},
  w209:    { post: 'The socks photo',                     group: 'Babylon Village Community Discussion',                             content: 'p9-socks',                    term: 'b-261116-p9-socks-r',            members: 7000,   at: '2026-11-16T11:15', week: 2, batch: 'b-261116-p9-socks-r'},
  w210:    { post: 'Just finished - full roof',           group: 'Long Island Locals',                                content: 'p1-justfinished',             term: 'b-261117-p1-justfinished-r',               members: 57000,   at: '2026-11-17T07:00', week: 2, batch: 'b-261117-p1-justfinished-r'},
  w211:    { post: 'Once the crew leaves',                group: 'Islip Town New York Community', content: 'p2-aftercare',                term: 'b-261210-p2-aftercare',            members: 5000,    at: '2026-11-17T09:00', week: 2, batch: 'b-261117-p2-aftercare-r', via: 'r111653'},
  w212:    { post: 'Ready for another LI winter',         group: 'Patchogue Long Island NY',                                          content: 'p3-winterready',              term: 'g-patchoguelongislan',                  members: 17000,   at: '2026-11-17T12:00', week: 2, batch: 'b-261117-p3-winterready-r', via: 'r1116122'},
  w213:    { post: 'Most roofers say replace',            group: 'Only In Copiague...',                                   content: 'p4-replacerepair',            term: 'g-onlyincopiague',            members: 3000,   at: '2026-11-19T15:13', week: 2, batch: 'b-261119-p4-replacerepair-r', via: 'r1116100'},
  w214:    { post: 'Family / pumpkins',                   group: 'Rocky Point & Local Surrounding Businesses/Organizations',                                      content: 'p5-family',                   term: 'b-261216-p8-asafather',             members: 8000,   at: '2026-11-17T14:00', week: 2 },
  w215:    { post: 'First company photo',                 group: 'Centereach , NY Community Group, Post Your Ad Here, Post Your Business Here',                              content: 'p6-crew',                     term: 'b-261117-p6-crew',            members: 21000,    at: '2026-11-17T06:00', week: 2, batch: 'b-261117-p6-crew-r', via: 'r111617'},
  w216:    { post: 'Four generations in Suffolk',         group: 'Bay Shore Community Group',                       content: 'p7-generations',              term: 'g-bayshorecommunityg',            members: 2000,   at: '2026-11-18T10:20', week: 2, batch: 'b-261118-p7-generations-r', via: 'r111602'},
  w217:    { post: 'As a father',                         group: 'Shirley/Mastic/Mastic Beach/Manorville/Moriches Community Group',                                content: 'p8-asafather',                term: 'b-261117-p8-asafather-r',            members: 14000,   at: '2026-11-17T13:00', week: 2, batch: 'b-261117-p8-asafather-r'},
  w218:    { post: 'The socks photo',                     group: 'Long Island Moms and dads group', content: 'p9-socks',                    term: 'b-261117-p9-socks-r',            members: 40000,   at: '2026-11-17T10:00', week: 2, batch: 'b-261117-p9-socks-r'},
  w219:    { post: 'Just finished - full roof',           group: 'Sayville Happenings & History', content: 'p1-justfinished',             term: 'b-261118-p1-justfinished-r',            members: 9000,   at: '2026-11-18T11:10', week: 2, batch: 'b-261118-p1-justfinished-r'},
  w220:    { post: 'Once the crew leaves',                group: 'Montauk Village',                                          content: 'p2-aftercare',                term: 'b-261118-p2-aftercare-r',                 members: 6000,   at: '2026-11-18T15:20', week: 2, batch: 'b-261118-p2-aftercare-r'},
  w221:    { post: 'Ready for another LI winter',         group: 'lindenhurst dads and moms', content: 'p3-winterready',              term: 'b-261217-p1-justfinished',            members: 5000,   at: '2026-11-18T12:50', week: 2, batch: 'b-261118-p3-winterready-r', via: 'r111608'},
  w222:    { post: 'Most roofers say replace',            group: 'Wyandanch Stand Up', content: 'p4-replacerepair',            term: 'b-261217-p3-winterready',            members: 4000,   at: '2026-11-18T13:40', week: 2, batch: 'b-261118-p4-replacerepair-r', via: 'r1116113'},
  w223:    { post: 'Family / pumpkins',                   group: 'Sachem Moms',                                           content: 'p5-family',                   term: 'g-sachemmoms',                   members: 5000,   at: '2026-11-18T17:00', week: 2 },
  w224:    { post: 'First company photo',                 group: 'East Patchogue Community',                                 content: 'p6-crew',                     term: 'b-261118-p6-crew-r',            members: 29000,   at: '2026-11-18T09:30', week: 2, batch: 'b-261118-p6-crew-r'},
  w225:    { post: 'Four generations in Suffolk',         group: 'Copiague Mom\'s & Dad\'s group',                          content: 'p7-generations',              term: 'g-copiaguemomsdadsgr',            members: 1000,    at: '2026-11-18T10:20', week: 2, batch: 'b-261118-p7-generations-r', via: 'r111602'},
  w226:    { post: 'As a father',                         group: 'Selden Community-Post your Ads here',                                           content: 'p8-asafather',                term: 'b-261217-p3-winterready',                   members: 5000,    at: '2026-11-18T12:00', week: 2, batch: 'b-261118-p8-asafather-r', via: 'r111684'},
  w227:    { post: 'The socks photo',                     group: 'The Other Deer Park NY Community Group!',                                               content: 'p9-socks',                    term: 'g-theotherdeerparkny',                     members: 5000,   at: '2026-11-18T14:30', week: 2, batch: 'b-261118-p9-socks-r', via: 'r111644'},
  w228:    { post: 'Just finished - full roof',           group: 'Lindenhurst Moms',                                       content: 'p1-justfinished',             term: 'g-lindenhurstmoms',                 members: 3000,    at: '2026-11-19T09:53', week: 2, batch: 'b-261119-p1-justfinished-r', via: 'r111611'},
  w229:    { post: 'Once the crew leaves',                group: 'West islip mom’s uncensored',                                     content: 'p2-aftercare',                term: 'g-westislipmomsuncen',             members: 3000,    at: '2026-11-19T14:20', week: 2, batch: 'b-261119-p2-aftercare-r', via: 'w202'},
  w230:    { post: 'Ready for another LI winter',         group: 'Smithtown NY community page',                            content: 'p3-winterready',              term: 'b-261217-p6-crew',            members: 4000,    at: '2026-11-19T12:33', week: 2, batch: 'b-261119-p3-winterready-r', via: 'r111687'},
  w231:    { post: 'Most roofers say replace',            group: 'Eastport Community Bulletin Board',                      content: 'p4-replacerepair',            term: 'g-eastportcommunityb',            members: 3000,    at: '2026-11-19T15:13', week: 2, batch: 'b-261119-p4-replacerepair-r', via: 'r1116100'},
  w232:    { post: 'Family / pumpkins',                   group: 'Smithtown Dads',                                content: 'p5-family',                   term: 'b-261218-p6-crew',            members: 2000,    at: '2026-11-19T17:00', week: 2 },
  w233:    { post: 'First company photo',                 group: 'LONG ISLAND MOMS',                      content: 'p6-crew',                     term: 'b-261119-p6-crew-r',            members: 86000,    at: '2026-11-19T09:00', week: 2, batch: 'b-261119-p6-crew-r'},
  w234:    { post: 'Four generations in Suffolk',         group: 'Westhampton Beach Area Community LOCAL',                                    content: 'p7-generations',              term: 'g-westhamptonbeach',            members: 4000,    at: '2026-11-19T10:46', week: 2, batch: 'b-261119-p7-generations-r', via: 'r111604'},
  w235:    { post: 'As a father',                         group: 'Commack Connected',                content: 'p8-asafather',                term: 'g-commackconnected',            members: 1000,    at: '2026-11-19T11:40', week: 2, batch: 'b-261119-p8-asafather-r', via: 'r1116105'},
  w236:    { post: 'The socks photo',                     group: 'West Islip Dads',                                            content: 'p9-socks',                    term: 'g-westislipdads',                   members: 2000,    at: '2026-11-19T16:06', week: 2, batch: 'b-261119-p9-socks-r', via: 'r1116134'},
  w237:    { post: 'Just finished - full roof',           group: 'WHAT\'S UP MONTAUK',                      content: 'p1-justfinished',             term: 'b-261120-p1-justfinished-r',            members: 22000,   at: '2026-11-20T09:53', week: 2, batch: 'b-261120-p1-justfinished-r'},
  w238:    { post: 'Once the crew leaves',                group: 'Lindenhurst, NY - Events around town', content: 'p2-aftercare',                term: 'b-261120-p2-aftercare-r',            members: 8000,    at: '2026-11-20T10:46', week: 2, batch: 'b-261120-p2-aftercare-r'},
  w239:    { post: 'Ready for another LI winter',         group: 'Dix Hills Moms',                             content: 'p3-winterready',              term: 'b-261218-p4-replacerepair',            members: 2000,    at: '2026-11-20T15:13', week: 2, batch: 'b-261120-p3-winterready-r', via: 'r111630'},
  w240:    { post: 'Most roofers say replace',            group: 'You Know You Grew Up in Bayport-Blue Point When...',                                 content: 'p4-replacerepair',            term: 'b-261218-p7-generations',            members: 2000,    at: '2026-11-20T16:06', week: 2, batch: 'b-261120-p4-replacerepair-r', via: 'r1116135'},
  w241:    { post: 'Family / pumpkins',                   group: 'South Shore Long Island Locals',     content: 'p5-family',                   term: 'b-261218-p8-asafather',            members: 2000,    at: '2026-11-20T17:00', week: 2 },
  w242:    { post: 'First company photo',                 group: 'Deer Park NY Community Page',                               content: 'p6-crew',                     term: 'b-261216-p3-winterready',            members: 13000,    at: '2026-11-20T09:00', week: 2, batch: 'b-261120-p6-crew-r', via: 'r1116142'},
  w243:    { post: 'Four generations in Suffolk',         group: 'Long Island Mom’s and Dad’s', content: 'p7-generations',              term: 'b-261120-p7-generations-r',            members: 48000,    at: '2026-11-20T13:26', week: 2, batch: 'b-261120-p7-generations-r'},
  w244:    { post: 'As a father',                         group: 'Commack Community Group',                                         content: 'p8-asafather',                term: 'b-261120-p8-asafather-r',                members: 11000,    at: '2026-11-20T11:40', week: 2, batch: 'b-261120-p8-asafather-r'},
  w245:    { post: 'The socks photo',                     group: 'Yaphank News',                                        content: 'p9-socks',                    term: 'b-261218-p2-aftercare',               members: 2000,    at: '2026-11-20T14:20', week: 2, batch: 'b-261120-p9-socks-r', via: 'r1116145'},
  w301:    { post: 'Thanksgiving table',                  group: 'Islip That & This',                                    content: 'p10-thanksgiving',            term: 'g-islipthatthis',               members: 6000,   at: '2026-11-23T10:08', week: 3, batch: 'b-261123-p10-thanksgiving-r', via: 'w302'},
  w302:    { post: 'Thanksgiving table',                  group: 'Long Island Locals',                                      content: 'p10-thanksgiving',            term: 'b-261123-p10-thanksgiving-r',                members: 57000,   at: '2026-11-23T10:08', week: 3, batch: 'b-261123-p10-thanksgiving-r'},
  w303:    { post: 'Thanksgiving table',                  group: 'Eyes on Lindy',                                         content: 'p10-thanksgiving',            term: 'g-eyesonlindy',               members: 12000,   at: '2026-11-23T10:08', week: 3, batch: 'b-261123-p10-thanksgiving-r', via: 'w302'},
  w304:    { post: 'Just finished - full roof',           group: 'Patchogue Community NY',                                  content: 'p1-justfinished',             term: 'b-261123-p1-justfinished-r',               members: 13000,   at: '2026-11-23T10:59', week: 3, batch: 'b-261123-p1-justfinished-r'},
  w305:    { post: 'Once the crew leaves',                group: 'Three Village Local',                          content: 'p2-aftercare',                term: 'g-threevillagelocal',               members: 4000,    at: '2026-11-23T16:56', week: 3, batch: 'b-261123-p2-aftercare-r', via: 'r112310'},
  w306:    { post: 'Ready for another LI winter',         group: 'Everything Babylon',                             content: 'p3-winterready',              term: 'g-everythingbabylon',               members: 6000,   at: '2026-11-23T11:50', week: 3, batch: 'b-261123-p3-winterready-r', via: 'r112316'},
  w309:    { post: 'First company photo',                 group: 'Concerned Citizens of Northport/East Northport',                                content: 'p6-crew',                     term: 'g-concernedcitizenso',               members: 0,   at: '2026-11-24T09:00', week: 3, batch: 'b-261124-p6-crew-r', via: 'r112350'},
  w310:    { post: 'Four generations in Suffolk',         group: 'Centereach , NY Community Group, Post Your Ad Here, Post Your Business Here', content: 'p7-generations',              term: 'b-261124-p7-generations-r',               members: 21000,   at: '2026-11-24T09:53', week: 3, batch: 'b-261124-p7-generations-r'},
  w311:    { post: 'As a father',                         group: 'WEST BABYLON 11704',                                 content: 'p8-asafather',                term: 'g-westbabylon11704',               members: 0,    at: '2026-11-24T10:46', week: 3, batch: 'b-261124-p8-asafather-r', via: 'r112374'},
  w312:    { post: 'The socks photo',                     group: 'Babylon Village Community... A Page for the People of the Village',                                        content: 'p9-socks',                    term: 'b-261211-p3-winterready',               members: 0,    at: '2026-11-24T11:39', week: 3, batch: 'b-261124-p9-socks-r', via: 'r112326'},
  w313:    { post: 'Thanksgiving table',                  group: 'Rocky Point Friends & Rentals',                                            content: 'p10-thanksgiving',            term: 'b-261125-p10-thanksgiving-r',                  members: 10000,    at: '2026-11-25T09:00', week: 3, batch: 'b-261125-p10-thanksgiving-r'},
  w314:    { post: 'Thanksgiving table',                  group: 'Everything Babylon',                                      content: 'p10-thanksgiving',            term: 'g-everythingbabylon',               members: 6000,   at: '2026-11-25T09:00', week: 3, batch: 'b-261125-p10-thanksgiving-r', via: 'w313'},
  w315:    { post: 'Thanksgiving table',                  group: 'Miller Place / Sound Beach Community',                    content: 'p10-thanksgiving',            term: 'g-millerplacesoundbe',               members: 3000,   at: '2026-11-25T09:00', week: 3, batch: 'b-261125-p10-thanksgiving-r', via: 'w313'},
  w401:    { post: 'Just finished - full roof',           group: 'Everything Babylon',                            content: 'p1-justfinished',             term: 'b-261130-p1-justfinished-r',               members: 6000,   at: '2026-11-30T10:53', week: 4, batch: 'b-261130-p1-justfinished-r', via: 'r113096'},
  w402:    { post: 'Once the crew leaves',                group: 'Miller Place Parents & Communities',                                content: 'p2-aftercare',                term: 'g-millerplaceparents',               members: 2000,   at: '2026-11-30T12:39', week: 4, batch: 'b-261130-p2-aftercare-r', via: 'r113056'},
  w403:    { post: 'Ready for another LI winter',         group: 'Sayville Community',              content: 'p3-winterready',              term: 'b-261126-p10-thanksgivingday-r',               members: 5000,    at: '2026-11-30T15:18', week: 4, batch: 'b-261130-p3-winterready-r', via: 'r113051'},
  w404:    { post: 'Most roofers say replace',            group: 'EAST MORICHES / EMO COMMUNITY….UNCENSORED',                          content: 'p4-replacerepair',            term: 'g-eastmorichesemocom',               members: 1000,   at: '2026-11-30T17:04', week: 4, batch: 'b-261130-p4-replacerepair-r', via: 'r113071'},
  w405:    { post: 'Family / pumpkins',                   group: 'Commack Community Forum',                                    content: 'p5-family',                   term: 'b-261216-p3-winterready',               members: 6000,   at: '2026-11-30T17:57', week: 4 },
  w406:    { post: 'First company photo',                 group: 'Patchogue Community NY',                                content: 'p6-crew',                     term: 'b-261130-p6-crew-r',               members: 13000,    at: '2026-11-30T10:00', week: 4, batch: 'b-261130-p6-crew-r'},
  w407:    { post: 'Four generations in Suffolk',         group: 'WHAT\'S UP MONTAUK',                                    content: 'p7-generations',              term: 'b-261130-p7-generations-r',               members: 22000,    at: '2026-11-30T13:32', week: 4, batch: 'b-261130-p7-generations-r'},
  w408:    { post: 'As a father',                         group: 'Mastic Beach, NY: Support Your Neighbors!',       content: 'p8-asafather',                term: 'g-masticbeachnysuppo',               members: 3000,   at: '2026-11-30T16:11', week: 4, batch: 'b-261130-p8-asafather-r', via: 'r113011'},
  w409:    { post: 'The socks photo',                     group: 'Center Moriches Community Posts',                                    content: 'p9-socks',                    term: 'b-261130-p9-socks-r',               members: 10000,    at: '2026-11-30T14:25', week: 4, batch: 'b-261130-p9-socks-r'},
  w410:    { post: 'Just finished - full roof',           group: 'Centereach , NY Community Group, Post Your Ad Here, Post Your Business Here',                           content: 'p1-justfinished',             term: 'b-261201-p1-justfinished-r',               members: 21000,   at: '2026-12-01T11:00', week: 4, batch: 'b-261201-p1-justfinished-r'},
  w411:    { post: 'Once the crew leaves',                group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP',                                content: 'p2-aftercare',                term: 'b-261207-p2-aftercare',               members: 13000,   at: '2026-12-01T12:00', week: 4, batch: 'b-261201-p2-aftercare-r', via: 'r113002'},
  w412:    { post: 'Ready for another LI winter',         group: 'Huntington Long Island Past and Present',                                    content: 'p3-winterready',              term: 'b-261218-p8-asafather',               members: 2000,    at: '2026-12-01T15:00', week: 4, batch: 'b-261201-p3-winterready-r', via: 'r113007'},
  w413:    { post: 'Most roofers say replace',            group: 'Rocky Point & Local Surrounding Businesses/Organizations',                   content: 'p4-replacerepair',            term: 'b-261201-p4-replacerepair-r',               members: 8000,   at: '2026-12-01T13:00', week: 4, batch: 'b-261201-p4-replacerepair-r'},
  w414:    { post: 'Family / pumpkins',                   group: 'Mastic, Shirley, Mastic beach our community',                             content: 'p5-family',                   term: 'g-masticshirleymasti',               members: 0,    at: '2026-12-01T18:00', week: 4 },
  w415:    { post: 'First company photo',                 group: 'Long Island Moms | Things To Do, Events & Local Businesses',                                content: 'p6-crew',                     term: 'b-261124-p10-thanksgiving',               members: 9000,    at: '2026-12-01T10:00', week: 4, batch: 'b-261201-p6-crew-r', via: 'r113032'},
  w416:    { post: 'Four generations in Suffolk',         group: 'West Babylon Community Group and Surrounding LI Towns',                          content: 'p7-generations',              term: 'b-261201-p7-generations-r',               members: 5100,    at: '2026-12-01T14:00', week: 4, batch: 'b-261201-p7-generations-r'},
  w417:    { post: 'As a father',                         group: 'North Amityville',                                        content: 'p8-asafather',                term: 'b-261201-p8-asafather-r',               members: 1000,    at: '2026-12-01T17:00', week: 4, batch: 'b-261201-p8-asafather-r'},
  w418:    { post: 'The socks photo',                     group: 'Bay Shore Moms',                                        content: 'p9-socks',                    term: 'b-261216-p7-generations',               members: 2000,   at: '2026-12-01T16:00', week: 4, batch: 'b-261201-p9-socks-r', via: 'r113017'},
  w419:    { post: 'Just finished - full roof',           group: 'Lake Grove (NY) & Surrounding Areas Parents',             content: 'p1-justfinished',             term: 'g-lakegrovenysurroun',               members: 2000,    at: '2026-12-02T11:00', week: 4, batch: 'b-261202-p1-justfinished-r', via: 'r113063'},
  w420:    { post: 'Once the crew leaves',                group: 'West Islip Community',  content: 'p2-aftercare',                term: 'b-261118-p4-replacerepair',               members: 6000,    at: '2026-12-02T12:00', week: 4, batch: 'b-261202-p2-aftercare-r', via: 'r113003'},
  w421:    { post: 'Ready for another LI winter',         group: 'Babylon Village Connection',                 content: 'p3-winterready',              term: 'b-261202-p3-winterready-r',               members: 8000,   at: '2026-12-02T17:00', week: 4, batch: 'b-261202-p3-winterready-r'},
  w422:    { post: 'Most roofers say replace',            group: 'Patchogue Long Island NY',                content: 'p4-replacerepair',            term: 'b-261202-p4-replacerepair-r',               members: 17000,    at: '2026-12-02T16:00', week: 4, batch: 'b-261202-p4-replacerepair-r'},
  w423:    { post: 'Family / pumpkins',                   group: 'Babylon Advertising - Town of Babylon - Babylon, NY',                                  content: 'p5-family',                   term: 'b-261214-p2-aftercare-r',               members: 5000,    at: '2026-12-02T18:00', week: 4 },
  w424:    { post: 'First company photo',                 group: 'Rocky Point Friends & Rentals',                                        content: 'p6-crew',                     term: 'b-261202-p6-crew-r',               members: 10000,    at: '2026-12-02T10:00', week: 4, batch: 'b-261202-p6-crew-r'},
  w425:    { post: 'Four generations in Suffolk',         group: 'Sachem Moms',                           content: 'p7-generations',              term: 'b-261202-p7-generations-r',            members: 5000,   at: '2026-12-02T14:00', week: 4, batch: 'b-261202-p7-generations-r'},
  w426:    { post: 'As a father',                         group: 'Everything Babylon',             content: 'p8-asafather',                term: 'b-261202-p8-asafather-r',               members: 6000,       at: '2026-12-02T15:00', week: 4, batch: 'b-261202-p8-asafather-r', via: 'r113088'},
  w427:    { post: 'The socks photo',                     group: 'Brightwaters/Bay Shore Community Uncensored',                         content: 'p9-socks',                    term: 'b-261202-p9-socks-r',               members: 6000,   at: '2026-12-02T13:00', week: 4, batch: 'b-261202-p9-socks-r'},
  w428:    { post: 'Just finished - full roof',           group: 'LONG ISLAND MOMS',                                  content: 'p1-justfinished',             term: 'b-261203-p1-justfinished-r',               members: 86000,    at: '2026-12-03T11:00', week: 4, batch: 'b-261203-p1-justfinished-r'},
  w429:    { post: 'As a father',                group: 'WHAT\'S UP MONTAUK',                              content: 'p8-asafather',                term: 'b-261203-p8-asafather-r',               members: 22000,    at: '2026-12-03T12:00', week: 4, batch: 'b-261203-p8-asafather-r'},
  w430:    { post: 'Ready for another LI winter',         group: 'Shirley/Mastic/Mastic Beach/Manorville/Moriches Community Group',                             content: 'p3-winterready',              term: 'b-261203-p3-winterready-r',               members: 14000,   at: '2026-12-03T13:00', week: 4, batch: 'b-261203-p3-winterready-r'},
  w431:    { post: 'Most roofers say replace',            group: 'Suffolk County Local Business/Service',                                         content: 'p4-replacerepair',            term: 'b-261203-p4-replacerepair-r',               members: 6000,    at: '2026-12-03T15:00', week: 4, batch: 'b-261203-p4-replacerepair-r'},
  w432:    { post: 'Family / pumpkins',                   group: 'You\'re probably from Sayville if',                 content: 'p5-family',                   term: 'g-youreprobablyfroms',               members: 3000,   at: '2026-12-03T18:00', week: 4 },
  w433:    { post: 'First company photo',                 group: 'The OFFICIAL Patchogue-Medford Mom’s & Dad’s Group', content: 'p6-crew',                     term: 'b-261203-p6-crew-r',               members: 6000,   at: '2026-12-03T10:00', week: 4, batch: 'b-261203-p6-crew-r'},
  w434:    { post: 'Four generations in Suffolk',         group: 'Suffolk/Nassau Community',                             content: 'p7-generations',              term: 'b-261203-p7-generations-r',               members: 4000,   at: '2026-12-03T16:00', week: 4, batch: 'b-261203-p7-generations-r'},
  w435:    { post: 'As a father',                         group: 'Lindenhurst Moms', content: 'p8-asafather',                term: 'g-lindenhurstmoms',               members: 3000,    at: '2026-12-03T12:00', week: 4, batch: 'b-261203-p8-asafather-r', via: 'w429'},
  w436:    { post: 'The socks photo',                     group: 'Smithtown , St. James , Nesconset and Hauppauge - United We Stand',                                          content: 'p9-socks',                    term: 'b-261218-p2-aftercare-r',                 members: 3000,   at: '2026-12-03T17:00', week: 4, batch: 'b-261203-p9-socks-r', via: 'r113039'},

  // Experiment: short, photo-led, no link, ends on a question. Measured in
  // comments rather than clicks, because these carry no link at all.
  x101:    { post: 'Old roof / Southampton',    group: 'Five Towns Area History. (our corner of Long Island, NY)',               content: 'x1-oldroof',      term: 'g-x-x101',          members: 14000,   at: '2026-11-10T07:30', week: 1, experiment: true, photo: 21 },
  x102:    { post: 'Old house / dormers',       group: 'Sayville Happenings & History',     content: 'x2-oldhouse',     term: 'g-x-x102',          members: 9900,    at: '2026-11-11T07:30', week: 1, experiment: true, photo: 22 },
  x103:    { post: 'How long does a roof last', group: 'Huntington Long Island Past and Present', content: 'x4-howlong',  term: 'g-huntingtonpastpresent',          members: 2000,   at: '2026-11-12T07:30', week: 1, experiment: true, photo: 24 },
  x104:    { post: 'Metal roof',                group: 'North Babylon Times & Memories',    content: 'x5-metal',        term: 'g-x-x104',          members: 3900,    at: '2026-11-13T07:30', week: 1, experiment: true, photo: 25 },
  r111601:  { post: 'Thanksgiving table', group: 'Three Village and Port Jefferson Families', content: 'p10-thanksgiving', term: 'g-threevillageandpor', members: 3000, at: '2026-11-16T12:15', week: 0, batch: 'b-261116-p10-thanksgiving-r', via: 'r1116106'},
  r111602:  { post: 'Four generations in Suffolk', group: 'Rocky Point Friends & Rentals', content: 'p7-generations', term: 'b-261118-p7-generations-r', members: 10000, at: '2026-11-18T10:20', week: 0, batch: 'b-261118-p7-generations-r'},
  r111603:  { post: 'Four generations in Suffolk', group: 'Everything Babylon', content: 'p7-generations', term: 'g-everythingbabylon', members: 6000, at: '2026-11-18T10:20', week: 0, batch: 'b-261118-p7-generations-r', via: 'r111602'},
  r111604:  { post: 'Four generations in Suffolk', group: 'Three Village Local', content: 'p7-generations', term: 'b-261119-p7-generations-r', members: 4000, at: '2026-11-19T10:46', week: 0, batch: 'b-261119-p7-generations-r'},
  r111605:  { post: 'As a father', group: 'Suffolk County Local Business/Service', content: 'p8-asafather', term: 'g-suffolkcountylocal', members: 6000, at: '2026-11-20T11:40', week: 0, batch: 'b-261120-p8-asafather-r', via: 'w244'},
  r111606:  { post: 'First company photo', group: 'Suffolk County Mom\'s', content: 'p6-crew', term: 'g-suffolkcountymoms', members: 21000, at: '2026-11-16T09:15', week: 0, batch: 'b-261116-p6-crew-r', via: 'w206'},
  r111607:  { post: 'Once the crew leaves', group: 'Commack Community Group', content: 'p2-aftercare', term: 'b-261216-p8-asafather', members: 11000, at: '2026-11-17T08:00', week: 0, batch: 'b-261117-p2-aftercare-r', via: 'r111653'},
  r111608:  { post: 'Ready for another LI winter', group: 'North Babylon Community Group', content: 'p3-winterready', term: 'b-261118-p3-winterready-r', members: 7000, at: '2026-11-18T12:50', week: 0, batch: 'b-261118-p3-winterready-r'},
  r111611:  { post: 'Just finished - full roof', group: 'Sayville Community', content: 'p1-justfinished', term: 'b-261119-p1-justfinished-r', members: 5000, at: '2026-11-19T09:53', week: 0, batch: 'b-261119-p1-justfinished-r'},
  r111612:  { post: 'Thanksgiving table', group: 'Port Jefferson, Setauket, Stony Brook & Mount Sinai Recommendations', content: 'p10-thanksgiving', term: 'b-261118-p10-thanksgiving-r', members: 6000, at: '2026-11-18T16:10', week: 0, batch: 'b-261118-p10-thanksgiving-r'},
  r111616:  { post: 'As a father', group: 'Shirley, Mastic, Manorville, Middle Island, and Other Suffolk County Moms', content: 'p8-asafather', term: 'b-261217-p7-generations', members: 5000, at: '2026-11-18T12:00', week: 0, batch: 'b-261118-p8-asafather-r', via: 'r111684'},
  r111617:  { post: 'First company photo', group: 'Seniors on Long Island', content: 'p6-crew', term: 'b-261117-p6-crew-r', members: 32000, at: '2026-11-17T10:00', week: 0, batch: 'b-261117-p6-crew-r'},
  r111621:  { post: 'Most roofers say replace', group: 'Wading River Shoreham Local Businesses', content: 'p4-replacerepair', term: 'b-261116-p4-replacerepair-r', members: 4000, at: '2026-11-16T15:15', week: 0, batch: 'b-261116-p4-replacerepair-r'},
  r111622:  { post: 'Just finished - full roof', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p1-justfinished', term: 'b-261207-p2-aftercare', members: 13000, at: '2026-11-20T09:53', week: 0, batch: 'b-261120-p1-justfinished-r', via: 'w237'},
  r111626:  { post: 'Four generations in Suffolk', group: 'Happy Days In Hampton Bays', content: 'p7-generations', term: 'g-happydaysinhampton', members: 4000, at: '2026-11-16T13:15', week: 0, batch: 'b-261116-p7-generations-r', via: 'r1116116'},
  r111627:  { post: 'As a father', group: 'Brentwood', content: 'p8-asafather', term: 'b-261216-p4-replacerepair', members: 12000, at: '2026-11-17T13:00', week: 0, batch: 'b-261117-p8-asafather-r', via: 'w217'},
  r111630:  { post: 'Ready for another LI winter', group: 'Brentwood Neighborhood', content: 'p3-winterready', term: 'b-261120-p3-winterready-r', members: 2000, at: '2026-11-20T15:13', week: 0, batch: 'b-261120-p3-winterready-r'},
  r111631:  { post: 'The socks photo', group: 'Centerport & Greenlawn Businesses Residents News & Events', content: 'p9-socks', term: 'g-centerportgreenlaw', members: 3000, at: '2026-11-16T11:15', week: 0, batch: 'b-261116-p9-socks-r', via: 'w209'},
  r111632:  { post: 'Most roofers say replace', group: 'Babylon Village Connection', content: 'p4-replacerepair', term: 'g-babylonvillageconn', members: 8000, at: '2026-11-17T14:00', week: 0, batch: 'b-261117-p4-replacerepair-r', via: 'r111678'},
  r111635:  { post: 'Four generations in Suffolk', group: 'Bonac - East Hampton - Southampton NY', content: 'p7-generations', term: 'g-bonaceasthamptonso', members: 2000, at: '2026-11-20T13:26', week: 0, batch: 'b-261120-p7-generations-r', via: 'w243'},
  r111636:  { post: 'Four generations in Suffolk', group: 'EAST MORICHES / EMO COMMUNITY….UNCENSORED', content: 'p7-generations', term: 'g-eastmorichesemocom', members: 1000, at: '2026-11-16T13:15', week: 0, batch: 'b-261116-p7-generations-r', via: 'r1116116'},
  r111637:  { post: 'Thanksgiving table', group: 'Centereach | Lake Grove Community', content: 'p10-thanksgiving', term: 'g-centereachlakegrov', members: 3000, at: '2026-11-16T12:15', week: 0, batch: 'b-261116-p10-thanksgiving-r', via: 'r1116106'},
  r111638:  { post: 'Thanksgiving table', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p10-thanksgiving', term: 'b-261207-p2-aftercare', members: 13000, at: '2026-11-17T07:00', week: 0, batch: 'b-261117-p10-thanksgiving-r', via: 'r111648'},
  r111639:  { post: 'As a father', group: 'Miller Place / Sound Beach Community', content: 'p8-asafather', term: 'g-millerplacesoundbe', members: 3000, at: '2026-11-18T12:00', week: 0, batch: 'b-261118-p8-asafather-r', via: 'r111684'},
  r111640:  { post: 'As a father', group: 'EAST MORICHES / EMO COMMUNITY….UNCENSORED', content: 'p8-asafather', term: 'g-eastmorichesemocom', members: 1000, at: '2026-11-19T11:40', week: 0, batch: 'b-261119-p8-asafather-r', via: 'r1116105'},
  r111641:  { post: 'First company photo', group: 'Center Moriches Community News', content: 'p6-crew', term: 'b-261214-p4-replacerepair', members: 9000, at: '2026-11-20T09:00', week: 0, batch: 'b-261120-p6-crew-r', via: 'r1116142'},
  r111642:  { post: 'Once the crew leaves', group: 'Bayport Blue Point Community', content: 'p2-aftercare', term: 'b-261116-p2-aftercare-r', members: 8000, at: '2026-11-16T14:15', week: 0, batch: 'b-261116-p2-aftercare-r'},
  r111643:  { post: 'Ready for another LI winter', group: 'Lindenhurst, NY - Events around town', content: 'p3-winterready', term: 'g-lindenhurstnyevent', members: 8000, at: '2026-11-17T08:00', week: 0, batch: 'b-261117-p3-winterready-r', via: 'r1116122'},
  r111644:  { post: 'The socks photo', group: 'Let\'s Talk Village Of Greenport', content: 'p9-socks', term: 'b-261118-p9-socks-r', members: 7000, at: '2026-11-18T14:30', week: 0, batch: 'b-261118-p9-socks-r'},
  r111647:  { post: 'Four generations in Suffolk', group: 'Kings Park Downtown', content: 'p7-generations', term: 'g-kingsparkdowntown', members: 3000, at: '2026-11-19T10:46', week: 0, batch: 'b-261119-p7-generations-r', via: 'r111604'},
  r111648:  { post: 'Thanksgiving table', group: 'Long Island Mom’s and Dad’s', content: 'p10-thanksgiving', term: 'b-261117-p10-thanksgiving-r', members: 48000, at: '2026-11-17T09:00', week: 0, batch: 'b-261117-p10-thanksgiving-r'},
  r111652:  { post: 'First company photo', group: 'Everything Babylon', content: 'p6-crew', term: 'g-everythingbabylon', members: 6000, at: '2026-11-16T09:15', week: 0, batch: 'b-261116-p6-crew-r', via: 'w206'},
  r111653:  { post: 'Once the crew leaves', group: 'WHAT\'S UP MONTAUK', content: 'p2-aftercare', term: 'b-261117-p2-aftercare-r', members: 22000, at: '2026-11-17T10:00', week: 0, batch: 'b-261117-p2-aftercare-r'},
  r111657:  { post: 'Just finished - full roof', group: 'East Islip NY Uncensored', content: 'p1-justfinished', term: 'g-eastislipnyuncenso', members: 4000, at: '2026-11-16T10:15', week: 0, batch: 'b-261116-p1-justfinished-r', via: 'w201'},
  r111658:  { post: 'Four generations in Suffolk', group: 'Commack Moms', content: 'p7-generations', term: 'b-261117-p7-generations-r', members: 15000, at: '2026-11-17T12:00', week: 0, batch: 'b-261117-p7-generations-r'},
  r111661:  { post: 'As a father', group: 'Amityville Families & Community Group', content: 'p8-asafather', term: 'g-amityvillefamilies', members: 5000, at: '2026-11-20T11:40', week: 0, batch: 'b-261120-p8-asafather-r', via: 'w244'},
  r111662:  { post: 'As a father', group: 'Three Village Local', content: 'p8-asafather', term: 'g-threevillagelocal', members: 4000, at: '2026-11-16T16:15', week: 0, batch: 'b-261116-p8-asafather-r', via: 'r1116126'},
  r111663:  { post: 'First company photo', group: 'Hampton Bays community', content: 'p6-crew', term: 'b-261216-p1-justfinished', members: 10000, at: '2026-11-17T13:00', week: 0, batch: 'b-261117-p6-crew-r', via: 'r111617'},
  r111666:  { post: 'The socks photo', group: 'Huntington Station Community Forum', content: 'p9-socks', term: 'b-261218-p9-socks', members: 2000, at: '2026-11-20T14:20', week: 0, batch: 'b-261120-p9-socks-r', via: 'r1116145'},
  r111667:  { post: 'Most roofers say replace', group: 'Mount Sinai Community', content: 'p4-replacerepair', term: 'g-mountsinaicommunit', members: 2000, at: '2026-11-16T15:15', week: 0, batch: 'b-261116-p4-replacerepair-r', via: 'r111621'},
  r111668:  { post: 'Just finished - full roof', group: 'Deer Park Community', content: 'p1-justfinished', term: 'g-deerparkcommunity', members: 8000, at: '2026-11-17T14:00', week: 0, batch: 'b-261117-p1-justfinished-r', via: 'w210'},
  r111671:  { post: 'Thanksgiving table', group: 'Long Island, NY Business Owners', content: 'p10-thanksgiving', term: 'b-261120-p10-thanksgiving-r', members: 27000, at: '2026-11-20T12:33', week: 0, batch: 'b-261120-p10-thanksgiving-r'},
  r111672:  { post: 'As a father', group: 'Babylon Village uncensored', content: 'p8-asafather', term: 'g-babylonvillageunce', members: 1000, at: '2026-11-16T16:15', week: 0, batch: 'b-261116-p8-asafather-r', via: 'r1116126'},
  r111673:  { post: 'As a father', group: 'SHIRLEY - MASTIC’S - MORICHES - SMITH POINT', content: 'p8-asafather', term: 'g-shirleymasticsmori', members: 7000, at: '2026-11-17T15:00', week: 0, batch: 'b-261117-p8-asafather-r', via: 'w217'},
  r111676:  { post: 'Ready for another LI winter', group: 'You know you grew up in Greenport when...', content: 'p3-winterready', term: 'g-youknowyougrewupin', members: 2000, at: '2026-11-20T15:13', week: 0, batch: 'b-261120-p3-winterready-r', via: 'r111630'},
  r111677:  { post: 'The socks photo', group: 'Wake Up Lake!', content: 'p9-socks', term: 'g-wakeuplake', members: 6000, at: '2026-11-16T11:15', week: 0, batch: 'b-261116-p9-socks-r', via: 'w209'},
  r111678:  { post: 'Most roofers say replace', group: 'Eyes on Lindy', content: 'p4-replacerepair', term: 'b-261117-p4-replacerepair-r', members: 12000, at: '2026-11-17T07:00', week: 0, batch: 'b-261117-p4-replacerepair-r'},
  r111679:  { post: 'Just finished - full roof', group: 'Kings Park Moms and Dads', content: 'p1-justfinished', term: 'g-kingsparkmomsandda', members: 2000, at: '2026-11-18T11:10', week: 0, batch: 'b-261118-p1-justfinished-r', via: 'w219'},
  r111680:  { post: 'Four generations in Suffolk', group: 'Centerport & Greenlawn Businesses Residents News & Events', content: 'p7-generations', term: 'g-centerportgreenlaw', members: 3000, at: '2026-11-19T10:46', week: 0, batch: 'b-261119-p7-generations-r', via: 'r111604'},
  r111681:  { post: 'Thanksgiving table', group: 'Shirley/Mastic/Mastic Beach/Manorville/Moriches Community Group', content: 'p10-thanksgiving', term: 'b-261118-p10-thanksgiving', members: 14000, at: '2026-11-20T12:33', week: 0, batch: 'b-261120-p10-thanksgiving-r', via: 'r111671'},
  r111682:  { post: 'Thanksgiving table', group: 'Smithtown , St. James , Nesconset and Hauppauge - United We Stand', content: 'p10-thanksgiving', term: 'b-261217-p6-crew', members: 3000, at: '2026-11-19T13:26', week: 0, batch: 'b-261119-p10-thanksgiving-r', via: 'r1116129'},
  r111683:  { post: 'As a father', group: 'Brightwaters/Bay Shore Community Uncensored', content: 'p8-asafather', term: 'g-brightwatersbaysho', members: 6000, at: '2026-11-17T08:00', week: 0, batch: 'b-261117-p8-asafather-r', via: 'w217'},
  r111684:  { post: 'As a father', group: 'THREE VILLAGE', content: 'p8-asafather', term: 'b-261118-p8-asafather-r', members: 7000, at: '2026-11-18T12:00', week: 0, batch: 'b-261118-p8-asafather-r'},
  r111687:  { post: 'Ready for another LI winter', group: 'Suffolk/Nassau Community', content: 'p3-winterready', term: 'b-261119-p3-winterready-r', members: 4000, at: '2026-11-19T12:33', week: 0, batch: 'b-261119-p3-winterready-r'},
  r111688:  { post: 'The socks photo', group: 'Mastics/shirley Moriches Community Group', content: 'p9-socks', term: 'g-masticsshirley3', members: 5000, at: '2026-11-18T14:30', week: 0, batch: 'b-261118-p9-socks-r', via: 'r111644'},
  r111692:  { post: 'Thanksgiving table', group: '', content: 'p10-thanksgiving', term: '', members: 0, at: '2026-11-20T12:33', week: 0, batch: 'b-261120-p10-thanksgiving-r', via: 'r111671'},
  r111693:  { post: 'Thanksgiving table', group: 'Bohemia. Ronkonkoma,Sayville, Oakdale And Surrounding Suffolk Communities', content: 'p10-thanksgiving', term: 'b-261215-p9-socks', members: 24000, at: '2026-11-17T10:00', week: 0, batch: 'b-261117-p10-thanksgiving-r', via: 'r111648'},
  r111697:  { post: 'Once the crew leaves', group: 'West Babylon NY Moms & Dads', content: 'p2-aftercare', term: 'g-westbabylonnymomsd', members: 4000, at: '2026-11-16T14:15', week: 0, batch: 'b-261116-p2-aftercare-r', via: 'r111642'},
  r111698:  { post: 'Ready for another LI winter', group: 'Neighbors of Quogue Westhampton Speonk Remsenburg Eastport Manorville', content: 'p3-winterready', term: 'b-261201-p4-replacerepair', members: 14000, at: '2026-11-17T12:00', week: 0, batch: 'b-261117-p3-winterready-r', via: 'r1116122'},
  r1116100:  { post: 'Most roofers say replace', group: 'Lake Ronkonkoma neighborhood & town watch', content: 'p4-replacerepair', term: 'b-261119-p4-replacerepair-r', members: 3000, at: '2026-11-19T15:13', week: 0, batch: 'b-261119-p4-replacerepair-r'},
  r1116101:  { post: 'Just finished - full roof', group: 'Eyes on Lindy', content: 'p1-justfinished', term: 'g-eyesonlindy', members: 12000, at: '2026-11-20T09:53', week: 0, batch: 'b-261120-p1-justfinished-r', via: 'w237'},
  r1116102:  { post: 'Four generations in Suffolk', group: 'Mastic Beach, NY: Support Your Neighbors!', content: 'p7-generations', term: 'g-masticbeachnysuppo', members: 3000, at: '2026-11-16T13:15', week: 0, batch: 'b-261116-p7-generations-r', via: 'r1116116'},
  r1116103:  { post: 'Thanksgiving table', group: 'The People Of Lindenhurst', content: 'p10-thanksgiving', term: 'b-261216-p3-winterready', members: 9000, at: '2026-11-17T13:00', week: 0, batch: 'b-261117-p10-thanksgiving-r', via: 'r111648'},
  r1116104:  { post: 'Thanksgiving table', group: 'Eastport Peninsula Community Bulletin Board', content: 'p10-thanksgiving', term: 'b-261217-p8-asafather', members: 5000, at: '2026-11-18T16:10', week: 0, batch: 'b-261118-p10-thanksgiving-r', via: 'r111612'},
  r1116105:  { post: 'As a father', group: 'What’s Happening in Hampton Bays', content: 'p8-asafather', term: 'b-261119-p8-asafather-r', members: 4000, at: '2026-11-19T11:40', week: 0, batch: 'b-261119-p8-asafather-r'},
  r1116106:  { post: 'Thanksgiving table', group: 'Sayville Community NY', content: 'p10-thanksgiving', term: 'b-261116-p10-thanksgiving-r', members: 15000, at: '2026-11-16T12:15', week: 0, batch: 'b-261116-p10-thanksgiving-r'},
  r1116107:  { post: 'Thanksgiving table', group: 'Hampton Bays Bulletin Board (NOT buy and sell)', content: 'p10-thanksgiving', term: 'g-hamptonbaysbulleti', members: 11000, at: '2026-11-17T07:00', week: 0, batch: 'b-261117-p10-thanksgiving-r', via: 'r111648'},
  r1116108:  { post: 'First company photo', group: 'Lake Grove (NY) & Surrounding Areas Parents', content: 'p6-crew', term: 'g-lakegrovenysurroun', members: 2000, at: '2026-11-18T09:30', week: 0, batch: 'b-261118-p6-crew-r', via: 'w224'},
  r1116109:  { post: 'First company photo', group: '', content: 'p6-crew', term: '', members: 0, at: '2026-11-19T09:00', week: 0, batch: 'b-261119-p6-crew-r', via: 'w233'},
  r1116110:  { post: 'Once the crew leaves', group: 'Everything Babylon', content: 'p2-aftercare', term: 'g-everythingbabylon', members: 6000, at: '2026-11-20T10:46', week: 0, batch: 'b-261120-p2-aftercare-r', via: 'w238'},
  r1116111:  { post: 'Ready for another LI winter', group: 'Huntington Nightlife, Long Island NY', content: 'p3-winterready', term: 'g-huntingtonnightlif', members: 3000, at: '2026-11-19T12:33', week: 0, batch: 'b-261119-p3-winterready-r', via: 'r111687'},
  r1116112:  { post: 'The socks photo', group: 'Suffolk County Local Business/Service', content: 'p9-socks', term: 'g-suffolkcountylocal', members: 6000, at: '2026-11-17T08:00', week: 0, batch: 'b-261117-p9-socks-r', via: 'w218'},
  r1116113:  { post: 'Most roofers say replace', group: 'West Islip Community', content: 'p4-replacerepair', term: 'b-261118-p4-replacerepair-r', members: 6000, at: '2026-11-18T13:40', week: 0, batch: 'b-261118-p4-replacerepair-r'},
  r1116114:  { post: 'Just finished - full roof', group: 'Wading River Shoreham Local Businesses', content: 'p1-justfinished', term: 'g-wadingrivershoreha', members: 4000, at: '2026-11-19T09:53', week: 0, batch: 'b-261119-p1-justfinished-r', via: 'r111611'},
  r1116115:  { post: 'As a father', group: 'Islip Town New York Community', content: 'p8-asafather', term: 'g-isliptownnewyorkco', members: 5000, at: '2026-11-20T11:40', week: 0, batch: 'b-261120-p8-asafather-r', via: 'w244'},
  r1116116:  { post: 'Four generations in Suffolk', group: 'Copiague Friends and Neighbors', content: 'p7-generations', term: 'b-261116-p7-generations-r', members: 7000, at: '2026-11-16T13:15', week: 0, batch: 'b-261116-p7-generations-r'},
  r1116117:  { post: 'Thanksgiving table', group: 'Mount Sinai-miller place community no rules', content: 'p10-thanksgiving', term: 'g-mountsinaimillerpl', members: 5000, at: '2026-11-18T16:10', week: 0, batch: 'b-261118-p10-thanksgiving-r', via: 'r111612'},
  r1116118:  { post: 'Thanksgiving table', group: 'West Islip Moms AND Dads', content: 'p10-thanksgiving', term: 'g-westislipmomsandda', members: 5000, at: '2026-11-18T16:10', week: 0, batch: 'b-261118-p10-thanksgiving-r', via: 'r111612'},
  r1116119:  { post: 'First company photo', group: 'Eastport, Manorville, Speonk, Center.East.Moriches  Community', content: 'p6-crew', term: 'b-261214-p8-asafather', members: 35000, at: '2026-11-19T09:00', week: 0, batch: 'b-261119-p6-crew-r', via: 'w233'},
  r1116120:  { post: 'First company photo', group: 'Best of Hampton Bays, NY', content: 'p6-crew', term: 'b-261207-p9-socks', members: 7000, at: '2026-11-20T09:00', week: 0, batch: 'b-261120-p6-crew-r', via: 'r1116142'},
  r1116121:  { post: 'Once the crew leaves', group: 'Sayville Community', content: 'p2-aftercare', term: 'g-sayvillecommunity', members: 5000, at: '2026-11-16T14:15', week: 0, batch: 'b-261116-p2-aftercare-r', via: 'r111642'},
  r1116122:  { post: 'Ready for another LI winter', group: 'Long Island Community & Neighbors', content: 'p3-winterready', term: 'b-261117-p3-winterready-r', members: 18000, at: '2026-11-17T10:00', week: 0, batch: 'b-261117-p3-winterready-r'},
  r1116123:  { post: 'The socks photo', group: 'Babylon Advertising - Town of Babylon - Babylon, NY', content: 'p9-socks', term: 'g-babylonadvertising', members: 5000, at: '2026-11-18T14:30', week: 0, batch: 'b-261118-p9-socks-r', via: 'r111644'},
  r1116124:  { post: 'Most roofers say replace', group: 'Brentwood Parents & Alumni (Brentwood, New York)', content: 'p4-replacerepair', term: 'g-brentwoodparentsal', members: 3000, at: '2026-11-19T15:13', week: 0, batch: 'b-261119-p4-replacerepair-r', via: 'r1116100'},
  r1116125:  { post: 'Just finished - full roof', group: 'Hampton Bays Bulletin Board (NOT buy and sell)', content: 'p1-justfinished', term: 'g-hamptonbaysbulleti', members: 11000, at: '2026-11-20T09:53', week: 0, batch: 'b-261120-p1-justfinished-r', via: 'w237'},
  r1116126:  { post: 'As a father', group: 'Port Jefferson Community NY', content: 'p8-asafather', term: 'b-261116-p8-asafather-r', members: 4000, at: '2026-11-16T16:15', week: 0, batch: 'b-261116-p8-asafather-r'},
  r1116127:  { post: 'Four generations in Suffolk', group: 'East Northport mom’s group', content: 'p7-generations', term: 'g-eastnorthportmomsg', members: 13000, at: '2026-11-17T12:00', week: 0, batch: 'b-261117-p7-generations-r', via: 'r111658'},
  r1116128:  { post: 'Thanksgiving table', group: 'All things Port Jeff Village by the people in the Neighborhood', content: 'p10-thanksgiving', term: 'b-261217-p7-generations', members: 5000, at: '2026-11-18T16:10', week: 0, batch: 'b-261118-p10-thanksgiving-r', via: 'r111612'},
  r1116129:  { post: 'Thanksgiving table', group: 'Mastic Beach Community Group', content: 'p10-thanksgiving', term: 'b-261119-p10-thanksgiving-r', members: 3000, at: '2026-11-19T13:26', week: 0, batch: 'b-261119-p10-thanksgiving-r'},
  r1116130:  { post: 'First company photo', group: 'Mastic, Shirley, Mastic beach our community page!', content: 'p6-crew', term: 'g-masticshirleym7', members: 12000, at: '2026-11-20T09:00', week: 0, batch: 'b-261120-p6-crew-r', via: 'r1116142'},
  r1116131:  { post: 'First company photo', group: 'Kings Park Downtown', content: 'p6-crew', term: 'g-kingsparkdowntown', members: 3000, at: '2026-11-16T09:15', week: 0, batch: 'b-261116-p6-crew-r', via: 'w206'},
  r1116132:  { post: 'Once the crew leaves', group: 'Long Island Moms | Things To Do, Events & Local Businesses', content: 'p2-aftercare', term: 'g-longislandmomsthin', members: 9000, at: '2026-11-17T13:00', week: 0, batch: 'b-261117-p2-aftercare-r', via: 'r111653'},
  r1116133:  { post: 'Ready for another LI winter', group: 'Patchogue-Medford Community Uncensored', content: 'p3-winterready', term: 'b-261217-p8-asafather', members: 5000, at: '2026-11-18T12:50', week: 0, batch: 'b-261118-p3-winterready-r', via: 'r111608'},
  r1116134:  { post: 'The socks photo', group: 'Center Moriches, NY', content: 'p9-socks', term: 'b-261119-p9-socks-r', members: 2000, at: '2026-11-19T16:06', week: 0, batch: 'b-261119-p9-socks-r'},
  r1116135:  { post: 'Most roofers say replace', group: 'You know you grew up in Babylon, New York if you remember.........', content: 'p4-replacerepair', term: 'b-261120-p4-replacerepair-r', members: 2000, at: '2026-11-20T16:06', week: 0, batch: 'b-261120-p4-replacerepair-r'},
  r1116136:  { post: 'Just finished - full roof', group: 'Miller Place Parents & Communities', content: 'p1-justfinished', term: 'g-millerplaceparents', members: 2000, at: '2026-11-16T10:15', week: 0, batch: 'b-261116-p1-justfinished-r', via: 'w201'},
  r1116137:  { post: 'As a father', group: 'Going Local Long Island Community', content: 'p8-asafather', term: 'g-goinglocallongisla', members: 8000, at: '2026-11-17T14:00', week: 0, batch: 'b-261117-p8-asafather-r', via: 'w217'},
  r1116138:  { post: 'Four generations in Suffolk', group: 'Sayville Moms and Dads', content: 'p7-generations', term: 'b-261203-p3-winterready', members: 4000, at: '2026-11-18T10:20', week: 0, batch: 'b-261118-p7-generations-r', via: 'r111602'},
  r1116139:  { post: 'Thanksgiving table', group: 'Growing up Copiague', content: 'p10-thanksgiving', term: 'g-growingupcopiague', members: 3000, at: '2026-11-19T13:26', week: 0, batch: 'b-261119-p10-thanksgiving-r', via: 'r1116129'},
  r1116140:  { post: 'Thanksgiving table', group: 'North Babylon Parents', content: 'p10-thanksgiving', term: 'g-northbabylonparent', members: 2000, at: '2026-11-20T12:33', week: 0, batch: 'b-261120-p10-thanksgiving-r', via: 'r111671'},
  r1116141:  { post: 'First company photo', group: '', content: 'p6-crew', term: '', members: 0, at: '2026-11-16T15:00', week: 0, batch: 'b-261116-p6-crew-r', via: 'w206'},
  r1116142:  { post: 'First company photo', group: 'Long Island Locals', content: 'p6-crew', term: 'b-261120-p6-crew-r', members: 57000, at: '2026-11-20T09:00', week: 0, batch: 'b-261120-p6-crew-r'},
  r1116143:  { post: 'Once the crew leaves', group: 'Unofficial Port Jefferson Village Hot Topics', content: 'p2-aftercare', term: 'g-unofficialportjeff', members: 4000, at: '2026-11-18T15:20', week: 0, batch: 'b-261118-p2-aftercare-r', via: 'w220'},
  r1116144:  { post: 'Ready for another LI winter', group: 'Patchogue Village Neighbors', content: 'p3-winterready', term: 'g-patchoguevillagene', members: 3000, at: '2026-11-19T12:33', week: 0, batch: 'b-261119-p3-winterready-r', via: 'r111687'},
  r1116145:  { post: 'The socks photo', group: 'Miller Place Community - The Towne Square', content: 'p9-socks', term: 'b-261120-p9-socks-r', members: 2000, at: '2026-11-20T14:20', week: 0, batch: 'b-261120-p9-socks-r'},
  r113001:  { post: 'Once the crew leaves', group: 'Riverhead Group', content: 'p2-aftercare', term: 'b-261217-p2-aftercare', members: 2000, at: '2026-11-30T12:39', week: 0, batch: 'b-261130-p2-aftercare-r', via: 'r113056'},
  r113002:  { post: 'Once the crew leaves', group: 'Long Island Moms and dads group', content: 'p2-aftercare', term: 'b-261201-p2-aftercare-r', members: 40000, at: '2026-12-01T12:00', week: 0, batch: 'b-261201-p2-aftercare-r'},
  r113003:  { post: 'Once the crew leaves', group: 'Sayville Happenings & History', content: 'p2-aftercare', term: 'b-261202-p2-aftercare-r', members: 9000, at: '2026-12-02T12:00', week: 0, batch: 'b-261202-p2-aftercare-r'},
  r113004:  { post: 'Once the crew leaves', group: 'Westhampton Beach Area Community LOCAL', content: 'p2-aftercare', term: 'b-261203-p2-aftercare-r', members: 4000, at: '2026-12-03T14:00', week: 0, batch: 'b-261203-p2-aftercare-r'},
  r113006:  { post: 'The socks photo', group: 'Westhampton Beach Area Community LOCAL', content: 'p9-socks', term: 'g-westhamptonbeach', members: 4000, at: '2026-11-30T14:25', week: 0, batch: 'b-261130-p9-socks-r', via: 'w409'},
  r113007:  { post: 'Ready for another LI winter', group: 'Mastic Beach Uncensored', content: 'p3-winterready', term: 'b-261201-p3-winterready-r', members: 2000, at: '2026-12-01T15:00', week: 0, batch: 'b-261201-p3-winterready-r'},
  r113008:  { post: 'Just finished - full roof', group: 'Bay Shore Community Group', content: 'p1-justfinished', term: 'b-261202-p1-justfinished', members: 2000, at: '2026-12-02T11:00', week: 0, batch: 'b-261202-p1-justfinished-r', via: 'r113063'},
  r113009:  { post: 'Four generations in Suffolk', group: 'Huntington Nightlife, Long Island NY', content: 'p7-generations', term: 'g-huntingtonnightlif', members: 3000, at: '2026-12-03T16:00', week: 0, batch: 'b-261203-p7-generations-r', via: 'w434'},
  r113011:  { post: 'As a father', group: 'Kings Park Downtown', content: 'p8-asafather', term: 'b-261130-p8-asafather-r', members: 3000, at: '2026-11-30T16:11', week: 0, batch: 'b-261130-p8-asafather-r'},
  r113012:  { post: 'Once the crew leaves', group: 'Seniors on Long Island', content: 'p2-aftercare', term: 'b-261215-p2-aftercare', members: 32000, at: '2026-12-01T12:00', week: 0, batch: 'b-261201-p2-aftercare-r', via: 'r113002'},
  r113013:  { post: 'Once the crew leaves', group: 'North Babylon Community Group', content: 'p2-aftercare', term: 'g-northbabyloncommun', members: 7000, at: '2026-12-02T12:00', week: 0, batch: 'b-261202-p2-aftercare-r', via: 'r113003'},
  r113014:  { post: 'Once the crew leaves', group: 'Kings Park Downtown', content: 'p2-aftercare', term: 'g-kingsparkdowntown', members: 3000, at: '2026-12-03T14:00', week: 0, batch: 'b-261203-p2-aftercare-r', via: 'r113004'},
  r113016:  { post: 'Most roofers say replace', group: 'Babylon Village uncensored', content: 'p4-replacerepair', term: 'g-babylonvillageunce', members: 1000, at: '2026-11-30T17:04', week: 0, batch: 'b-261130-p4-replacerepair-r', via: 'r113071'},
  r113017:  { post: 'The socks photo', group: 'Three Village Dads', content: 'p9-socks', term: 'b-261201-p9-socks-r', members: 2000, at: '2026-12-01T16:00', week: 0, batch: 'b-261201-p9-socks-r'},
  r113018:  { post: 'Ready for another LI winter', group: 'Montauk Village', content: 'p3-winterready', term: 'b-261118-p2-aftercare', members: 6000, at: '2026-12-02T17:00', week: 0, batch: 'b-261202-p3-winterready-r', via: 'w421'},
  r113019:  { post: 'Just finished - full roof', group: 'Eastport, Manorville, Speonk, Center.East.Moriches  Community', content: 'p1-justfinished', term: 'b-261214-p8-asafather', members: 35000, at: '2026-12-03T11:00', week: 0, batch: 'b-261203-p1-justfinished-r', via: 'w428'},
  r113021:  { post: 'First company photo', group: 'Copiague Friends and Neighbors', content: 'p6-crew', term: 'g-copiaguefriendsand', members: 7000, at: '2026-11-30T10:00', week: 0, batch: 'b-261130-p6-crew-r', via: 'w406'},
  r113022:  { post: 'As a father', group: 'Parents of Huntington NY', content: 'p8-asafather', term: 'g-parentsofhuntingto', members: 0, at: '2026-12-01T17:00', week: 0, batch: 'b-261201-p8-asafather-r', via: 'w417'},
  r113023:  { post: 'Once the crew leaves', group: 'Let\'s Talk Village Of Greenport', content: 'p2-aftercare', term: 'b-261216-p6-crew', members: 7000, at: '2026-12-02T12:00', week: 0, batch: 'b-261202-p2-aftercare-r', via: 'r113003'},
  r113024:  { post: 'Once the crew leaves', group: 'Centerport & Greenlawn Businesses Residents News & Events', content: 'p2-aftercare', term: 'b-261124-p6-crew-r', members: 3000, at: '2026-12-03T14:00', week: 0, batch: 'b-261203-p2-aftercare-r', via: 'r113004'},
  r113026:  { post: 'Once the crew leaves', group: 'Centereach | Lake Grove Community', content: 'p2-aftercare', term: 'g-centereachlakegrov', members: 3000, at: '2026-11-30T12:39', week: 0, batch: 'b-261130-p2-aftercare-r', via: 'r113056'},
  r113027:  { post: 'Most roofers say replace', group: 'Brentwood Moms & Dads Group (NY)', content: 'p4-replacerepair', term: 'g-brentwoodmomsdadsg', members: 5900, at: '2026-12-01T13:00', week: 0, batch: 'b-261201-p4-replacerepair-r', via: 'w413'},
  r113028:  { post: 'The socks photo', group: 'Eastport Peninsula Community Bulletin Board', content: 'p9-socks', term: 'b-261217-p8-asafather', members: 5000, at: '2026-12-02T13:00', week: 0, batch: 'b-261202-p9-socks-r', via: 'w427'},
  r113029:  { post: 'Ready for another LI winter', group: 'Wading River Shoreham Local Businesses', content: 'p3-winterready', term: 'g-wadingrivershoreha', members: 4000, at: '2026-12-03T13:00', week: 0, batch: 'b-261203-p3-winterready-r', via: 'w430'},
  r113031:  { post: 'Four generations in Suffolk', group: 'Bayport Blue Point Community', content: 'p7-generations', term: 'b-261214-p3-winterready', members: 8000, at: '2026-11-30T13:32', week: 0, batch: 'b-261130-p7-generations-r', via: 'w407'},
  r113032:  { post: 'First company photo', group: 'Bohemia. Ronkonkoma,Sayville, Oakdale And Surrounding Suffolk Communities', content: 'p6-crew', term: 'b-261201-p6-crew-r', members: 24000, at: '2026-12-01T10:00', week: 0, batch: 'b-261201-p6-crew-r'},
  r113033:  { post: 'As a father', group: 'Unofficial Port Jefferson Village Hot Topics', content: 'p8-asafather', term: 'b-261217-p7-generations', members: 4000, at: '2026-12-02T15:00', week: 0, batch: 'b-261202-p8-asafather-r', via: 'r113088'},
  r113034:  { post: 'Once the crew leaves', group: 'EAST MORICHES / EMO COMMUNITY….UNCENSORED', content: 'p2-aftercare', term: 'g-eastmorichesemocom', members: 1000, at: '2026-12-03T14:00', week: 0, batch: 'b-261203-p2-aftercare-r', via: 'r113004'},
  r113036:  { post: 'Once the crew leaves', group: 'Sayville Community NY', content: 'p2-aftercare', term: 'b-261123-p4-replacerepair-r', members: 15000, at: '2026-11-30T12:39', week: 0, batch: 'b-261130-p2-aftercare-r', via: 'r113056'},
  r113037:  { post: 'Once the crew leaves', group: 'Long Island Community & Neighbors', content: 'p2-aftercare', term: 'b-261215-p4-replacerepair', members: 18000, at: '2026-12-01T12:00', week: 0, batch: 'b-261201-p2-aftercare-r', via: 'r113002'},
  r113038:  { post: 'Most roofers say replace', group: 'Neighbors of Quogue Westhampton Speonk Remsenburg Eastport Manorville', content: 'p4-replacerepair', term: 'b-261218-p2-aftercare', members: 14000, at: '2026-12-02T16:00', week: 0, batch: 'b-261202-p4-replacerepair-r', via: 'w422'},
  r113039:  { post: 'The socks photo', group: 'Mastic Beach Community Group', content: 'p9-socks', term: 'b-261203-p9-socks-r', members: 3000, at: '2026-12-03T17:00', week: 0, batch: 'b-261203-p9-socks-r'},
  r113041:  { post: 'Just finished - full roof', group: 'Port Jefferson Community NY', content: 'p1-justfinished', term: 'b-261214-p2-aftercare', members: 4000, at: '2026-11-30T10:53', week: 0, batch: 'b-261130-p1-justfinished-r', via: 'r113096'},
  r113042:  { post: 'Four generations in Suffolk', group: 'North Babylon Times & Memories', content: 'p7-generations', term: 'g-x-x104', members: 3000, at: '2026-12-01T14:00', week: 0, batch: 'b-261201-p7-generations-r', via: 'w416'},
  r113043:  { post: 'First company photo', group: 'Miller Place / Sound Beach Community', content: 'p6-crew', term: 'g-millerplacesoundbe', members: 3000, at: '2026-12-02T10:00', week: 0, batch: 'b-261202-p6-crew-r', via: 'w424'},
  r113044:  { post: 'As a father', group: 'Hampton Bays Bulletin Board (NOT buy and sell)', content: 'p8-asafather', term: 'b-261123-p2-aftercare-r', members: 11000, at: '2026-12-03T12:00', week: 0, batch: 'b-261203-p8-asafather-r', via: 'w429'},
  r113046:  { post: 'Once the crew leaves', group: 'Islip That & This', content: 'p2-aftercare', term: 'g-islipthatthis', members: 6000, at: '2026-11-30T12:39', week: 0, batch: 'b-261130-p2-aftercare-r', via: 'r113056'},
  r113047:  { post: 'Once the crew leaves', group: 'Commack Moms', content: 'p2-aftercare', term: 'b-261117-p7-generations', members: 15000, at: '2026-12-01T12:00', week: 0, batch: 'b-261201-p2-aftercare-r', via: 'r113002'},
  r113048:  { post: 'Once the crew leaves', group: 'THREE VILLAGE', content: 'p2-aftercare', term: 'b-261216-p9-socks', members: 7000, at: '2026-12-02T12:00', week: 0, batch: 'b-261202-p2-aftercare-r', via: 'r113003'},
  r113049:  { post: 'Most roofers say replace', group: 'Islip Town New York Community', content: 'p4-replacerepair', term: 'g-isliptownnewyorkco', members: 5000, at: '2026-12-03T15:00', week: 0, batch: 'b-261203-p4-replacerepair-r', via: 'w431'},
  r113051:  { post: 'Ready for another LI winter', group: 'Islip Town New York Community', content: 'p3-winterready', term: 'b-261130-p3-winterready-r', members: 5000, at: '2026-11-30T15:18', week: 0, batch: 'b-261130-p3-winterready-r'},
  r113052:  { post: 'Just finished - full roof', group: 'Mount Sinai Community', content: 'p1-justfinished', term: 'b-261124-p8-asafather-r', members: 2000, at: '2026-12-01T11:00', week: 0, batch: 'b-261201-p1-justfinished-r', via: 'w410'},
  r113053:  { post: 'Four generations in Suffolk', group: 'Wyandanch Stand Up', content: 'p7-generations', term: 'b-261217-p3-winterready', members: 4000, at: '2026-12-02T14:00', week: 0, batch: 'b-261202-p7-generations-r', via: 'w425'},
  r113054:  { post: 'First company photo', group: 'Selden Community-Post your Ads here', content: 'p6-crew', term: 'b-261123-p9-socks', members: 5000, at: '2026-12-03T10:00', week: 0, batch: 'b-261203-p6-crew-r', via: 'w433'},
  r113056:  { post: 'Once the crew leaves', group: 'Suffolk County Mom\'s', content: 'p2-aftercare', term: 'b-261130-p2-aftercare-r', members: 21000, at: '2026-11-30T12:39', week: 0, batch: 'b-261130-p2-aftercare-r'},
  r113057:  { post: 'Once the crew leaves', group: 'East Northport mom’s group', content: 'p2-aftercare', term: 'g-eastnorthportmomsg', members: 13000, at: '2026-12-01T12:00', week: 0, batch: 'b-261201-p2-aftercare-r', via: 'r113002'},
  r113058:  { post: 'Once the crew leaves', group: 'Port Jefferson, Setauket, Stony Brook & Mount Sinai Recommendations', content: 'p2-aftercare', term: 'b-261216-p9-socks', members: 6000, at: '2026-12-02T12:00', week: 0, batch: 'b-261202-p2-aftercare-r', via: 'r113003'},
  r113059:  { post: 'Once the crew leaves', group: 'Babylon Village uncensored', content: 'p2-aftercare', term: 'g-babylonvillageunce', members: 1000, at: '2026-12-03T14:00', week: 0, batch: 'b-261203-p2-aftercare-r', via: 'r113004'},
  r113061:  { post: 'The socks photo', group: 'Three Village Local', content: 'p9-socks', term: 'g-threevillagelocal', members: 4000, at: '2026-11-30T14:25', week: 0, batch: 'b-261130-p9-socks-r', via: 'w409'},
  r113062:  { post: 'Ready for another LI winter', group: 'Islip Community', content: 'p3-winterready', term: 'b-261218-p1-justfinished', members: 2000, at: '2026-12-01T15:00', week: 0, batch: 'b-261201-p3-winterready-r', via: 'r113007'},
  r113063:  { post: 'Just finished - full roof', group: 'East Patchogue Community', content: 'p1-justfinished', term: 'b-261202-p1-justfinished-r', members: 29000, at: '2026-12-02T11:00', week: 0, batch: 'b-261202-p1-justfinished-r'},
  r113064:  { post: 'Four generations in Suffolk', group: 'Patchogue Village Neighbors', content: 'p7-generations', term: 'g-patchoguevillagene', members: 3000, at: '2026-12-03T16:00', week: 0, batch: 'b-261203-p7-generations-r', via: 'w434'},
  r113066:  { post: 'As a father', group: 'Centerport & Greenlawn Businesses Residents News & Events', content: 'p8-asafather', term: 'b-261124-p6-crew-r', members: 3000, at: '2026-11-30T16:11', week: 0, batch: 'b-261130-p8-asafather-r', via: 'r113011'},
  r113067:  { post: 'Once the crew leaves', group: 'Brentwood', content: 'p2-aftercare', term: 'b-261216-p4-replacerepair', members: 12000, at: '2026-12-01T12:00', week: 0, batch: 'b-261201-p2-aftercare-r', via: 'r113002'},
  r113068:  { post: 'Once the crew leaves', group: 'Mount Sinai-miller place community no rules', content: 'p2-aftercare', term: 'b-261216-p7-generations', members: 5000, at: '2026-12-02T12:00', week: 0, batch: 'b-261202-p2-aftercare-r', via: 'r113003'},
  r113069:  { post: 'Once the crew leaves', group: 'West Islip Dads', content: 'p2-aftercare', term: 'g-westislipdads', members: 2000, at: '2026-12-03T14:00', week: 0, batch: 'b-261203-p2-aftercare-r', via: 'r113004'},
  r113071:  { post: 'Most roofers say replace', group: 'Holbrook Happenings', content: 'p4-replacerepair', term: 'b-261130-p4-replacerepair-r', members: 7000, at: '2026-11-30T17:04', week: 0, batch: 'b-261130-p4-replacerepair-r'},
  r113072:  { post: 'The socks photo', group: 'Holbrook Moms NY', content: 'p9-socks', term: 'g-holbrookmomsny', members: 1000, at: '2026-12-01T16:00', week: 0, batch: 'b-261201-p9-socks-r', via: 'r113017'},
  r113073:  { post: 'Ready for another LI winter', group: 'Shirley, Mastic, Manorville, Middle Island, and Other Suffolk County Moms', content: 'p3-winterready', term: 'b-261217-p7-generations', members: 5000, at: '2026-12-02T17:00', week: 0, batch: 'b-261202-p3-winterready-r', via: 'w421'},
  r113074:  { post: 'Just finished - full roof', group: 'Smithtown NY community page', content: 'p1-justfinished', term: 'b-261217-p6-crew', members: 4000, at: '2026-12-03T11:00', week: 0, batch: 'b-261203-p1-justfinished-r', via: 'w428'},
  r113076:  { post: 'First company photo', group: 'West Babylon NY Moms & Dads', content: 'p6-crew', term: 'b-261123-p8-asafather', members: 4000, at: '2026-11-30T10:00', week: 0, batch: 'b-261130-p6-crew-r', via: 'w406'},
  r113077:  { post: 'As a father', group: 'Town of Babylon Shopping Local', content: 'p8-asafather', term: 'g-townofbabylonshopp', members: 0, at: '2026-12-01T17:00', week: 0, batch: 'b-261201-p8-asafather-r', via: 'w417'},
  r113078:  { post: 'Once the crew leaves', group: 'West Islip Moms AND Dads', content: 'p2-aftercare', term: 'g-westislipmomsandda', members: 5000, at: '2026-12-02T12:00', week: 0, batch: 'b-261202-p2-aftercare-r', via: 'r113003'},
  r113079:  { post: 'Once the crew leaves', group: 'Center Moriches, NY', content: 'p2-aftercare', term: 'g-centermorichesny', members: 2000, at: '2026-12-03T14:00', week: 0, batch: 'b-261203-p2-aftercare-r', via: 'r113004'},
  r113081:  { post: 'Once the crew leaves', group: 'Suffolk County Local Business/Service', content: 'p2-aftercare', term: 'b-261123-p3-winterready', members: 6000, at: '2026-11-30T12:39', week: 0, batch: 'b-261130-p2-aftercare-r', via: 'r113056'},
  r113082:  { post: 'Most roofers say replace', group: 'Moms of Northport- East Northport', content: 'p4-replacerepair', term: 'b-261215-p2-aftercare-r', members: 5200, at: '2026-12-01T13:00', week: 0, batch: 'b-261201-p4-replacerepair-r', via: 'w413'},
  r113083:  { post: 'The socks photo', group: 'Patchogue-Medford Community Uncensored', content: 'p9-socks', term: 'b-261217-p9-socks', members: 5000, at: '2026-12-02T13:00', week: 0, batch: 'b-261202-p9-socks-r', via: 'w427'},
  r113084:  { post: 'Ready for another LI winter', group: 'Three Village Local', content: 'p3-winterready', term: 'g-threevillagelocal', members: 4000, at: '2026-12-03T13:00', week: 0, batch: 'b-261203-p3-winterready-r', via: 'w430'},
  r113086:  { post: 'Four generations in Suffolk', group: 'Hampton Bays Bulletin Board (NOT buy and sell)', content: 'p7-generations', term: 'b-261123-p2-aftercare-r', members: 11000, at: '2026-11-30T13:32', week: 0, batch: 'b-261130-p7-generations-r', via: 'w407'},
  r113087:  { post: 'First company photo', group: 'Eyes on Lindy', content: 'p6-crew', term: 'b-261218-p7-generations-r', members: 12000, at: '2026-12-01T10:00', week: 0, batch: 'b-261201-p6-crew-r', via: 'r113032'},
  r113088:  { post: 'As a father', group: 'Long Island Mom’s and Dad’s', content: 'p8-asafather', term: 'b-261202-p8-asafather-r', members: 48000, at: '2026-12-02T15:00', week: 0, batch: 'b-261202-p8-asafather-r'},
  r113089:  { post: 'Once the crew leaves', group: 'Smithtown Dads', content: 'p2-aftercare', term: 'b-261218-p6-crew', members: 2000, at: '2026-12-03T14:00', week: 0, batch: 'b-261203-p2-aftercare-r', via: 'r113004'},
  r113091:  { post: 'Once the crew leaves', group: 'Wading River Shoreham Local Businesses', content: 'p2-aftercare', term: 'g-wadingrivershoreha', members: 4000, at: '2026-11-30T12:39', week: 0, batch: 'b-261130-p2-aftercare-r', via: 'r113056'},
  r113092:  { post: 'Once the crew leaves', group: 'Hampton Bays community', content: 'p2-aftercare', term: 'b-261216-p1-justfinished', members: 10000, at: '2026-12-01T12:00', week: 0, batch: 'b-261201-p2-aftercare-r', via: 'r113002'},
  r113093:  { post: 'Most roofers say replace', group: 'Deer Park Community', content: 'p4-replacerepair', term: 'g-deerparkcommunity', members: 8000, at: '2026-12-02T16:00', week: 0, batch: 'b-261202-p4-replacerepair-r', via: 'w422'},
  r113094:  { post: 'The socks photo', group: 'Growing up Copiague', content: 'p9-socks', term: 'g-growingupcopiague', members: 3000, at: '2026-12-03T17:00', week: 0, batch: 'b-261203-p9-socks-r', via: 'r113039'},
  r113096:  { post: 'Just finished - full roof', group: 'Shirley/Mastic/Mastic Beach/Manorville/Moriches Community Group', content: 'p1-justfinished', term: 'b-261130-p1-justfinished-r', members: 14000, at: '2026-11-30T10:53', week: 0, batch: 'b-261130-p1-justfinished-r'},
  r113097:  { post: 'Four generations in Suffolk', group: 'Babylon Village Strong 🧡', content: 'p7-generations', term: 'b-261215-p4-replacerepair-r', members: 2600, at: '2026-12-01T14:00', week: 0, batch: 'b-261201-p7-generations-r', via: 'w416'},
  r113098:  { post: 'First company photo', group: 'Kings Park Moms and Dads', content: 'p6-crew', term: 'b-261216-p9-socks', members: 2000, at: '2026-12-02T10:00', week: 0, batch: 'b-261202-p6-crew-r', via: 'w424'},
  r113099:  { post: 'As a father', group: 'Sayville Community', content: 'p8-asafather', term: 'b-261126-p10-thanksgivingday-r', members: 5000, at: '2026-12-03T12:00', week: 0, batch: 'b-261203-p8-asafather-r', via: 'w429'},
  r1130101:  { post: 'Once the crew leaves', group: 'East Islip NY Uncensored', content: 'p2-aftercare', term: 'g-eastislipnyuncenso', members: 4000, at: '2026-11-30T12:39', week: 0, batch: 'b-261130-p2-aftercare-r', via: 'r113056'},
  r1130102:  { post: 'Once the crew leaves', group: 'The People Of Lindenhurst', content: 'p2-aftercare', term: 'b-261215-p3-winterready', members: 9000, at: '2026-12-01T12:00', week: 0, batch: 'b-261201-p2-aftercare-r', via: 'r113002'},
  r1130103:  { post: 'Once the crew leaves', group: 'The Other Deer Park NY Community Group!', content: 'p2-aftercare', term: 'b-261216-p4-replacerepair-r', members: 5000, at: '2026-12-02T12:00', week: 0, batch: 'b-261202-p2-aftercare-r', via: 'r113003'},
  r1130104:  { post: 'Most roofers say replace', group: 'What’s Happening in Hampton Bays', content: 'p4-replacerepair', term: 'b-261218-p9-socks-r', members: 4000, at: '2026-12-03T15:00', week: 0, batch: 'b-261203-p4-replacerepair-r', via: 'w431'},
  we11210:  { post: 'The socks photo', group: 'Islip Terrace And All Of The Islips', content: 'p9-socks', term: 'b-261121-p9-socks-r', members: 13000, at: '2026-11-21T11:00', week: 0, proposed: true, batch: 'b-261121-p9-socks-r'},
  we11211:  { post: 'The socks photo', group: 'Parents of Huntington', content: 'p9-socks', term: 'b-we1121', members: 7000, at: '2026-11-21T13:00', week: 0, proposed: true, batch: 'b-261121-p9-socks-r', via: 'we11210'},
  we11212:  { post: 'The socks photo', group: 'East Islip Parents', content: 'p9-socks', term: 'b-we1121', members: 6000, at: '2026-11-21T15:00', week: 0, proposed: true, batch: 'b-261121-p9-socks-r', via: 'we11210'},
  we11213:  { post: 'The socks photo', group: 'East Islip, N.Y. 11730', content: 'p9-socks', term: 'b-we1121', members: 6000, at: '2026-11-21T17:00', week: 0, proposed: true, batch: 'b-261121-p9-socks-r', via: 'we11210'},
  we11220:  { post: 'Most roofers say replace', group: 'Mom Life Long Island', content: 'p4-replacerepair', term: 'b-261122-p4-replacerepair-r', members: 40000, at: '2026-11-22T11:00', week: 0, proposed: true, batch: 'b-261122-p4-replacerepair-r'},
  we11221:  { post: 'Most roofers say replace', group: 'Islip Terrace And All Of The Islips', content: 'p4-replacerepair', term: 'b-we1122', members: 13000, at: '2026-11-22T13:00', week: 0, proposed: true, batch: 'b-261122-p4-replacerepair-r', via: 'we11220'},
  we11222:  { post: 'Most roofers say replace', group: 'THE ORIGINAL Islip This & That', content: 'p4-replacerepair', term: 'b-we1122', members: 11000, at: '2026-11-22T15:00', week: 0, proposed: true, batch: 'b-261122-p4-replacerepair-r', via: 'we11220'},
  we11223:  { post: 'Most roofers say replace', group: 'Sound Beach Neighbors', content: 'p4-replacerepair', term: 'b-we1122', members: 6000, at: '2026-11-22T17:00', week: 0, proposed: true, batch: 'b-261122-p4-replacerepair-r', via: 'we11220'},
  we11280:  { post: 'Ready for another LI winter', group: 'Huntington Matters Community Forum', content: 'p3-winterready', term: 'b-261128-p3-winterready-r', members: 62000, at: '2026-11-28T11:00', week: 0, proposed: true, batch: 'b-261128-p3-winterready-r'},
  we11281:  { post: 'Ready for another LI winter', group: 'Farmingville Community Page', content: 'p3-winterready', term: 'g-farmingvillecommun', members: 4000, at: '2026-11-28T13:00', week: 0, proposed: true, batch: 'b-261128-p3-winterready-r', via: 'we11280'},
  we11282:  { post: 'Ready for another LI winter', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p3-winterready', term: 'b-261207-p2-aftercare', members: 13000, at: '2026-11-28T15:00', week: 0, proposed: true, batch: 'b-261128-p3-winterready-r', via: 'we11280'},
  we11283:  { post: 'Ready for another LI winter', group: 'Eyes on Lindy', content: 'p3-winterready', term: 'b-261218-p7-generations-r', members: 12000, at: '2026-11-28T17:00', week: 0, proposed: true, batch: 'b-261128-p3-winterready-r', via: 'we11280'},
  we11290:  { post: 'As a father', group: 'Huntington Matters Community Forum', content: 'p8-father', term: 'b-261129-p8-father-r', members: 62000, at: '2026-11-29T11:00', week: 0, proposed: true, batch: 'b-261129-p8-father-r'},
  we11291:  { post: 'As a father', group: 'East Islip, N.Y. 11730', content: 'p8-father', term: 'b-we1128', members: 6000, at: '2026-11-29T13:00', week: 0, proposed: true, batch: 'b-261129-p8-father-r', via: 'we11290'},
  we11292:  { post: 'As a father', group: 'Sound Beach Neighbors', content: 'p8-father', term: 'b-we1129', members: 6000, at: '2026-11-29T15:00', week: 0, proposed: true, batch: 'b-261129-p8-father-r', via: 'we11290'},
  we11293:  { post: 'As a father', group: 'Miller Place Parents & Communities', content: 'p8-father', term: 'g-millerplaceparents', members: 2000, at: '2026-11-29T17:00', week: 0, proposed: true, batch: 'b-261129-p8-father-r', via: 'we11290'},
  r112301:  { post: 'Thanksgiving table', group: 'WHAT\'S UP MONTAUK', content: 'p10-thanksgiving', term: 'b-261215-p9-socks', members: 22000, at: '2026-11-23T10:08', week: 0, batch: 'b-261123-p10-thanksgiving-r', via: 'w302'},
  r112302:  { post: 'Thanksgiving table', group: 'Northport-East Northport Community Forum', content: 'p10-thanksgiving', term: 'b-261124-p10-thanksgiving', members: 3000, at: '2026-11-24T12:32', week: 0, batch: 'b-261124-p10-thanksgiving-r', via: 'x1124001'},
  r112303:  { post: 'The socks photo', group: 'Lake Grove (NY) & Surrounding Areas Parents', content: 'p9-socks', term: 'b-261125-p9-socks-r', members: 2000, at: '2026-11-25T10:00', week: 0, batch: 'b-261125-p9-socks-r'},
  r112304:  { post: 'The socks photo', group: 'Sayville Moms and Dads', content: 'p9-socks', term: 'b-261203-p3-winterready', members: 4000, at: '2026-11-23T12:41', week: 0, batch: 'b-261123-p9-socks-r', via: 'r112325'},
  r112306:  { post: 'First company photo', group: 'Sayville Happenings & History', content: 'p6-crew', term: 'b-261209-p8-asafather', members: 9000, at: '2026-11-25T13:00', week: 0 },
  r112307:  { post: 'Four generations in Suffolk', group: 'Centereach | Lake Grove Community', content: 'p7-generations', term: 'g-centereachlakegrov', members: 3000, at: '2026-11-23T13:32', week: 0, batch: 'b-261123-p7-generations-r', via: 'r112373'},
  r112309:  { post: 'Most roofers say replace', group: 'Huntington, New York', content: 'p4-replacerepair', term: 'b-261202-p8-asafather', members: 8000, at: '2026-11-25T16:00', week: 0 },
  r112310:  { post: 'Once the crew leaves', group: 'Hampton Bays Bulletin Board (NOT buy and sell)', content: 'p2-aftercare', term: 'b-261123-p2-aftercare-r', members: 11000, at: '2026-11-23T16:56', week: 0, batch: 'b-261123-p2-aftercare-r'},
  r112313:  { post: 'Thanksgiving table', group: 'Copiague Friends and Neighbors', content: 'p10-thanksgiving', term: 'g-copiaguefriendsand', members: 7000, at: '2026-11-23T10:08', week: 0, batch: 'b-261123-p10-thanksgiving-r', via: 'w302'},
  r112316:  { post: 'Ready for another LI winter', group: 'Suffolk County Local Business/Service', content: 'p3-winterready', term: 'b-261123-p3-winterready-r', members: 6000, at: '2026-11-23T11:50', week: 0, batch: 'b-261123-p3-winterready-r'},
  r112319:  { post: 'As a father', group: 'West Babylon NY Moms & Dads', content: 'p8-asafather', term: 'b-261123-p8-asafather-r', members: 4000, at: '2026-11-23T14:23', week: 0, batch: 'b-261123-p8-asafather-r'},
  r112322:  { post: 'Just finished - full roof', group: 'Westhampton Beach Area Community LOCAL', content: 'p1-justfinished', term: 'g-westhamptonbeach', members: 4000, at: '2026-11-23T10:59', week: 0, batch: 'b-261123-p1-justfinished-r', via: 'w304'},
  r112325:  { post: 'The socks photo', group: 'Selden Community-Post your Ads here', content: 'p9-socks', term: 'b-261123-p9-socks-r', members: 5000, at: '2026-11-23T12:41', week: 0, batch: 'b-261123-p9-socks-r'},
  r112326:  { post: 'The socks photo', group: 'Bohemia. Ronkonkoma,Sayville, Oakdale And Surrounding Suffolk Communities', content: 'p9-socks', term: 'b-261124-p9-socks-r', members: 24000, at: '2026-11-24T11:39', week: 0, batch: 'b-261124-p9-socks-r'},
  r112327:  { post: 'Ready for another LI winter', group: 'East Patchogue Community', content: 'p3-winterready', term: 'b-261216-p2-aftercare', members: 29000, at: '2026-11-25T11:00', week: 0 },
  r112328:  { post: 'First company photo', group: 'Shirley/Mastic/Mastic Beach/Manorville/Moriches Community Group', content: 'p6-crew', term: 'b-261123-p6-crew-r', members: 14000, at: '2026-11-23T15:14', week: 0, batch: 'b-261123-p6-crew-r'},
  r112329:  { post: 'Four generations in Suffolk', group: 'Babylon Village uncensored', content: 'p7-generations', term: 'g-babylonvillageunce', members: 1000, at: '2026-11-24T09:53', week: 0, batch: 'b-261124-p7-generations-r', via: 'w310'},
  r112330:  { post: 'As a father', group: 'Lake Grove/Centereach Long Island NY', content: 'p8-asafather', term: 'b-261215-p7-generations', members: 14000, at: '2026-11-25T14:00', week: 0 },
  r112331:  { post: 'Most roofers say replace', group: 'Sayville Community NY', content: 'p4-replacerepair', term: 'b-261123-p4-replacerepair-r', members: 15000, at: '2026-11-23T16:05', week: 0, batch: 'b-261123-p4-replacerepair-r'},
  r112334:  { post: 'Thanksgiving table', group: 'Commack Community Group', content: 'p10-thanksgiving', term: 'b-261215-p4-replacerepair', members: 11000, at: '2026-11-23T10:08', week: 0, batch: 'b-261123-p10-thanksgiving-r', via: 'w302'},
  r112336:  { post: 'The socks photo', group: 'Bay Shore Community Group', content: 'p9-socks', term: 'g-bayshorecommunityg', members: 2000, at: '2026-11-25T10:00', week: 0, batch: 'b-261125-p9-socks-r', via: 'r112303'},
  r112337:  { post: 'The socks photo', group: 'Islip Town New York Community', content: 'p9-socks', term: 'g-isliptownnewyorkco', members: 5000, at: '2026-11-23T12:41', week: 0, batch: 'b-261123-p9-socks-r', via: 'r112325'},
  r112340:  { post: 'Four generations in Suffolk', group: 'East Islip NY Uncensored', content: 'p7-generations', term: 'g-eastislipnyuncenso', members: 4000, at: '2026-11-23T13:32', week: 0, batch: 'b-261123-p7-generations-r', via: 'r112373'},
  r112343:  { post: 'Once the crew leaves', group: 'Happy Days In Hampton Bays', content: 'p2-aftercare', term: 'b-261214-p4-replacerepair', members: 4000, at: '2026-11-23T16:56', week: 0, batch: 'b-261123-p2-aftercare-r', via: 'r112310'},
  r112346:  { post: 'Thanksgiving table', group: 'Mastic Beach, NY: Support Your Neighbors!', content: 'p10-thanksgiving', term: 'g-masticbeachnysuppo', members: 3000, at: '2026-11-23T10:08', week: 0, batch: 'b-261123-p10-thanksgiving-r', via: 'w302'},
  r112347:  { post: 'The socks photo', group: 'Coram Crew', content: 'p9-socks', term: 'g-coramcrew', members: 0, at: '2026-11-24T11:39', week: 0, batch: 'b-261124-p9-socks-r', via: 'r112326'},
  r112349:  { post: 'Ready for another LI winter', group: 'Riverhead Group', content: 'p3-winterready', term: 'b-261217-p2-aftercare', members: 2000, at: '2026-11-23T11:50', week: 0, batch: 'b-261123-p3-winterready-r', via: 'r112316'},
  r112350:  { post: 'First company photo', group: 'Centerport & Greenlawn Businesses Residents News & Events', content: 'p6-crew', term: 'b-261124-p6-crew-r', members: 3000, at: '2026-11-24T09:00', week: 0, batch: 'b-261124-p6-crew-r'},
  r112351:  { post: 'Four generations in Suffolk', group: 'West Islip Community', content: 'p7-generations', term: 'b-261118-p4-replacerepair', members: 6000, at: '2026-11-25T12:00', week: 0 },
  r112352:  { post: 'As a father', group: 'Three Village and Port Jefferson Families', content: 'p8-asafather', term: 'g-threevillageandpor', members: 3000, at: '2026-11-23T14:23', week: 0, batch: 'b-261123-p8-asafather-r', via: 'r112319'},
  r112354:  { post: 'Once the crew leaves', group: 'Brightwaters/Bay Shore Community Uncensored', content: 'p2-aftercare', term: 'g-brightwatersbaysho', members: 6000, at: '2026-11-25T15:00', week: 0 },
  r112355:  { post: 'Just finished - full roof', group: 'Lindenhurst, NY - Events around town', content: 'p1-justfinished', term: 'g-lindenhurstnyevent', members: 8000, at: '2026-11-23T10:59', week: 0, batch: 'b-261123-p1-justfinished-r', via: 'w304'},
  r112357:  { post: 'Thanksgiving table', group: 'Kings Park Moms and Dads', content: 'p10-thanksgiving', term: 'b-261216-p9-socks', members: 2000, at: '2026-11-25T09:00', week: 0, batch: 'b-261125-p10-thanksgiving-r', via: 'w313'},
  r112358:  { post: 'The socks photo', group: 'Sayville Community', content: 'p9-socks', term: 'g-sayvillecommunity', members: 5000, at: '2026-11-23T12:41', week: 0, batch: 'b-261123-p9-socks-r', via: 'r112325'},
  r112361:  { post: 'First company photo', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p6-crew', term: 'b-261207-p2-aftercare', members: 13000, at: '2026-11-23T15:14', week: 0, batch: 'b-261123-p6-crew-r', via: 'r112328'},
  r112362:  { post: 'Four generations in Suffolk', group: 'Deer Park Talk', content: 'p7-generations', term: 'g-deerparktalk', members: 0, at: '2026-11-24T09:53', week: 0, batch: 'b-261124-p7-generations-r', via: 'w310'},
  r112364:  { post: 'Most roofers say replace', group: 'Port Jefferson Community NY', content: 'p4-replacerepair', term: 'b-261214-p2-aftercare', members: 4000, at: '2026-11-23T16:05', week: 0, batch: 'b-261123-p4-replacerepair-r', via: 'r112331'},
  r112365:  { post: 'Once the crew leaves', group: 'Smithtown Community Alerts', content: 'p2-aftercare', term: 'b-261211-p8-asafather', members: 0, at: '2026-11-24T15:11', week: 0, batch: 'b-261124-p2-crewleaves-r', via: 'lim1124'},
  r112367:  { post: 'Thanksgiving table', group: 'Wading River Shoreham Local Businesses', content: 'p10-thanksgiving', term: 'g-wadingrivershoreha', members: 4000, at: '2026-11-23T10:08', week: 0, batch: 'b-261123-p10-thanksgiving-r', via: 'w302'},
  r112368:  { post: 'Thanksgiving table', group: 'Lindenhurst, NY, Uncensored', content: 'p10-thanksgiving', term: 'g-lindenhurstnyuncen', members: 0, at: '2026-11-24T12:32', week: 0, batch: 'b-261124-p10-thanksgiving-r', via: 'x1124001'},
  r112370:  { post: 'The socks photo', group: 'Kings Park Downtown', content: 'p9-socks', term: 'g-kingsparkdowntown', members: 3000, at: '2026-11-23T12:41', week: 0, batch: 'b-261123-p9-socks-r', via: 'r112325'},
  r112371:  { post: 'Ready for another LI winter', group: 'WE ARE NORTH AMITYVILLE', content: 'p3-winterready', term: 'g-wearenorthamityvil', members: 0, at: '2026-11-24T14:18', week: 0},
  r112373:  { post: 'Four generations in Suffolk', group: 'Center Moriches Community Posts', content: 'p7-generations', term: 'b-261123-p7-generations-r', members: 10000, at: '2026-11-23T13:32', week: 0, batch: 'b-261123-p7-generations-r'},
  r112374:  { post: 'As a father', group: 'Mount Sinai Community', content: 'p8-asafather', term: 'b-261124-p8-asafather-r', members: 2000, at: '2026-11-24T10:46', week: 0, batch: 'b-261124-p8-asafather-r'},
  h112601:  { post: 'Thanksgiving Day', group: 'The OFFICIAL Patchogue-Medford Mom’s & Dad’s Group', content: 'p10-thanksgivingday', term: 'g-theofficialpatchog', members: 6000, at: '2026-11-26T10:00', week: 0, nolink: true, batch: 'b-261126-p10-thanksgivingday-nl-r', via: 'h112602'},
  h112602:  { post: 'Thanksgiving Day', group: 'LONG ISLAND MOMS', content: 'p10-thanksgivingday', term: 'b-261126-p10-thanksgivingday-nl-r', members: 86000, at: '2026-11-26T10:00', week: 0, nolink: true, batch: 'b-261126-p10-thanksgivingday-nl-r'},
  h112603:  { post: 'Thanksgiving Day', group: 'Eastport, Manorville, Speonk, Center.East.Moriches  Community', content: 'p10-thanksgivingday', term: 'b-261214-p8-asafather', members: 35000, at: '2026-11-26T10:00', week: 0, nolink: true, batch: 'b-261126-p10-thanksgivingday-nl-r', via: 'h112602'},
  h112606:  { post: 'Thanksgiving Day', group: 'Selden Community-Post your Ads here', content: 'p10-thanksgivingday', term: 'b-261123-p9-socks', members: 5000, at: '2026-11-26T10:00', week: 0, nolink: true, batch: 'b-261126-p10-thanksgivingday-nl-r', via: 'h112602'},
  h112607:  { post: 'Thanksgiving Day', group: 'Smithtown NY community page', content: 'p10-thanksgivingday', term: 'b-261217-p6-crew', members: 4000, at: '2026-11-26T10:00', week: 0, nolink: true, batch: 'b-261126-p10-thanksgivingday-nl-r', via: 'h112602'},
  h112608:  { post: 'Thanksgiving Day', group: 'Lindenhurst Moms', content: 'p10-thanksgivingday', term: 'g-lindenhurstmoms', members: 3000, at: '2026-11-26T10:00', week: 0, nolink: true, batch: 'b-261126-p10-thanksgivingday-nl-r', via: 'h112602'},
  h112609:  { post: 'Thanksgiving Day', group: 'Suffolk County Local Business/Service', content: 'p10-thanksgivingday', term: 'b-261123-p3-winterready', members: 6000, at: '2026-11-26T10:00', week: 0, nolink: true, batch: 'b-261126-p10-thanksgivingday-nl-r', via: 'h112602'},
  h112610:  { post: 'Thanksgiving Day', group: 'Sayville Community', content: 'p10-thanksgivingday', term: 'b-261126-p10-thanksgivingday-r', members: 5000, at: '2026-11-26T10:00', week: 0, nolink: true, batch: 'b-261126-p10-thanksgivingday-nl-r', via: 'h112602'},
  h112611:  { post: 'Thanksgiving Day', group: 'Islip Town New York Community', content: 'p10-thanksgivingday', term: 'g-isliptownnewyorkco', members: 5000, at: '2026-11-26T10:00', week: 0, nolink: true, batch: 'b-261126-p10-thanksgivingday-nl-r', via: 'h112602'},
  h112701:  { post: 'Black Friday', group: 'Everything Babylon', content: 'p3-blackfriday', term: 'g-everythingbabylon', members: 6000, at: '2026-11-27T09:00', week: 0, batch: 'b-261127-p3-blackfriday-r', via: 'x1127127'},
  x1124001:  { post: 'Thanksgiving table', group: 'Long Island Moms | Things To Do, Events & Local Businesses', content: 'p10-thanksgiving', term: 'b-261124-p10-thanksgiving-r', members: 9000, at: '2026-11-24T12:32', week: 0, batch: 'b-261124-p10-thanksgiving-r'},
  x1124002:  { post: 'Thanksgiving table', group: 'Going Local Long Island Community', content: 'p10-thanksgiving', term: 'g-goinglocallongisla', members: 8000, at: '2026-11-24T12:32', week: 0, batch: 'b-261124-p10-thanksgiving-r', via: 'x1124001'},
  x1126114:  { post: 'Thanksgiving Day', group: 'Westhampton Beach Area Community LOCAL', content: 'p10-thanksgivingday', term: 'g-westhamptonbeach', members: 4000, at: '2026-11-26T10:00', week: 0, batch: 'b-261126-p10-thanksgivingday-r', via: 'x1126120'},
  x1126115:  { post: 'Thanksgiving Day', group: 'Three Village Local', content: 'p10-thanksgivingday', term: 'g-threevillagelocal', members: 4000, at: '2026-11-26T10:00', week: 0, batch: 'b-261126-p10-thanksgivingday-r', via: 'x1126120'},
  x1126116:  { post: 'Thanksgiving Day', group: 'Kings Park Downtown', content: 'p10-thanksgivingday', term: 'g-kingsparkdowntown', members: 3000, at: '2026-11-26T10:00', week: 0, batch: 'b-261126-p10-thanksgivingday-r', via: 'x1126120'},
  x1126118:  { post: 'Thanksgiving Day', group: 'EAST MORICHES / EMO COMMUNITY….UNCENSORED', content: 'p10-thanksgivingday', term: 'g-eastmorichesemocom', members: 1000, at: '2026-11-26T10:00', week: 0, batch: 'b-261126-p10-thanksgivingday-r', via: 'x1126120'},
  x1126120:  { post: 'Thanksgiving Day', group: 'The Deer Park We all remember', content: 'p10-thanksgivingday', term: 'b-261126-p10-thanksgivingday-r', members: 12000, at: '2026-11-26T10:00', week: 0, batch: 'b-261126-p10-thanksgivingday-r'},
  x1127121:  { post: 'Black Friday', group: 'Amityville Families & Community Group', content: 'p3-blackfriday', term: 'g-amityvillefamilies', members: 5000, at: '2026-11-27T09:00', week: 0, batch: 'b-261127-p3-blackfriday-r', via: 'x1127127'},
  x1127122:  { post: 'Black Friday', group: 'Deer Park NY Community Page', content: 'p3-blackfriday', term: 'b-261216-p3-winterready', members: 13000, at: '2026-11-27T09:00', week: 0, batch: 'b-261127-p3-blackfriday-r', via: 'x1127127'},
  x1127123:  { post: 'Black Friday', group: 'Center Moriches Community News', content: 'p3-blackfriday', term: 'b-261214-p4-replacerepair', members: 9000, at: '2026-11-27T09:00', week: 0, batch: 'b-261127-p3-blackfriday-r', via: 'x1127127'},
  x1127124:  { post: 'Black Friday', group: 'WHAT\'S UP MONTAUK', content: 'p3-blackfriday', term: 'b-261215-p9-socks', members: 22000, at: '2026-11-27T09:00', week: 0, batch: 'b-261127-p3-blackfriday-r', via: 'x1127127'},
  x1127125:  { post: 'Black Friday', group: 'Best of Hampton Bays, NY', content: 'p3-blackfriday', term: 'b-261207-p9-socks', members: 7000, at: '2026-11-27T09:00', week: 0, batch: 'b-261127-p3-blackfriday-r', via: 'x1127127'},
  x1127126:  { post: 'Black Friday', group: 'Mastic, Shirley, Mastic beach our community page!', content: 'p3-blackfriday', term: 'g-masticshirleym7', members: 12000, at: '2026-11-27T09:00', week: 0, batch: 'b-261127-p3-blackfriday-r', via: 'x1127127'},
  x1127127:  { post: 'Black Friday', group: 'Long Island, NY Business Owners', content: 'p3-blackfriday', term: 'b-261127-p3-blackfriday-r', members: 27000, at: '2026-11-27T09:00', week: 0, batch: 'b-261127-p3-blackfriday-r'},
  x1127128:  { post: 'Black Friday', group: 'Shirley/Mastic/Mastic Beach/Manorville/Moriches Community Group', content: 'p3-blackfriday', term: 'b-261123-p6-crew', members: 14000, at: '2026-11-27T09:00', week: 0, batch: 'b-261127-p3-blackfriday-r', via: 'x1127127'},
  x1128129:  { post: 'Ready for another LI winter', group: 'Islip Terrace And All Of The Islips', content: 'p3-winterready', term: 'b-we1129', members: 13000, at: '2026-11-28T11:00', week: 0, batch: 'b-261128-p3-winterready-r', via: 'we11280'},
  x1128130:  { post: 'Ready for another LI winter', group: 'Parents of Huntington', content: 'p3-winterready', term: 'b-we1128', members: 7000, at: '2026-11-28T11:00', week: 0, batch: 'b-261128-p3-winterready-r', via: 'we11280'},
  x1128131:  { post: 'Ready for another LI winter', group: 'East Islip, N.Y. 11730', content: 'p3-winterready', term: 'b-we1128', members: 6000, at: '2026-11-28T11:00', week: 0, batch: 'b-261128-p3-winterready-r', via: 'we11280'},
  x1128132:  { post: 'Ready for another LI winter', group: 'East Islip Parents', content: 'p3-winterready', term: 'b-we1128', members: 6000, at: '2026-11-28T11:00', week: 0, batch: 'b-261128-p3-winterready-r', via: 'we11280'},
  x1129161:  { post: 'As a father', group: 'Town of Babylon group', content: 'p8-father', term: 'g-babylontown', members: 31000, at: '2026-11-29T11:00', week: 0, batch: 'b-261129-p8-father-r', via: 'we11290'},
  x1129162:  { post: 'As a father', group: 'Shirley/Mastics Community Group', content: 'p8-father', term: 'g-shirleymasticscomm', members: 19000, at: '2026-11-29T11:00', week: 0, batch: 'b-261129-p8-father-r', via: 'we11290'},
  x1129163:  { post: 'As a father', group: 'Mom Life Long Island', content: 'p8-father', term: 'b-261129-p8-father', members: 40000, at: '2026-11-29T11:00', week: 0, batch: 'b-261129-p8-father-r', via: 'we11290'},
  x1129164:  { post: 'As a father', group: 'Islip Terrace And All Of The Islips', content: 'p8-father', term: 'b-we1129', members: 13000, at: '2026-11-29T11:00', week: 0, batch: 'b-261129-p8-father-r', via: 'we11290'},
  x1129165:  { post: 'As a father', group: 'THE ORIGINAL Islip This & That', content: 'p8-father', term: 'b-we1129', members: 11000, at: '2026-11-29T11:00', week: 0, batch: 'b-261129-p8-father-r', via: 'we11290'},
  lim1124:  { post: 'Once the crew leaves', group: 'Long Island Mom’s and Dad’s', content: 'p2-crewleaves', term: 'b-261124-p2-crewleaves-r', members: 48000, at: '2026-11-24T15:11', week: 0, batch: 'b-261124-p2-crewleaves-r'},
  sm1130:  { post: 'Just finished - full roof', group: 'Selden Community-Post your Ads here', content: 'p1-justfinished', term: 'b-261123-p9-socks', members: 5000, at: '2026-11-30T11:46', week: 0, nolink: true },
  // --- rebuilt 2026-12-03: earners saturated, biggest untapped tested first (cap 2), weekends by explicit permission.
  d1001:  { post: 'The socks photo', group: 'Three Village Dads', content: 'p9-socks', term: 'g-threevillagedads', members: 2000, at: '2026-12-04T09:00', week: 9, batch: 'b-261204-p9-socks', link: 'body' },
  d1002:  { post: 'First company photo', group: 'Port Jefferson, Setauket, Stony Brook & Mount Sinai Recommendations', content: 'p6-crew', term: 'g-portjeffersonsetauketsto', members: 6000, at: '2026-12-04T09:45', week: 9, batch: 'b-261204-p6-crew', link: 'body' },
  d1003:  { post: 'The socks photo', group: 'Seniors on Long Island', content: 'p9-socks', term: 'g-seniorsonlongisland', members: 32000, at: '2026-12-04T10:30', week: 9, batch: 'b-261204-p9-socks', link: 'body' },
  d1004:  { post: 'Four generations in Suffolk', group: 'Center Moriches Community Posts', content: 'p7-generations', term: 'g-centermorichescommunityp', members: 10000, at: '2026-12-04T11:15', week: 9, batch: 'b-261204-p7-generations', link: 'body' },
  d1005:  { post: 'First company photo', group: 'Massapequa Moms', content: 'p6-crew', term: 'g-massapequamoms', members: 11000, at: '2026-12-04T12:00', week: 9, batch: 'b-261204-p6-crew', link: 'body' },
  d1006:  { post: 'The socks photo', group: 'WHAT\'S UP MONTAUK', content: 'p9-socks', term: 'g-whatsupmontauk', members: 22000, at: '2026-12-04T12:45', week: 9, batch: 'b-261204-p9-socks', link: 'body' },
  d1007:  { post: 'As a father', group: 'Shirley/Mastic/Mastic Beach/Manorville/Moriches Community Group', content: 'p8-asafather', term: 'g-shirleymasticmasticbeach', members: 14000, at: '2026-12-04T13:30', week: 9, batch: 'b-261204-p8-asafather', link: 'body' },
  d1008:  { post: 'The socks photo', group: 'Long Island Mom’s and Dad’s', content: 'p9-socks', term: 'g-longislandmomsanddads', members: 48000, at: '2026-12-04T14:15', week: 9, batch: 'b-261204-p9-socks', link: 'body' },
  d1009:  { post: 'Four generations in Suffolk', group: 'Centereach , NY Community Group, Post Your Ad Here, Post Your Business Here', content: 'p7-generations', term: 'g-centereachnycommunitygro', members: 21000, at: '2026-12-04T15:00', week: 9, batch: 'b-261204-p7-generations', link: 'body' },
  d1010:  { post: 'First company photo', group: 'East Patchogue Community', content: 'p6-crew', term: 'g-eastpatchoguecommunity', members: 29000, at: '2026-12-04T15:45', week: 9, batch: 'b-261204-p6-crew', link: 'body' },
  d1011:  { post: 'The socks photo', group: 'Everything Babylon', content: 'p9-socks', term: 'g-everythingbabylon', members: 6000, at: '2026-12-04T16:30', week: 9, batch: 'b-261204-p9-socks', link: 'body' },
  d1012:  { post: 'As a father', group: 'Bohemia. Ronkonkoma,Sayville, Oakdale And Surrounding Suffolk Communities', content: 'p8-asafather', term: 'g-bohemiaronkonkomasayvill', members: 24000, at: '2026-12-04T17:15', week: 9, batch: 'b-261204-p8-asafather', link: 'body' },
  d1013:  { post: 'The socks photo', group: 'Lindenhurst Moms', content: 'p9-socks', term: 'g-lindenhurstmoms', members: 3000, at: '2026-12-04T18:00', week: 9, batch: 'b-261204-p9-socks', link: 'body' },
  d1014:  { post: 'The socks photo', group: 'Sachem Moms', content: 'p9-socks', term: 'g-sachemmoms', members: 5000, at: '2026-12-04T18:45', week: 9, batch: 'b-261204-p9-socks', link: 'body' },
  d1015:  { post: 'First company photo', group: 'Mount Sinai Community', content: 'p6-crew', term: 'g-mountsinaicommunity', members: 2000, at: '2026-12-04T09:20', week: 9, batch: 'b-261204-p6-crew', link: 'body' },
  d1016:  { post: 'The socks photo', group: 'Commack Moms', content: 'p9-socks', term: 'g-commackmoms', members: 0, at: '2026-12-04T10:05', week: 9, batch: 'b-261204-p9-socks', link: 'body' },
  d1017:  { post: 'Four generations in Suffolk', group: 'Long Island, NY Business Owners', content: 'p7-generations', term: 'g-longislandnybusinessowne', members: 27000, at: '2026-12-04T10:50', week: 9, batch: 'b-261204-p7-generations', link: 'body' },
  d1018:  { post: 'First company photo', group: 'LONG ISLAND MOMS', content: 'p6-crew', term: 'g-longislandmoms', members: 86000, at: '2026-12-04T11:35', week: 9, batch: 'b-261204-p6-crew', link: 'body' },
  d1019:  { post: 'The socks photo', group: 'Westhampton Beach Area Community LOCAL', content: 'p9-socks', term: 'g-westhamptonbeachareacomm', members: 4000, at: '2026-12-05T09:00', week: 9, batch: 'b-261205-p9-socks', link: 'body' },
  d1020:  { post: 'As a father', group: 'Brightwaters/Bay Shore Community Uncensored', content: 'p8-asafather', term: 'g-brightwatersbayshorecomm', members: 6000, at: '2026-12-05T09:45', week: 9, batch: 'b-261205-p8-asafather', link: 'body' },
  d1021:  { post: 'The socks photo', group: 'Selden Community-Post your Ads here', content: 'p9-socks', term: 'g-seldencommunitypostyoura', members: 5000, at: '2026-12-05T10:30', week: 9, batch: 'b-261205-p9-socks', link: 'body' },
  d1022:  { post: 'Four generations in Suffolk', group: 'Hey Long Island... Do U Remember....?', content: 'p7-generations', term: 'g-heylongislanddouremember', members: 295000, at: '2026-12-05T11:15', week: 9, batch: 'b-261205-p7-generations', link: 'comment' },
  d1023:  { post: 'First company photo', group: 'Long Island History', content: 'p6-crew', term: 'g-longislandhistory', members: 175000, at: '2026-12-05T12:00', week: 9, batch: 'b-261205-p6-crew', link: 'comment' },
  d1024:  { post: 'The socks photo', group: 'Southampton Community Group', content: 'p9-socks', term: 'g-southamptoncommunitygrou', members: 101000, at: '2026-12-05T12:45', week: 9, batch: 'b-261205-p9-socks', link: 'body' },
  d1025:  { post: 'As a father', group: 'Long Beach City', content: 'p8-asafather', term: 'g-longbeachcity', members: 41000, at: '2026-12-05T13:30', week: 9, batch: 'b-261205-p8-asafather', link: 'body' },
  d1026:  { post: 'First company photo', group: 'Melville Community Chat', content: 'p6-crew', term: 'g-melvillecommunitychat', members: 40000, at: '2026-12-05T14:15', week: 9, batch: 'b-261205-p6-crew', link: 'body' },
  d1027:  { post: 'The socks photo', group: 'Patchogue: From the Past to the Present', content: 'p9-socks', term: 'g-patchoguefromthepasttoth', members: 22000, at: '2026-12-05T15:00', week: 9, batch: 'b-261205-p9-socks', link: 'body' },
  d1028:  { post: 'As a father', group: 'Long Island Small Businesses', content: 'p8-asafather', term: 'g-longislandsmallbusinesse', members: 20000, at: '2026-12-05T15:45', week: 9, batch: 'b-261205-p8-asafather', link: 'body' },
  d1029:  { post: 'The socks photo', group: 'Wantagh Mammas', content: 'p9-socks', term: 'g-wantaghmammas', members: 18000, at: '2026-12-05T16:30', week: 9, batch: 'b-261205-p9-socks', link: 'body' },
  d1030:  { post: 'Four generations in Suffolk', group: 'The Long Island Business Network', content: 'p7-generations', term: 'g-thelongislandbusinessnet', members: 16000, at: '2026-12-05T17:15', week: 9, batch: 'b-261205-p7-generations', link: 'body' },
  d1031:  { post: 'First company photo', group: 'Islip Terrace And All Of The Islips', content: 'p6-crew', term: 'g-islipterraceandallofthei', members: 13000, at: '2026-12-05T18:00', week: 9, batch: 'b-261205-p6-crew', link: 'body' },
  d1032:  { post: 'The socks photo', group: 'Glen Head-Glenwood-Sea Cliff-Brookville-Greenvale-Roslyn Harbor Neighbors', content: 'p9-socks', term: 'g-glenheadglenwoodseacliff', members: 12000, at: '2026-12-05T18:45', week: 9, batch: 'b-261205-p9-socks', link: 'body' },
  d1033:  { post: 'As a father', group: 'Long Island Businesses', content: 'p8-asafather', term: 'g-longislandbusinesses', members: 12000, at: '2026-12-05T09:20', week: 9, batch: 'b-261205-p8-asafather', link: 'body' },
  d1034:  { post: 'The socks photo', group: 'Massapequa  Chamber Community & Business Network', content: 'p9-socks', term: 'g-massapequachambercommuni', members: 10000, at: '2026-12-05T10:05', week: 9, batch: 'b-261205-p9-socks', link: 'body' },
  d1035:  { post: 'The socks photo', group: 'Northport - Open for Business', content: 'p9-socks', term: 'g-northportopenforbusiness', members: 9000, at: '2026-12-05T10:50', week: 9, batch: 'b-261205-p9-socks', link: 'body' },
  d1036:  { post: 'First company photo', group: 'North Fork Classifieds', content: 'p6-crew', term: 'g-northforkclassifieds', members: 9000, at: '2026-12-05T11:35', week: 9, batch: 'b-261205-p6-crew', link: 'body' },
  d1037:  { post: 'The socks photo', group: 'Mom Life Long Island', content: 'p9-socks', term: 'g-momlifelongisland', members: 40000, at: '2026-12-06T09:00', week: 9, batch: 'b-261206-p9-socks', link: 'body' },
  d1038:  { post: 'Four generations in Suffolk', group: 'Islip Terrace And All Of The Islips', content: 'p7-generations', term: 'g-islipterraceandallofthei', members: 13000, at: '2026-12-06T09:45', week: 9, batch: 'b-261206-p7-generations', link: 'body' },
  d1039:  { post: 'First company photo', group: 'THE ORIGINAL Islip This & That', content: 'p6-crew', term: 'g-theoriginalislipthisthat', members: 11000, at: '2026-12-06T10:30', week: 9, batch: 'b-261206-p6-crew', link: 'body' },
  d1040:  { post: 'The socks photo', group: 'East Islip, N.Y. 11730', content: 'p9-socks', term: 'g-eastislipny11730', members: 6000, at: '2026-12-06T11:15', week: 9, batch: 'b-261206-p9-socks', link: 'body' },
  d1041:  { post: 'As a father', group: 'Sound Beach Neighbors', content: 'p8-asafather', term: 'g-soundbeachneighbors', members: 6000, at: '2026-12-06T12:00', week: 9, batch: 'b-261206-p8-asafather', link: 'body' },
  d1042:  { post: 'The socks photo', group: 'Franklin Square, Garden City South and West Hempstead Uncut', content: 'p9-socks', term: 'g-franklinsquaregardencity', members: 6000, at: '2026-12-06T12:45', week: 9, batch: 'b-261206-p9-socks', link: 'body' },
  d1043:  { post: 'Four generations in Suffolk', group: 'Moms and Dads of Massapequa', content: 'p7-generations', term: 'g-momsanddadsofmassapequa', members: 5000, at: '2026-12-06T13:30', week: 9, batch: 'b-261206-p7-generations', link: 'body' },
  d1044:  { post: 'First company photo', group: 'Malverne News and Views', content: 'p6-crew', term: 'g-malvernenewsandviews', members: 5000, at: '2026-12-06T14:15', week: 9, batch: 'b-261206-p6-crew', link: 'body' },
  d1045:  { post: 'The socks photo', group: 'Huntington Small Businesses Matter', content: 'p9-socks', term: 'g-huntingtonsmallbusinesse', members: 4000, at: '2026-12-06T15:00', week: 9, batch: 'b-261206-p9-socks', link: 'body' },
  d1046:  { post: 'As a father', group: 'Merrick Community Civic Association', content: 'p8-asafather', term: 'g-merrickcommunitycivicass', members: 3000, at: '2026-12-06T15:45', week: 9, batch: 'b-261206-p8-asafather', link: 'body' },
  d1047:  { post: 'First company photo', group: 'Bethpage long island official group', content: 'p6-crew', term: 'g-bethpagelongislandoffici', members: 3000, at: '2026-12-06T16:30', week: 9, batch: 'b-261206-p6-crew', link: 'body' },
  d1048:  { post: 'The socks photo', group: 'Bethpage Moms', content: 'p9-socks', term: 'g-bethpagemoms', members: 3000, at: '2026-12-06T17:15', week: 9, batch: 'b-261206-p9-socks', link: 'body' },
  d1049:  { post: 'As a father', group: 'Park Ridge Uncensored', content: 'p8-asafather', term: 'g-parkridgeuncensored', members: 2000, at: '2026-12-06T18:00', week: 9, batch: 'b-261206-p8-asafather', link: 'body' },
  d1050:  { post: 'The socks photo', group: 'Garden City Community Group, Inc.', content: 'p9-socks', term: 'g-gardencitycommunitygroup', members: 2000, at: '2026-12-06T18:45', week: 9, batch: 'b-261206-p9-socks', link: 'body' },
  d1051:  { post: 'Four generations in Suffolk', group: 'Riverhead/Flanders Community Group', content: 'p7-generations', term: 'g-riverheadflanderscommuni', members: 741, at: '2026-12-06T09:20', week: 9, batch: 'b-261206-p7-generations', link: 'body' },
  d1052:  { post: 'First company photo', group: 'Moriches Moms & Dads Community Group', content: 'p6-crew', term: 'g-morichesmomsdadscommunit', members: 528, at: '2026-12-06T10:05', week: 9, batch: 'b-261206-p6-crew', link: 'body' },
  d1053:  { post: 'The socks photo', group: 'Country Pointe Meadows Yaphank', content: 'p9-socks', term: 'g-countrypointemeadowsyaph', members: 398, at: '2026-12-06T10:50', week: 9, batch: 'b-261206-p9-socks', link: 'body' },
  d1054:  { post: 'As a father', group: 'Huntington Matters Community Forum', content: 'p8-asafather', term: 'g-huntingtonmatterscommuni', members: 62000, at: '2026-12-06T11:35', week: 9, batch: 'b-261206-p8-asafather', link: 'body' },
  d1055:  { post: 'The socks photo', group: 'WHAT\'S UP MONTAUK', content: 'p9-socks', term: 'g-whatsupmontauk', members: 22000, at: '2026-12-07T09:00', week: 9, batch: 'b-261207-p9-socks', link: 'body' },
  d1056:  { post: 'Four generations in Suffolk', group: 'Shirley/Mastic/Mastic Beach/Manorville/Moriches Community Group', content: 'p7-generations', term: 'g-shirleymasticmasticbeach', members: 14000, at: '2026-12-07T09:45', week: 9, batch: 'b-261207-p7-generations', link: 'body' },
  d1057:  { post: 'First company photo', group: 'Long Island Mom’s and Dad’s', content: 'p6-crew', term: 'g-longislandmomsanddads', members: 48000, at: '2026-12-07T10:30', week: 9, batch: 'b-261207-p6-crew', link: 'body' },
  d1058:  { post: 'The socks photo', group: 'Everything Babylon', content: 'p9-socks', term: 'g-everythingbabylon', members: 6000, at: '2026-12-07T11:15', week: 9, batch: 'b-261207-p9-socks', link: 'body' },
  d1059:  { post: 'Four generations in Suffolk', group: 'Sayville Community NY', content: 'p7-generations', term: 'g-sayvillecommunityny', members: 15000, at: '2026-12-07T12:00', week: 9, batch: 'b-261207-p7-generations', link: 'body' },
  d1060:  { post: 'First company photo', group: 'Port Jefferson Community NY', content: 'p6-crew', term: 'g-portjeffersoncommunityny', members: 4000, at: '2026-12-07T12:45', week: 9, batch: 'b-261207-p6-crew', link: 'body' },
  d1061:  { post: 'The socks photo', group: 'Commack Community Forum', content: 'p9-socks', term: 'g-commackcommunityforum', members: 6000, at: '2026-12-07T13:30', week: 9, batch: 'b-261207-p9-socks', link: 'body' },
  d1062:  { post: 'As a father', group: 'West Islip Community', content: 'p8-asafather', term: 'g-westislipcommunity', members: 6000, at: '2026-12-07T14:15', week: 9, batch: 'b-261207-p8-asafather', link: 'body' },
  d1063:  { post: 'The socks photo', group: 'Copiague Friends and Neighbors', content: 'p9-socks', term: 'g-copiaguefriendsandneighb', members: 7000, at: '2026-12-07T15:00', week: 9, batch: 'b-261207-p9-socks', link: 'body' },
  d1064:  { post: 'Four generations in Suffolk', group: 'THREE VILLAGE', content: 'p7-generations', term: 'g-threevillage', members: 7000, at: '2026-12-07T15:45', week: 9, batch: 'b-261207-p7-generations', link: 'body' },
  d1065:  { post: 'First company photo', group: 'Massapequa Moms Group', content: 'p6-crew', term: 'g-massapequamomsgroup', members: 20000, at: '2026-12-07T16:30', week: 9, batch: 'b-261207-p6-crew', link: 'body' },
  d1066:  { post: 'The socks photo', group: 'Patchogue Community NY', content: 'p9-socks', term: 'g-patchoguecommunityny', members: 13000, at: '2026-12-07T17:15', week: 9, batch: 'b-261207-p9-socks', link: 'body' },
  d1067:  { post: 'As a father', group: 'Levittown moms group', content: 'p8-asafather', term: 'g-levittownmomsgroup', members: 10000, at: '2026-12-07T18:00', week: 9, batch: 'b-261207-p8-asafather', link: 'body' },
  d1068:  { post: 'The socks photo', group: 'Miller Place Community - The Towne Square', content: 'p9-socks', term: 'g-millerplacecommunitythet', members: 2000, at: '2026-12-07T18:45', week: 9, batch: 'b-261207-p9-socks', link: 'body' },
  d1069:  { post: 'The socks photo', group: 'Melville City Chat', content: 'p9-socks', term: 'g-melvillecitychat', members: 27000, at: '2026-12-07T09:20', week: 9, batch: 'b-261207-p9-socks', link: 'body' },
  d1070:  { post: 'First company photo', group: 'Patchogue/ East Patchogue Virtual Yard Sale', content: 'p6-crew', term: 'g-patchogueeastpatchoguevi', members: 26000, at: '2026-12-07T10:05', week: 9, batch: 'b-261207-p6-crew', link: 'body' },
  d1071:  { post: 'The socks photo', group: 'Bellmore/Merrick Uncensored', content: 'p9-socks', term: 'g-bellmoremerrickuncensore', members: 21000, at: '2026-12-07T10:50', week: 9, batch: 'b-261207-p9-socks', link: 'body' },
  d1072:  { post: 'Four generations in Suffolk', group: 'Massapequa Matters', content: 'p7-generations', term: 'g-massapequamatters', members: 19000, at: '2026-12-07T11:35', week: 9, batch: 'b-261207-p7-generations', link: 'body' },
  d1073:  { post: 'First company photo', group: 'Westhampton Beach Area Community LOCAL', content: 'p6-crew', term: 'g-westhamptonbeachareacomm', members: 4000, at: '2026-12-08T09:00', week: 9, batch: 'b-261208-p6-crew', link: 'body' },
  d1074:  { post: 'The socks photo', group: 'Selden Community-Post your Ads here', content: 'p9-socks', term: 'g-seldencommunitypostyoura', members: 5000, at: '2026-12-08T09:45', week: 9, batch: 'b-261208-p9-socks', link: 'body' },
  d1075:  { post: 'As a father', group: 'Hey Long Island... Do U Remember....?', content: 'p8-asafather', term: 'g-heylongislanddouremember', members: 295000, at: '2026-12-08T10:30', week: 9, batch: 'b-261208-p8-asafather', link: 'comment' },
  d1076:  { post: 'The socks photo', group: 'Long Island History', content: 'p9-socks', term: 'g-longislandhistory', members: 175000, at: '2026-12-08T11:15', week: 9, batch: 'b-261208-p9-socks', link: 'comment' },
  d1077:  { post: 'Four generations in Suffolk', group: 'Long Beach City', content: 'p7-generations', term: 'g-longbeachcity', members: 41000, at: '2026-12-08T12:00', week: 9, batch: 'b-261208-p7-generations', link: 'body' },
  d1078:  { post: 'First company photo', group: 'Bay Ridge Talk', content: 'p6-crew', term: 'g-bayridgetalk', members: 33000, at: '2026-12-08T12:45', week: 9, batch: 'b-261208-p6-crew', link: 'body' },
  d1079:  { post: 'The socks photo', group: 'Patchogue: From the Past to the Present', content: 'p9-socks', term: 'g-patchoguefromthepasttoth', members: 22000, at: '2026-12-08T13:30', week: 9, batch: 'b-261208-p9-socks', link: 'body' },
  d1080:  { post: 'As a father', group: 'Long Island Small Businesses', content: 'p8-asafather', term: 'g-longislandsmallbusinesse', members: 20000, at: '2026-12-08T14:15', week: 9, batch: 'b-261208-p8-asafather', link: 'body' },
  d1081:  { post: 'First company photo', group: 'Moms & Dads of New Hyde Park, Williston, Garden City, Roslyn, Mineola ...', content: 'p6-crew', term: 'g-momsdadsofnewhydeparkwil', members: 16000, at: '2026-12-08T15:00', week: 9, batch: 'b-261208-p6-crew', link: 'body' },
  d1082:  { post: 'The socks photo', group: 'Holtsville Neighbors Yard Sale', content: 'p9-socks', term: 'g-holtsvilleneighborsyards', members: 16000, at: '2026-12-08T15:45', week: 9, batch: 'b-261208-p9-socks', link: 'body' },
  d1083:  { post: 'As a father', group: 'The Long Island Business Network', content: 'p8-asafather', term: 'g-thelongislandbusinessnet', members: 16000, at: '2026-12-08T16:30', week: 9, batch: 'b-261208-p8-asafather', link: 'body' },
  d1084:  { post: 'The socks photo', group: '🛍 WANTAGH MOMMAS MARKET', content: 'p9-socks', term: 'g-wantaghmommasmarket', members: 15000, at: '2026-12-08T17:15', week: 9, batch: 'b-261208-p9-socks', link: 'body' },
  d1085:  { post: 'Four generations in Suffolk', group: 'Suffolk County Small Business', content: 'p7-generations', term: 'g-suffolkcountysmallbusine', members: 15000, at: '2026-12-08T18:00', week: 9, batch: 'b-261208-p7-generations', link: 'body' },
  d1086:  { post: 'First company photo', group: 'Baby Boomer Growing Up in the 50\'s 60\'s & 70\'s in Valley Stream', content: 'p6-crew', term: 'g-babyboomergrowingupinthe', members: 12000, at: '2026-12-08T18:45', week: 9, batch: 'b-261208-p6-crew', link: 'body' },
  d1087:  { post: 'The socks photo', group: 'Long Island Businesses', content: 'p9-socks', term: 'g-longislandbusinesses', members: 12000, at: '2026-12-08T09:20', week: 9, batch: 'b-261208-p9-socks', link: 'body' },
  d1088:  { post: 'As a father', group: 'The Glen Cove Community', content: 'p8-asafather', term: 'g-theglencovecommunity', members: 10000, at: '2026-12-08T10:05', week: 9, batch: 'b-261208-p8-asafather', link: 'body' },
  d1089:  { post: 'The socks photo', group: 'Massapequa  Chamber Community & Business Network', content: 'p9-socks', term: 'g-massapequachambercommuni', members: 10000, at: '2026-12-08T10:50', week: 9, batch: 'b-261208-p9-socks', link: 'body' },
  d1090:  { post: 'The socks photo', group: 'Long Island Listings', content: 'p9-socks', term: 'g-longislandlistings', members: 10000, at: '2026-12-08T11:35', week: 9, batch: 'b-261208-p9-socks', link: 'body' },
  d1091:  { post: 'First company photo', group: 'Everything Babylon', content: 'p6-crew', term: 'g-everythingbabylon', members: 6000, at: '2026-12-09T09:00', week: 9, batch: 'b-261209-p6-crew', link: 'body' },
  d1092:  { post: 'The socks photo', group: 'All things Valley Stream', content: 'p9-socks', term: 'g-allthingsvalleystream', members: 9000, at: '2026-12-09T09:45', week: 9, batch: 'b-261209-p9-socks', link: 'body' },
  d1093:  { post: 'Four generations in Suffolk', group: 'Northport - Open for Business', content: 'p7-generations', term: 'g-northportopenforbusiness', members: 9000, at: '2026-12-09T10:30', week: 9, batch: 'b-261209-p7-generations', link: 'body' },
  d1094:  { post: 'First company photo', group: 'Bayville chatter', content: 'p6-crew', term: 'g-bayvillechatter', members: 9000, at: '2026-12-09T11:15', week: 9, batch: 'b-261209-p6-crew', link: 'body' },
  d1095:  { post: 'The socks photo', group: 'Long island NY moms', content: 'p9-socks', term: 'g-longislandnymoms', members: 8000, at: '2026-12-09T12:00', week: 9, batch: 'b-261209-p9-socks', link: 'body' },
  d1096:  { post: 'As a father', group: 'We Are Freeport Strong, NY..', content: 'p8-asafather', term: 'g-wearefreeportstrongny', members: 7000, at: '2026-12-09T12:45', week: 9, batch: 'b-261209-p8-asafather', link: 'body' },
  d1097:  { post: 'The socks photo', group: 'Plainview Dads & Moms - Uncensored', content: 'p9-socks', term: 'g-plainviewdadsmomsuncenso', members: 7000, at: '2026-12-09T13:30', week: 9, batch: 'b-261209-p9-socks', link: 'body' },
  d1098:  { post: 'Four generations in Suffolk', group: 'Oceanside Stories NY', content: 'p7-generations', term: 'g-oceansidestoriesny', members: 6000, at: '2026-12-09T14:15', week: 9, batch: 'b-261209-p7-generations', link: 'body' },
  d1099:  { post: 'First company photo', group: 'EAST NORTHPORT MOMS AND DADS IN BUSINESS', content: 'p6-crew', term: 'g-eastnorthportmomsanddads', members: 6000, at: '2026-12-09T15:00', week: 9, batch: 'b-261209-p6-crew', link: 'body' },
  d1100:  { post: 'The socks photo', group: 'Merrick Moms', content: 'p9-socks', term: 'g-merrickmoms', members: 6000, at: '2026-12-09T15:45', week: 9, batch: 'b-261209-p9-socks', link: 'body' },
  d1101:  { post: 'As a father', group: 'East Rockaway, NY Community', content: 'p8-asafather', term: 'g-eastrockawaynycommunity', members: 5000, at: '2026-12-09T16:30', week: 9, batch: 'b-261209-p8-asafather', link: 'body' },
  d1102:  { post: 'First company photo', group: 'Seaford- Blades Talks Group', content: 'p6-crew', term: 'g-seafordbladestalksgroup', members: 5000, at: '2026-12-09T17:15', week: 9, batch: 'b-261209-p6-crew', link: 'body' },
  d1103:  { post: 'The socks photo', group: 'Wantagh Moms', content: 'p9-socks', term: 'g-wantaghmoms', members: 5000, at: '2026-12-09T18:00', week: 9, batch: 'b-261209-p9-socks', link: 'body' },
  d1104:  { post: 'As a father', group: 'East Meadow Moms', content: 'p8-asafather', term: 'g-eastmeadowmoms', members: 5000, at: '2026-12-09T18:45', week: 9, batch: 'b-261209-p8-asafather', link: 'body' },
  d1105:  { post: 'The socks photo', group: 'Hicksville Moms', content: 'p9-socks', term: 'g-hicksvillemoms', members: 4000, at: '2026-12-09T09:20', week: 9, batch: 'b-261209-p9-socks', link: 'body' },
  d1106:  { post: 'Four generations in Suffolk', group: 'Farmingdale Moms', content: 'p7-generations', term: 'g-farmingdalemoms', members: 4000, at: '2026-12-09T10:05', week: 9, batch: 'b-261209-p7-generations', link: 'body' },
  d1107:  { post: 'First company photo', group: 'Living in Franklin Square, LI', content: 'p6-crew', term: 'g-livinginfranklinsquareli', members: 3000, at: '2026-12-09T10:50', week: 9, batch: 'b-261209-p6-crew', link: 'body' },
  d1108:  { post: 'The socks photo', group: 'Elmont Strong Community', content: 'p9-socks', term: 'g-elmontstrongcommunity', members: 3000, at: '2026-12-09T11:35', week: 9, batch: 'b-261209-p9-socks', link: 'body' },
  d1109:  { post: 'As a father', group: 'WHAT\'S UP MONTAUK', content: 'p8-asafather', term: 'g-whatsupmontauk', members: 22000, at: '2026-12-10T09:00', week: 9, batch: 'b-261210-p8-asafather', link: 'body' },
  d1110:  { post: 'The socks photo', group: 'Shirley/Mastic/Mastic Beach/Manorville/Moriches Community Group', content: 'p9-socks', term: 'g-shirleymasticmasticbeach', members: 14000, at: '2026-12-10T09:45', week: 9, batch: 'b-261210-p9-socks', link: 'body' },
  d1111:  { post: 'Four generations in Suffolk', group: 'Long Island Mom’s and Dad’s', content: 'p7-generations', term: 'g-longislandmomsanddads', members: 48000, at: '2026-12-10T10:30', week: 9, batch: 'b-261210-p7-generations', link: 'body' },
  d1112:  { post: 'First company photo', group: 'Rockville Centre Moms', content: 'p6-crew', term: 'g-rockvillecentremoms', members: 3000, at: '2026-12-10T11:15', week: 9, batch: 'b-261210-p6-crew', link: 'body' },
  d1113:  { post: 'The socks photo', group: 'Huntington High School Alumni', content: 'p9-socks', term: 'g-huntingtonhighschoolalum', members: 2000, at: '2026-12-10T12:00', week: 9, batch: 'b-261210-p9-socks', link: 'body' },
  d1114:  { post: 'Four generations in Suffolk', group: 'Long Beach Uncensored (Where we don\'t get Butthurt)', content: 'p7-generations', term: 'g-longbeachuncensoredwhere', members: 2000, at: '2026-12-10T12:45', week: 9, batch: 'b-261210-p7-generations', link: 'body' },
  d1115:  { post: 'First company photo', group: 'Oceanside Community', content: 'p6-crew', term: 'g-oceansidecommunity', members: 2000, at: '2026-12-10T13:30', week: 9, batch: 'b-261210-p6-crew', link: 'body' },
  d1116:  { post: 'The socks photo', group: 'EAST YAPHANK/NORTH SHIRLEY COMMUNITY', content: 'p9-socks', term: 'g-eastyaphanknorthshirleyc', members: 1000, at: '2026-12-10T14:15', week: 9, batch: 'b-261210-p9-socks', link: 'body' },
  d1117:  { post: 'As a father', group: 'Westhampton Beach Community', content: 'p8-asafather', term: 'g-westhamptonbeachcommunit', members: 1000, at: '2026-12-10T15:00', week: 9, batch: 'b-261210-p8-asafather', link: 'body' },
  d1118:  { post: 'The socks photo', group: 'Im So Bellport', content: 'p9-socks', term: 'g-imsobellport', members: 1000, at: '2026-12-10T15:45', week: 9, batch: 'b-261210-p9-socks', link: 'body' },
  d1119:  { post: 'Four generations in Suffolk', group: 'Deer Park NY Community Group', content: 'p7-generations', term: 'g-deerparknycommunitygroup', members: 1000, at: '2026-12-10T16:30', week: 9, batch: 'b-261210-p7-generations', link: 'body' },
  d1120:  { post: 'First company photo', group: 'COMMACK MOMS & DADS', content: 'p6-crew', term: 'g-commackmomsdads', members: 1000, at: '2026-12-10T17:15', week: 9, batch: 'b-261210-p6-crew', link: 'body' },
  d1121:  { post: 'The socks photo', group: 'Bayport-Blue Point Uncensored', content: 'p9-socks', term: 'g-bayportbluepointuncensor', members: 1000, at: '2026-12-10T18:00', week: 9, batch: 'b-261210-p9-socks', link: 'body' },
  d1122:  { post: 'As a father', group: 'Amityville V.O.I.C.E.S.', content: 'p8-asafather', term: 'g-amityvillevoices', members: 1000, at: '2026-12-10T18:45', week: 9, batch: 'b-261210-p8-asafather', link: 'body' },
  d1123:  { post: 'The socks photo', group: 'Syosset', content: 'p9-socks', term: 'g-syosset', members: 1000, at: '2026-12-10T09:20', week: 9, batch: 'b-261210-p9-socks', link: 'body' },
  d1124:  { post: 'The socks photo', group: 'The Riverhead Township Side of Wading River', content: 'p9-socks', term: 'g-theriverheadtownshipside', members: 1000, at: '2026-12-10T10:05', week: 9, batch: 'b-261210-p9-socks', link: 'body' },
  d1125:  { post: 'First company photo', group: 'You really know you\'re from Huntington if...', content: 'p6-crew', term: 'g-youreallyknowyourefromhu', members: 1000, at: '2026-12-10T10:50', week: 9, batch: 'b-261210-p6-crew', link: 'body' },
  d1126:  { post: 'The socks photo', group: 'Brentwood Cares', content: 'p9-socks', term: 'g-brentwoodcares', members: 1000, at: '2026-12-10T11:35', week: 9, batch: 'b-261210-p9-socks', link: 'body' },
  d1127:  { post: 'Four generations in Suffolk', group: 'Center Moriches Community Posts', content: 'p7-generations', term: 'g-centermorichescommunityp', members: 10000, at: '2026-12-11T09:00', week: 10, batch: 'b-261211-p7-generations', link: 'body' },
  d1128:  { post: 'First company photo', group: 'Centereach , NY Community Group, Post Your Ad Here, Post Your Business Here', content: 'p6-crew', term: 'g-centereachnycommunitygro', members: 21000, at: '2026-12-11T09:45', week: 10, batch: 'b-261211-p6-crew', link: 'body' },
  d1129:  { post: 'The socks photo', group: 'East Patchogue Community', content: 'p9-socks', term: 'g-eastpatchoguecommunity', members: 29000, at: '2026-12-11T10:30', week: 10, batch: 'b-261211-p9-socks', link: 'body' },
  d1130:  { post: 'As a father', group: 'Everything Babylon', content: 'p8-asafather', term: 'g-everythingbabylon', members: 6000, at: '2026-12-11T11:15', week: 10, batch: 'b-261211-p8-asafather', link: 'body' },
  d1131:  { post: 'The socks photo', group: 'Lindenhurst Moms', content: 'p9-socks', term: 'g-lindenhurstmoms', members: 3000, at: '2026-12-11T12:00', week: 10, batch: 'b-261211-p9-socks', link: 'body' },
  d1132:  { post: 'Four generations in Suffolk', group: 'Mount Sinai Community', content: 'p7-generations', term: 'g-mountsinaicommunity', members: 2000, at: '2026-12-11T12:45', week: 10, batch: 'b-261211-p7-generations', link: 'body' },
  d1133:  { post: 'First company photo', group: 'LONG ISLAND MOMS', content: 'p6-crew', term: 'g-longislandmoms', members: 86000, at: '2026-12-11T13:30', week: 10, batch: 'b-261211-p6-crew', link: 'body' },
  d1134:  { post: 'The socks photo', group: 'Westhampton Beach Area Community LOCAL', content: 'p9-socks', term: 'g-westhamptonbeachareacomm', members: 4000, at: '2026-12-11T14:15', week: 10, batch: 'b-261211-p9-socks', link: 'body' },
  d1135:  { post: 'As a father', group: 'Selden Community-Post your Ads here', content: 'p8-asafather', term: 'g-seldencommunitypostyoura', members: 5000, at: '2026-12-11T15:00', week: 10, batch: 'b-261211-p8-asafather', link: 'body' },
  d1136:  { post: 'First company photo', group: 'Northport villagers, NY', content: 'p6-crew', term: 'g-northportvillagersny', members: 1000, at: '2026-12-11T15:45', week: 10, batch: 'b-261211-p6-crew', link: 'body' },
  d1137:  { post: 'The socks photo', group: 'Life Time Syosset In The know', content: 'p9-socks', term: 'g-lifetimesyossetintheknow', members: 1000, at: '2026-12-11T16:30', week: 10, batch: 'b-261211-p9-socks', link: 'body' },
  d1138:  { post: 'As a father', group: 'WESTHAMPTON BEACH FRIENDS AND NEIGHBORS', content: 'p8-asafather', term: 'g-westhamptonbeachfriendsa', members: 1000, at: '2026-12-11T17:15', week: 10, batch: 'b-261211-p8-asafather', link: 'body' },
  d1139:  { post: 'The socks photo', group: 'East Quogue Community News', content: 'p9-socks', term: 'g-eastquoguecommunitynews', members: 1000, at: '2026-12-11T18:00', week: 10, batch: 'b-261211-p9-socks', link: 'body' },
  d1140:  { post: 'Four generations in Suffolk', group: 'Huntington NY', content: 'p7-generations', term: 'g-huntingtonny', members: 1000, at: '2026-12-11T18:45', week: 10, batch: 'b-261211-p7-generations', link: 'body' },
  d1141:  { post: 'First company photo', group: 'Shelter Island', content: 'p6-crew', term: 'g-shelterisland', members: 1000, at: '2026-12-11T09:20', week: 10, batch: 'b-261211-p6-crew', link: 'body' },
  d1142:  { post: 'The socks photo', group: 'local businesses East Meadow', content: 'p9-socks', term: 'g-localbusinesseseastmeado', members: 1000, at: '2026-12-11T10:05', week: 10, batch: 'b-261211-p9-socks', link: 'body' },
  d1143:  { post: 'As a father', group: 'The Huntington High School Rock', content: 'p8-asafather', term: 'g-thehuntingtonhighschoolr', members: 990, at: '2026-12-11T10:50', week: 10, batch: 'b-261211-p8-asafather', link: 'body' },
  d1144:  { post: 'The socks photo', group: 'bayport Neighborhood community', content: 'p9-socks', term: 'g-bayportneighborhoodcommu', members: 979, at: '2026-12-11T11:35', week: 10, batch: 'b-261211-p9-socks', link: 'body' },
  d1145:  { post: 'Four generations in Suffolk', group: 'Kings park “ community” NO BS', content: 'p7-generations', term: 'g-kingsparkcommunitynobs', members: 867, at: '2026-12-11T12:20', week: 10, batch: 'b-261211-p7-generations', link: 'body' },
  d1146:  { post: 'First company photo', group: 'East Islip neighborhood & town watch', content: 'p6-crew', term: 'g-eastislipneighborhoodtow', members: 809, at: '2026-12-11T13:05', week: 10, batch: 'b-261211-p6-crew', link: 'body' },
  d1147:  { post: 'The socks photo', group: 'Hampton Bays Group', content: 'p9-socks', term: 'g-hamptonbaysgroup', members: 754, at: '2026-12-11T13:50', week: 10, batch: 'b-261211-p9-socks', link: 'body' },
  d1148:  { post: 'Four generations in Suffolk', group: 'West Babylon Mom\'s', content: 'p7-generations', term: 'g-westbabylonmoms', members: 655, at: '2026-12-11T14:35', week: 10, batch: 'b-261211-p7-generations', link: 'body' },
  d1149:  { post: 'First company photo', group: 'Shoreham/Wading River Friends', content: 'p6-crew', term: 'g-shorehamwadingriverfrien', members: 543, at: '2026-12-11T15:20', week: 10, batch: 'b-261211-p6-crew', link: 'body' },
  d1150:  { post: 'The socks photo', group: 'Strathmore Court Residents - Coram, NY', content: 'p9-socks', term: 'g-strathmorecourtresidents', members: 499, at: '2026-12-11T16:05', week: 10, batch: 'b-261211-p9-socks', link: 'body' },
  d1151:  { post: 'As a father', group: 'Nesconset Neighbors United', content: 'p8-asafather', term: 'g-nesconsetneighborsunited', members: 277, at: '2026-12-11T16:50', week: 10, batch: 'b-261211-p8-asafather', link: 'body' },
  d1152:  { post: 'The socks photo', group: 'Brightwaters/Bay Shore Community Uncensored', content: 'p9-socks', term: 'g-brightwatersbayshorecomm', members: 6000, at: '2026-12-12T09:00', week: 10, batch: 'b-261212-p9-socks', link: 'body' },
  d1153:  { post: 'Four generations in Suffolk', group: 'Wantagh Mammas', content: 'p7-generations', term: 'g-wantaghmammas', members: 18000, at: '2026-12-12T09:45', week: 10, batch: 'b-261212-p7-generations', link: 'body' },
  d1154:  { post: 'First company photo', group: 'Glen Head-Glenwood-Sea Cliff-Brookville-Greenvale-Roslyn Harbor Neighbors', content: 'p6-crew', term: 'g-glenheadglenwoodseacliff', members: 12000, at: '2026-12-12T10:30', week: 10, batch: 'b-261212-p6-crew', link: 'body' },
  d1155:  { post: 'The socks photo', group: 'North Fork Classifieds', content: 'p9-socks', term: 'g-northforkclassifieds', members: 9000, at: '2026-12-12T11:15', week: 10, batch: 'b-261212-p9-socks', link: 'body' },
  d1156:  { post: 'As a father', group: 'East Islip Parents', content: 'p8-asafather', term: 'g-eastislipparents', members: 6000, at: '2026-12-12T12:00', week: 10, batch: 'b-261212-p8-asafather', link: 'body' },
  d1157:  { post: 'The socks photo', group: 'Farmingville Community Page', content: 'p9-socks', term: 'g-farmingvillecommunitypag', members: 4000, at: '2026-12-12T12:45', week: 10, batch: 'b-261212-p9-socks', link: 'body' },
  d1158:  { post: 'The socks photo', group: 'Northport Village, NY', content: 'p9-socks', term: 'g-northportvillageny', members: 31000, at: '2026-12-12T13:30', week: 10, batch: 'b-261212-p9-socks', link: 'body' },
  d1159:  { post: 'First company photo', group: 'Center Moriches Buy and Sell', content: 'p6-crew', term: 'g-centermorichesbuyandsell', members: 15000, at: '2026-12-12T14:15', week: 10, batch: 'b-261212-p6-crew', link: 'body' },
  d1160:  { post: 'The socks photo', group: 'Deer Park NY Community Page', content: 'p9-socks', term: 'g-deerparknycommunitypage', members: 13000, at: '2026-12-12T15:00', week: 10, batch: 'b-261212-p9-socks', link: 'body' },
  d1162:  { post: 'First company photo', group: 'Eyes on Lindy', content: 'p6-crew', term: 'g-eyesonlindy', members: 12000, at: '2026-12-12T16:30', week: 10, batch: 'b-261212-p6-crew', link: 'body' },
  d1163:  { post: 'The socks photo', group: 'Hampton Bays Bulletin Board (NOT buy and sell)', content: 'p9-socks', term: 'g-hamptonbaysbulletinboard', members: 11000, at: '2026-12-12T17:15', week: 10, batch: 'b-261212-p9-socks', link: 'body' },
  d1164:  { post: 'As a father', group: 'MT. SINAI/MILLER PLACE COMMUNITY BUSINESS', content: 'p8-asafather', term: 'g-mtsinaimillerplacecommun', members: 9000, at: '2026-12-12T18:00', week: 10, batch: 'b-261212-p8-asafather', link: 'body' },
  d1165:  { post: 'The socks photo', group: 'Lindenhurst, NY - Events around town', content: 'p9-socks', term: 'g-lindenhurstnyeventsaroun', members: 8000, at: '2026-12-12T18:45', week: 10, batch: 'b-261212-p9-socks', link: 'body' },
  d1166:  { post: 'Four generations in Suffolk', group: 'Parents of Huntington', content: 'p7-generations', term: 'g-parentsofhuntington', members: 7000, at: '2026-12-12T09:20', week: 10, batch: 'b-261212-p7-generations', link: 'body' },
  d1167:  { post: 'First company photo', group: 'Babylon Village Community Discussion', content: 'p6-crew', term: 'g-babylonvillagecommunityd', members: 7000, at: '2026-12-12T10:05', week: 10, batch: 'b-261212-p6-crew', link: 'body' },
  d1168:  { post: 'The socks photo', group: 'Sayville Community', content: 'p9-socks', term: 'g-sayvillecommunity', members: 5000, at: '2026-12-12T10:50', week: 10, batch: 'b-261212-p9-socks', link: 'body' },
  d1169:  { post: 'As a father', group: 'Islip Town New York Community', content: 'p8-asafather', term: 'g-isliptownnewyorkcommunit', members: 5000, at: '2026-12-12T11:35', week: 10, batch: 'b-261212-p8-asafather', link: 'body' },
  d1170:  { post: 'First company photo', group: 'Sayville Moms and Dads', content: 'p6-crew', term: 'g-sayvillemomsanddads', members: 4000, at: '2026-12-12T12:20', week: 10, batch: 'b-261212-p6-crew', link: 'body' },
  d1171:  { post: 'The socks photo', group: 'Wading River Shoreham Local Businesses', content: 'p9-socks', term: 'g-wadingrivershorehamlocal', members: 4000, at: '2026-12-12T13:05', week: 10, batch: 'b-261212-p9-socks', link: 'body' },
  d1172:  { post: 'As a father', group: 'Three Village Local', content: 'p8-asafather', term: 'g-threevillagelocal', members: 4000, at: '2026-12-12T13:50', week: 10, batch: 'b-261212-p8-asafather', link: 'body' },
  d1173:  { post: 'The socks photo', group: 'East Islip NY Uncensored', content: 'p9-socks', term: 'g-eastislipnyuncensored', members: 4000, at: '2026-12-12T14:35', week: 10, batch: 'b-261212-p9-socks', link: 'body' },
  d1174:  { post: 'Four generations in Suffolk', group: 'Babylon Village uncensored', content: 'p7-generations', term: 'g-babylonvillageuncensored', members: 3000, at: '2026-12-12T15:20', week: 10, batch: 'b-261212-p7-generations', link: 'body' },
  d1175:  { post: 'First company photo', group: 'Mastic Beach, NY: Support Your Neighbors!', content: 'p6-crew', term: 'g-masticbeachnysupportyour', members: 3000, at: '2026-12-12T16:05', week: 10, batch: 'b-261212-p6-crew', link: 'body' },
  d1176:  { post: 'The socks photo', group: 'Centerport & Greenlawn Businesses Residents News & Events', content: 'p9-socks', term: 'g-centerportgreenlawnbusin', members: 3000, at: '2026-12-12T16:50', week: 10, batch: 'b-261212-p9-socks', link: 'body' },
  d1177:  { post: 'As a father', group: 'WHAT\'S UP MONTAUK', content: 'p8-asafather', term: 'g-whatsupmontauk', members: 22000, at: '2026-12-13T09:00', week: 10, batch: 'b-261213-p8-asafather', link: 'body' },
  d1178:  { post: 'The socks photo', group: 'Shirley/Mastic/Mastic Beach/Manorville/Moriches Community Group', content: 'p9-socks', term: 'g-shirleymasticmasticbeach', members: 14000, at: '2026-12-13T09:45', week: 10, batch: 'b-261213-p9-socks', link: 'body' },
  d1179:  { post: 'The socks photo', group: 'Long Island Mom’s and Dad’s', content: 'p9-socks', term: 'g-longislandmomsanddads', members: 48000, at: '2026-12-13T10:30', week: 10, batch: 'b-261213-p9-socks', link: 'body' },
  d1180:  { post: 'First company photo', group: 'Mom Life Long Island', content: 'p6-crew', term: 'g-momlifelongisland', members: 40000, at: '2026-12-13T11:15', week: 10, batch: 'b-261213-p6-crew', link: 'body' },
  d1181:  { post: 'The socks photo', group: 'THE ORIGINAL Islip This & That', content: 'p9-socks', term: 'g-theoriginalislipthisthat', members: 11000, at: '2026-12-13T12:00', week: 10, batch: 'b-261213-p9-socks', link: 'body' },
  d1182:  { post: 'Four generations in Suffolk', group: 'Town of Babylon group', content: 'p7-generations', term: 'g-townofbabylongroup', members: 31000, at: '2026-12-13T12:45', week: 10, batch: 'b-261213-p7-generations', link: 'body' },
  d1183:  { post: 'First company photo', group: 'Shirley/Mastics Community Group', content: 'p6-crew', term: 'g-shirleymasticscommunityg', members: 19000, at: '2026-12-13T13:30', week: 10, batch: 'b-261213-p6-crew', link: 'body' },
  d1184:  { post: 'The socks photo', group: 'Miller Place / Sound Beach Community', content: 'p9-socks', term: 'g-millerplacesoundbeachcom', members: 3000, at: '2026-12-13T14:15', week: 10, batch: 'b-261213-p9-socks', link: 'body' },
  d1185:  { post: 'As a father', group: 'Kings Park Moms and Dads', content: 'p8-asafather', term: 'g-kingsparkmomsanddads', members: 2000, at: '2026-12-13T15:00', week: 10, batch: 'b-261213-p8-asafather', link: 'body' },
  d1186:  { post: 'The socks photo', group: 'Miller Place Parents & Communities', content: 'p9-socks', term: 'g-millerplaceparentscommun', members: 2000, at: '2026-12-13T15:45', week: 10, batch: 'b-261213-p9-socks', link: 'body' },
  d1187:  { post: 'Four generations in Suffolk', group: 'Commack Connected', content: 'p7-generations', term: 'g-commackconnected', members: 1000, at: '2026-12-13T16:30', week: 10, batch: 'b-261213-p7-generations', link: 'comment' },
  d1188:  { post: 'First company photo', group: 'EAST MORICHES / EMO COMMUNITY….UNCENSORED', content: 'p6-crew', term: 'g-eastmorichesemocommunity', members: 1000, at: '2026-12-13T17:15', week: 10, batch: 'b-261213-p6-crew', link: 'body' },
  d1189:  { post: 'The socks photo', group: 'East Islip, N.Y. 11730', content: 'p9-socks', term: 'g-eastislipny11730', members: 6000, at: '2026-12-13T18:00', week: 10, batch: 'b-261213-p9-socks', link: 'body' },
  d1190:  { post: 'As a father', group: 'Sound Beach Neighbors', content: 'p8-asafather', term: 'g-soundbeachneighbors', members: 6000, at: '2026-12-13T18:45', week: 10, batch: 'b-261213-p8-asafather', link: 'body' },
  d1191:  { post: 'First company photo', group: 'Franklin Square, Garden City South and West Hempstead Uncut', content: 'p6-crew', term: 'g-franklinsquaregardencity', members: 6000, at: '2026-12-13T09:20', week: 10, batch: 'b-261213-p6-crew', link: 'body' },
  d1192:  { post: 'The socks photo', group: 'Moms and Dads of Massapequa', content: 'p9-socks', term: 'g-momsanddadsofmassapequa', members: 5000, at: '2026-12-13T10:05', week: 10, batch: 'b-261213-p9-socks', link: 'body' },
  d1193:  { post: 'As a father', group: 'Malverne News and Views', content: 'p8-asafather', term: 'g-malvernenewsandviews', members: 5000, at: '2026-12-13T10:50', week: 10, batch: 'b-261213-p8-asafather', link: 'body' },
  d1194:  { post: 'The socks photo', group: 'Huntington Small Businesses Matter', content: 'p9-socks', term: 'g-huntingtonsmallbusinesse', members: 4000, at: '2026-12-13T11:35', week: 10, batch: 'b-261213-p9-socks', link: 'body' },
  d1195:  { post: 'Four generations in Suffolk', group: 'Merrick Community Civic Association', content: 'p7-generations', term: 'g-merrickcommunitycivicass', members: 3000, at: '2026-12-13T12:20', week: 10, batch: 'b-261213-p7-generations', link: 'body' },
  d1196:  { post: 'First company photo', group: 'Bethpage long island official group', content: 'p6-crew', term: 'g-bethpagelongislandoffici', members: 3000, at: '2026-12-13T13:05', week: 10, batch: 'b-261213-p6-crew', link: 'body' },
  d1197:  { post: 'The socks photo', group: 'Bethpage Moms', content: 'p9-socks', term: 'g-bethpagemoms', members: 3000, at: '2026-12-13T13:50', week: 10, batch: 'b-261213-p9-socks', link: 'body' },
  d1198:  { post: 'As a father', group: 'Park Ridge Uncensored', content: 'p8-asafather', term: 'g-parkridgeuncensored', members: 2000, at: '2026-12-13T14:35', week: 10, batch: 'b-261213-p8-asafather', link: 'body' },
  d1199:  { post: 'The socks photo', group: 'Garden City Community Group, Inc.', content: 'p9-socks', term: 'g-gardencitycommunitygroup', members: 2000, at: '2026-12-13T15:20', week: 10, batch: 'b-261213-p9-socks', link: 'body' },
  d1200:  { post: 'Four generations in Suffolk', group: 'Riverhead/Flanders Community Group', content: 'p7-generations', term: 'g-riverheadflanderscommuni', members: 741, at: '2026-12-13T16:05', week: 10, batch: 'b-261213-p7-generations', link: 'body' },
  d1201:  { post: 'First company photo', group: 'Moriches Moms & Dads Community Group', content: 'p6-crew', term: 'g-morichesmomsdadscommunit', members: 528, at: '2026-12-13T16:50', week: 10, batch: 'b-261213-p6-crew', link: 'body' },
  d1202:  { post: 'The socks photo', group: 'Everything Babylon', content: 'p9-socks', term: 'g-everythingbabylon', members: 6000, at: '2026-12-14T09:00', week: 10, batch: 'b-261214-p9-socks', link: 'body' },
  d1203:  { post: 'Four generations in Suffolk', group: 'Sayville Community NY', content: 'p7-generations', term: 'g-sayvillecommunityny', members: 15000, at: '2026-12-14T09:45', week: 10, batch: 'b-261214-p7-generations', link: 'body' },
  d1204:  { post: 'First company photo', group: 'Port Jefferson Community NY', content: 'p6-crew', term: 'g-portjeffersoncommunityny', members: 4000, at: '2026-12-14T10:30', week: 10, batch: 'b-261214-p6-crew', link: 'body' },
  d1205:  { post: 'The socks photo', group: 'Westhampton Beach Area Community LOCAL', content: 'p9-socks', term: 'g-westhamptonbeachareacomm', members: 4000, at: '2026-12-14T11:15', week: 10, batch: 'b-261214-p9-socks', link: 'body' },
  d1206:  { post: 'As a father', group: 'Copiague Friends and Neighbors', content: 'p8-asafather', term: 'g-copiaguefriendsandneighb', members: 7000, at: '2026-12-14T12:00', week: 10, batch: 'b-261214-p8-asafather', link: 'body' },
  d1207:  { post: 'The socks photo', group: 'Massapequa Moms Group', content: 'p9-socks', term: 'g-massapequamomsgroup', members: 20000, at: '2026-12-14T12:45', week: 10, batch: 'b-261214-p9-socks', link: 'body' },
  d1208:  { post: 'Four generations in Suffolk', group: 'Patchogue Community NY', content: 'p7-generations', term: 'g-patchoguecommunityny', members: 13000, at: '2026-12-14T13:30', week: 10, batch: 'b-261214-p7-generations', link: 'body' },
  d1209:  { post: 'First company photo', group: 'Selden Community-Post your Ads here', content: 'p6-crew', term: 'g-seldencommunitypostyoura', members: 5000, at: '2026-12-14T14:15', week: 10, batch: 'b-261214-p6-crew', link: 'body' },
  d1210:  { post: 'The socks photo', group: 'Melville City Chat', content: 'p9-socks', term: 'g-melvillecitychat', members: 27000, at: '2026-12-14T15:00', week: 10, batch: 'b-261214-p9-socks', link: 'body' },
  d1211:  { post: 'As a father', group: 'Amityville NY', content: 'p8-asafather', term: 'g-amityvilleny', members: 125, at: '2026-12-14T15:45', week: 10, batch: 'b-261214-p8-asafather', link: 'body' },
  d1212:  { post: 'The socks photo', group: 'Smithtown moms group', content: 'p9-socks', term: 'g-smithtownmomsgroup', members: 66, at: '2026-12-14T16:30', week: 10, batch: 'b-261214-p9-socks', link: 'body' },
  d1213:  { post: 'The socks photo', group: 'Huntington High School Class of 1995', content: 'p9-socks', term: 'g-huntingtonhighschoolclas', members: 25, at: '2026-12-14T17:15', week: 10, batch: 'b-261214-p9-socks', link: 'body' },
  d1214:  { post: 'First company photo', group: 'Commack Parents', content: 'p6-crew', term: 'g-commackparents', members: 0, at: '2026-12-14T18:00', week: 10, batch: 'b-261214-p6-crew', link: 'body' },
  d1215:  { post: 'The socks photo', group: 'Huntington High School Alumni', content: 'p9-socks', term: 'g-huntingtonhighschoolalum', members: 0, at: '2026-12-14T18:45', week: 10, batch: 'b-261214-p9-socks', link: 'body' },
  d1216:  { post: 'Four generations in Suffolk', group: 'BRENTWOOD NY', content: 'p7-generations', term: 'g-brentwoodny', members: 0, at: '2026-12-14T09:20', week: 10, batch: 'b-261214-p7-generations', link: 'body' },
  d1217:  { post: 'First company photo', group: 'Franklin Square Moms', content: 'p6-crew', term: 'g-franklinsquaremoms', members: 0, at: '2026-12-14T10:05', week: 10, batch: 'b-261214-p6-crew', link: 'body' },
  d1221:  { post: 'Four generations in Suffolk', group: 'Oyster Bay Town Residents (Long Island, NY)', content: 'p7-generations', term: 'g-oysterbaytownresidentslo', members: 0, at: '2026-12-14T13:05', week: 10, batch: 'b-261214-p7-generations', link: 'body' },
  d1223:  { post: 'The socks photo', group: 'THE LONG ISLAND GROUP', content: 'p9-socks', term: 'g-thelongislandgroup', members: 0, at: '2026-12-14T14:35', week: 10, batch: 'b-261214-p9-socks', link: 'body' },
  d1224:  { post: 'As a father', group: 'Bohemia’s Small Businesses', content: 'p8-asafather', term: 'g-bohemiassmallbusinesses', members: 0, at: '2026-12-14T15:20', week: 10, batch: 'b-261214-p8-asafather', link: 'body' },
  d1225:  { post: 'First company photo', group: 'Growing up in Central Islip New York', content: 'p6-crew', term: 'g-growingupincentralislipn', members: 0, at: '2026-12-14T16:05', week: 10, batch: 'b-261214-p6-crew', link: 'body' },
  d1226:  { post: 'The socks photo', group: 'The Businesses Of West Islip', content: 'p9-socks', term: 'g-thebusinessesofwestislip', members: 0, at: '2026-12-14T16:50', week: 10, batch: 'b-261214-p9-socks', link: 'body' },
  d1227:  { post: 'As a father', group: 'Suffolk County NY - buy, sell, exchange', content: 'p8-asafather', term: 'g-suffolkcountynybuysellex', members: 0, at: '2026-12-15T09:00', week: 10, batch: 'b-261215-p8-asafather', link: 'body' },
  d1228:  { post: 'The socks photo', group: 'Suffolk County Sell Your Stuff', content: 'p9-socks', term: 'g-suffolkcountysellyourstu', members: 0, at: '2026-12-15T09:45', week: 10, batch: 'b-261215-p9-socks', link: 'body' },
  d1229:  { post: 'Four generations in Suffolk', group: 'Suffolk County Small Business', content: 'p7-generations', term: 'g-suffolkcountysmallbusine', members: 0, at: '2026-12-15T10:30', week: 10, batch: 'b-261215-p7-generations', link: 'body' },
  d1230:  { post: 'First company photo', group: 'Suffolk Long Island Community: Aiding Local Business/Services(NY)', content: 'p6-crew', term: 'g-suffolklongislandcommuni', members: 0, at: '2026-12-15T11:15', week: 10, batch: 'b-261215-p6-crew', link: 'body' },
  d1231:  { post: 'The socks photo', group: 'Long Island & Metro North', content: 'p9-socks', term: 'g-longislandmetronorth', members: 0, at: '2026-12-15T12:00', week: 10, batch: 'b-261215-p9-socks', link: 'body' },
  d1232:  { post: 'As a father', group: 'Nassau County LI Small Business', content: 'p8-asafather', term: 'g-nassaucountylismallbusin', members: 0, at: '2026-12-15T12:45', week: 10, batch: 'b-261215-p8-asafather', link: 'body' },
  d1233:  { post: 'The socks photo', group: 'Long Island Small Business Owners', content: 'p9-socks', term: 'g-longislandsmallbusinesso', members: 0, at: '2026-12-15T13:30', week: 10, batch: 'b-261215-p9-socks', link: 'body' },
  d1234:  { post: 'The socks photo', group: 'LONG ISLAND HOME IMPROVEMENT RECOMMENDATIONS', content: 'p9-socks', term: 'g-longislandhomeimprovemen', members: 0, at: '2026-12-15T14:15', week: 10, batch: 'b-261215-p9-socks', link: 'body' },
  d1235:  { post: 'First company photo', group: 'Long Island\'s Mom & Pop Business Advertising Group', content: 'p6-crew', term: 'g-longislandsmompopbusines', members: 0, at: '2026-12-15T15:00', week: 10, batch: 'b-261215-p6-crew', link: 'body' },
  d1236:  { post: 'The socks photo', group: 'Supporting Long Island Small Business Owners', content: 'p9-socks', term: 'g-supportinglongislandsmal', members: 0, at: '2026-12-15T15:45', week: 10, batch: 'b-261215-p9-socks', link: 'body' },
  d1237:  { post: 'Four generations in Suffolk', group: 'Long Island Free Advertising', content: 'p7-generations', term: 'g-longislandfreeadvertisin', members: 0, at: '2026-12-15T16:30', week: 10, batch: 'b-261215-p7-generations', link: 'body' },
  d1238:  { post: 'First company photo', group: 'Long Island Business', content: 'p6-crew', term: 'g-longislandbusiness', members: 0, at: '2026-12-15T17:15', week: 10, batch: 'b-261215-p6-crew', link: 'body' },
  d1239:  { post: 'The socks photo', group: 'Long Island Moms & Business Owners', content: 'p9-socks', term: 'g-longislandmomsbusinessow', members: 0, at: '2026-12-15T18:00', week: 10, batch: 'b-261215-p9-socks', link: 'body' },
  d1240:  { post: 'As a father', group: 'Long Island/Suffolk Cnty Furniture & Home Decor Only', content: 'p8-asafather', term: 'g-longislandsuffolkcntyfur', members: 0, at: '2026-12-15T18:45', week: 10, batch: 'b-261215-p8-asafather', link: 'body' },
  d1241:  { post: 'The socks photo', group: 'Long Island Small Businesses', content: 'p9-socks', term: 'g-longislandsmallbusinesse', members: 0, at: '2026-12-15T09:20', week: 10, batch: 'b-261215-p9-socks', link: 'body' },
  d1242:  { post: 'Four generations in Suffolk', group: 'Promote Long Island (Nassau and Suffolk)', content: 'p7-generations', term: 'g-promotelongislandnassaua', members: 0, at: '2026-12-15T10:05', week: 10, batch: 'b-261215-p7-generations', link: 'body' },
  d1243:  { post: 'First company photo', group: 'Long Island Promote Your Local Business Page', content: 'p6-crew', term: 'g-longislandpromoteyourloc', members: 0, at: '2026-12-15T10:50', week: 10, batch: 'b-261215-p6-crew', link: 'body' },
  d1244:  { post: 'The socks photo', group: 'Long Island Small Business Owners', content: 'p9-socks', term: 'g-longislandsmallbusinesso', members: 0, at: '2026-12-15T11:35', week: 10, batch: 'b-261215-p9-socks', link: 'body' },
  d1245:  { post: 'As a father', group: 'Small Businesses of Long Island', content: 'p8-asafather', term: 'g-smallbusinessesoflongisl', members: 0, at: '2026-12-15T12:20', week: 10, batch: 'b-261215-p8-asafather', link: 'body' },
  d1246:  { post: 'First company photo', group: 'Long Island Sell/advertise ANYTHING Legal Only!!', content: 'p6-crew', term: 'g-longislandselladvertisea', members: 0, at: '2026-12-15T13:05', week: 10, batch: 'b-261215-p6-crew', link: 'body' },
  d1247:  { post: 'The socks photo', group: 'Long Island Services', content: 'p9-socks', term: 'g-longislandservices', members: 0, at: '2026-12-15T13:50', week: 10, batch: 'b-261215-p9-socks', link: 'body' },
  d1249:  { post: 'The socks photo', group: 'Lindenhurst Community Cares - Lindenhurst Community Coalition', content: 'p9-socks', term: 'g-lindenhurstcommunitycare', members: 0, at: '2026-12-15T15:20', week: 10, batch: 'b-261215-p9-socks', link: 'body' },
  d1250:  { post: 'Four generations in Suffolk', group: 'You know you are from Massapequa if.....', content: 'p7-generations', term: 'g-youknowyouarefrommassape', members: 0, at: '2026-12-15T16:05', week: 10, batch: 'b-261215-p7-generations', link: 'body' },
  d1251:  { post: 'First company photo', group: 'Islip News and Events', content: 'p6-crew', term: 'g-islipnewsandevents', members: 0, at: '2026-12-15T16:50', week: 10, batch: 'b-261215-p6-crew', link: 'body' },
  d1252:  { post: 'The socks photo', group: 'WHAT\'S UP MONTAUK', content: 'p9-socks', term: 'g-whatsupmontauk', members: 22000, at: '2026-12-16T09:00', week: 10, batch: 'b-261216-p9-socks', link: 'body' },
  d1253:  { post: 'As a father', group: 'Shirley/Mastic/Mastic Beach/Manorville/Moriches Community Group', content: 'p8-asafather', term: 'g-shirleymasticmasticbeach', members: 14000, at: '2026-12-16T09:45', week: 10, batch: 'b-261216-p8-asafather', link: 'body' },
  d1254:  { post: 'The socks photo', group: 'Long Island Mom’s and Dad’s', content: 'p9-socks', term: 'g-longislandmomsanddads', members: 48000, at: '2026-12-16T10:30', week: 10, batch: 'b-261216-p9-socks', link: 'body' },
  d1255:  { post: 'Four generations in Suffolk', group: 'Everything Babylon', content: 'p7-generations', term: 'g-everythingbabylon', members: 6000, at: '2026-12-16T11:15', week: 10, batch: 'b-261216-p7-generations', link: 'body' },
  d1256:  { post: 'First company photo', group: 'Ronkonkoma Neighborhood  Watch 11779', content: 'p6-crew', term: 'g-ronkonkomaneighborhoodwa', members: 0, at: '2026-12-16T12:00', week: 10, batch: 'b-261216-p6-crew', link: 'body' },
  d1258:  { post: 'As a father', group: 'Our Copiague Community', content: 'p8-asafather', term: 'g-ourcopiaguecommunity', members: 0, at: '2026-12-16T13:30', week: 10, batch: 'b-261216-p8-asafather', link: 'body' },
  d1259:  { post: 'First company photo', group: 'Farmingville Moms', content: 'p6-crew', term: 'g-farmingvillemoms', members: 0, at: '2026-12-16T14:15', week: 10, batch: 'b-261216-p6-crew', link: 'body' },
  d1261:  { post: 'As a father', group: 'Amityville-Copiague-Lindenhurst Community Group', content: 'p8-asafather', term: 'g-amityvillecopiaguelinden', members: 0, at: '2026-12-16T15:45', week: 10, batch: 'b-261216-p8-asafather', link: 'body' },
  d1262:  { post: 'The socks photo', group: 'Polish Town Civic Association Riverhead New York 11901', content: 'p9-socks', term: 'g-polishtowncivicassociati', members: 0, at: '2026-12-16T16:30', week: 10, batch: 'b-261216-p9-socks', link: 'body' },
  d1265:  { post: 'The socks photo', group: 'Copiague Moms', content: 'p9-socks', term: 'g-copiaguemoms', members: 0, at: '2026-12-16T18:45', week: 10, batch: 'b-261216-p9-socks', link: 'body' },
  d1266:  { post: 'As a father', group: 'Lindenhurst Community', content: 'p8-asafather', term: 'g-lindenhurstcommunity', members: 0, at: '2026-12-16T09:20', week: 10, batch: 'b-261216-p8-asafather', link: 'body' },
  d1267:  { post: 'The socks photo', group: 'Our Town: Deer Park NY 11729. 10 years on Facebook.🎉🎉🎉🎊🎊', content: 'p9-socks', term: 'g-ourtowndeerparkny1172910', members: 0, at: '2026-12-16T10:05', week: 10, batch: 'b-261216-p9-socks', link: 'body' },
  d1269:  { post: 'First company photo', group: 'Lindenhurst Village Moms', content: 'p6-crew', term: 'g-lindenhurstvillagemoms', members: 0, at: '2026-12-16T11:35', week: 10, batch: 'b-261216-p6-crew', link: 'body' },
  d1270:  { post: 'The socks photo', group: '~GROWING UP LONG ISLAND STYLE~', content: 'p9-socks', term: 'g-growinguplongislandstyle', members: 0, at: '2026-12-16T12:20', week: 10, batch: 'b-261216-p9-socks', link: 'body' },
  d1271:  { post: 'Four generations in Suffolk', group: 'Sound Beach Community', content: 'p7-generations', term: 'g-soundbeachcommunity', members: 0, at: '2026-12-16T13:05', week: 10, batch: 'b-261216-p7-generations', link: 'body' },
  d1272:  { post: 'First company photo', group: 'Mount Sinai Resident\'s Open Forum', content: 'p6-crew', term: 'g-mountsinairesidentsopenf', members: 0, at: '2026-12-16T13:50', week: 10, batch: 'b-261216-p6-crew', link: 'body' },
  d1273:  { post: 'The socks photo', group: 'Three Village & Port Jefferson Community', content: 'p9-socks', term: 'g-threevillageportjefferso', members: 0, at: '2026-12-16T14:35', week: 10, batch: 'b-261216-p9-socks', link: 'body' },
  d1274:  { post: 'As a father', group: 'Massapequa Market', content: 'p8-asafather', term: 'g-massapequamarket', members: 0, at: '2026-12-16T15:20', week: 10, batch: 'b-261216-p8-asafather', link: 'body' },
  d1275:  { post: 'The socks photo', group: 'Deer Park Community Concerns', content: 'p9-socks', term: 'g-deerparkcommunityconcern', members: 0, at: '2026-12-16T16:05', week: 10, batch: 'b-261216-p9-socks', link: 'body' },
  d1276:  { post: 'Four generations in Suffolk', group: 'Town of Islip This N That', content: 'p7-generations', term: 'g-townofislipthisnthat', members: 0, at: '2026-12-16T16:50', week: 10, batch: 'b-261216-p7-generations', link: 'body' },
  d1277:  { post: 'First company photo', group: 'Westhampton Beach Area Community LOCAL', content: 'p6-crew', term: 'g-westhamptonbeachareacomm', members: 4000, at: '2026-12-17T09:00', week: 10, batch: 'b-261217-p6-crew', link: 'body' },
  d1278:  { post: 'The socks photo', group: 'Selden Community-Post your Ads here', content: 'p9-socks', term: 'g-seldencommunitypostyoura', members: 5000, at: '2026-12-17T09:45', week: 10, batch: 'b-261217-p9-socks', link: 'body' },
  d1279:  { post: 'As a father', group: 'East Quogue News', content: 'p8-asafather', term: 'g-eastquoguenews', members: 0, at: '2026-12-17T10:30', week: 10, batch: 'b-261217-p8-asafather', link: 'body' },
  d1280:  { post: 'First company photo', group: 'Patchogue Medford Parents and Residents', content: 'p6-crew', term: 'g-patchoguemedfordparentsa', members: 0, at: '2026-12-17T11:15', week: 10, batch: 'b-261217-p6-crew', link: 'body' },
  d1281:  { post: 'The socks photo', group: 'Long Island Events & Things To Do', content: 'p9-socks', term: 'g-longislandeventsthingsto', members: 0, at: '2026-12-17T12:00', week: 10, batch: 'b-261217-p9-socks', link: 'body' },
  d1285:  { post: 'First company photo', group: 'Long Island Business Owners and Professionals Network Group', content: 'p6-crew', term: 'g-longislandbusinessowners', members: 0, at: '2026-12-17T15:00', week: 10, batch: 'b-261217-p6-crew', link: 'body' },
  d1286:  { post: 'The socks photo', group: 'long island ONLY advertise your business', content: 'p9-socks', term: 'g-longislandonlyadvertisey', members: 0, at: '2026-12-17T15:45', week: 10, batch: 'b-261217-p9-socks', link: 'body' },
  d1287:  { post: 'As a father', group: 'Long Island promote your business', content: 'p8-asafather', term: 'g-longislandpromoteyourbus', members: 0, at: '2026-12-17T16:30', week: 10, batch: 'b-261217-p8-asafather', link: 'body' },
  d1288:  { post: 'The socks photo', group: 'Fix & flip Long Island NY', content: 'p9-socks', term: 'g-fixfliplongislandny', members: 0, at: '2026-12-17T17:15', week: 10, batch: 'b-261217-p9-socks', link: 'body' },
  d1289:  { post: 'Four generations in Suffolk', group: 'What\'s Happening Lindenhurst?', content: 'p7-generations', term: 'g-whatshappeninglindenhurs', members: 0, at: '2026-12-17T18:00', week: 10, batch: 'b-261217-p7-generations', link: 'body' },
  d1290:  { post: 'First company photo', group: 'Lindenhurst moms', content: 'p6-crew', term: 'g-lindenhurstmoms', members: 0, at: '2026-12-17T18:45', week: 10, batch: 'b-261217-p6-crew', link: 'body' },
  d1291:  { post: 'The socks photo', group: 'Long Island Queens Events Business and Buy or Sell', content: 'p9-socks', term: 'g-longislandqueenseventsbu', members: 0, at: '2026-12-17T09:20', week: 10, batch: 'b-261217-p9-socks', link: 'body' },
  d1292:  { post: 'Four generations in Suffolk', group: 'Long Island Events', content: 'p7-generations', term: 'g-longislandevents', members: 0, at: '2026-12-17T10:05', week: 10, batch: 'b-261217-p7-generations', link: 'body' },
  d1293:  { post: 'First company photo', group: 'Long Island Live Events', content: 'p6-crew', term: 'g-longislandliveevents', members: 0, at: '2026-12-17T10:50', week: 10, batch: 'b-261217-p6-crew', link: 'body' },
  d1294:  { post: 'The socks photo', group: 'Long Island Events', content: 'p9-socks', term: 'g-longislandevents', members: 0, at: '2026-12-17T11:35', week: 10, batch: 'b-261217-p9-socks', link: 'body' },
  d1295:  { post: 'As a father', group: 'North Fork Parents', content: 'p8-asafather', term: 'g-northforkparents', members: 0, at: '2026-12-17T12:20', week: 10, batch: 'b-261217-p8-asafather', link: 'body' },
  d1296:  { post: 'The socks photo', group: 'Hicksville Moms', content: 'p9-socks', term: 'g-hicksvillemoms', members: 0, at: '2026-12-17T13:05', week: 10, batch: 'b-261217-p9-socks', link: 'body' },
  d1297:  { post: 'Four generations in Suffolk', group: 'Long Island Moms and dads group', content: 'p7-generations', term: 'g-longislandmomsanddadsgro', members: 40000, at: '2026-12-17T13:50', week: 10, batch: 'b-261217-p7-generations', link: 'body' },
  d1298:  { post: 'First company photo', group: 'Eastport, Manorville, Speonk, Center.East.Moriches  Community', content: 'p6-crew', term: 'g-eastportmanorvillespeonk', members: 35000, at: '2026-12-17T14:35', week: 10, batch: 'b-261217-p6-crew', link: 'body' },
  d1299:  { post: 'The socks photo', group: 'Kings Park Community', content: 'p9-socks', term: 'g-kingsparkcommunity', members: 28000, at: '2026-12-17T15:20', week: 10, batch: 'b-261217-p9-socks', link: 'body' },
  d1300:  { post: 'As a father', group: 'Dix Hills Moms', content: 'p8-asafather', term: 'g-dixhillsmoms', members: 23000, at: '2026-12-17T16:05', week: 10, batch: 'b-261217-p8-asafather', link: 'body' },
  d1301:  { post: 'The socks photo', group: 'Suffolk County Mom\'s', content: 'p9-socks', term: 'g-suffolkcountymoms', members: 21000, at: '2026-12-17T16:50', week: 10, batch: 'b-261217-p9-socks', link: 'body' },
  d1302:  { post: 'The socks photo', group: 'Three Village Dads', content: 'p9-socks', term: 'g-threevillagedads', members: 2000, at: '2026-12-18T09:00', week: 11, batch: 'b-261218-p9-socks', link: 'body' },
  d1303:  { post: 'First company photo', group: 'Port Jefferson, Setauket, Stony Brook & Mount Sinai Recommendations', content: 'p6-crew', term: 'g-portjeffersonsetauketsto', members: 6000, at: '2026-12-18T09:45', week: 11, batch: 'b-261218-p6-crew', link: 'body' },
  d1304:  { post: 'The socks photo', group: 'Seniors on Long Island', content: 'p9-socks', term: 'g-seniorsonlongisland', members: 32000, at: '2026-12-18T10:30', week: 11, batch: 'b-261218-p9-socks', link: 'body' },
  d1305:  { post: 'Four generations in Suffolk', group: 'Center Moriches Community Posts', content: 'p7-generations', term: 'g-centermorichescommunityp', members: 10000, at: '2026-12-18T11:15', week: 11, batch: 'b-261218-p7-generations', link: 'body' },
  d1306:  { post: 'First company photo', group: 'Massapequa Moms', content: 'p6-crew', term: 'g-massapequamoms', members: 11000, at: '2026-12-18T12:00', week: 11, batch: 'b-261218-p6-crew', link: 'body' },
  d1307:  { post: 'The socks photo', group: 'Centereach , NY Community Group, Post Your Ad Here, Post Your Business Here', content: 'p9-socks', term: 'g-centereachnycommunitygro', members: 21000, at: '2026-12-18T12:45', week: 11, batch: 'b-261218-p9-socks', link: 'body' },
  d1308:  { post: 'As a father', group: 'East Patchogue Community', content: 'p8-asafather', term: 'g-eastpatchoguecommunity', members: 29000, at: '2026-12-18T13:30', week: 11, batch: 'b-261218-p8-asafather', link: 'body' },
  d1309:  { post: 'The socks photo', group: 'Everything Babylon', content: 'p9-socks', term: 'g-everythingbabylon', members: 6000, at: '2026-12-18T14:15', week: 11, batch: 'b-261218-p9-socks', link: 'body' },
  d1310:  { post: 'Four generations in Suffolk', group: 'Bohemia. Ronkonkoma,Sayville, Oakdale And Surrounding Suffolk Communities', content: 'p7-generations', term: 'g-bohemiaronkonkomasayvill', members: 24000, at: '2026-12-18T15:00', week: 11, batch: 'b-261218-p7-generations', link: 'body' },
  d1311:  { post: 'First company photo', group: 'Lindenhurst Moms', content: 'p6-crew', term: 'g-lindenhurstmoms', members: 3000, at: '2026-12-18T15:45', week: 11, batch: 'b-261218-p6-crew', link: 'body' },
  d1312:  { post: 'The socks photo', group: 'Sachem Moms', content: 'p9-socks', term: 'g-sachemmoms', members: 5000, at: '2026-12-18T16:30', week: 11, batch: 'b-261218-p9-socks', link: 'body' },
  d1313:  { post: 'As a father', group: 'Mount Sinai Community', content: 'p8-asafather', term: 'g-mountsinaicommunity', members: 2000, at: '2026-12-18T17:15', week: 11, batch: 'b-261218-p8-asafather', link: 'body' },
  d1314:  { post: 'First company photo', group: 'Commack Moms', content: 'p6-crew', term: 'g-commackmoms', members: 0, at: '2026-12-18T18:00', week: 11, batch: 'b-261218-p6-crew', link: 'body' },
  d1315:  { post: 'The socks photo', group: 'Long Island, NY Business Owners', content: 'p9-socks', term: 'g-longislandnybusinessowne', members: 27000, at: '2026-12-18T18:45', week: 11, batch: 'b-261218-p9-socks', link: 'body' },
  d1316:  { post: 'As a father', group: 'LONG ISLAND MOMS', content: 'p8-asafather', term: 'g-longislandmoms', members: 86000, at: '2026-12-18T09:20', week: 11, batch: 'b-261218-p8-asafather', link: 'body' },
  d1317:  { post: 'The socks photo', group: 'East Moriches Community Posts', content: 'p9-socks', term: 'g-eastmorichescommunitypos', members: 20000, at: '2026-12-18T10:05', week: 11, batch: 'b-261218-p9-socks', link: 'body' },
  d1318:  { post: 'Four generations in Suffolk', group: 'Long Island Community & Neighbors', content: 'p7-generations', term: 'g-longislandcommunityneigh', members: 18000, at: '2026-12-18T10:50', week: 11, batch: 'b-261218-p7-generations', link: 'body' },
  d1319:  { post: 'First company photo', group: 'Patchogue Long Island NY', content: 'p6-crew', term: 'g-patchoguelongislandny', members: 17000, at: '2026-12-18T11:35', week: 11, batch: 'b-261218-p6-crew', link: 'body' },
  d1320:  { post: 'The socks photo', group: 'Neighbors of Quogue Westhampton Speonk Remsenburg Eastport Manorville', content: 'p9-socks', term: 'g-neighborsofquoguewestham', members: 14000, at: '2026-12-18T12:20', week: 11, batch: 'b-261218-p9-socks', link: 'body' },
  d1321:  { post: 'As a father', group: 'Lake Grove/Centereach Long Island NY', content: 'p8-asafather', term: 'g-lakegrovecentereachlongi', members: 14000, at: '2026-12-18T13:05', week: 11, batch: 'b-261218-p8-asafather', link: 'body' },
  d1322:  { post: 'The socks photo', group: 'Bethpage Long Island\'s Official Page', content: 'p9-socks', term: 'g-bethpagelongislandsoffic', members: 13000, at: '2026-12-18T13:50', week: 11, batch: 'b-261218-p9-socks', link: 'body' },
  d1323:  { post: 'The socks photo', group: 'Brentwood', content: 'p9-socks', term: 'g-brentwood', members: 12000, at: '2026-12-18T14:35', week: 11, batch: 'b-261218-p9-socks', link: 'body' },
  d1324:  { post: 'First company photo', group: 'Mastic, Shirley, Mastic beach our community page!', content: 'p6-crew', term: 'g-masticshirleymasticbeach', members: 12000, at: '2026-12-18T15:20', week: 11, batch: 'b-261218-p6-crew', link: 'body' },
  d1325:  { post: 'The socks photo', group: 'Smithtown Moms and Dads Uncensored', content: 'p9-socks', term: 'g-smithtownmomsanddadsunce', members: 12000, at: '2026-12-18T16:05', week: 11, batch: 'b-261218-p9-socks', link: 'body' },
  d1326:  { post: 'Four generations in Suffolk', group: 'What’s Happening East Meadow', content: 'p7-generations', term: 'g-whatshappeningeastmeadow', members: 11000, at: '2026-12-18T16:50', week: 11, batch: 'b-261218-p7-generations', link: 'body' },
  d1327:  { post: 'First company photo', group: 'Hampton Bays community', content: 'p6-crew', term: 'g-hamptonbayscommunity', members: 10000, at: '2026-12-18T17:35', week: 11, batch: 'b-261218-p6-crew', link: 'body' },
  d1328:  { post: 'The socks photo', group: 'Freeporters for Freeport', content: 'p9-socks', term: 'g-freeportersforfreeport', members: 10000, at: '2026-12-18T18:20', week: 11, batch: 'b-261218-p9-socks', link: 'body' },
  d1329:  { post: 'As a father', group: 'The People Of Lindenhurst', content: 'p8-asafather', term: 'g-thepeopleoflindenhurst', members: 9000, at: '2026-12-18T19:00', week: 11, batch: 'b-261218-p8-asafather', link: 'body' },
  d1330:  { post: 'The socks photo', group: 'Center Moriches Community News', content: 'p9-socks', term: 'g-centermorichescommunityn', members: 9000, at: '2026-12-18T09:35', week: 11, batch: 'b-261218-p9-socks', link: 'body' },
  d1331:  { post: 'Four generations in Suffolk', group: 'Huntington, New York', content: 'p7-generations', term: 'g-huntingtonnewyork', members: 8000, at: '2026-12-18T10:20', week: 11, batch: 'b-261218-p7-generations', link: 'body' },
  d1332:  { post: 'First company photo', group: 'Coram Community News', content: 'p6-crew', term: 'g-coramcommunitynews', members: 8000, at: '2026-12-18T11:05', week: 11, batch: 'b-261218-p6-crew', link: 'body' },
  d1333:  { post: 'The socks photo', group: 'Babylon Village Connection', content: 'p9-socks', term: 'g-babylonvillageconnection', members: 8000, at: '2026-12-18T11:50', week: 11, batch: 'b-261218-p9-socks', link: 'body' },
  d1334:  { post: 'As a father', group: 'Rocky Point & Local Surrounding Businesses/Organizations', content: 'p8-asafather', term: 'g-rockypointlocalsurroundi', members: 8000, at: '2026-12-18T12:35', week: 11, batch: 'b-261218-p8-asafather', link: 'body' },
  d1335:  { post: 'First company photo', group: 'Bayport Blue Point Community', content: 'p6-crew', term: 'g-bayportbluepointcommunit', members: 8000, at: '2026-12-18T13:20', week: 11, batch: 'b-261218-p6-crew', link: 'body' },
  d1336:  { post: 'The socks photo', group: 'Plainview Moms', content: 'p9-socks', term: 'g-plainviewmoms', members: 8000, at: '2026-12-18T14:05', week: 11, batch: 'b-261218-p9-socks', link: 'body' },
  d1337:  { post: 'As a father', group: 'WHAT\'S UP MONTAUK', content: 'p8-asafather', term: 'g-whatsupmontauk', members: 22000, at: '2026-12-19T09:00', week: 11, batch: 'b-261219-p8-asafather', link: 'body' },
  d1338:  { post: 'The socks photo', group: 'Shirley/Mastic/Mastic Beach/Manorville/Moriches Community Group', content: 'p9-socks', term: 'g-shirleymasticmasticbeach', members: 14000, at: '2026-12-19T09:45', week: 11, batch: 'b-261219-p9-socks', link: 'body' },
  d1339:  { post: 'Four generations in Suffolk', group: 'Long Island Mom’s and Dad’s', content: 'p7-generations', term: 'g-longislandmomsanddads', members: 48000, at: '2026-12-19T10:30', week: 11, batch: 'b-261219-p7-generations', link: 'body' },
  d1340:  { post: 'First company photo', group: 'Brightwaters/Bay Shore Community Uncensored', content: 'p6-crew', term: 'g-brightwatersbayshorecomm', members: 6000, at: '2026-12-19T11:15', week: 11, batch: 'b-261219-p6-crew', link: 'body' },
  d1341:  { post: 'The socks photo', group: 'Southampton Community Group', content: 'p9-socks', term: 'g-southamptoncommunitygrou', members: 101000, at: '2026-12-19T12:00', week: 11, batch: 'b-261219-p9-socks', link: 'body' },
  d1342:  { post: 'As a father', group: 'Melville Community Chat', content: 'p8-asafather', term: 'g-melvillecommunitychat', members: 40000, at: '2026-12-19T12:45', week: 11, batch: 'b-261219-p8-asafather', link: 'body' },
  d1343:  { post: 'The socks photo', group: 'East Islip Parents', content: 'p9-socks', term: 'g-eastislipparents', members: 6000, at: '2026-12-19T13:30', week: 11, batch: 'b-261219-p9-socks', link: 'body' },
  d1344:  { post: 'Four generations in Suffolk', group: 'Farmingville Community Page', content: 'p7-generations', term: 'g-farmingvillecommunitypag', members: 4000, at: '2026-12-19T14:15', week: 11, batch: 'b-261219-p7-generations', link: 'body' },
  d1345:  { post: 'First company photo', group: 'Huntington Matters Community Forum', content: 'p6-crew', term: 'g-huntingtonmatterscommuni', members: 62000, at: '2026-12-19T15:00', week: 11, batch: 'b-261219-p6-crew', link: 'body' },
  d1346:  { post: 'The socks photo', group: 'Northport Village, NY', content: 'p9-socks', term: 'g-northportvillageny', members: 31000, at: '2026-12-19T15:45', week: 11, batch: 'b-261219-p9-socks', link: 'body' },
  d1347:  { post: 'Four generations in Suffolk', group: 'Center Moriches Buy and Sell', content: 'p7-generations', term: 'g-centermorichesbuyandsell', members: 15000, at: '2026-12-19T16:30', week: 11, batch: 'b-261219-p7-generations', link: 'body' },
  d1348:  { post: 'First company photo', group: 'Deer Park NY Community Page', content: 'p6-crew', term: 'g-deerparknycommunitypage', members: 13000, at: '2026-12-19T17:15', week: 11, batch: 'b-261219-p6-crew', link: 'body' },
  d1350:  { post: 'As a father', group: 'Eyes on Lindy', content: 'p8-asafather', term: 'g-eyesonlindy', members: 12000, at: '2026-12-19T18:45', week: 11, batch: 'b-261219-p8-asafather', link: 'body' },
  d1351:  { post: 'The socks photo', group: 'Hampton Bays Bulletin Board (NOT buy and sell)', content: 'p9-socks', term: 'g-hamptonbaysbulletinboard', members: 11000, at: '2026-12-19T09:20', week: 11, batch: 'b-261219-p9-socks', link: 'body' },
  d1352:  { post: 'Four generations in Suffolk', group: 'MT. SINAI/MILLER PLACE COMMUNITY BUSINESS', content: 'p7-generations', term: 'g-mtsinaimillerplacecommun', members: 9000, at: '2026-12-19T10:05', week: 11, batch: 'b-261219-p7-generations', link: 'body' },
  d1353:  { post: 'First company photo', group: 'Lindenhurst, NY - Events around town', content: 'p6-crew', term: 'g-lindenhurstnyeventsaroun', members: 8000, at: '2026-12-19T10:50', week: 11, batch: 'b-261219-p6-crew', link: 'body' },
  d1354:  { post: 'The socks photo', group: 'Parents of Huntington', content: 'p9-socks', term: 'g-parentsofhuntington', members: 7000, at: '2026-12-19T11:35', week: 11, batch: 'b-261219-p9-socks', link: 'body' },
  d1355:  { post: 'As a father', group: 'Sayville Community', content: 'p8-asafather', term: 'g-sayvillecommunity', members: 5000, at: '2026-12-19T12:20', week: 11, batch: 'b-261219-p8-asafather', link: 'body' },
  d1356:  { post: 'The socks photo', group: 'Islip Town New York Community', content: 'p9-socks', term: 'g-isliptownnewyorkcommunit', members: 5000, at: '2026-12-19T13:05', week: 11, batch: 'b-261219-p9-socks', link: 'body' },
  d1357:  { post: 'The socks photo', group: 'Sayville Moms and Dads', content: 'p9-socks', term: 'g-sayvillemomsanddads', members: 4000, at: '2026-12-19T13:50', week: 11, batch: 'b-261219-p9-socks', link: 'body' },
  d1358:  { post: 'First company photo', group: 'Wading River Shoreham Local Businesses', content: 'p6-crew', term: 'g-wadingrivershorehamlocal', members: 4000, at: '2026-12-19T14:35', week: 11, batch: 'b-261219-p6-crew', link: 'body' },
  d1359:  { post: 'The socks photo', group: 'Three Village Local', content: 'p9-socks', term: 'g-threevillagelocal', members: 4000, at: '2026-12-19T15:20', week: 11, batch: 'b-261219-p9-socks', link: 'body' },
  d1360:  { post: 'Four generations in Suffolk', group: 'East Islip NY Uncensored', content: 'p7-generations', term: 'g-eastislipnyuncensored', members: 4000, at: '2026-12-19T16:05', week: 11, batch: 'b-261219-p7-generations', link: 'body' },
  d1361:  { post: 'First company photo', group: 'Babylon Village uncensored', content: 'p6-crew', term: 'g-babylonvillageuncensored', members: 3000, at: '2026-12-19T16:50', week: 11, batch: 'b-261219-p6-crew', link: 'body' },
  d1362:  { post: 'The socks photo', group: 'Mastic Beach, NY: Support Your Neighbors!', content: 'p9-socks', term: 'g-masticbeachnysupportyour', members: 3000, at: '2026-12-19T17:35', week: 11, batch: 'b-261219-p9-socks', link: 'body' },
  d1363:  { post: 'As a father', group: 'Centerport & Greenlawn Businesses Residents News & Events', content: 'p8-asafather', term: 'g-centerportgreenlawnbusin', members: 3000, at: '2026-12-19T18:20', week: 11, batch: 'b-261219-p8-asafather', link: 'body' },
  d1364:  { post: 'The socks photo', group: 'Commack Connected', content: 'p9-socks', term: 'g-commackconnected', members: 1000, at: '2026-12-19T19:00', week: 11, batch: 'b-261219-p9-socks', link: 'comment' },
  d1365:  { post: 'Four generations in Suffolk', group: 'Westhampton Beach Area Community LOCAL', content: 'p7-generations', term: 'g-westhamptonbeachareacomm', members: 4000, at: '2026-12-20T09:00', week: 11, batch: 'b-261220-p7-generations', link: 'body' },
  d1366:  { post: 'First company photo', group: 'Selden Community-Post your Ads here', content: 'p6-crew', term: 'g-seldencommunitypostyoura', members: 5000, at: '2026-12-20T09:45', week: 11, batch: 'b-261220-p6-crew', link: 'body' },
  d1367:  { post: 'The socks photo', group: 'Country Pointe Meadows Yaphank', content: 'p9-socks', term: 'g-countrypointemeadowsyaph', members: 398, at: '2026-12-20T10:30', week: 11, batch: 'b-261220-p9-socks', link: 'body' },
  d1368:  { post: 'As a father', group: 'Town of Babylon group', content: 'p8-asafather', term: 'g-townofbabylongroup', members: 31000, at: '2026-12-20T11:15', week: 11, batch: 'b-261220-p8-asafather', link: 'body' },
  d1369:  { post: 'First company photo', group: 'Shirley/Mastics Community Group', content: 'p6-crew', term: 'g-shirleymasticscommunityg', members: 19000, at: '2026-12-20T12:00', week: 11, batch: 'b-261220-p6-crew', link: 'body' },
  d1370:  { post: 'The socks photo', group: 'Miller Place / Sound Beach Community', content: 'p9-socks', term: 'g-millerplacesoundbeachcom', members: 3000, at: '2026-12-20T12:45', week: 11, batch: 'b-261220-p9-socks', link: 'body' },
  d1371:  { post: 'As a father', group: 'Kings Park Moms and Dads', content: 'p8-asafather', term: 'g-kingsparkmomsanddads', members: 2000, at: '2026-12-20T13:30', week: 11, batch: 'b-261220-p8-asafather', link: 'body' },
  d1372:  { post: 'The socks photo', group: 'Miller Place Parents & Communities', content: 'p9-socks', term: 'g-millerplaceparentscommun', members: 2000, at: '2026-12-20T14:15', week: 11, batch: 'b-261220-p9-socks', link: 'body' },
  d1373:  { post: 'Four generations in Suffolk', group: 'EAST MORICHES / EMO COMMUNITY….UNCENSORED', content: 'p7-generations', term: 'g-eastmorichesemocommunity', members: 1000, at: '2026-12-20T15:00', week: 11, batch: 'b-261220-p7-generations', link: 'body' },
  d1374:  { post: 'First company photo', group: 'Huntington Matters Community Forum', content: 'p6-crew', term: 'g-huntingtonmatterscommuni', members: 62000, at: '2026-12-20T15:45', week: 11, batch: 'b-261220-p6-crew', link: 'body' },
  d1375:  { post: 'The socks photo', group: 'Northport Village, NY', content: 'p9-socks', term: 'g-northportvillageny', members: 31000, at: '2026-12-20T16:30', week: 11, batch: 'b-261220-p9-socks', link: 'body' },
  d1376:  { post: 'As a father', group: 'Everything Babylon', content: 'p8-asafather', term: 'g-everythingbabylon', members: 6000, at: '2026-12-21T09:00', week: 11, batch: 'b-261221-p8-asafather', link: 'body' },
  d1377:  { post: 'The socks photo', group: 'Sayville Community NY', content: 'p9-socks', term: 'g-sayvillecommunityny', members: 15000, at: '2026-12-21T09:45', week: 11, batch: 'b-261221-p9-socks', link: 'body' },
  d1378:  { post: 'Four generations in Suffolk', group: 'Port Jefferson Community NY', content: 'p7-generations', term: 'g-portjeffersoncommunityny', members: 4000, at: '2026-12-21T10:30', week: 11, batch: 'b-261221-p7-generations', link: 'body' },
  d1379:  { post: 'First company photo', group: 'Commack Community Forum', content: 'p6-crew', term: 'g-commackcommunityforum', members: 6000, at: '2026-12-21T11:15', week: 11, batch: 'b-261221-p6-crew', link: 'body' },
  d1380:  { post: 'The socks photo', group: 'West Islip Community', content: 'p9-socks', term: 'g-westislipcommunity', members: 6000, at: '2026-12-21T12:00', week: 11, batch: 'b-261221-p9-socks', link: 'body' },
  d1381:  { post: 'Four generations in Suffolk', group: 'Copiague Friends and Neighbors', content: 'p7-generations', term: 'g-copiaguefriendsandneighb', members: 7000, at: '2026-12-21T12:45', week: 11, batch: 'b-261221-p7-generations', link: 'body' },
  d1382:  { post: 'First company photo', group: 'THREE VILLAGE', content: 'p6-crew', term: 'g-threevillage', members: 7000, at: '2026-12-21T13:30', week: 11, batch: 'b-261221-p6-crew', link: 'body' },
  d1383:  { post: 'The socks photo', group: 'Massapequa Moms Group', content: 'p9-socks', term: 'g-massapequamomsgroup', members: 20000, at: '2026-12-21T14:15', week: 11, batch: 'b-261221-p9-socks', link: 'body' },
  d1384:  { post: 'As a father', group: 'Patchogue Community NY', content: 'p8-asafather', term: 'g-patchoguecommunityny', members: 13000, at: '2026-12-21T15:00', week: 11, batch: 'b-261221-p8-asafather', link: 'body' },
  d1385:  { post: 'The socks photo', group: 'Levittown moms group', content: 'p9-socks', term: 'g-levittownmomsgroup', members: 10000, at: '2026-12-21T15:45', week: 11, batch: 'b-261221-p9-socks', link: 'body' },
  d1386:  { post: 'Four generations in Suffolk', group: 'Miller Place Community - The Towne Square', content: 'p7-generations', term: 'g-millerplacecommunitythet', members: 2000, at: '2026-12-21T16:30', week: 11, batch: 'b-261221-p7-generations', link: 'body' },
  d1387:  { post: 'First company photo', group: 'Patchogue/ East Patchogue Virtual Yard Sale', content: 'p6-crew', term: 'g-patchogueeastpatchoguevi', members: 26000, at: '2026-12-21T17:15', week: 11, batch: 'b-261221-p6-crew', link: 'body' },
  d1388:  { post: 'The socks photo', group: 'Bellmore/Merrick Uncensored', content: 'p9-socks', term: 'g-bellmoremerrickuncensore', members: 21000, at: '2026-12-21T18:00', week: 11, batch: 'b-261221-p9-socks', link: 'body' },
  d1389:  { post: 'As a father', group: 'Massapequa Matters', content: 'p8-asafather', term: 'g-massapequamatters', members: 19000, at: '2026-12-21T18:45', week: 11, batch: 'b-261221-p8-asafather', link: 'body' },
  d1390:  { post: 'The socks photo', group: 'Shirley and the Mastics. Our Town, Our Community, Our Home!', content: 'p9-socks', term: 'g-shirleyandthemasticsourt', members: 57000, at: '2026-12-21T09:20', week: 11, batch: 'b-261221-p9-socks', link: 'comment' },
  d1391:  { post: 'The socks photo', group: 'Deer Park Community', content: 'p9-socks', term: 'g-deerparkcommunity', members: 8000, at: '2026-12-21T10:05', week: 11, batch: 'b-261221-p9-socks', link: 'body' },
  d1392:  { post: 'First company photo', group: 'Franklin Square & Garden City South Business Community', content: 'p6-crew', term: 'g-franklinsquaregardencity', members: 8000, at: '2026-12-21T10:50', week: 11, batch: 'b-261221-p6-crew', link: 'body' },
  d1393:  { post: 'The socks photo', group: 'SHIRLEY - MASTIC’S - MORICHES - SMITH POINT', content: 'p9-socks', term: 'g-shirleymasticsmorichessm', members: 7000, at: '2026-12-21T11:35', week: 11, batch: 'b-261221-p9-socks', link: 'body' },
  d1394:  { post: 'Four generations in Suffolk', group: 'Holbrook Happenings', content: 'p7-generations', term: 'g-holbrookhappenings', members: 7000, at: '2026-12-21T12:20', week: 11, batch: 'b-261221-p7-generations', link: 'body' },
  d1395:  { post: 'First company photo', group: 'Let\'s Talk Village Of Greenport', content: 'p6-crew', term: 'g-letstalkvillageofgreenpo', members: 7000, at: '2026-12-21T13:05', week: 11, batch: 'b-261221-p6-crew', link: 'body' },
  d1396:  { post: 'The socks photo', group: 'North Babylon Community Group', content: 'p9-socks', term: 'g-northbabyloncommunitygro', members: 7000, at: '2026-12-21T13:50', week: 11, batch: 'b-261221-p9-socks', link: 'body' },
  d1397:  { post: 'As a father', group: 'Best of Hampton Bays, NY', content: 'p8-asafather', term: 'g-bestofhamptonbaysny', members: 7000, at: '2026-12-21T14:35', week: 11, batch: 'b-261221-p8-asafather', link: 'body' },
  d1398:  { post: 'The socks photo', group: 'Westbury Moms And Dads', content: 'p9-socks', term: 'g-westburymomsanddads', members: 7000, at: '2026-12-21T15:20', week: 11, batch: 'b-261221-p9-socks', link: 'body' },
  d1399:  { post: 'Four generations in Suffolk', group: 'Islip That & This', content: 'p7-generations', term: 'g-islipthatthis', members: 6000, at: '2026-12-21T16:05', week: 11, batch: 'b-261221-p7-generations', link: 'body' },
  d1400:  { post: 'First company photo', group: 'Wake Up Lake!', content: 'p6-crew', term: 'g-wakeuplake', members: 6000, at: '2026-12-21T16:50', week: 11, batch: 'b-261221-p6-crew', link: 'body' },
  d1401:  { post: 'The socks photo', group: 'Montauk Village', content: 'p9-socks', term: 'g-montaukvillage', members: 6000, at: '2026-12-21T17:35', week: 11, batch: 'b-261221-p9-socks', link: 'body' },
  d1402:  { post: 'As a father', group: 'The Other Deer Park NY Community Group!', content: 'p8-asafather', term: 'g-theotherdeerparknycommun', members: 5000, at: '2026-12-21T18:20', week: 11, batch: 'b-261221-p8-asafather', link: 'body' },
  d1403:  { post: 'First company photo', group: 'All things Port Jeff Village by the people in the Neighborhood', content: 'p6-crew', term: 'g-allthingsportjeffvillage', members: 5000, at: '2026-12-21T19:00', week: 11, batch: 'b-261221-p6-crew', link: 'body' },
  d1404:  { post: 'The socks photo', group: 'Mount Sinai-miller place community no rules', content: 'p9-socks', term: 'g-mountsinaimillerplacecom', members: 5000, at: '2026-12-21T09:35', week: 11, batch: 'b-261221-p9-socks', link: 'body' },
  d1405:  { post: 'As a father', group: 'lindenhurst dads and moms', content: 'p8-asafather', term: 'g-lindenhurstdadsandmoms', members: 5000, at: '2026-12-21T10:20', week: 11, batch: 'b-261221-p8-asafather', link: 'body' },
  d1406:  { post: 'The socks photo', group: 'West Islip Moms AND Dads', content: 'p9-socks', term: 'g-westislipmomsanddads', members: 5000, at: '2026-12-21T11:05', week: 11, batch: 'b-261221-p9-socks', link: 'body' },
  d1407:  { post: 'Four generations in Suffolk', group: 'Mastics/shirley Moriches Community Group', content: 'p7-generations', term: 'g-masticsshirleymorichesco', members: 5000, at: '2026-12-21T11:50', week: 11, batch: 'b-261221-p7-generations', link: 'body' },
  d1408:  { post: 'First company photo', group: 'Shirley, Mastic, Manorville, Middle Island, and Other Suffolk County Moms', content: 'p6-crew', term: 'g-shirleymasticmanorvillem', members: 5000, at: '2026-12-21T12:35', week: 11, batch: 'b-261221-p6-crew', link: 'body' },
  d1409:  { post: 'The socks photo', group: 'Babylon Advertising - Town of Babylon - Babylon, NY', content: 'p9-socks', term: 'g-babylonadvertisingtownof', members: 5000, at: '2026-12-21T13:20', week: 11, batch: 'b-261221-p9-socks', link: 'body' },
  d1410:  { post: 'As a father', group: 'North Lawrence Community', content: 'p8-asafather', term: 'g-northlawrencecommunity', members: 5000, at: '2026-12-21T14:05', week: 11, batch: 'b-261221-p8-asafather', link: 'body' },
  d1411:  { post: 'The socks photo', group: 'WHAT\'S UP MONTAUK', content: 'p9-socks', term: 'g-whatsupmontauk', members: 22000, at: '2026-12-22T09:00', week: 11, batch: 'b-261222-p9-socks', link: 'body' },
  d1412:  { post: 'The socks photo', group: 'Shirley/Mastic/Mastic Beach/Manorville/Moriches Community Group', content: 'p9-socks', term: 'g-shirleymasticmasticbeach', members: 14000, at: '2026-12-22T09:45', week: 11, batch: 'b-261222-p9-socks', link: 'body' },
  d1413:  { post: 'First company photo', group: 'Long Island Mom’s and Dad’s', content: 'p6-crew', term: 'g-longislandmomsanddads', members: 48000, at: '2026-12-22T10:30', week: 11, batch: 'b-261222-p6-crew', link: 'body' },
  d1414:  { post: 'The socks photo', group: 'Bay Ridge Talk', content: 'p9-socks', term: 'g-bayridgetalk', members: 33000, at: '2026-12-22T11:15', week: 11, batch: 'b-261222-p9-socks', link: 'body' },
  d1415:  { post: 'Four generations in Suffolk', group: 'Moms & Dads of New Hyde Park, Williston, Garden City, Roslyn, Mineola ...', content: 'p7-generations', term: 'g-momsdadsofnewhydeparkwil', members: 16000, at: '2026-12-22T12:00', week: 11, batch: 'b-261222-p7-generations', link: 'body' },
  d1416:  { post: 'First company photo', group: 'Holtsville Neighbors Yard Sale', content: 'p6-crew', term: 'g-holtsvilleneighborsyards', members: 16000, at: '2026-12-22T12:45', week: 11, batch: 'b-261222-p6-crew', link: 'body' },
  d1417:  { post: 'The socks photo', group: '🛍 WANTAGH MOMMAS MARKET', content: 'p9-socks', term: 'g-wantaghmommasmarket', members: 15000, at: '2026-12-22T13:30', week: 11, batch: 'b-261222-p9-socks', link: 'body' },
  d1418:  { post: 'As a father', group: 'Suffolk County Small Business', content: 'p8-asafather', term: 'g-suffolkcountysmallbusine', members: 15000, at: '2026-12-22T14:15', week: 11, batch: 'b-261222-p8-asafather', link: 'body' },
  d1419:  { post: 'The socks photo', group: 'Baby Boomer Growing Up in the 50\'s 60\'s & 70\'s in Valley Stream', content: 'p9-socks', term: 'g-babyboomergrowingupinthe', members: 12000, at: '2026-12-22T15:00', week: 11, batch: 'b-261222-p9-socks', link: 'body' },
  d1420:  { post: 'Four generations in Suffolk', group: 'The Glen Cove Community', content: 'p7-generations', term: 'g-theglencovecommunity', members: 10000, at: '2026-12-22T15:45', week: 11, batch: 'b-261222-p7-generations', link: 'body' },
  d1421:  { post: 'First company photo', group: 'Long Island Listings', content: 'p6-crew', term: 'g-longislandlistings', members: 10000, at: '2026-12-22T16:30', week: 11, batch: 'b-261222-p6-crew', link: 'body' },
  d1422:  { post: 'The socks photo', group: 'Long Island Moms | Things To Do, Events & Local Businesses', content: 'p9-socks', term: 'g-longislandmomsthingstodo', members: 9000, at: '2026-12-22T17:15', week: 11, batch: 'b-261222-p9-socks', link: 'body' },
  d1423:  { post: 'As a father', group: 'Going Local Long Island Community', content: 'p8-asafather', term: 'g-goinglocallongislandcomm', members: 8000, at: '2026-12-22T18:00', week: 11, batch: 'b-261222-p8-asafather', link: 'body' },
  d1424:  { post: 'First company photo', group: 'Smithtown NY community page', content: 'p6-crew', term: 'g-smithtownnycommunitypage', members: 4000, at: '2026-12-22T18:45', week: 11, batch: 'b-261222-p6-crew', link: 'body' },
  d1425:  { post: 'The socks photo', group: 'Unofficial Port Jefferson Village Hot Topics', content: 'p9-socks', term: 'g-unofficialportjeffersonv', members: 4000, at: '2026-12-22T09:20', week: 11, batch: 'b-261222-p9-socks', link: 'body' },
  d1426:  { post: 'As a father', group: 'Wyandanch Stand Up..', content: 'p8-asafather', term: 'g-wyandanchstandup', members: 4000, at: '2026-12-22T10:05', week: 11, batch: 'b-261222-p8-asafather', link: 'body' },
  d1427:  { post: 'The socks photo', group: 'What’s Happening in Hampton Bays', content: 'p9-socks', term: 'g-whatshappeninginhamptonb', members: 4000, at: '2026-12-22T10:50', week: 11, batch: 'b-261222-p9-socks', link: 'body' },
  d1428:  { post: 'Four generations in Suffolk', group: 'Lynbrook, NY Local Business Bulletin Board', content: 'p7-generations', term: 'g-lynbrooknylocalbusinessb', members: 4000, at: '2026-12-22T11:35', week: 11, batch: 'b-261222-p7-generations', link: 'body' },
  d1429:  { post: 'First company photo', group: 'Three Village and Port Jefferson Families', content: 'p6-crew', term: 'g-threevillageandportjeffe', members: 3000, at: '2026-12-22T12:20', week: 11, batch: 'b-261222-p6-crew', link: 'body' },
  d1430:  { post: 'The socks photo', group: 'Only In Copiague...', content: 'p9-socks', term: 'g-onlyincopiague', members: 3000, at: '2026-12-22T13:05', week: 11, batch: 'b-261222-p9-socks', link: 'body' },
  d1431:  { post: 'As a father', group: 'Growing up Copiague', content: 'p8-asafather', term: 'g-growingupcopiague', members: 3000, at: '2026-12-22T13:50', week: 11, batch: 'b-261222-p8-asafather', link: 'body' },
  d1432:  { post: 'The socks photo', group: 'You\'re probably from Sayville if......', content: 'p9-socks', term: 'g-youreprobablyfromsayvill', members: 3000, at: '2026-12-22T14:35', week: 11, batch: 'b-261222-p9-socks', link: 'body' },
  d1433:  { post: 'Four generations in Suffolk', group: 'Smithtown , St. James , Nesconset and Hauppauge - United We Stand', content: 'p7-generations', term: 'g-smithtownstjamesnesconse', members: 3000, at: '2026-12-22T15:20', week: 11, batch: 'b-261222-p7-generations', link: 'body' },
  d1434:  { post: 'First company photo', group: 'Brentwood Parents & Alumni (Brentwood, New York)', content: 'p6-crew', term: 'g-brentwoodparentsalumnibr', members: 3000, at: '2026-12-22T16:05', week: 11, batch: 'b-261222-p6-crew', link: 'body' },
  d1435:  { post: 'The socks photo', group: 'Mastic Beach Community Group', content: 'p9-socks', term: 'g-masticbeachcommunitygrou', members: 3000, at: '2026-12-22T16:50', week: 11, batch: 'b-261222-p9-socks', link: 'body' },
  d1436:  { post: 'Four generations in Suffolk', group: 'Huntington Nightlife, Long Island NY', content: 'p7-generations', term: 'g-huntingtonnightlifelongi', members: 3000, at: '2026-12-22T17:35', week: 11, batch: 'b-261222-p7-generations', link: 'body' },
  d1437:  { post: 'First company photo', group: 'Centereach | Lake Grove Community', content: 'p6-crew', term: 'g-centereachlakegrovecommu', members: 3000, at: '2026-12-22T18:20', week: 11, batch: 'b-261222-p6-crew', link: 'body' },
  d1438:  { post: 'The socks photo', group: 'West islip mom’s uncensored', content: 'p9-socks', term: 'g-westislipmomsuncensored', members: 3000, at: '2026-12-22T19:00', week: 11, batch: 'b-261222-p9-socks', link: 'body' },
  d1439:  { post: 'As a father', group: 'Center Moriches, NY', content: 'p8-asafather', term: 'g-centermorichesny', members: 2000, at: '2026-12-22T09:35', week: 11, batch: 'b-261222-p8-asafather', link: 'body' },
  d1440:  { post: 'The socks photo', group: 'You Know You Grew Up in Bayport-Blue Point When...', content: 'p9-socks', term: 'g-youknowyougrewupinbaypor', members: 2000, at: '2026-12-22T10:20', week: 11, batch: 'b-261222-p9-socks', link: 'body' },
  d1441:  { post: 'Four generations in Suffolk', group: 'You know you grew up in Greenport when...', content: 'p7-generations', term: 'g-youknowyougrewupingreenp', members: 2000, at: '2026-12-22T11:05', week: 11, batch: 'b-261222-p7-generations', link: 'body' },
  d1442:  { post: 'First company photo', group: 'Huntington Station Community Forum', content: 'p6-crew', term: 'g-huntingtonstationcommuni', members: 2000, at: '2026-12-22T11:50', week: 11, batch: 'b-261222-p6-crew', link: 'body' },
  d1443:  { post: 'The socks photo', group: 'Sayville Moms and Dads Uncensored', content: 'p9-socks', term: 'g-sayvillemomsanddadsuncen', members: 2000, at: '2026-12-22T12:35', week: 11, batch: 'b-261222-p9-socks', link: 'body' },
  d1444:  { post: 'As a father', group: 'Bonac - East Hampton - Southampton NY.', content: 'p8-asafather', term: 'g-bonaceasthamptonsouthamp', members: 2000, at: '2026-12-22T13:20', week: 11, batch: 'b-261222-p8-asafather', link: 'body' },
  d1445:  { post: 'The socks photo', group: 'Yaphank News', content: 'p9-socks', term: 'g-yaphanknews', members: 2000, at: '2026-12-22T14:05', week: 11, batch: 'b-261222-p9-socks', link: 'body' },
  d1446:  { post: 'The socks photo', group: 'Everything Babylon', content: 'p9-socks', term: 'g-everythingbabylon', members: 6000, at: '2026-12-23T09:00', week: 11, batch: 'b-261223-p9-socks', link: 'body' },
  d1447:  { post: 'First company photo', group: 'Westhampton Beach Area Community LOCAL', content: 'p6-crew', term: 'g-westhamptonbeachareacomm', members: 4000, at: '2026-12-23T09:45', week: 11, batch: 'b-261223-p6-crew', link: 'body' },
  d1448:  { post: 'The socks photo', group: 'Selden Community-Post your Ads here', content: 'p9-socks', term: 'g-seldencommunitypostyoura', members: 5000, at: '2026-12-23T10:30', week: 11, batch: 'b-261223-p9-socks', link: 'body' },
  d1449:  { post: 'Four generations in Suffolk', group: 'All things Valley Stream', content: 'p7-generations', term: 'g-allthingsvalleystream', members: 9000, at: '2026-12-23T11:15', week: 11, batch: 'b-261223-p7-generations', link: 'body' },
  d1450:  { post: 'First company photo', group: 'Bayville chatter', content: 'p6-crew', term: 'g-bayvillechatter', members: 9000, at: '2026-12-23T12:00', week: 11, batch: 'b-261223-p6-crew', link: 'body' },
  d1451:  { post: 'The socks photo', group: 'Long island NY moms', content: 'p9-socks', term: 'g-longislandnymoms', members: 8000, at: '2026-12-23T12:45', week: 11, batch: 'b-261223-p9-socks', link: 'body' },
  d1452:  { post: 'As a father', group: 'Rocky Point Friends & Rentals', content: 'p8-asafather', term: 'g-rockypointfriendsrentals', members: 10000, at: '2026-12-23T13:30', week: 11, batch: 'b-261223-p8-asafather', link: 'body' },
  d1453:  { post: 'The socks photo', group: 'Kings Park Downtown', content: 'p9-socks', term: 'g-kingsparkdowntown', members: 3000, at: '2026-12-23T14:15', week: 11, batch: 'b-261223-p9-socks', link: 'body' },
  d1454:  { post: 'Four generations in Suffolk', group: 'Lake Grove (NY) & Surrounding Areas Parents', content: 'p7-generations', term: 'g-lakegrovenysurroundingar', members: 2000, at: '2026-12-23T15:00', week: 11, batch: 'b-261223-p7-generations', link: 'body' },
  d1455:  { post: 'First company photo', group: 'Bay Shore Community Group', content: 'p6-crew', term: 'g-bayshorecommunitygroup', members: 2000, at: '2026-12-23T15:45', week: 11, batch: 'b-261223-p6-crew', link: 'body' },
  d1456:  { post: 'The socks photo', group: 'West Islip Dads', content: 'p9-socks', term: 'g-westislipdads', members: 2000, at: '2026-12-23T16:30', week: 11, batch: 'b-261223-p9-socks', link: 'body' },
  d1457:  { post: 'As a father', group: 'North Babylon Parents', content: 'p8-asafather', term: 'g-northbabylonparents', members: 2000, at: '2026-12-23T17:15', week: 11, batch: 'b-261223-p8-asafather', link: 'body' },
  d1458:  { post: 'First company photo', group: 'Smithtown Dads', content: 'p6-crew', term: 'g-smithtowndads', members: 2000, at: '2026-12-23T18:00', week: 11, batch: 'b-261223-p6-crew', link: 'body' },
  d1459:  { post: 'The socks photo', group: 'Huntington Long Island Past and Present', content: 'p9-socks', term: 'g-huntingtonlongislandpast', members: 2000, at: '2026-12-23T18:45', week: 11, batch: 'b-261223-p9-socks', link: 'body' },
  d1460:  { post: 'As a father', group: 'Brentwood Neighborhood', content: 'p8-asafather', term: 'g-brentwoodneighborhood', members: 2000, at: '2026-12-23T09:20', week: 11, batch: 'b-261223-p8-asafather', link: 'body' },
  d1461:  { post: 'The socks photo', group: 'South Shore Long Island Locals', content: 'p9-socks', term: 'g-southshorelongislandloca', members: 2000, at: '2026-12-23T10:05', week: 11, batch: 'b-261223-p9-socks', link: 'body' },
  d1462:  { post: 'Four generations in Suffolk', group: 'Riverhead Group', content: 'p7-generations', term: 'g-riverheadgroup', members: 2000, at: '2026-12-23T10:50', week: 11, batch: 'b-261223-p7-generations', link: 'body' },
  d1463:  { post: 'First company photo', group: 'North Amityville', content: 'p6-crew', term: 'g-northamityville', members: 1000, at: '2026-12-23T11:35', week: 11, batch: 'b-261223-p6-crew', link: 'body' },
  d1464:  { post: 'The socks photo', group: 'Holbrook Moms NY', content: 'p9-socks', term: 'g-holbrookmomsny', members: 1000, at: '2026-12-23T12:20', week: 11, batch: 'b-261223-p9-socks', link: 'body' },
  d1465:  { post: 'As a father', group: 'Babylon Village Uncensored', content: 'p8-asafather', term: 'g-babylonvillageuncensored', members: 0, at: '2026-12-23T13:05', week: 11, batch: 'b-261223-p8-asafather', link: 'body' },
  d1466:  { post: 'The socks photo', group: 'Smithtown Buy & Sell & Local Business', content: 'p9-socks', term: 'g-smithtownbuyselllocalbus', members: 0, at: '2026-12-23T13:50', week: 11, batch: 'b-261223-p9-socks', link: 'body' },
  d1467:  { post: 'The socks photo', group: 'Sayville Businesses', content: 'p9-socks', term: 'g-sayvillebusinesses', members: 0, at: '2026-12-23T14:35', week: 11, batch: 'b-261223-p9-socks', link: 'body' },
  d1468:  { post: 'First company photo', group: 'Bay Shore Moms', content: 'p6-crew', term: 'g-bayshoremoms', members: 0, at: '2026-12-23T15:20', week: 11, batch: 'b-261223-p6-crew', link: 'body' },
  d1469:  { post: 'The socks photo', group: 'Lake Ronkonkoma neighborhood & town watch', content: 'p9-socks', term: 'g-lakeronkonkomaneighborho', members: 0, at: '2026-12-23T16:05', week: 11, batch: 'b-261223-p9-socks', link: 'body' },
  d1470:  { post: 'Four generations in Suffolk', group: 'East Northport mom’s group', content: 'p7-generations', term: 'g-eastnorthportmomsgroup', members: 0, at: '2026-12-23T16:50', week: 11, batch: 'b-261223-p7-generations', link: 'body' },
  d1471:  { post: 'First company photo', group: 'Islip Community', content: 'p6-crew', term: 'g-islipcommunity', members: 0, at: '2026-12-23T17:35', week: 11, batch: 'b-261223-p6-crew', link: 'body' },
  d1472:  { post: 'The socks photo', group: 'Suffolk County Local Business/Service', content: 'p9-socks', term: 'g-suffolkcountylocalbusine', members: 0, at: '2026-12-23T18:20', week: 11, batch: 'b-261223-p9-socks', link: 'body' },
  d1473:  { post: 'As a father', group: 'Suffolk/Nassau Community', content: 'p8-asafather', term: 'g-suffolknassaucommunity', members: 0, at: '2026-12-23T19:00', week: 11, batch: 'b-261223-p8-asafather', link: 'body' },
  d1474:  { post: 'The socks photo', group: 'Long Island Locals', content: 'p9-socks', term: 'g-longislandlocals', members: 0, at: '2026-12-23T09:35', week: 11, batch: 'b-261223-p9-socks', link: 'body' },
  d1475:  { post: 'Four generations in Suffolk', group: 'Northport-East Northport Community Forum', content: 'p7-generations', term: 'g-northporteastnorthportco', members: 0, at: '2026-12-23T10:20', week: 11, batch: 'b-261223-p7-generations', link: 'body' },
  d1476:  { post: 'First company photo', group: 'Eastport Community Bulletin Board', content: 'p6-crew', term: 'g-eastportcommunitybulleti', members: 0, at: '2026-12-23T11:05', week: 11, batch: 'b-261223-p6-crew', link: 'body' },
  d1477:  { post: 'The socks photo', group: 'Eastport Peninsula Community Bulletin Board', content: 'p9-socks', term: 'g-eastportpeninsulacommuni', members: 0, at: '2026-12-23T11:50', week: 11, batch: 'b-261223-p9-socks', link: 'body' },
  d1478:  { post: 'As a father', group: 'Patchogue-Medford Community Uncensored', content: 'p8-asafather', term: 'g-patchoguemedfordcommunit', members: 0, at: '2026-12-23T12:35', week: 11, batch: 'b-261223-p8-asafather', link: 'body' },
  d1479:  { post: 'First company photo', group: 'Mastic Beach Uncensored', content: 'p6-crew', term: 'g-masticbeachuncensored', members: 0, at: '2026-12-23T13:20', week: 11, batch: 'b-261223-p6-crew', link: 'body' },
  d1480:  { post: 'The socks photo', group: 'We Are Freeport Strong, NY..', content: 'p9-socks', term: 'g-wearefreeportstrongny', members: 7000, at: '2026-12-23T14:05', week: 11, batch: 'b-261223-p9-socks', link: 'body' },
  d1481:  { post: 'First company photo', group: 'The OFFICIAL Patchogue-Medford Mom’s & Dad’s Group', content: 'p6-crew', term: 'g-theofficialpatchoguemedf', members: 6000, at: '2026-12-24T09:00', week: 11, batch: 'b-261224-p6-crew', link: 'body' },
  d1482:  { post: 'The socks photo', group: 'Plainview Dads & Moms - Uncensored', content: 'p9-socks', term: 'g-plainviewdadsmomsuncenso', members: 7000, at: '2026-12-24T09:45', week: 11, batch: 'b-261224-p9-socks', link: 'body' },
  d1483:  { post: 'Four generations in Suffolk', group: 'Oceanside Stories NY', content: 'p7-generations', term: 'g-oceansidestoriesny', members: 6000, at: '2026-12-24T10:30', week: 11, batch: 'b-261224-p7-generations', link: 'body' },
  d1484:  { post: 'First company photo', group: 'EAST NORTHPORT MOMS AND DADS IN BUSINESS', content: 'p6-crew', term: 'g-eastnorthportmomsanddads', members: 6000, at: '2026-12-24T11:15', week: 11, batch: 'b-261224-p6-crew', link: 'body' },
  d1485:  { post: 'The socks photo', group: 'Merrick Moms', content: 'p9-socks', term: 'g-merrickmoms', members: 6000, at: '2026-12-24T12:00', week: 11, batch: 'b-261224-p9-socks', link: 'body' },
  d1486:  { post: 'As a father', group: 'East Rockaway, NY Community', content: 'p8-asafather', term: 'g-eastrockawaynycommunity', members: 5000, at: '2026-12-24T09:20', week: 11, batch: 'b-261224-p8-asafather', link: 'body' },
  d1487:  { post: 'The socks photo', group: 'Seaford- Blades Talks Group', content: 'p9-socks', term: 'g-seafordbladestalksgroup', members: 5000, at: '2026-12-24T10:05', week: 11, batch: 'b-261224-p9-socks', link: 'body' },
  d1488:  { post: 'Four generations in Suffolk', group: 'Wantagh Moms', content: 'p7-generations', term: 'g-wantaghmoms', members: 5000, at: '2026-12-24T10:50', week: 11, batch: 'b-261224-p7-generations', link: 'body' },
  d1489:  { post: 'First company photo', group: 'WHAT\'S UP MONTAUK', content: 'p6-crew', term: 'g-whatsupmontauk', members: 22000, at: '2026-12-26T09:00', week: 12, batch: 'b-261226-p6-crew', link: 'body' },
  d1490:  { post: 'The socks photo', group: 'Shirley/Mastic/Mastic Beach/Manorville/Moriches Community Group', content: 'p9-socks', term: 'g-shirleymasticmasticbeach', members: 14000, at: '2026-12-26T09:45', week: 12, batch: 'b-261226-p9-socks', link: 'body' },
  d1491:  { post: 'Four generations in Suffolk', group: 'Long Island Mom’s and Dad’s', content: 'p7-generations', term: 'g-longislandmomsanddads', members: 48000, at: '2026-12-26T10:30', week: 12, batch: 'b-261226-p7-generations', link: 'body' },
  d1492:  { post: 'First company photo', group: 'East Patchogue Community', content: 'p6-crew', term: 'g-eastpatchoguecommunity', members: 29000, at: '2026-12-26T11:15', week: 12, batch: 'b-261226-p6-crew', link: 'body' },
  d1493:  { post: 'The socks photo', group: 'Mount Sinai Community', content: 'p9-socks', term: 'g-mountsinaicommunity', members: 2000, at: '2026-12-26T12:00', week: 12, batch: 'b-261226-p9-socks', link: 'body' },
  d1494:  { post: 'As a father', group: 'Westhampton Beach Area Community LOCAL', content: 'p8-asafather', term: 'g-westhamptonbeachareacomm', members: 4000, at: '2026-12-26T12:45', week: 12, batch: 'b-261226-p8-asafather', link: 'body' },
  d1495:  { post: 'The socks photo', group: 'Brightwaters/Bay Shore Community Uncensored', content: 'p9-socks', term: 'g-brightwatersbayshorecomm', members: 6000, at: '2026-12-26T13:30', week: 12, batch: 'b-261226-p9-socks', link: 'body' },
  d1496:  { post: 'Four generations in Suffolk', group: 'Selden Community-Post your Ads here', content: 'p7-generations', term: 'g-seldencommunitypostyoura', members: 5000, at: '2026-12-26T14:15', week: 12, batch: 'b-261226-p7-generations', link: 'body' },
  d1497:  { post: 'First company photo', group: 'Center Moriches Buy and Sell', content: 'p6-crew', term: 'g-centermorichesbuyandsell', members: 15000, at: '2026-12-26T15:00', week: 12, batch: 'b-261226-p6-crew', link: 'body' },
  d1498:  { post: 'The socks photo', group: 'Deer Park NY Community Page', content: 'p9-socks', term: 'g-deerparknycommunitypage', members: 13000, at: '2026-12-26T15:45', week: 12, batch: 'b-261226-p9-socks', link: 'body' },
  d1500:  { post: 'The socks photo', group: 'Eyes on Lindy', content: 'p9-socks', term: 'g-eyesonlindy', members: 12000, at: '2026-12-26T17:15', week: 12, batch: 'b-261226-p9-socks', link: 'body' },
  d1501:  { post: 'The socks photo', group: 'Hampton Bays Bulletin Board (NOT buy and sell)', content: 'p9-socks', term: 'g-hamptonbaysbulletinboard', members: 11000, at: '2026-12-26T18:00', week: 12, batch: 'b-261226-p9-socks', link: 'body' },
  d1502:  { post: 'First company photo', group: 'MT. SINAI/MILLER PLACE COMMUNITY BUSINESS', content: 'p6-crew', term: 'g-mtsinaimillerplacecommun', members: 9000, at: '2026-12-26T18:45', week: 12, batch: 'b-261226-p6-crew', link: 'body' },
  d1503:  { post: 'The socks photo', group: 'Lindenhurst, NY - Events around town', content: 'p9-socks', term: 'g-lindenhurstnyeventsaroun', members: 8000, at: '2026-12-26T09:20', week: 12, batch: 'b-261226-p9-socks', link: 'body' },
  d1504:  { post: 'Four generations in Suffolk', group: 'Parents of Huntington', content: 'p7-generations', term: 'g-parentsofhuntington', members: 7000, at: '2026-12-26T10:05', week: 12, batch: 'b-261226-p7-generations', link: 'body' },
  d1505:  { post: 'First company photo', group: 'Sayville Community', content: 'p6-crew', term: 'g-sayvillecommunity', members: 5000, at: '2026-12-26T10:50', week: 12, batch: 'b-261226-p6-crew', link: 'body' },
  d1506:  { post: 'The socks photo', group: 'Islip Town New York Community', content: 'p9-socks', term: 'g-isliptownnewyorkcommunit', members: 5000, at: '2026-12-26T11:35', week: 12, batch: 'b-261226-p9-socks', link: 'body' },
  d1507:  { post: 'As a father', group: 'Sayville Moms and Dads', content: 'p8-asafather', term: 'g-sayvillemomsanddads', members: 4000, at: '2026-12-26T12:20', week: 12, batch: 'b-261226-p8-asafather', link: 'body' },
  d1508:  { post: 'The socks photo', group: 'Wading River Shoreham Local Businesses', content: 'p9-socks', term: 'g-wadingrivershorehamlocal', members: 4000, at: '2026-12-26T13:05', week: 12, batch: 'b-261226-p9-socks', link: 'body' },
  d1509:  { post: 'Four generations in Suffolk', group: 'Three Village Local', content: 'p7-generations', term: 'g-threevillagelocal', members: 4000, at: '2026-12-26T13:50', week: 12, batch: 'b-261226-p7-generations', link: 'body' },
  d1510:  { post: 'First company photo', group: 'East Islip NY Uncensored', content: 'p6-crew', term: 'g-eastislipnyuncensored', members: 4000, at: '2026-12-26T14:35', week: 12, batch: 'b-261226-p6-crew', link: 'body' },
  d1511:  { post: 'The socks photo', group: 'Babylon Village uncensored', content: 'p9-socks', term: 'g-babylonvillageuncensored', members: 3000, at: '2026-12-26T15:20', week: 12, batch: 'b-261226-p9-socks', link: 'body' },
  d1512:  { post: 'As a father', group: 'Mastic Beach, NY: Support Your Neighbors!', content: 'p8-asafather', term: 'g-masticbeachnysupportyour', members: 3000, at: '2026-12-26T16:05', week: 12, batch: 'b-261226-p8-asafather', link: 'body' },
  d1513:  { post: 'First company photo', group: 'Centerport & Greenlawn Businesses Residents News & Events', content: 'p6-crew', term: 'g-centerportgreenlawnbusin', members: 3000, at: '2026-12-26T16:50', week: 12, batch: 'b-261226-p6-crew', link: 'body' },
  d1514:  { post: 'The socks photo', group: 'Commack Connected', content: 'p9-socks', term: 'g-commackconnected', members: 1000, at: '2026-12-26T17:35', week: 12, batch: 'b-261226-p9-socks', link: 'comment' },
  d1515:  { post: 'As a father', group: 'Huntington Matters Community Forum', content: 'p8-asafather', term: 'g-huntingtonmatterscommuni', members: 62000, at: '2026-12-26T18:20', week: 12, batch: 'b-261226-p8-asafather', link: 'body' },
  d1516:  { post: 'The socks photo', group: 'Northport Village, NY', content: 'p9-socks', term: 'g-northportvillageny', members: 31000, at: '2026-12-26T19:00', week: 12, batch: 'b-261226-p9-socks', link: 'body' },
  d1517:  { post: 'Four generations in Suffolk', group: 'Town of Babylon group', content: 'p7-generations', term: 'g-townofbabylongroup', members: 31000, at: '2026-12-27T09:00', week: 12, batch: 'b-261227-p7-generations', link: 'body' },
  d1518:  { post: 'First company photo', group: 'Shirley/Mastics Community Group', content: 'p6-crew', term: 'g-shirleymasticscommunityg', members: 19000, at: '2026-12-27T09:45', week: 12, batch: 'b-261227-p6-crew', link: 'body' },
  d1519:  { post: 'The socks photo', group: 'Miller Place / Sound Beach Community', content: 'p9-socks', term: 'g-millerplacesoundbeachcom', members: 3000, at: '2026-12-27T10:30', week: 12, batch: 'b-261227-p9-socks', link: 'body' },
  d1520:  { post: 'As a father', group: 'Kings Park Moms and Dads', content: 'p8-asafather', term: 'g-kingsparkmomsanddads', members: 2000, at: '2026-12-27T11:15', week: 12, batch: 'b-261227-p8-asafather', link: 'body' },
  d1521:  { post: 'The socks photo', group: 'Miller Place Parents & Communities', content: 'p9-socks', term: 'g-millerplaceparentscommun', members: 2000, at: '2026-12-27T12:00', week: 12, batch: 'b-261227-p9-socks', link: 'body' },
  d1522:  { post: 'Four generations in Suffolk', group: 'EAST MORICHES / EMO COMMUNITY….UNCENSORED', content: 'p7-generations', term: 'g-eastmorichesemocommunity', members: 1000, at: '2026-12-27T12:45', week: 12, batch: 'b-261227-p7-generations', link: 'body' },
  d1523:  { post: 'First company photo', group: 'Huntington Matters Community Forum', content: 'p6-crew', term: 'g-huntingtonmatterscommuni', members: 62000, at: '2026-12-27T13:30', week: 12, batch: 'b-261227-p6-crew', link: 'body' },
  d1524:  { post: 'The socks photo', group: 'Northport Village, NY', content: 'p9-socks', term: 'g-northportvillageny', members: 31000, at: '2026-12-27T14:15', week: 12, batch: 'b-261227-p9-socks', link: 'body' },
  d1525:  { post: 'Four generations in Suffolk', group: 'Center Moriches Community Posts', content: 'p7-generations', term: 'g-centermorichescommunityp', members: 10000, at: '2026-12-28T09:00', week: 12, batch: 'b-261228-p7-generations', link: 'body' },
  d1526:  { post: 'First company photo', group: 'Centereach , NY Community Group, Post Your Ad Here, Post Your Business Here', content: 'p6-crew', term: 'g-centereachnycommunitygro', members: 21000, at: '2026-12-28T09:45', week: 12, batch: 'b-261228-p6-crew', link: 'body' },
  d1527:  { post: 'The socks photo', group: 'Everything Babylon', content: 'p9-socks', term: 'g-everythingbabylon', members: 6000, at: '2026-12-28T10:30', week: 12, batch: 'b-261228-p9-socks', link: 'body' },
  d1528:  { post: 'As a father', group: 'Lindenhurst Moms', content: 'p8-asafather', term: 'g-lindenhurstmoms', members: 3000, at: '2026-12-28T11:15', week: 12, batch: 'b-261228-p8-asafather', link: 'body' },
  d1529:  { post: 'The socks photo', group: 'LONG ISLAND MOMS', content: 'p9-socks', term: 'g-longislandmoms', members: 86000, at: '2026-12-28T12:00', week: 12, batch: 'b-261228-p9-socks', link: 'body' },
  d1530:  { post: 'Four generations in Suffolk', group: 'Sayville Community NY', content: 'p7-generations', term: 'g-sayvillecommunityny', members: 15000, at: '2026-12-28T12:45', week: 12, batch: 'b-261228-p7-generations', link: 'body' },
  d1531:  { post: 'First company photo', group: 'Port Jefferson Community NY', content: 'p6-crew', term: 'g-portjeffersoncommunityny', members: 4000, at: '2026-12-28T13:30', week: 12, batch: 'b-261228-p6-crew', link: 'body' },
  d1532:  { post: 'The socks photo', group: 'Copiague Friends and Neighbors', content: 'p9-socks', term: 'g-copiaguefriendsandneighb', members: 7000, at: '2026-12-28T14:15', week: 12, batch: 'b-261228-p9-socks', link: 'body' },
  d1533:  { post: 'As a father', group: 'Massapequa Moms Group', content: 'p8-asafather', term: 'g-massapequamomsgroup', members: 20000, at: '2026-12-28T15:00', week: 12, batch: 'b-261228-p8-asafather', link: 'body' },
  d1534:  { post: 'The socks photo', group: 'Patchogue Community NY', content: 'p9-socks', term: 'g-patchoguecommunityny', members: 13000, at: '2026-12-28T15:45', week: 12, batch: 'b-261228-p9-socks', link: 'body' },
  d1535:  { post: 'The socks photo', group: 'West Babylon NY Moms & Dads', content: 'p9-socks', term: 'g-westbabylonnymomsdads', members: 4000, at: '2026-12-28T16:30', week: 12, batch: 'b-261228-p9-socks', link: 'body' },
  d1536:  { post: 'First company photo', group: 'Happy Days In Hampton Bays', content: 'p6-crew', term: 'g-happydaysinhamptonbays', members: 4000, at: '2026-12-28T17:15', week: 12, batch: 'b-261228-p6-crew', link: 'body' },
  d1537:  { post: 'The socks photo', group: 'East Meadow Moms', content: 'p9-socks', term: 'g-eastmeadowmoms', members: 5000, at: '2026-12-28T18:00', week: 12, batch: 'b-261228-p9-socks', link: 'body' },
  d1538:  { post: 'Four generations in Suffolk', group: 'Hicksville Moms', content: 'p7-generations', term: 'g-hicksvillemoms', members: 4000, at: '2026-12-28T18:45', week: 12, batch: 'b-261228-p7-generations', link: 'body' },
  d1539:  { post: 'First company photo', group: 'Farmingdale Moms', content: 'p6-crew', term: 'g-farmingdalemoms', members: 4000, at: '2026-12-28T09:20', week: 12, batch: 'b-261228-p6-crew', link: 'body' },
  d1540:  { post: 'The socks photo', group: 'Living in Franklin Square, LI', content: 'p9-socks', term: 'g-livinginfranklinsquareli', members: 3000, at: '2026-12-28T10:05', week: 12, batch: 'b-261228-p9-socks', link: 'body' },
  d1541:  { post: 'As a father', group: 'Elmont Strong Community', content: 'p8-asafather', term: 'g-elmontstrongcommunity', members: 3000, at: '2026-12-28T10:50', week: 12, batch: 'b-261228-p8-asafather', link: 'body' },
  d1542:  { post: 'The socks photo', group: 'Rockville Centre Moms', content: 'p9-socks', term: 'g-rockvillecentremoms', members: 3000, at: '2026-12-28T11:35', week: 12, batch: 'b-261228-p9-socks', link: 'body' },
  d1543:  { post: 'Four generations in Suffolk', group: 'Huntington High School Alumni', content: 'p7-generations', term: 'g-huntingtonhighschoolalum', members: 2000, at: '2026-12-28T12:20', week: 12, batch: 'b-261228-p7-generations', link: 'body' },
  d1544:  { post: 'First company photo', group: 'Long Beach Uncensored (Where we don\'t get Butthurt)', content: 'p6-crew', term: 'g-longbeachuncensoredwhere', members: 2000, at: '2026-12-28T13:05', week: 12, batch: 'b-261228-p6-crew', link: 'body' },
  d1545:  { post: 'The socks photo', group: 'Oceanside Community', content: 'p9-socks', term: 'g-oceansidecommunity', members: 2000, at: '2026-12-28T13:50', week: 12, batch: 'b-261228-p9-socks', link: 'body' },
  d1546:  { post: 'As a father', group: 'EAST YAPHANK/NORTH SHIRLEY COMMUNITY', content: 'p8-asafather', term: 'g-eastyaphanknorthshirleyc', members: 1000, at: '2026-12-28T14:35', week: 12, batch: 'b-261228-p8-asafather', link: 'body' },
  d1547:  { post: 'First company photo', group: 'Westhampton Beach Community', content: 'p6-crew', term: 'g-westhamptonbeachcommunit', members: 1000, at: '2026-12-28T15:20', week: 12, batch: 'b-261228-p6-crew', link: 'body' },
  d1548:  { post: 'The socks photo', group: 'Im So Bellport', content: 'p9-socks', term: 'g-imsobellport', members: 1000, at: '2026-12-28T16:05', week: 12, batch: 'b-261228-p9-socks', link: 'body' },
  d1549:  { post: 'As a father', group: 'Deer Park NY Community Group', content: 'p8-asafather', term: 'g-deerparknycommunitygroup', members: 1000, at: '2026-12-28T16:50', week: 12, batch: 'b-261228-p8-asafather', link: 'body' },
  d1550:  { post: 'The socks photo', group: 'COMMACK MOMS & DADS', content: 'p9-socks', term: 'g-commackmomsdads', members: 1000, at: '2026-12-28T17:35', week: 12, batch: 'b-261228-p9-socks', link: 'body' },
  d1551:  { post: 'Four generations in Suffolk', group: 'Bayport-Blue Point Uncensored', content: 'p7-generations', term: 'g-bayportbluepointuncensor', members: 1000, at: '2026-12-28T18:20', week: 12, batch: 'b-261228-p7-generations', link: 'body' },
  d1552:  { post: 'First company photo', group: 'Amityville V.O.I.C.E.S.', content: 'p6-crew', term: 'g-amityvillevoices', members: 1000, at: '2026-12-28T19:00', week: 12, batch: 'b-261228-p6-crew', link: 'body' },
  d1553:  { post: 'The socks photo', group: 'Syosset', content: 'p9-socks', term: 'g-syosset', members: 1000, at: '2026-12-28T09:35', week: 12, batch: 'b-261228-p9-socks', link: 'body' },
  d1554:  { post: 'As a father', group: 'The Riverhead Township Side of Wading River', content: 'p8-asafather', term: 'g-theriverheadtownshipside', members: 1000, at: '2026-12-28T10:20', week: 12, batch: 'b-261228-p8-asafather', link: 'body' },
  d1555:  { post: 'The socks photo', group: 'You really know you\'re from Huntington if...', content: 'p9-socks', term: 'g-youreallyknowyourefromhu', members: 1000, at: '2026-12-28T11:05', week: 12, batch: 'b-261228-p9-socks', link: 'body' },
  d1556:  { post: 'The socks photo', group: 'Brentwood Cares', content: 'p9-socks', term: 'g-brentwoodcares', members: 1000, at: '2026-12-28T11:50', week: 12, batch: 'b-261228-p9-socks', link: 'body' },
  d1557:  { post: 'First company photo', group: 'Northport villagers, NY', content: 'p6-crew', term: 'g-northportvillagersny', members: 1000, at: '2026-12-28T12:35', week: 12, batch: 'b-261228-p6-crew', link: 'body' },
  d1558:  { post: 'The socks photo', group: 'Life Time Syosset In The know', content: 'p9-socks', term: 'g-lifetimesyossetintheknow', members: 1000, at: '2026-12-28T13:20', week: 12, batch: 'b-261228-p9-socks', link: 'body' },
  d1559:  { post: 'Four generations in Suffolk', group: 'WESTHAMPTON BEACH FRIENDS AND NEIGHBORS', content: 'p7-generations', term: 'g-westhamptonbeachfriendsa', members: 1000, at: '2026-12-28T14:05', week: 12, batch: 'b-261228-p7-generations', link: 'body' },
  d1560:  { post: 'First company photo', group: 'WHAT\'S UP MONTAUK', content: 'p6-crew', term: 'g-whatsupmontauk', members: 22000, at: '2026-12-29T09:00', week: 12, batch: 'b-261229-p6-crew', link: 'body' },
  d1561:  { post: 'The socks photo', group: 'Shirley/Mastic/Mastic Beach/Manorville/Moriches Community Group', content: 'p9-socks', term: 'g-shirleymasticmasticbeach', members: 14000, at: '2026-12-29T09:45', week: 12, batch: 'b-261229-p9-socks', link: 'body' },
  d1562:  { post: 'As a father', group: 'Long Island Mom’s and Dad’s', content: 'p8-asafather', term: 'g-longislandmomsanddads', members: 48000, at: '2026-12-29T10:30', week: 12, batch: 'b-261229-p8-asafather', link: 'body' },
  d1563:  { post: 'The socks photo', group: 'Westhampton Beach Area Community LOCAL', content: 'p9-socks', term: 'g-westhamptonbeachareacomm', members: 4000, at: '2026-12-29T11:15', week: 12, batch: 'b-261229-p9-socks', link: 'body' },
  d1564:  { post: 'Four generations in Suffolk', group: 'Selden Community-Post your Ads here', content: 'p7-generations', term: 'g-seldencommunitypostyoura', members: 5000, at: '2026-12-29T12:00', week: 12, batch: 'b-261229-p7-generations', link: 'body' },
  d1565:  { post: 'First company photo', group: 'East Quogue Community News', content: 'p6-crew', term: 'g-eastquoguecommunitynews', members: 1000, at: '2026-12-29T12:45', week: 12, batch: 'b-261229-p6-crew', link: 'body' },
  d1566:  { post: 'The socks photo', group: 'Huntington NY', content: 'p9-socks', term: 'g-huntingtonny', members: 1000, at: '2026-12-29T13:30', week: 12, batch: 'b-261229-p9-socks', link: 'body' },
  d1567:  { post: 'As a father', group: 'Shelter Island', content: 'p8-asafather', term: 'g-shelterisland', members: 1000, at: '2026-12-29T14:15', week: 12, batch: 'b-261229-p8-asafather', link: 'body' },
  d1568:  { post: 'First company photo', group: 'local businesses East Meadow', content: 'p6-crew', term: 'g-localbusinesseseastmeado', members: 1000, at: '2026-12-29T15:00', week: 12, batch: 'b-261229-p6-crew', link: 'body' },
  d1569:  { post: 'The socks photo', group: 'The Huntington High School Rock', content: 'p9-socks', term: 'g-thehuntingtonhighschoolr', members: 990, at: '2026-12-29T15:45', week: 12, batch: 'b-261229-p9-socks', link: 'body' },
  d1570:  { post: 'As a father', group: 'bayport Neighborhood community', content: 'p8-asafather', term: 'g-bayportneighborhoodcommu', members: 979, at: '2026-12-29T16:30', week: 12, batch: 'b-261229-p8-asafather', link: 'body' },
  d1571:  { post: 'The socks photo', group: 'Kings park “ community” NO BS', content: 'p9-socks', term: 'g-kingsparkcommunitynobs', members: 867, at: '2026-12-29T17:15', week: 12, batch: 'b-261229-p9-socks', link: 'body' },
  d1572:  { post: 'Four generations in Suffolk', group: 'East Islip neighborhood & town watch', content: 'p7-generations', term: 'g-eastislipneighborhoodtow', members: 809, at: '2026-12-29T18:00', week: 12, batch: 'b-261229-p7-generations', link: 'body' },
  d1573:  { post: 'First company photo', group: 'Hampton Bays Group', content: 'p6-crew', term: 'g-hamptonbaysgroup', members: 754, at: '2026-12-29T18:45', week: 12, batch: 'b-261229-p6-crew', link: 'body' },
  d1574:  { post: 'The socks photo', group: 'West Babylon Mom\'s', content: 'p9-socks', term: 'g-westbabylonmoms', members: 655, at: '2026-12-29T09:20', week: 12, batch: 'b-261229-p9-socks', link: 'body' },
  d1575:  { post: 'As a father', group: 'Shoreham/Wading River Friends', content: 'p8-asafather', term: 'g-shorehamwadingriverfrien', members: 543, at: '2026-12-29T10:05', week: 12, batch: 'b-261229-p8-asafather', link: 'body' },
  d1576:  { post: 'The socks photo', group: 'Strathmore Court Residents - Coram, NY', content: 'p9-socks', term: 'g-strathmorecourtresidents', members: 499, at: '2026-12-29T10:50', week: 12, batch: 'b-261229-p9-socks', link: 'body' },
  d1577:  { post: 'Four generations in Suffolk', group: 'Nesconset Neighbors United', content: 'p7-generations', term: 'g-nesconsetneighborsunited', members: 277, at: '2026-12-29T11:35', week: 12, batch: 'b-261229-p7-generations', link: 'body' },
  d1578:  { post: 'First company photo', group: 'Amityville NY', content: 'p6-crew', term: 'g-amityvilleny', members: 125, at: '2026-12-29T12:20', week: 12, batch: 'b-261229-p6-crew', link: 'body' },
  d1579:  { post: 'The socks photo', group: 'Smithtown moms group', content: 'p9-socks', term: 'g-smithtownmomsgroup', members: 66, at: '2026-12-29T13:05', week: 12, batch: 'b-261229-p9-socks', link: 'body' },
  d1580:  { post: 'Four generations in Suffolk', group: 'Huntington High School Class of 1995', content: 'p7-generations', term: 'g-huntingtonhighschoolclas', members: 25, at: '2026-12-29T13:50', week: 12, batch: 'b-261229-p7-generations', link: 'body' },
  d1581:  { post: 'First company photo', group: 'Commack Parents', content: 'p6-crew', term: 'g-commackparents', members: 0, at: '2026-12-29T14:35', week: 12, batch: 'b-261229-p6-crew', link: 'body' },
  d1582:  { post: 'The socks photo', group: 'Huntington High School Alumni', content: 'p9-socks', term: 'g-huntingtonhighschoolalum', members: 0, at: '2026-12-29T15:20', week: 12, batch: 'b-261229-p9-socks', link: 'body' },
  d1583:  { post: 'As a father', group: 'BRENTWOOD NY', content: 'p8-asafather', term: 'g-brentwoodny', members: 0, at: '2026-12-29T16:05', week: 12, batch: 'b-261229-p8-asafather', link: 'body' },
  d1584:  { post: 'The socks photo', group: 'Franklin Square Moms', content: 'p9-socks', term: 'g-franklinsquaremoms', members: 0, at: '2026-12-29T16:50', week: 12, batch: 'b-261229-p9-socks', link: 'body' },
  d1588:  { post: 'As a father', group: 'Oyster Bay Town Residents (Long Island, NY)', content: 'p8-asafather', term: 'g-oysterbaytownresidentslo', members: 0, at: '2026-12-29T09:35', week: 12, batch: 'b-261229-p8-asafather', link: 'body' },
  d1590:  { post: 'The socks photo', group: 'THE LONG ISLAND GROUP', content: 'p9-socks', term: 'g-thelongislandgroup', members: 0, at: '2026-12-29T11:05', week: 12, batch: 'b-261229-p9-socks', link: 'body' },
  d1591:  { post: 'First company photo', group: 'Bohemia’s Small Businesses', content: 'p6-crew', term: 'g-bohemiassmallbusinesses', members: 0, at: '2026-12-29T11:50', week: 12, batch: 'b-261229-p6-crew', link: 'body' },
  d1592:  { post: 'The socks photo', group: 'Growing up in Central Islip New York', content: 'p9-socks', term: 'g-growingupincentralislipn', members: 0, at: '2026-12-29T12:35', week: 12, batch: 'b-261229-p9-socks', link: 'body' },
  d1593:  { post: 'Four generations in Suffolk', group: 'The Businesses Of West Islip', content: 'p7-generations', term: 'g-thebusinessesofwestislip', members: 0, at: '2026-12-29T13:20', week: 12, batch: 'b-261229-p7-generations', link: 'body' },
  d1594:  { post: 'First company photo', group: 'Suffolk County NY - buy, sell, exchange', content: 'p6-crew', term: 'g-suffolkcountynybuysellex', members: 0, at: '2026-12-29T14:05', week: 12, batch: 'b-261229-p6-crew', link: 'body' },
  d1595:  { post: 'The socks photo', group: 'Everything Babylon', content: 'p9-socks', term: 'g-everythingbabylon', members: 6000, at: '2026-12-30T09:00', week: 12, batch: 'b-261230-p9-socks', link: 'body' },
  d1596:  { post: 'As a father', group: 'Suffolk County Sell Your Stuff', content: 'p8-asafather', term: 'g-suffolkcountysellyourstu', members: 0, at: '2026-12-30T09:45', week: 12, batch: 'b-261230-p8-asafather', link: 'body' },
  d1597:  { post: 'The socks photo', group: 'Suffolk County Small Business', content: 'p9-socks', term: 'g-suffolkcountysmallbusine', members: 0, at: '2026-12-30T10:30', week: 12, batch: 'b-261230-p9-socks', link: 'body' },
  d1598:  { post: 'Four generations in Suffolk', group: 'Suffolk Long Island Community: Aiding Local Business/Services(NY)', content: 'p7-generations', term: 'g-suffolklongislandcommuni', members: 0, at: '2026-12-30T11:15', week: 12, batch: 'b-261230-p7-generations', link: 'body' },
  d1599:  { post: 'First company photo', group: 'Long Island & Metro North', content: 'p6-crew', term: 'g-longislandmetronorth', members: 0, at: '2026-12-30T12:00', week: 12, batch: 'b-261230-p6-crew', link: 'body' },
  d1600:  { post: 'The socks photo', group: 'Nassau County LI Small Business', content: 'p9-socks', term: 'g-nassaucountylismallbusin', members: 0, at: '2026-12-30T12:45', week: 12, batch: 'b-261230-p9-socks', link: 'body' },
  d1601:  { post: 'As a father', group: 'Long Island Small Business Owners', content: 'p8-asafather', term: 'g-longislandsmallbusinesso', members: 0, at: '2026-12-30T13:30', week: 12, batch: 'b-261230-p8-asafather', link: 'body' },
  d1602:  { post: 'First company photo', group: 'LONG ISLAND HOME IMPROVEMENT RECOMMENDATIONS', content: 'p6-crew', term: 'g-longislandhomeimprovemen', members: 0, at: '2026-12-30T14:15', week: 12, batch: 'b-261230-p6-crew', link: 'body' },
  d1603:  { post: 'The socks photo', group: 'Long Island\'s Mom & Pop Business Advertising Group', content: 'p9-socks', term: 'g-longislandsmompopbusines', members: 0, at: '2026-12-30T15:00', week: 12, batch: 'b-261230-p9-socks', link: 'body' },
  d1604:  { post: 'As a father', group: 'Supporting Long Island Small Business Owners', content: 'p8-asafather', term: 'g-supportinglongislandsmal', members: 0, at: '2026-12-30T15:45', week: 12, batch: 'b-261230-p8-asafather', link: 'body' },
  d1605:  { post: 'The socks photo', group: 'Long Island Free Advertising', content: 'p9-socks', term: 'g-longislandfreeadvertisin', members: 0, at: '2026-12-30T16:30', week: 12, batch: 'b-261230-p9-socks', link: 'body' },
  d1606:  { post: 'Four generations in Suffolk', group: 'Long Island Business', content: 'p7-generations', term: 'g-longislandbusiness', members: 0, at: '2026-12-30T17:15', week: 12, batch: 'b-261230-p7-generations', link: 'body' },
  d1607:  { post: 'First company photo', group: 'Long Island Moms & Business Owners', content: 'p6-crew', term: 'g-longislandmomsbusinessow', members: 0, at: '2026-12-30T18:00', week: 12, batch: 'b-261230-p6-crew', link: 'body' },
  d1608:  { post: 'The socks photo', group: 'Long Island/Suffolk Cnty Furniture & Home Decor Only', content: 'p9-socks', term: 'g-longislandsuffolkcntyfur', members: 0, at: '2026-12-30T18:45', week: 12, batch: 'b-261230-p9-socks', link: 'body' },
  d1609:  { post: 'As a father', group: 'Long Island Small Businesses', content: 'p8-asafather', term: 'g-longislandsmallbusinesse', members: 0, at: '2026-12-30T09:20', week: 12, batch: 'b-261230-p8-asafather', link: 'body' },
  d1610:  { post: 'The socks photo', group: 'Promote Long Island (Nassau and Suffolk)', content: 'p9-socks', term: 'g-promotelongislandnassaua', members: 0, at: '2026-12-30T10:05', week: 12, batch: 'b-261230-p9-socks', link: 'body' },
  d1611:  { post: 'The socks photo', group: 'Long Island Promote Your Local Business Page', content: 'p9-socks', term: 'g-longislandpromoteyourloc', members: 0, at: '2026-12-30T10:50', week: 12, batch: 'b-261230-p9-socks', link: 'body' },
  d1612:  { post: 'First company photo', group: 'Long Island Small Business Owners', content: 'p6-crew', term: 'g-longislandsmallbusinesso', members: 0, at: '2026-12-30T11:35', week: 12, batch: 'b-261230-p6-crew', link: 'body' },
  d1613:  { post: 'The socks photo', group: 'Small Businesses of Long Island', content: 'p9-socks', term: 'g-smallbusinessesoflongisl', members: 0, at: '2026-12-30T12:20', week: 12, batch: 'b-261230-p9-socks', link: 'body' },
  d1614:  { post: 'Four generations in Suffolk', group: 'Long Island Sell/advertise ANYTHING Legal Only!!', content: 'p7-generations', term: 'g-longislandselladvertisea', members: 0, at: '2026-12-30T13:05', week: 12, batch: 'b-261230-p7-generations', link: 'body' },
  d1615:  { post: 'First company photo', group: 'Long Island Services', content: 'p6-crew', term: 'g-longislandservices', members: 0, at: '2026-12-30T13:50', week: 12, batch: 'b-261230-p6-crew', link: 'body' },
  d1617:  { post: 'As a father', group: 'Lindenhurst Community Cares - Lindenhurst Community Coalition', content: 'p8-asafather', term: 'g-lindenhurstcommunitycare', members: 0, at: '2026-12-30T15:20', week: 12, batch: 'b-261230-p8-asafather', link: 'body' },
  d1618:  { post: 'The socks photo', group: 'You know you are from Massapequa if.....', content: 'p9-socks', term: 'g-youknowyouarefrommassape', members: 0, at: '2026-12-30T16:05', week: 12, batch: 'b-261230-p9-socks', link: 'body' },
  d1619:  { post: 'Four generations in Suffolk', group: 'Islip News and Events', content: 'p7-generations', term: 'g-islipnewsandevents', members: 0, at: '2026-12-30T16:50', week: 12, batch: 'b-261230-p7-generations', link: 'body' },
  d1620:  { post: 'First company photo', group: 'Ronkonkoma Neighborhood  Watch 11779', content: 'p6-crew', term: 'g-ronkonkomaneighborhoodwa', members: 0, at: '2026-12-30T17:35', week: 12, batch: 'b-261230-p6-crew', link: 'body' },
  d1622:  { post: 'As a father', group: 'Our Copiague Community', content: 'p8-asafather', term: 'g-ourcopiaguecommunity', members: 0, at: '2026-12-30T19:00', week: 12, batch: 'b-261230-p8-asafather', link: 'body' },
  d1623:  { post: 'The socks photo', group: 'Farmingville Moms', content: 'p9-socks', term: 'g-farmingvillemoms', members: 0, at: '2026-12-30T09:35', week: 12, batch: 'b-261230-p9-socks', link: 'body' },
  d1625:  { post: 'First company photo', group: 'Amityville-Copiague-Lindenhurst Community Group', content: 'p6-crew', term: 'g-amityvillecopiaguelinden', members: 0, at: '2026-12-30T11:05', week: 12, batch: 'b-261230-p6-crew', link: 'body' },
  d1626:  { post: 'The socks photo', group: 'Polish Town Civic Association Riverhead New York 11901', content: 'p9-socks', term: 'g-polishtowncivicassociati', members: 0, at: '2026-12-30T11:50', week: 12, batch: 'b-261230-p9-socks', link: 'body' },
  d1629:  { post: 'The socks photo', group: 'Copiague Moms', content: 'p9-socks', term: 'g-copiaguemoms', members: 0, at: '2026-12-30T14:05', week: 12, batch: 'b-261230-p9-socks', link: 'body' },
  d1630:  { post: 'As a father', group: 'Lindenhurst Community', content: 'p8-asafather', term: 'g-lindenhurstcommunity', members: 0, at: '2026-12-31T09:00', week: 12, batch: 'b-261231-p8-asafather', link: 'body' },
  d1631:  { post: 'The socks photo', group: 'Our Town: Deer Park NY 11729. 10 years on Facebook.🎉🎉🎉🎊🎊', content: 'p9-socks', term: 'g-ourtowndeerparkny1172910', members: 0, at: '2026-12-31T09:45', week: 12, batch: 'b-261231-p9-socks', link: 'body' },
  d1632:  { post: 'Four generations in Suffolk', group: 'Centereach moms', content: 'p7-generations', term: 'g-centereachmoms', members: 0, at: '2026-12-31T10:30', week: 12, batch: 'b-261231-p7-generations', link: 'body' },
  d1633:  { post: 'First company photo', group: 'Lindenhurst Village Moms', content: 'p6-crew', term: 'g-lindenhurstvillagemoms', members: 0, at: '2026-12-31T11:15', week: 12, batch: 'b-261231-p6-crew', link: 'body' },
  d1634:  { post: 'The socks photo', group: '~GROWING UP LONG ISLAND STYLE~', content: 'p9-socks', term: 'g-growinguplongislandstyle', members: 0, at: '2026-12-31T12:00', week: 12, batch: 'b-261231-p9-socks', link: 'body' },
  d1635:  { post: 'As a father', group: 'Sound Beach Community', content: 'p8-asafather', term: 'g-soundbeachcommunity', members: 0, at: '2026-12-31T12:45', week: 12, batch: 'b-261231-p8-asafather', link: 'body' },
  d1636:  { post: 'First company photo', group: 'Mount Sinai Resident\'s Open Forum', content: 'p6-crew', term: 'g-mountsinairesidentsopenf', members: 0, at: '2026-12-31T13:30', week: 12, batch: 'b-261231-p6-crew', link: 'body' },
  d1637:  { post: 'The socks photo', group: 'Three Village & Port Jefferson Community', content: 'p9-socks', term: 'g-threevillageportjefferso', members: 0, at: '2026-12-31T14:15', week: 12, batch: 'b-261231-p9-socks', link: 'body' },
  d1638:  { post: 'As a father', group: 'Massapequa Market', content: 'p8-asafather', term: 'g-massapequamarket', members: 0, at: '2026-12-31T15:00', week: 12, batch: 'b-261231-p8-asafather', link: 'body' },
  d1639:  { post: 'The socks photo', group: 'Deer Park Community Concerns', content: 'p9-socks', term: 'g-deerparkcommunityconcern', members: 0, at: '2026-12-31T15:45', week: 12, batch: 'b-261231-p9-socks', link: 'body' },
  d1640:  { post: 'Four generations in Suffolk', group: 'Town of Islip This N That', content: 'p7-generations', term: 'g-townofislipthisnthat', members: 0, at: '2026-12-31T16:30', week: 12, batch: 'b-261231-p7-generations', link: 'body' },
  d1641:  { post: 'First company photo', group: 'East Quogue News', content: 'p6-crew', term: 'g-eastquoguenews', members: 0, at: '2026-12-31T17:15', week: 12, batch: 'b-261231-p6-crew', link: 'body' },
  d1642:  { post: 'First company photo', group: 'East Islip, N.Y. 11730', content: 'p6-crew', term: 'g-eastislipny11730', members: 6000, at: '2026-12-04T08:00', week: 9, batch: 'b-261204-p6-crew', link: 'body' },
  d1643:  { post: 'As a father', group: 'Amityville Families & Community Group', content: 'p8-asafather', term: 'g-amityvillefamiliescomm', members: 5000, at: '2026-12-04T08:15', week: 9, batch: 'b-261204-p8-asafather', link: 'body' },
  d1644:  { post: 'Four generations in Suffolk', group: 'Huntington Matters Community Forum', content: 'p7-generations', term: 'g-huntingtonmatterscommu', members: 62000, at: '2026-12-05T08:00', week: 9, batch: 'b-261205-p7-generations', link: 'body' },
  d1645:  { post: 'First company photo', group: 'Northport Village, NY', content: 'p6-crew', term: 'g-northportvillageny', members: 31000, at: '2026-12-05T08:15', week: 9, batch: 'b-261205-p6-crew', link: 'body' },
  d1646:  { post: 'As a father', group: 'Parents of Huntington', content: 'p8-asafather', term: 'g-parentsofhuntington', members: 7000, at: '2026-12-05T08:30', week: 9, batch: 'b-261205-p8-asafather', link: 'body' },
  d1647:  { post: 'Four generations in Suffolk', group: 'East Islip Parents', content: 'p7-generations', term: 'g-eastislipparents', members: 6000, at: '2026-12-05T08:45', week: 9, batch: 'b-261205-p7-generations', link: 'body' },
  d1648:  { post: 'The socks photo', group: 'East Islip, N.Y. 11730', content: 'p9-socks', term: 'g-eastislipny11730', members: 6000, at: '2026-12-05T12:15', week: 9, batch: 'b-261205-p9-socks', link: 'body' },
  d1649:  { post: 'First company photo', group: 'Islip Town New York Community', content: 'p6-crew', term: 'g-isliptownnewyorkcommun', members: 5000, at: '2026-12-05T12:30', week: 9, batch: 'b-261205-p6-crew', link: 'body' },
  d1650:  { post: 'As a father', group: 'Farmingville Community Page', content: 'p8-asafather', term: 'g-farmingvillecommunityp', members: 4000, at: '2026-12-05T13:00', week: 9, batch: 'b-261205-p8-asafather', link: 'body' },
  d1651:  { post: 'Four generations in Suffolk', group: 'Moriches Moms & Dads Community Group', content: 'p7-generations', term: 'g-morichesmomsdadscommun', members: 528, at: '2026-12-05T13:15', week: 9, batch: 'b-261205-p7-generations', link: 'body' },
  d1652:  { post: 'The socks photo', group: 'Northport Village, NY', content: 'p9-socks', term: 'g-northportvillageny', members: 31000, at: '2026-12-06T08:00', week: 9, batch: 'b-261206-p9-socks', link: 'body' },
  d1653:  { post: 'First company photo', group: 'Town of Babylon group', content: 'p6-crew', term: 'g-townofbabylongroup', members: 31000, at: '2026-12-06T08:15', week: 9, batch: 'b-261206-p6-crew', link: 'body' },
  d1654:  { post: 'As a father', group: 'Shirley/Mastics Community Group', content: 'p8-asafather', term: 'g-shirleymasticscommunit', members: 19000, at: '2026-12-06T08:30', week: 9, batch: 'b-261206-p8-asafather', link: 'body' },
  d1655:  { post: 'Four generations in Suffolk', group: 'Islip Town New York Community', content: 'p7-generations', term: 'g-isliptownnewyorkcommun', members: 5000, at: '2026-12-06T08:45', week: 9, batch: 'b-261206-p7-generations', link: 'body' },
  d1656:  { post: 'First company photo', group: 'Miller Place / Sound Beach Community', content: 'p6-crew', term: 'g-millerplacesoundbeachc', members: 3000, at: '2026-12-06T12:15', week: 9, batch: 'b-261206-p6-crew', link: 'body' },
  d1657:  { post: 'As a father', group: 'Miller Place Parents & Communities', content: 'p8-asafather', term: 'g-millerplaceparentscomm', members: 2000, at: '2026-12-06T12:30', week: 9, batch: 'b-261206-p8-asafather', link: 'body' },
  d1658:  { post: 'Four generations in Suffolk', group: 'Kings Park Moms and Dads', content: 'p7-generations', term: 'g-kingsparkmomsanddads', members: 2000, at: '2026-12-06T13:00', week: 9, batch: 'b-261206-p7-generations', link: 'body' },
  d1659:  { post: 'The socks photo', group: 'EAST MORICHES / EMO COMMUNITY….UNCENSORED', content: 'p9-socks', term: 'g-eastmorichesemocommuni', members: 1000, at: '2026-12-06T13:15', week: 9, batch: 'b-261206-p9-socks', link: 'body' },
  d1660:  { post: 'First company photo', group: 'Shirley and the Mastics. Our Town, Our Community, Our Home!', content: 'p6-crew', term: 'g-shirleyandthemasticsou', members: 57000, at: '2026-12-07T08:00', week: 9, batch: 'b-261207-p6-crew', link: 'comment' },
  d1661:  { post: 'As a father', group: 'Happy Days In Hampton Bays', content: 'p8-asafather', term: 'g-happydaysinhamptonbays', members: 4000, at: '2026-12-07T08:15', week: 9, batch: 'b-261207-p8-asafather', link: 'body' },
  d1662:  { post: 'Four generations in Suffolk', group: 'West Babylon NY Moms & Dads', content: 'p7-generations', term: 'g-westbabylonnymomsdads', members: 4000, at: '2026-12-07T08:30', week: 9, batch: 'b-261207-p7-generations', link: 'body' },
  d1663:  { post: 'The socks photo', group: 'Miller Place Parents & Communities', content: 'p9-socks', term: 'g-millerplaceparentscomm', members: 2000, at: '2026-12-07T08:45', week: 9, batch: 'b-261207-p9-socks', link: 'body' },
  d1664:  { post: 'First company photo', group: 'Centereach moms', content: 'p6-crew', term: 'g-centereachmoms', members: 0, at: '2026-12-07T12:15', week: 9, batch: 'b-261207-p6-crew', link: 'body' },
  d1665:  { post: 'As a father', group: 'Long Island Moms | Things To Do, Events & Local Businesses', content: 'p8-asafather', term: 'g-longislandmomsthingsto', members: 9000, at: '2026-12-08T08:00', week: 9, batch: 'b-261208-p8-asafather', link: 'body' },
  d1666:  { post: 'Four generations in Suffolk', group: 'Going Local Long Island Community', content: 'p7-generations', term: 'g-goinglocallongislandco', members: 8000, at: '2026-12-08T08:15', week: 9, batch: 'b-261208-p7-generations', link: 'body' },
  d1667:  { post: 'The socks photo', group: 'Rocky Point Friends & Rentals', content: 'p9-socks', term: 'g-rockypointfriendsrenta', members: 10000, at: '2026-12-09T08:00', week: 9, batch: 'b-261209-p9-socks', link: 'body' },
  d1668:  { post: 'First company photo', group: 'Kings Park Downtown', content: 'p6-crew', term: 'g-kingsparkdowntown', members: 3000, at: '2026-12-09T08:15', week: 9, batch: 'b-261209-p6-crew', link: 'body' },
  d1669:  { post: 'As a father', group: 'Miller Place / Sound Beach Community', content: 'p8-asafather', term: 'g-millerplacesoundbeachc', members: 3000, at: '2026-12-09T08:30', week: 9, batch: 'b-261209-p8-asafather', link: 'body' },
  d1670:  { post: 'Four generations in Suffolk', group: 'Bay Shore Community Group', content: 'p7-generations', term: 'g-bayshorecommunitygroup', members: 2000, at: '2026-12-09T08:45', week: 9, batch: 'b-261209-p7-generations', link: 'body' },
  d1671:  { post: 'The socks photo', group: 'Kings Park Moms and Dads', content: 'p9-socks', term: 'g-kingsparkmomsanddads', members: 2000, at: '2026-12-09T12:15', week: 9, batch: 'b-261209-p9-socks', link: 'body' },
  d1672:  { post: 'First company photo', group: 'Lake Grove (NY) & Surrounding Areas Parents', content: 'p6-crew', term: 'g-lakegrovenysurrounding', members: 2000, at: '2026-12-09T12:30', week: 9, batch: 'b-261209-p6-crew', link: 'body' },
  d1673:  { post: 'As a father', group: 'The OFFICIAL Patchogue-Medford Mom’s & Dad’s Group', content: 'p8-asafather', term: 'g-theofficialpatchogueme', members: 6000, at: '2026-12-10T08:00', week: 9, batch: 'b-261210-p8-asafather', link: 'body' },
  d1674:  { post: 'Four generations in Suffolk', group: 'Centereach moms', content: 'p7-generations', term: 'g-centereachmoms', members: 0, at: '2026-12-10T08:15', week: 9, batch: 'b-261210-p7-generations', link: 'body' },
  d1675:  { post: 'First company photo', group: 'East Islip, N.Y. 11730', content: 'p6-crew', term: 'g-eastislipny11730', members: 6000, at: '2026-12-11T08:00', week: 10, batch: 'b-261211-p6-crew', link: 'body' },
  d1676:  { post: 'Four generations in Suffolk', group: 'Amityville Families & Community Group', content: 'p7-generations', term: 'g-amityvillefamiliescomm', members: 5000, at: '2026-12-11T08:15', week: 10, batch: 'b-261211-p7-generations', link: 'body' },
  d1677:  { post: 'The socks photo', group: 'Huntington Matters Community Forum', content: 'p9-socks', term: 'g-huntingtonmatterscommu', members: 62000, at: '2026-12-12T08:00', week: 10, batch: 'b-261212-p9-socks', link: 'body' },
  d1678:  { post: 'First company photo', group: 'Islip Terrace And All Of The Islips', content: 'p6-crew', term: 'g-islipterraceandallofth', members: 13000, at: '2026-12-12T08:15', week: 10, batch: 'b-261212-p6-crew', link: 'body' },
  d1679:  { post: 'As a father', group: 'East Islip, N.Y. 11730', content: 'p8-asafather', term: 'g-eastislipny11730', members: 6000, at: '2026-12-12T08:30', week: 10, batch: 'b-261212-p8-asafather', link: 'body' },
  d1680:  { post: 'The socks photo', group: 'Moriches Moms & Dads Community Group', content: 'p9-socks', term: 'g-morichesmomsdadscommun', members: 528, at: '2026-12-12T08:45', week: 10, batch: 'b-261212-p9-socks', link: 'body' },
  d1681:  { post: 'First company photo', group: 'Huntington Matters Community Forum', content: 'p6-crew', term: 'g-huntingtonmatterscommu', members: 62000, at: '2026-12-13T08:00', week: 10, batch: 'b-261213-p6-crew', link: 'body' },
  d1682:  { post: 'As a father', group: 'Northport Village, NY', content: 'p8-asafather', term: 'g-northportvillageny', members: 31000, at: '2026-12-13T08:15', week: 10, batch: 'b-261213-p8-asafather', link: 'body' },
  d1683:  { post: 'Four generations in Suffolk', group: 'Islip Terrace And All Of The Islips', content: 'p7-generations', term: 'g-islipterraceandallofth', members: 13000, at: '2026-12-13T08:30', week: 10, batch: 'b-261213-p7-generations', link: 'body' },
  d1684:  { post: 'The socks photo', group: 'Islip Town New York Community', content: 'p9-socks', term: 'g-isliptownnewyorkcommun', members: 5000, at: '2026-12-13T08:45', week: 10, batch: 'b-261213-p9-socks', link: 'body' },
  d1685:  { post: 'First company photo', group: 'Country Pointe Meadows Yaphank', content: 'p6-crew', term: 'g-countrypointemeadowsya', members: 398, at: '2026-12-13T17:30', week: 10, batch: 'b-261213-p6-crew', link: 'body' },
  d1686:  { post: 'As a father', group: 'Shirley and the Mastics. Our Town, Our Community, Our Home!', content: 'p8-asafather', term: 'g-shirleyandthemasticsou', members: 57000, at: '2026-12-14T08:00', week: 10, batch: 'b-261214-p8-asafather', link: 'comment' },
  d1687:  { post: 'Four generations in Suffolk', group: 'Happy Days In Hampton Bays', content: 'p7-generations', term: 'g-happydaysinhamptonbays', members: 4000, at: '2026-12-14T08:15', week: 10, batch: 'b-261214-p7-generations', link: 'body' },
  d1688:  { post: 'The socks photo', group: 'West Babylon NY Moms & Dads', content: 'p9-socks', term: 'g-westbabylonnymomsdads', members: 4000, at: '2026-12-14T08:30', week: 10, batch: 'b-261214-p9-socks', link: 'body' },
  d1689:  { post: 'First company photo', group: 'Miller Place Parents & Communities', content: 'p6-crew', term: 'g-millerplaceparentscomm', members: 2000, at: '2026-12-14T08:45', week: 10, batch: 'b-261214-p6-crew', link: 'body' },
  d1690:  { post: 'As a father', group: 'Centereach moms', content: 'p8-asafather', term: 'g-centereachmoms', members: 0, at: '2026-12-14T10:45', week: 10, batch: 'b-261214-p8-asafather', link: 'body' },
  d1691:  { post: 'Four generations in Suffolk', group: 'Bay Ridge Talk', content: 'p7-generations', term: 'g-bayridgetalk', members: 33000, at: '2026-12-15T08:00', week: 10, batch: 'b-261215-p7-generations', link: 'body' },
  d1692:  { post: 'The socks photo', group: 'Long Island Moms | Things To Do, Events & Local Businesses', content: 'p9-socks', term: 'g-longislandmomsthingsto', members: 9000, at: '2026-12-15T08:15', week: 10, batch: 'b-261215-p9-socks', link: 'body' },
  d1693:  { post: 'First company photo', group: 'Going Local Long Island Community', content: 'p6-crew', term: 'g-goinglocallongislandco', members: 8000, at: '2026-12-15T08:30', week: 10, batch: 'b-261215-p6-crew', link: 'body' },
  d1694:  { post: 'As a father', group: 'Rocky Point Friends & Rentals', content: 'p8-asafather', term: 'g-rockypointfriendsrenta', members: 10000, at: '2026-12-16T08:00', week: 10, batch: 'b-261216-p8-asafather', link: 'body' },
  d1695:  { post: 'Four generations in Suffolk', group: 'Kings Park Downtown', content: 'p7-generations', term: 'g-kingsparkdowntown', members: 3000, at: '2026-12-16T08:15', week: 10, batch: 'b-261216-p7-generations', link: 'body' },
  d1696:  { post: 'The socks photo', group: 'Miller Place / Sound Beach Community', content: 'p9-socks', term: 'g-millerplacesoundbeachc', members: 3000, at: '2026-12-16T08:30', week: 10, batch: 'b-261216-p9-socks', link: 'body' },
  d1697:  { post: 'First company photo', group: 'Bay Shore Community Group', content: 'p6-crew', term: 'g-bayshorecommunitygroup', members: 2000, at: '2026-12-16T08:45', week: 10, batch: 'b-261216-p6-crew', link: 'body' },
  d1698:  { post: 'As a father', group: 'Kings Park Moms and Dads', content: 'p8-asafather', term: 'g-kingsparkmomsanddads', members: 2000, at: '2026-12-16T10:45', week: 10, batch: 'b-261216-p8-asafather', link: 'body' },
  d1699:  { post: 'Four generations in Suffolk', group: 'Lake Grove (NY) & Surrounding Areas Parents', content: 'p7-generations', term: 'g-lakegrovenysurrounding', members: 2000, at: '2026-12-16T11:00', week: 10, batch: 'b-261216-p7-generations', link: 'body' },
  d1700:  { post: 'The socks photo', group: 'The OFFICIAL Patchogue-Medford Mom’s & Dad’s Group', content: 'p9-socks', term: 'g-theofficialpatchogueme', members: 6000, at: '2026-12-17T08:00', week: 10, batch: 'b-261217-p9-socks', link: 'body' },
  d1701:  { post: 'First company photo', group: 'Centereach moms', content: 'p6-crew', term: 'g-centereachmoms', members: 0, at: '2026-12-17T08:15', week: 10, batch: 'b-261217-p6-crew', link: 'body' },
  d1702:  { post: 'Four generations in Suffolk', group: 'East Islip, N.Y. 11730', content: 'p7-generations', term: 'g-eastislipny11730', members: 6000, at: '2026-12-18T08:00', week: 11, batch: 'b-261218-p7-generations', link: 'body' },
  d1703:  { post: 'The socks photo', group: 'Amityville Families & Community Group', content: 'p9-socks', term: 'g-amityvillefamiliescomm', members: 5000, at: '2026-12-18T08:15', week: 11, batch: 'b-261218-p9-socks', link: 'body' },
  d1704:  { post: 'First company photo', group: 'Wantagh Mammas', content: 'p6-crew', term: 'g-wantaghmammas', members: 18000, at: '2026-12-19T08:00', week: 11, batch: 'b-261219-p6-crew', link: 'body' },
  d1705:  { post: 'As a father', group: 'Islip Terrace And All Of The Islips', content: 'p8-asafather', term: 'g-islipterraceandallofth', members: 13000, at: '2026-12-19T08:15', week: 11, batch: 'b-261219-p8-asafather', link: 'body' },
  d1706:  { post: 'The socks photo', group: 'East Islip, N.Y. 11730', content: 'p9-socks', term: 'g-eastislipny11730', members: 6000, at: '2026-12-19T08:30', week: 11, batch: 'b-261219-p9-socks', link: 'body' },
  d1707:  { post: 'First company photo', group: 'Moriches Moms & Dads Community Group', content: 'p6-crew', term: 'g-morichesmomsdadscommun', members: 528, at: '2026-12-19T08:45', week: 11, batch: 'b-261219-p6-crew', link: 'body' },
  d1708:  { post: 'As a father', group: 'Mom Life Long Island', content: 'p8-asafather', term: 'g-momlifelongisland', members: 40000, at: '2026-12-20T08:00', week: 11, batch: 'b-261220-p8-asafather', link: 'body' },
  d1709:  { post: 'Four generations in Suffolk', group: 'Islip Terrace And All Of The Islips', content: 'p7-generations', term: 'g-islipterraceandallofth', members: 13000, at: '2026-12-20T08:15', week: 11, batch: 'b-261220-p7-generations', link: 'body' },
  d1710:  { post: 'First company photo', group: 'THE ORIGINAL Islip This & That', content: 'p6-crew', term: 'g-theoriginalislipthisth', members: 11000, at: '2026-12-20T08:30', week: 11, batch: 'b-261220-p6-crew', link: 'body' },
  d1711:  { post: 'As a father', group: 'East Islip, N.Y. 11730', content: 'p8-asafather', term: 'g-eastislipny11730', members: 6000, at: '2026-12-20T08:45', week: 11, batch: 'b-261220-p8-asafather', link: 'body' },
  d1712:  { post: 'Four generations in Suffolk', group: 'Sound Beach Neighbors', content: 'p7-generations', term: 'g-soundbeachneighbors', members: 6000, at: '2026-12-20T09:15', week: 11, batch: 'b-261220-p7-generations', link: 'body' },
  d1713:  { post: 'First company photo', group: 'Islip Town New York Community', content: 'p6-crew', term: 'g-isliptownnewyorkcommun', members: 5000, at: '2026-12-20T09:30', week: 11, batch: 'b-261220-p6-crew', link: 'body' },
  d1714:  { post: 'As a father', group: 'Moms and Dads of Massapequa', content: 'p8-asafather', term: 'g-momsanddadsofmassapequ', members: 5000, at: '2026-12-20T10:00', week: 11, batch: 'b-261220-p8-asafather', link: 'body' },
  d1715:  { post: 'The socks photo', group: 'Riverhead/Flanders Community Group', content: 'p9-socks', term: 'g-riverheadflanderscommu', members: 741, at: '2026-12-20T10:15', week: 11, batch: 'b-261220-p9-socks', link: 'body' },
  d1716:  { post: 'As a father', group: 'Moriches Moms & Dads Community Group', content: 'p8-asafather', term: 'g-morichesmomsdadscommun', members: 528, at: '2026-12-20T10:45', week: 11, batch: 'b-261220-p8-asafather', link: 'body' },
  d1717:  { post: 'The socks photo', group: 'Happy Days In Hampton Bays', content: 'p9-socks', term: 'g-happydaysinhamptonbays', members: 4000, at: '2026-12-21T08:00', week: 11, batch: 'b-261221-p9-socks', link: 'body' },
  d1718:  { post: 'First company photo', group: 'West Babylon NY Moms & Dads', content: 'p6-crew', term: 'g-westbabylonnymomsdads', members: 4000, at: '2026-12-21T08:15', week: 11, batch: 'b-261221-p6-crew', link: 'body' },
  d1719:  { post: 'As a father', group: 'Miller Place Parents & Communities', content: 'p8-asafather', term: 'g-millerplaceparentscomm', members: 2000, at: '2026-12-21T08:30', week: 11, batch: 'b-261221-p8-asafather', link: 'body' },
  d1720:  { post: 'Four generations in Suffolk', group: 'Centereach moms', content: 'p7-generations', term: 'g-centereachmoms', members: 0, at: '2026-12-21T08:45', week: 11, batch: 'b-261221-p7-generations', link: 'body' },
  d1721:  { post: 'First company photo', group: 'Miller Place / Sound Beach Community', content: 'p6-crew', term: 'g-millerplacesoundbeachc', members: 3000, at: '2026-12-23T08:00', week: 11, batch: 'b-261223-p6-crew', link: 'body' },
  d1722:  { post: 'Four generations in Suffolk', group: 'Kings Park Moms and Dads', content: 'p7-generations', term: 'g-kingsparkmomsanddads', members: 2000, at: '2026-12-23T08:15', week: 11, batch: 'b-261223-p7-generations', link: 'body' },
  d1723:  { post: 'The socks photo', group: 'Centereach moms', content: 'p9-socks', term: 'g-centereachmoms', members: 0, at: '2026-12-24T08:00', week: 11, batch: 'b-261224-p9-socks', link: 'body' },
  d1724:  { post: 'As a father', group: 'Wantagh Mammas', content: 'p8-asafather', term: 'g-wantaghmammas', members: 18000, at: '2026-12-26T08:00', week: 12, batch: 'b-261226-p8-asafather', link: 'body' },
  d1725:  { post: 'The socks photo', group: 'Islip Terrace And All Of The Islips', content: 'p9-socks', term: 'g-islipterraceandallofth', members: 13000, at: '2026-12-26T08:15', week: 12, batch: 'b-261226-p9-socks', link: 'body' },
  d1726:  { post: 'First company photo', group: 'East Islip Parents', content: 'p6-crew', term: 'g-eastislipparents', members: 6000, at: '2026-12-26T08:30', week: 12, batch: 'b-261226-p6-crew', link: 'body' },
  d1727:  { post: 'Four generations in Suffolk', group: 'East Islip, N.Y. 11730', content: 'p7-generations', term: 'g-eastislipny11730', members: 6000, at: '2026-12-26T08:45', week: 12, batch: 'b-261226-p7-generations', link: 'body' },
  d1728:  { post: 'The socks photo', group: 'Farmingville Community Page', content: 'p9-socks', term: 'g-farmingvillecommunityp', members: 4000, at: '2026-12-26T19:15', week: 12, batch: 'b-261226-p9-socks', link: 'body' },
  d1729:  { post: 'First company photo', group: 'Moriches Moms & Dads Community Group', content: 'p6-crew', term: 'g-morichesmomsdadscommun', members: 528, at: '2026-12-26T19:30', week: 12, batch: 'b-261226-p6-crew', link: 'body' },
  d1730:  { post: 'Four generations in Suffolk', group: 'Mom Life Long Island', content: 'p7-generations', term: 'g-momlifelongisland', members: 40000, at: '2026-12-27T08:00', week: 12, batch: 'b-261227-p7-generations', link: 'body' },
  d1731:  { post: 'First company photo', group: 'Islip Terrace And All Of The Islips', content: 'p6-crew', term: 'g-islipterraceandallofth', members: 13000, at: '2026-12-27T08:15', week: 12, batch: 'b-261227-p6-crew', link: 'body' },
  d1732:  { post: 'As a father', group: 'THE ORIGINAL Islip This & That', content: 'p8-asafather', term: 'g-theoriginalislipthisth', members: 11000, at: '2026-12-27T08:30', week: 12, batch: 'b-261227-p8-asafather', link: 'body' },
  d1733:  { post: 'The socks photo', group: 'East Islip, N.Y. 11730', content: 'p9-socks', term: 'g-eastislipny11730', members: 6000, at: '2026-12-27T08:45', week: 12, batch: 'b-261227-p9-socks', link: 'body' },
  d1734:  { post: 'First company photo', group: 'Sound Beach Neighbors', content: 'p6-crew', term: 'g-soundbeachneighbors', members: 6000, at: '2026-12-27T09:15', week: 12, batch: 'b-261227-p6-crew', link: 'body' },
  d1735:  { post: 'As a father', group: 'Islip Town New York Community', content: 'p8-asafather', term: 'g-isliptownnewyorkcommun', members: 5000, at: '2026-12-27T09:30', week: 12, batch: 'b-261227-p8-asafather', link: 'body' },
  d1736:  { post: 'Four generations in Suffolk', group: 'Moms and Dads of Massapequa', content: 'p7-generations', term: 'g-momsanddadsofmassapequ', members: 5000, at: '2026-12-27T10:00', week: 12, batch: 'b-261227-p7-generations', link: 'body' },
  d1737:  { post: 'First company photo', group: 'Riverhead/Flanders Community Group', content: 'p6-crew', term: 'g-riverheadflanderscommu', members: 741, at: '2026-12-27T10:15', week: 12, batch: 'b-261227-p6-crew', link: 'body' },
  d1738:  { post: 'As a father', group: 'Moriches Moms & Dads Community Group', content: 'p8-asafather', term: 'g-morichesmomsdadscommun', members: 528, at: '2026-12-27T10:45', week: 12, batch: 'b-261227-p8-asafather', link: 'body' },
  d1739:  { post: 'Four generations in Suffolk', group: 'Country Pointe Meadows Yaphank', content: 'p7-generations', term: 'g-countrypointemeadowsya', members: 398, at: '2026-12-27T11:00', week: 12, batch: 'b-261227-p7-generations', link: 'body' },
  d1740:  { post: 'The socks photo', group: 'Shirley and the Mastics. Our Town, Our Community, Our Home!', content: 'p9-socks', term: 'g-shirleyandthemasticsou', members: 57000, at: '2026-12-28T08:00', week: 12, batch: 'b-261228-p9-socks', link: 'comment' },
  d1741:  { post: 'First company photo', group: 'Miller Place Parents & Communities', content: 'p6-crew', term: 'g-millerplaceparentscomm', members: 2000, at: '2026-12-28T08:15', week: 12, batch: 'b-261228-p6-crew', link: 'body' },
  d1742:  { post: 'As a father', group: 'Centereach moms', content: 'p8-asafather', term: 'g-centereachmoms', members: 0, at: '2026-12-28T08:30', week: 12, batch: 'b-261228-p8-asafather', link: 'body' },
  d1743:  { post: 'The socks photo', group: 'Bay Ridge Talk', content: 'p9-socks', term: 'g-bayridgetalk', members: 33000, at: '2026-12-29T08:00', week: 12, batch: 'b-261229-p9-socks', link: 'body' },
  d1744:  { post: 'First company photo', group: 'Long Island Moms | Things To Do, Events & Local Businesses', content: 'p6-crew', term: 'g-longislandmomsthingsto', members: 9000, at: '2026-12-29T08:15', week: 12, batch: 'b-261229-p6-crew', link: 'body' },
  d1745:  { post: 'As a father', group: 'Going Local Long Island Community', content: 'p8-asafather', term: 'g-goinglocallongislandco', members: 8000, at: '2026-12-29T08:30', week: 12, batch: 'b-261229-p8-asafather', link: 'body' },
  d1746:  { post: 'Four generations in Suffolk', group: 'Rocky Point Friends & Rentals', content: 'p7-generations', term: 'g-rockypointfriendsrenta', members: 10000, at: '2026-12-30T08:00', week: 12, batch: 'b-261230-p7-generations', link: 'body' },
  d1747:  { post: 'The socks photo', group: 'Kings Park Downtown', content: 'p9-socks', term: 'g-kingsparkdowntown', members: 3000, at: '2026-12-30T08:15', week: 12, batch: 'b-261230-p9-socks', link: 'body' },
  d1748:  { post: 'As a father', group: 'Miller Place / Sound Beach Community', content: 'p8-asafather', term: 'g-millerplacesoundbeachc', members: 3000, at: '2026-12-30T08:30', week: 12, batch: 'b-261230-p8-asafather', link: 'body' },
  d1749:  { post: 'Four generations in Suffolk', group: 'Bay Shore Community Group', content: 'p7-generations', term: 'g-bayshorecommunitygroup', members: 2000, at: '2026-12-30T08:45', week: 12, batch: 'b-261230-p7-generations', link: 'body' },
  d1750:  { post: 'The socks photo', group: 'Kings Park Moms and Dads', content: 'p9-socks', term: 'g-kingsparkmomsanddads', members: 2000, at: '2026-12-30T14:30', week: 12, batch: 'b-261230-p9-socks', link: 'body' },
  d1751:  { post: 'First company photo', group: 'Lake Grove (NY) & Surrounding Areas Parents', content: 'p6-crew', term: 'g-lakegrovenysurrounding', members: 2000, at: '2026-12-30T14:45', week: 12, batch: 'b-261230-p6-crew', link: 'body' },
  d1752:  { post: 'As a father', group: 'The OFFICIAL Patchogue-Medford Mom’s & Dad’s Group', content: 'p8-asafather', term: 'g-theofficialpatchogueme', members: 6000, at: '2026-12-31T08:00', week: 12, batch: 'b-261231-p8-asafather', link: 'body' },

  // Paid placement: 3x/week (Mon/Wed/Fri, 3-7pm NY). Added 2026-12-05.
  d1753: { post: 'First company photo', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p6-crew', term: 'g-saintjamessmithtowninfor', members: 13000, at: '2026-12-07T16:10', week: 9, batch: 'b-261207-p6-crew', link: 'body' },
  d1754: { post: 'Four generations in Suffolk', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p7-generations', term: 'g-saintjamessmithtowninfor', members: 13000, at: '2026-12-09T17:40', week: 9, batch: 'b-261209-p7-generations', link: 'body' },
  d1755: { post: 'As a father', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p8-asafather', term: 'g-saintjamessmithtowninfor', members: 13000, at: '2026-12-11T17:40', week: 10, batch: 'b-261211-p8-asafather', link: 'body' },
  d1756: { post: 'The socks photo', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p9-socks', term: 'g-saintjamessmithtowninfor', members: 13000, at: '2026-12-14T17:40', week: 10, batch: 'b-261214-p9-socks', link: 'body' },
  d1757: { post: 'First company photo', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p6-crew', term: 'g-saintjamessmithtowninfor', members: 13000, at: '2026-12-16T17:10', week: 10, batch: 'b-261216-p6-crew', link: 'body' },
  d1758: { post: 'Four generations in Suffolk', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p7-generations', term: 'g-saintjamessmithtowninfor', members: 13000, at: '2026-12-18T16:15', week: 11, batch: 'b-261218-p7-generations', link: 'body' },
  d1759: { post: 'As a father', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p8-asafather', term: 'g-saintjamessmithtowninfor', members: 13000, at: '2026-12-21T17:00', week: 11, batch: 'b-261221-p8-asafather', link: 'body' },
  d1760: { post: 'The socks photo', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p9-socks', term: 'g-saintjamessmithtowninfor', members: 13000, at: '2026-12-23T18:35', week: 11, batch: 'b-261223-p9-socks', link: 'body' },
  d1761: { post: 'First company photo', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p6-crew', term: 'g-saintjamessmithtowninfor', members: 13000, at: '2026-12-28T16:15', week: 12, batch: 'b-261228-p6-crew', link: 'body' },
  d1762: { post: 'Four generations in Suffolk', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p7-generations', term: 'g-saintjamessmithtowninfor', members: 13000, at: '2026-12-30T18:30', week: 12, batch: 'b-261230-p7-generations', link: 'body' },
};

const DEST = 'https://quote.jagg-roofing.com/';

async function handleShortLink(url, request, env, ctx) {
  const slug = url.pathname.replace(/^\/+|\/+$/g, '').toLowerCase();

  // bare domain or unknown slug: send them to the quote page rather than a 404
  const entry = LINKS[slug];
  const target = new URL(DEST);
  target.searchParams.set('utm_source', 'facebook');
  target.searchParams.set('utm_medium', 'fb_group');
  target.searchParams.set('utm_campaign', 'rtw_jagg');
  if (entry) {
    target.searchParams.set('utm_content', entry.content);
    target.searchParams.set('utm_term', entry.term);
    target.searchParams.set('rtw_pid', slug);
  }

  const cf = request.cf || {};
  const ua = request.headers.get('user-agent') || '';
  // Facebook, Slack and friends fetch every link for a preview card. Those are
  // not people, and counting them would inflate every number on the dashboard.
  // The command-line agents matter just as much: a single verification sweep
  // over the link table put 283 machine hits into one day against about 20
  // real ones, and the dashboard reported all of them as clicks.
  const isBot = /bot|crawler|spider|facebookexternalhit|preview|slackbot|whatsapp|headless/i.test(ua)
    || /curl|wget|python-requests|python-urllib|go-http|okhttp|java\/|libwww|scrapy|axios|node-fetch|httpie|postman|checker|monitor|scan|probe|insomnia/i.test(ua)
    || ua === ''
    // Our own checks pass ?qa=1. A spoofed browser user-agent is the only way
    // past Cloudflare's block on script clients, so the user-agent cannot be
    // what identifies them.
    || url.searchParams.get('qa') === '1';

  // Only a slug that exists is a campaign click. Everything else hitting this
  // Worker is a scanner walking for .env, wp-admin, xmlrpc.php and the like,
  // and writing those rows is what put "wp-login.php" in the post report.
  if (env.DB && entry) {
    const now = new Date();
    ctx.waitUntil(env.DB.prepare(
      `INSERT INTO clicks (slug, ts, day, city, region, country, device, bot, ua)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(slug, now.toISOString(), localDay(now), cf.city || null, cf.region || null,
            cf.country || null, /mobile|android|iphone/i.test(ua) ? 'mobile' : 'desktop',
            isBot ? 1 : 0, ua.slice(0, 200) || null)
      .run().catch((e) => console.error('click insert failed', e && e.message)));
  }

  console.log(JSON.stringify({
    evt: 'click', slug, known: !!entry, bot: isBot,
    post: entry ? entry.post : null, group: entry ? entry.group : null,
    city: cf.city || null, region: cf.region || null, country: cf.country || null,
    ua: (request.headers.get('user-agent') || '').slice(0, 120),
    ref: request.headers.get('referer') || null,
    ts: new Date().toISOString(),
  }));

  return Response.redirect(target.toString(), 302);
}

/* ------------------------------------------- lead source history report */

/**
 * Counts jobs by lead source and month over a date range.
 *
 * AccuLynx has no lead-source filter and does not expand leadSource on the
 * list endpoint, so this lists job ids for the range and then reads each job
 * individually. Jobs are fetched in small concurrent batches to stay inside
 * the documented rate limit.
 */
async function handleLeadSourceReport(url, env) {
  const token = url.searchParams.get('token') || '';
  if (!env.DIAG_TOKEN || token !== env.DIAG_TOKEN) return json({ ok: false, error: 'Not found' }, 404);

  const from = url.searchParams.get('from') || '2026-06-01';
  const to = url.searchParams.get('to') || '2026-10-31';
  const cap = Math.min(Number(url.searchParams.get('cap') || 400), 800);

  // 1. page the job list for the window
  const ids = [];
  let start = 0;
  while (ids.length < cap) {
    const page = await acculynx(env,
      `/jobs?startDate=${from}&endDate=${to}&dateFilterType=CreatedDate` +
      `&pageSize=25&pageStartIndex=${start}&sortBy=CreatedDate&sortOrder=Ascending`);
    const rows = listOf(page);
    if (!rows.length) break;
    for (const r of rows) if (r && r.id) ids.push(r.id);
    if (rows.length < 25) break;
    start += 25;
  }

  if (url.searchParams.get('debug')) {
    const one = ids.length ? await acculynx(env, `/jobs/${ids[0]}`) : null;
    return json({ ok: true, found: ids.length, sampleKeys: one ? Object.keys(one) : [], sample: one });
  }

  // 2. read each job for its lead source, 6 at a time
  const byMonth = {};
  const bySource = {};
  let read = 0, failed = 0;
  for (let i = 0; i < ids.length; i += 6) {
    const batch = await Promise.all(ids.slice(i, i + 6).map((id) =>
      acculynx(env, `/jobs/${id}`).catch(() => null)));
    for (const j of batch) {
      if (!j) { failed++; continue; }
      read++;
      const src = (j.leadSource && (j.leadSource.name || j.leadSource.description)) || 'None';
      const created = String(j.createdDate || j.created || j.createdOn || '').slice(0, 7) || 'unknown';
      bySource[src] = (bySource[src] || 0) + 1;
      byMonth[created] = byMonth[created] || {};
      byMonth[created][src] = (byMonth[created][src] || 0) + 1;
    }
  }

  return json({
    ok: true, from, to,
    jobsInRange: ids.length, read, failed,
    bySource: Object.fromEntries(Object.entries(bySource).sort((a, b) => b[1] - a[1])),
    byMonth: Object.fromEntries(Object.entries(byMonth).sort()),
  });
}

/* ------------------------------------------------- scheduling checklist */

/**
 * Tracks which placements have actually been queued in groupposting.com.
 *
 * Open to anyone holding the link, both reads and writes. See the note on the
 * write path for why the key gate was taken out.
 */
async function handleSchedule(request, env) {
  if (!env.DB) return json({ ok: false, error: 'No database binding' }, 503);

  if (request.method === 'GET') {
    const rs = await env.DB.prepare(
      'SELECT slug, done_at, done_by FROM placements_done').all();
    const done = {};
    for (const r of rs.results || []) done[r.slug] = { at: r.done_at, by: r.done_by };
    return json({ ok: true, done });
  }

  if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405);

  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'Bad request' }, 400); }

  // No key check. Gating writes behind a ?k= meant bookmarks and copied links
  // silently disabled every button, which made the feature look broken three
  // times running. The stakes here are a checkbox on an unlisted page, and
  // reliability is worth more than stopping an accidental toggle.
  const slug = String(body.slug || '').toLowerCase();
  if (!LINKS[slug]) return json({ ok: false, error: 'Unknown placement' }, 400);
  const by = String(body.by || '').slice(0, 40) || null;

  if (body.done) {
    await env.DB.prepare(
      `INSERT INTO placements_done (slug, done_at, done_by) VALUES (?, ?, ?)
       ON CONFLICT(slug) DO UPDATE SET done_at = excluded.done_at, done_by = excluded.done_by`)
      .bind(slug, new Date().toISOString(), by).run();
  } else {
    await env.DB.prepare('DELETE FROM placements_done WHERE slug = ?').bind(slug).run();
  }
  return json({ ok: true, slug, done: !!body.done });
}

/* ------------------------------------------------------- join tracking */

/**
 * Which groups the VA has requested to join.
 *
 * Open like the posting checklist, and for the same reason. Status is a free
 * string rather than a boolean because a join request can be sent, accepted or
 * declined, and "declined" is the one worth keeping — it stops the group being
 * handed back to the VA next week.
 */
/**
 * Records how far a visit got through the quote form.
 *
 * Writes a step number and nothing else. The body is read defensively and
 * every field is clamped, because this endpoint is public and unauthenticated
 * -- it has to be, the form is public -- so the only safe assumption is that
 * anything can arrive. A bad body is dropped silently rather than erroring,
 * since a visitor should never see a tracking failure.
 */
async function handleFunnel(request, env, ctx) {
  if (request.method !== 'POST') return json({ ok: false }, 405);
  if (!env.DB) return json({ ok: true });

  let b;
  try { b = await request.json(); } catch { return json({ ok: true }); }

  const sid = String(b.sid || '').slice(0, 40);
  const step = Number(b.step);
  if (!/^[A-Za-z0-9_-]{6,40}$/.test(sid)) return json({ ok: true });
  if (!Number.isInteger(step) || step < 0 || (step > 10 && step !== 99)) return json({ ok: true });

  const slug = /^[A-Za-z0-9_-]{1,24}$/.test(String(b.slug || '')) ? String(b.slug) : null;
  // Our own checks pass ?qa=1. The browser already suppresses the beacon, but
  // this endpoint is public and the flag costs nothing to honour here too.
  if (/[?&]qa=1\b/.test(new URL(request.url).search)
      || /[?&]qa=1\b/.test(String(b.href || ''))) return json({ ok: true });

  const ua = request.headers.get('user-agent') || '';
  // Same user-agent filter as the click handler. It only catches machines that
  // say what they are: the scanner walking every new link spoofs a browser and
  // passes this cleanly, which is why the dashboard classifies by geography as
  // well, borrowed from the click that landed the visit.
  if (/bot|crawler|spider|facebookexternalhit|preview|slackbot|whatsapp|headless|curl|wget|python-|go-http|okhttp|java\/|scrapy|axios|node-fetch|httpie|postman|monitor|scan|probe/i.test(ua)
      || ua === '') return json({ ok: true });

  const now = new Date();
  ctx.waitUntil(env.DB.prepare(
    `INSERT INTO funnel (sid, step, slug, mobile, ts, day) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(sid, step) DO NOTHING`)
    .bind(sid, step, slug, b.mobile ? 1 : 0, now.toISOString(), localDay(now))
    .run().catch((e) => console.error('funnel insert failed', e && e.message)));

  return json({ ok: true });
}

async function handleJoins(request, env) {
  if (!env.DB) return json({ ok: false, error: 'No database binding' }, 503);

  if (request.method === 'GET') {
    const rs = await env.DB.prepare(
      'SELECT gid, status, done_at, done_by FROM group_joins').all();
    const rows = {};
    for (const r of rs.results || []) {
      rows[r.gid] = { status: r.status, at: r.done_at, by: r.done_by };
    }
    return json({ ok: true, joins: rows });
  }

  if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405);

  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'Bad request' }, 400); }

  const gid = String(body.gid || '').slice(0, 80);
  if (!/^[a-z0-9-]{3,80}$/.test(gid)) return json({ ok: false, error: 'Bad group id' }, 400);
  const status = String(body.status || '');
  const by = String(body.by || '').slice(0, 40) || null;

  if (!status) {
    await env.DB.prepare('DELETE FROM group_joins WHERE gid = ?').bind(gid).run();
    return json({ ok: true, gid, status: null });
  }
  // 'left' and 'keeping' belong to the Leave list -- groups already joined that
  // turned out to be in Brooklyn, Syracuse, Dorset or Western Australia. Same
  // table, same shared marks; the board decides which verbs a row offers.
  if (!['requested', 'joined', 'declined', 'left', 'keeping'].includes(status)) {
    return json({ ok: false, error: 'Bad status' }, 400);
  }
  await env.DB.prepare(
    `INSERT INTO group_joins (gid, status, done_at, done_by) VALUES (?, ?, ?, ?)
     ON CONFLICT(gid) DO UPDATE SET status = excluded.status,
       done_at = excluded.done_at, done_by = excluded.done_by`)
    .bind(gid, status, new Date().toISOString(), by).run();
  return json({ ok: true, gid, status });
}

/* --------------------------------------------------- lead reconciliation */

/**
 * Pulls jobs from AccuLynx for a window and upserts the ones carrying our lead
 * source into D1.
 *
 * The form already writes every lead it creates, so this is a reconciliation
 * pass, not the primary path. It matters because the dashboard's numbers get
 * emailed to the owner: this is how we prove the count matches the CRM rather
 * than asking anyone to take it on faith. It also backfills leads created
 * before the dashboard existed.
 *
 * AccuLynx cannot filter by lead source and does not expand it on the list
 * endpoint, so each job in the window has to be read individually.
 */
async function handleSyncLeads(url, env) {
  const token = url.searchParams.get('token') || '';
  if (!env.DIAG_TOKEN || token !== env.DIAG_TOKEN) return json({ ok: false, error: 'Not found' }, 404);
  if (!env.DB) return json({ ok: false, error: 'No database binding' }, 503);

  const want = (env.LEAD_SOURCE_NAME || 'Hey Aaron').trim().toLowerCase();
  const from = url.searchParams.get('from') || '2026-11-01';
  const to = url.searchParams.get('to') || localDay();
  const cap = Math.min(Number(url.searchParams.get('cap') || 300), 600);

  const ids = [];
  let start = 0;
  while (ids.length < cap) {
    const page = await acculynx(env,
      `/jobs?startDate=${from}&endDate=${to}&dateFilterType=CreatedDate` +
      `&pageSize=25&pageStartIndex=${start}&sortBy=CreatedDate&sortOrder=Ascending`);
    const rows = listOf(page);
    if (!rows.length) break;
    for (const r of rows) if (r && r.id) ids.push(r.id);
    if (rows.length < 25) break;
    start += 25;
  }

  const matched = [];
  let read = 0, failed = 0;
  for (let i = 0; i < ids.length; i += 6) {
    const batch = await Promise.all(ids.slice(i, i + 6).map((id) =>
      acculynx(env, `/jobs/${id}`).catch(() => null)));
    for (const j of batch) {
      if (!j) { failed++; continue; }
      read++;
      const src = (j.leadSource && (j.leadSource.name || j.leadSource.description)) || '';
      if (src.trim().toLowerCase() !== want) continue;

      // Test jobs are deliberately named so they can be excluded and deleted.
      const label = JSON.stringify(j).slice(0, 4000);
      if (/ZZTEST/i.test(label)) continue;

      const notes = String(j.notes || j.note || '');
      const m = notes.match(/rtw_pid=([a-z0-9]+)/i);
      const created = String(j.createdDate || j.created || j.createdOn || '');
      const addr = j.locationAddress || j.jobAddress || {};
      matched.push({
        job_id: String(j.id),
        created,
        day: created.slice(0, 10) || localDay(),
        lead_source: src,
        slug: m ? m[1].toLowerCase() : null,
        town: addr.city || null,
        trade: (listOf(j.tradeTypes).map(nameOf).filter(Boolean).join(', ')) || null,
      });
    }
  }

  if (matched.length) {
    await env.DB.batch(matched.map((r) => env.DB.prepare(
      `INSERT OR REPLACE INTO leads
         (job_id, created, day, lead_source, slug, town, trade, synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(r.job_id, r.created, r.day, r.lead_source, r.slug, r.town, r.trade,
            new Date().toISOString())));
  }

  const have = await env.DB.prepare(
    'SELECT COUNT(*) AS n, SUM(CASE WHEN slug IS NULL THEN 1 ELSE 0 END) AS untraced FROM leads').first();

  return json({
    ok: true, from, to, leadSource: env.LEAD_SOURCE_NAME || 'Hey Aaron',
    jobsInWindow: ids.length, read, failed,
    matchedThisSource: matched.length,
    leadsInDashboard: have && have.n, untraced: have && have.untraced,
    slugs: matched.reduce((a, r) => { const k = r.slug || '(none)'; a[k] = (a[k] || 0) + 1; return a; }, {}),
  });
}

/* ------------------------------------------------------------ lead intake */

async function handleLead(request, env, ctx) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'Bad request' }, 400); }

  // The short forms ask for first and last name separately, so the CRM gets
  // the split the person made rather than one we inferred. The long form on
  // the live page still sends a single `name`; splitName covers that.
  const firstIn = String(body.firstName || '').trim().replace(/\s+/g, ' ');
  const lastIn  = String(body.lastName  || '').trim().replace(/\s+/g, ' ');
  const name = String(body.name || '').trim() || [firstIn, lastIn].filter(Boolean).join(' ');
  const phoneDigits = String(body.phoneDigits || '').replace(/\D/g, '');
  const email = String(body.email || '').trim();
  const street1 = String(body.street1 || '').trim();
  const city = String(body.city || '').trim();
  const state = String(body.state || '').trim();
  const zip = String(body.zip || '').trim();
  const service = String(body.service || '').trim();

  // The short form asks for a name, a mobile number and the trade, and nothing
  // else: JAGG take the address on the call-back, and every extra field on a
  // phone costs leads. A name and a number are therefore the whole floor. The
  // long form still sends a full address and still reaches AccuLynx with one.
  const fullAddress = Boolean(street1 && city && state && zip);
  if (!name || phoneDigits.length < 7) {
    return json({ ok: false, error: 'Missing required fields' }, 400);
  }
  if (!env.ACCULYNX_API_KEY) {
    ctx.waitUntil(notifyFallback(env, body, 'ACCULYNX_API_KEY is not configured'));
    return json({ ok: false, error: 'CRM not configured' }, 500);
  }

  const guessed = splitName(name);
  const firstName = firstIn || guessed.firstName;
  const lastName  = lastIn  || guessed.lastName;
  let fromSlug = null;
  try {
    fromSlug = new URLSearchParams(String(body.utm || '').replace(/^\?/, '')).get('rtw_pid');
  } catch { /* ignore */ }
  const noteLines = [
    'Submitted from the JAGG estimate landing page.',
    fromSlug ? 'Facebook post: ' + fromSlug : '',
    service ? 'Service requested: ' + service : 'Service requested: (not specified)',
    fullAddress ? '' :
      ('*** NO ADDRESS AT THIS POINT - check the Address field: if it is filled in they added it right after submitting. If it is empty, get it on the call back. Town given: ' + (city || '(none)') + ' ***'),
    body.pageUrl ? 'Page: ' + body.pageUrl : '',
    body.referrer ? 'Referrer: ' + body.referrer : '',
    body.utm ? 'Query: ' + body.utm : '',
  ].filter(Boolean);
  const notes = noteLines.join('\n').slice(0, 1000);

  try {
    const lookups = await getLookups(env);

    // AccuLynx requires a 10-digit national number; keep the raw entry in the
    // note when it isn't a US/CA number so nothing is silently dropped.
    const national = phoneDigits.length > 10 ? phoneDigits.slice(-10) : phoneDigits;
    const phoneOk = /^\d{10}$/.test(national);

    // A number we cannot attach as a phone entry must be impossible to miss.
    // It used to be appended to the end of the note, below the referrer and
    // the query string, which is where our one lead's number went.
    const rawPhone = String(body.phone || '').trim();
    const phoneNote = phoneOk ? '' :
      ('*** PHONE NOT ATTACHED - CALL THIS NUMBER: ' +
       (rawPhone || '(none entered)') + ' ***\n' +
       (body.dialCode ? 'Country dial code: +' + String(body.dialCode) + '\n' : ''));
    const contactBody = {
      firstName,
      lastName,
      note: phoneNote + notes,
      phoneNumbers: phoneOk
        ? [{ number: national, primary: true, type: 'Mobile', hasTextingAvailable: true }]
        : [],
    };
    if (lookups.contactTypeId) contactBody.contactTypeIds = [lookups.contactTypeId];
    if (email) contactBody.emailAddresses = [{ address: email, primary: true, type: 'Personal' }];

    const created = await acculynx(env, '/contacts', {
      method: 'POST',
      body: JSON.stringify(contactBody),
    });

    const contactId = created && (created.id || created.contactId || (created.data && created.data.id));
    if (!contactId) throw new Error('No contact id returned: ' + JSON.stringify(created).slice(0, 300));

    const jobBody = {
      contact: { id: contactId },
      priority: 'Normal',
      // The same warning on the job, because that is the record Jacob opens.
      // The phone lives on the contact and is easy to miss from here.
      notes: phoneNote + notes,
    };
    // A partial address is worse than none: it reaches AccuLynx looking
    // authoritative and sends somebody to a town with no street. Send the
    // address only when it is complete; the note carries the town otherwise.
    if (fullAddress) {
      jobBody.locationAddress = { street1, city, state, country: 'US', zipCode: zip };
    }
    if (lookups.leadSourceId) jobBody.leadSource = { id: lookups.leadSourceId };
    const trades = tradeIdsFor(service, lookups.tradeByName);
    if (trades.length) jobBody.tradeTypes = trades;

    const job = await acculynx(env, '/jobs', { method: 'POST', body: JSON.stringify(jobBody) });
    const jobId = job && (job.id || job.jobId);

    // Record the lead locally too. The form knows which post produced it; by
    // the time it reaches AccuLynx that is buried in a free-text note, so this
    // is the only place the attribution is cheap and certain.
    // Keep the whole submission. Our one lead reached AccuLynx without its
    // phone number and there was nowhere else to look, because this row held
    // only a job id, a town and a trade. The wide insert needs migration 0006;
    // until that has run it fails and the narrow one still records the lead,
    // so this ships safely ahead of the migration.
    if (env.DB && jobId) {
      const now = new Date();
      const iso = now.toISOString(), day = localDay(now);
      const src = env.LEAD_SOURCE_NAME || null;
      const wide = env.DB.prepare(
        `INSERT OR REPLACE INTO leads
           (job_id, created, day, lead_source, slug, town, trade, synced_at,
            name, phone, email, street1, state, zip, phone_to_crm)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(String(jobId), iso, day, src, fromSlug, city || null, service || null, iso,
              name || null, rawPhone || null, email || null,
              street1 || null, state || null, zip || null, phoneOk ? 1 : 0);
      const narrow = env.DB.prepare(
        `INSERT OR REPLACE INTO leads
           (job_id, created, day, lead_source, slug, town, trade, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(String(jobId), iso, day, src, fromSlug, city || null, service || null, iso);
      ctx.waitUntil(wide.run().catch(() => narrow.run())
        .catch((e) => console.error('lead insert failed', e && e.message)));
    }

    // No assignment. JAGG assign leads by hand and that is deliberate, so the
    // worker leaves ownership alone: an API-set representative writes no
    // history entry, fires no automation, and -- because the lead then looks
    // claimed -- stops the person who would have picked it up. We proved that
    // on a test lead that sat silent for half an hour.
    //
    // Which leaves the alert to us. AccuLynx's Lead Assigned automation can
    // only fire once somebody has already opened the lead, so it confirms what
    // a human has seen rather than telling them to look.
    {
      const d = {
        name, firstName, lastName, phone: rawPhone, phoneDigits, phoneOk,
        email, street1, city, state, zip, service, jobId,
        origin: leadOrigin(fromSlug),
        submittedLabel: new Date().toLocaleTimeString('en-US', {
          hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York',
        }) + ' ET',
      };
      ctx.waitUntil(notifyLead(env, d));
      ctx.waitUntil(textLead(env, d));
    }

    // A lead we cannot ring is barely a lead. Say so immediately rather than
    // letting it be found ten days later.
    if (!phoneOk) {
      ctx.waitUntil(notifyFallback(
        env, body,
        'Lead CREATED in AccuLynx (job ' + jobId + ') but the phone number could ' +
        'not be attached to the contact: ' + (rawPhone ? rawPhone.replace(/\d/g, 'x').length +
        ' characters entered, not a 10-digit US number' : 'nothing entered') +
        '. The number is in the note on both records.'));
    }

    return json({ ok: true, jobId });
  } catch (err) {
    console.error('AccuLynx submission failed', err && err.message);
    // Never lose the lead because the CRM is down.
    ctx.waitUntil(notifyFallback(env, body, err && err.message));
    return json({ ok: false, error: 'CRM submission failed' }, 502);
  }
}

/* ------------------------------------------------- rep lead notifications

   Fired the instant AccuLynx returns a job id, not on a cron. Contact rates
   fall away fast, and a rep who has to open a CRM to find a phone number is a
   rep who calls later than one who can tap the notification.

   Every field below comes from the form payload as it is actually sent --
   name, phone, email, street1, city, state, zip, service -- plus the slug in
   the utm, which is the only place the post and group live. Nothing is
   invented: if a value is absent the line is left out rather than guessed.

   Both senders are inert until their secrets exist, so this ships safely
   before the addresses and numbers are set:
     REP_EMAILS   comma-separated, e.g. "jacob@...,sales@..."
     REP_SMS      comma-separated E.164, e.g. "+16315550142,+16315550143"
     TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_FROM
*/

function leadOrigin(slug) {
  const e = slug && LINKS[slug];
  if (!e) return null;
  return { group: e.group || null, post: e.post || null };
}

function minutesAgo(iso) {
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return m <= 1 ? 'just now' : m + ' min ago';
}

function escHtml(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function notifyLead(env, d) {
  const to = String(env.REP_EMAILS || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!env.RESEND_API_KEY || !to.length) return;

  // "NY 11946", not "NY, 11946" -- state and zip are one unit in a US address.
  const region = [d.state, d.zip].filter(Boolean).join(' ');
  const where = [d.street1, d.city, region].filter(Boolean).join(', ');
  const from = d.origin
    ? escHtml(d.origin.group) + ' on Facebook' +
      (d.origin.post ? ' &mdash; &ldquo;' + escHtml(d.origin.post) + '&rdquo;' : '')
    : null;

  const subject = d.phoneOk
    ? 'New JAGG lead \u00b7 ' + (d.city || 'no city') + ' \u00b7 ' +
      (d.service || 'service not given') + ' \u2014 call ' + (d.firstName || 'them') + ' now'
    : 'JAGG lead with a BAD PHONE \u00b7 ' + (d.city || 'no city') + ' \u00b7 ' +
      (d.service || 'service not given') + ' \u2014 number in the body';

  const row = (k, v) => v ? '<tr><td style="padding:3px 14px 3px 0;color:#667">' + k +
    '</td><td style="padding:3px 0"><b>' + v + '</b></td></tr>' : '';

  const head = d.phoneOk
    ? '<p style="font-size:17px;margin:0 0 14px"><b>' + escHtml(d.name) +
      '</b> just asked for an estimate.</p>' +
      '<p style="font-size:24px;margin:0 0 16px"><a href="tel:' + escHtml(d.phoneDigits) +
      '" style="color:#f63f0a;text-decoration:none"><b>' + escHtml(d.phone) + '</b></a></p>'
    : '<p style="font-size:17px;margin:0 0 10px"><b>' + escHtml(d.name) +
      '</b> asked for an estimate, but what they typed is not a valid ten-digit ' +
      'number, so AccuLynx has no phone on the contact.</p>' +
      '<p style="font-size:20px;margin:0 0 6px">They typed: <b>' +
      escHtml(d.phone || '(nothing)') + '</b></p>' +
      '<p style="margin:0 0 16px;color:#667">Try it as typed. If it fails, email them ' +
      '&mdash; the address was validated.</p>';

  const html = head + '<table cellpadding="0" cellspacing="0" style="font-size:15px">' +
    row('Wants', escHtml(d.service)) +
    row('Address', escHtml(where)) +
    row('Email', escHtml(d.email)) +
    row('Submitted', escHtml(d.submittedLabel)) +
    row('Came from', from) +
    row('AccuLynx job', escHtml(d.jobId)) +
    '</table>' +
    (d.origin ? '<p style="font-size:14px;color:#667;margin:16px 0 0">Opener: ' +
      '&ldquo;Hi ' + escHtml(d.firstName) + ', it&rsquo;s [name] from JAGG &mdash; you saw our ' +
      'post in ' + escHtml(d.origin.group) + ' and asked about ' +
      escHtml(String(d.service || 'your roof').toLowerCase()) + '.&rdquo;</p>' : '');

  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + env.RESEND_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({
        from: env.NOTIFY_FROM || 'JAGG Estimates <leads@jaggroofingsidingandwindows.com>',
        to, subject, html,
      }),
    });
  } catch (e) {
    console.error('rep email failed', e && e.message);
  }
}

async function textLead(env, d) {
  const to = String(env.REP_SMS || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!to.length || !env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN || !env.TWILIO_FROM) return;

  // Under 160 characters or the carrier splits it and the halves can arrive
  // out of order. Surname is an initial for that reason, not for privacy.
  const initial = d.lastName && d.lastName !== d.firstName ? ' ' + d.lastName[0] : '';
  const src = d.origin ? ' From the ' + d.origin.group + ' FB post.' : '';
  const body = (d.phoneOk
    ? 'JAGG lead: ' + d.firstName + initial + ', ' + (d.city || '?') + ' \u2014 ' +
      (d.service || 'service not given') + '. ' + d.phone + ' \u2014 tap to call.' +
      src + ' Expecting a call today.'
    : 'JAGG lead, BAD PHONE: ' + d.firstName + initial + ', ' + (d.city || '?') + ' \u2014 ' +
      (d.service || 'service not given') + '. They typed ' + (d.phone || 'nothing') +
      '. Email ' + (d.email || 'none given') + '. Details in AccuLynx.'
  ).slice(0, 320);

  const url = 'https://api.twilio.com/2010-04-01/Accounts/' +
    env.TWILIO_ACCOUNT_SID + '/Messages.json';
  const auth = 'Basic ' + btoa(env.TWILIO_ACCOUNT_SID + ':' + env.TWILIO_AUTH_TOKEN);
  for (const number of to) {
    try {
      await fetch(url, {
        method: 'POST',
        headers: { authorization: auth, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ To: number, From: env.TWILIO_FROM, Body: body }),
      });
    } catch (e) {
      console.error('rep text failed for ' + number, e && e.message);
    }
  }
}

/**
 * The address a caller added on the second step, after their lead was already
 * safely in AccuLynx.
 *
 * It writes the address onto the AccuLynx job itself:
 *   PUT /api/v2/jobs/{jobId}/address  -> 204 No Content
 *   body: street1, street2, city, state, country, zipCode
 * (apidocs.acculynx.com/reference/putjoblocationaddress, "Update Job Address")
 *
 * The lead is already in AccuLynx by this point, so a failure here costs
 * nothing: we still store the address on our own row and still text/email it
 * to whoever is about to dial. The message says plainly whether it made it
 * onto the job record, so nobody has to assume.
 */
async function handleLeadAddress(request, env, ctx) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'Bad request' }, 400); }

  const jobId   = String(body.jobId || '').trim();
  const street1 = String(body.street1 || '').trim();
  const city    = String(body.city || '').trim();
  const state   = String(body.state || '').trim().toUpperCase().slice(0, 2);
  const zip     = String(body.zip || '').trim();

  if (!jobId) return json({ ok: false, error: 'Missing job' }, 400);
  if (!street1 && !city && !zip) return json({ ok: true, skipped: true });

  // Only a job this worker created in the last day can be amended, so a stray
  // POST cannot write an address onto somebody else's record.
  let row = null;
  if (env.DB) {
    try {
      row = await env.DB.prepare(
        'SELECT job_id, name, phone, slug, created FROM leads WHERE job_id = ?')
        .bind(jobId).first();
    } catch (e) { console.error('lead lookup failed', e && e.message); }
  }
  if (!row) return json({ ok: false, error: 'Unknown job' }, 404);
  if (Date.now() - Date.parse(row.created || 0) > 24 * 60 * 60 * 1000) {
    return json({ ok: false, error: 'Too late' }, 409);
  }

  if (env.DB) {
    ctx.waitUntil(env.DB.prepare(
      'UPDATE leads SET street1 = ?, town = COALESCE(NULLIF(?, \'\'), town), state = ?, zip = ? WHERE job_id = ?')
      .bind(street1 || null, city, state || null, zip || null, jobId)
      .run().catch((e) => console.error('address update failed', e && e.message)));
  }

  // Onto the AccuLynx job record. Field names and lengths are the documented
  // ones; state stays the 2-letter code even though the API allows 50.
  let onCrm = false;
  let crmError = '';
  if (env.ACCULYNX_API_KEY) {
    try {
      await acculynx(env, '/jobs/' + encodeURIComponent(jobId) + '/address', {
        method: 'PUT',
        body: JSON.stringify({
          street1: street1.slice(0, 250),
          city: city.slice(0, 50),
          state: state.slice(0, 50),
          country: 'US',
          zipCode: zip.slice(0, 10),
        }),
      });
      onCrm = true;
    } catch (e) {
      crmError = (e && e.message) || 'unknown';
      console.error('acculynx address update failed', crmError);
    }
  } else {
    crmError = 'ACCULYNX_API_KEY is not configured';
  }

  const region = [state, zip].filter(Boolean).join(' ');
  const where = [street1, city, region].filter(Boolean).join(', ');
  const who = row.name || 'the caller';
  ctx.waitUntil(notifyAddress(env, { jobId, who, where, phone: row.phone || '', onCrm }));

  console.log(JSON.stringify({ evt: 'lead-address', jobId, hasStreet: !!street1, onCrm, crmError, ts: new Date().toISOString() }));
  return json({ ok: true, crm: onCrm });
}

/** One short follow-up, email and text, so the address reaches the person
 *  about to dial without them opening AccuLynx at all. */
async function notifyAddress(env, d) {
  const subject = 'Address for ' + d.who + ' \u2014 JAGG job ' + d.jobId;
  const line = d.who + ' added their address: ' + d.where +
    (d.phone ? ' \u00b7 ' + d.phone : '') + ' (AccuLynx job ' + d.jobId + '). ' +
    (d.onCrm
      ? 'It is on the AccuLynx job record \u2014 nothing to do.'
      : 'It did NOT save to AccuLynx \u2014 copy it across by hand.');

  const to = String(env.REP_EMAILS || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (env.RESEND_API_KEY && to.length) {
    try {
      await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + env.RESEND_API_KEY,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          from: env.NOTIFY_FROM || 'JAGG leads <leads@jagg-roofing.com>',
          to,
          subject,
          html: '<p style="font:16px/1.5 system-ui,sans-serif">' + escHtml(line) + '</p>',
        }),
      });
    } catch (e) { console.error('address email failed', e && e.message); }
  }

  const sms = String(env.REP_SMS || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (sms.length && env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM) {
    const url = 'https://api.twilio.com/2010-04-01/Accounts/' +
      env.TWILIO_ACCOUNT_SID + '/Messages.json';
    const auth = 'Basic ' + btoa(env.TWILIO_ACCOUNT_SID + ':' + env.TWILIO_AUTH_TOKEN);
    for (const number of sms) {
      try {
        await fetch(url, {
          method: 'POST',
          headers: { authorization: auth, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            To: number, From: env.TWILIO_FROM,
            Body: ('JAGG: ' + d.who + ' added an address \u2014 ' + d.where +
                   '. Job ' + d.jobId + '. ' +
                   (d.onCrm ? 'Saved to AccuLynx.' : 'NOT on the AccuLynx record \u2014 add it by hand.')
                  ).slice(0, 320),
          }),
        });
      } catch (e) { console.error('address text failed for ' + number, e && e.message); }
    }
  }
}

async function notifyFallback(env, body, reason) {
  if (!env.RESEND_API_KEY || !env.NOTIFY_EMAIL) return;
  const rows = Object.entries(body)
    .map(([k, v]) => '<tr><td><b>' + k + '</b></td><td>' + String(v ?? '') + '</td></tr>')
    .join('');
  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + env.RESEND_API_KEY,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        from: env.NOTIFY_FROM || 'JAGG Estimates <leads@jaggroofingsidingandwindows.com>',
        to: [env.NOTIFY_EMAIL],
        subject: 'JAGG estimate request (AccuLynx handoff failed)',
        html:
          '<p>A form submission could not be written to AccuLynx.</p><p><b>Reason:</b> ' +
          String(reason || 'unknown') +
          '</p><table border="1" cellpadding="6" cellspacing="0">' + rows + '</table>',
      }),
    });
  } catch (e) {
    console.error('Fallback notification failed', e && e.message);
  }
}
