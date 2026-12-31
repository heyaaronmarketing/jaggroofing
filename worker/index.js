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
    for (const priv of ['/review/groups', '/review/stats', '/review/join', '/review/rules',
                        '/review/lookup']) {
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
      // Take the HIGHEST week that claims today, not the first one found.
      // Rebuilding a week leaves its old entries behind in LINKS -- they keep
      // redirecting, which is the point -- and some of them carry a date that
      // has since moved to a newer page. Taking the first match sent Today to
      // week 12 for a day that now lives on week 13, and the page answered
      // "nothing is scheduled".
      let week = null;
      for (const e of Object.values(LINKS)) {
        if (e.at && e.at.slice(0, 10) === day && (week === null || e.week > week)) {
          week = e.week;
        }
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

    if (url.pathname === '/api/group-campaign.json') return handleGroupCampaign(env);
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

/* ===================================================================== *
 * /api/group-campaign.json
 *
 * A public, aggregates-only feed of how this Facebook-group campaign is
 * actually performing, for Hey Aaron! Marketing's own site to consume and
 * promote. Deliberately BESPOKE rather than the schema-1.1 case-study feed
 * the other clients serve: that one is built around Google clicks and AI
 * citations and would bake an empty page for a campaign measured in posts,
 * groups and quote requests.
 *
 * Everything is computed live from D1 and LINKS on each request, so it is
 * current to the last Done click rather than to the last deploy.
 *
 * WHAT IS DELIBERATELY NOT IN HERE, and must stay out:
 *   - group names, group ids, or the posting schedule. The vetted group list
 *     is the whole competitive asset of the service, and it also maps the
 *     client's own Facebook membership.
 *   - anything about an individual lead: no names, phones, emails, addresses,
 *     or town names. Town COUNT only -- a town name beside a date is close to
 *     an identity in a small Suffolk hamlet.
 *   - post titles. The creative is the other half of the service.
 * ===================================================================== */
const CAMPAIGN = {
  id: 'jagg-roofing',
  client: 'JAGG Roofing, Siding & Windows',
  trade: 'Roofing, siding and windows',
  market: 'Suffolk County, Long Island, NY',
  service: 'Facebook group marketing',
  operator: 'Hey Aaron! Marketing',
  started: '2026-11-05',
  // The live pool, refreshed by tools/campaign-meta.py when it changes.
  // Excludes the one group that charges for posts: "in rotation" means the
  // organic audience the service earns, not a slot that was bought.
  // Distinct groups and their real combined membership -- unlike the
  // per-placement figure below, this one counts each group exactly once.
  pool: { groups: 328, combined_membership: 3531566, as_of: '2026-12-31' },
};

async function handleGroupCampaign(env) {
  if (!env.DB) return json({ ok: false, error: 'No database binding' }, 503);

  let done, clicks, leads, funnel;
  try {
    const [a, b, c, d] = await Promise.all([
      env.DB.prepare('SELECT slug FROM placements_done').all(),
      env.DB.prepare('SELECT day, COUNT(*) AS total, '
        + 'SUM(CASE WHEN bot = 0 THEN 1 ELSE 0 END) AS human '
        + 'FROM clicks GROUP BY day').all(),
      env.DB.prepare('SELECT day, slug, town FROM leads').all(),
      env.DB.prepare('SELECT '
        + 'COUNT(DISTINCT sid) AS landed, '
        + 'COUNT(DISTINCT CASE WHEN step BETWEEN 1 AND 5 THEN sid END) AS started, '
        + 'COUNT(DISTINCT CASE WHEN step = 99 THEN sid END) AS submitted '
        + 'FROM funnel').all(),
    ]);
    done = a.results || []; clicks = b.results || [];
    leads = c.results || []; funnel = (d.results || [])[0] || {};
  } catch (e) {
    return json({ ok: false, error: 'query failed', detail: String(e && e.message) }, 500);
  }

  // Posts actually PUBLISHED, not scheduled. A card is one post written once
  // and placed in N groups, so posts and placements are different numbers and
  // both are reported.
  let posts = 0, placements = 0, membership = 0, legacy = 0, paidPlacements = 0;
  const dayPlace = Object.create(null);
  for (const row of done) {
    const L = LINKS[row.slug];
    if (!L) { legacy++; continue; }   // retired w-series, pre-dates LINKS
    posts++;
    placements += L.groups || 1;
    membership += L.members || 0;
    // Paid slots are DERIVED, never asserted. The campaign is organic today,
    // but three bought placements are already scheduled for January, so a
    // hardcoded "ad_spend: 0" would quietly turn into a false claim the first
    // time one of them is marked done. This figure moves on its own.
    if (/paid/i.test(L.content || '') || /paid/i.test(L.batch || '')) {
      paidPlacements += L.groups || 1;
    }
    const d = (L.at || '').slice(0, 10);
    if (d) dayPlace[d] = (dayPlace[d] || 0) + (L.groups || 1);
  }

  const humanClicks = clicks.reduce((a, r) => a + (r.human || 0), 0);
  const allClicks = clicks.reduce((a, r) => a + (r.total || 0), 0);
  const attributed = leads.filter((l) => l.slug).length;
  const towns = new Set(leads.map((l) => l.town).filter(Boolean)).size;

  const today = new Date();
  const start = new Date(CAMPAIGN.started + 'T00:00:00Z');
  const days = Math.max(1, Math.round((today - start) / 86400000));

  // One row per day, newest last, so the consuming site can chart it.
  const dayKeys = new Set([...Object.keys(dayPlace),
    ...clicks.map((r) => r.day), ...leads.map((l) => l.day)].filter(Boolean));
  const clickBy = Object.create(null);
  for (const r of clicks) clickBy[r.day] = r.human || 0;
  const leadBy = Object.create(null);
  for (const l of leads) leadBy[l.day] = (leadBy[l.day] || 0) + 1;
  const daily = [...dayKeys].sort().map((d) => ({
    date: d,
    placements: dayPlace[d] || 0,
    clicks: clickBy[d] || 0,
    quote_requests: leadBy[d] || 0,
  }));

  const per = (n, d, dp) => (d > 0 ? Number((n / d).toFixed(dp == null ? 1 : dp)) : null);

  const body = {
    schema: 'fb-group-campaign/1.0',
    generated_at: new Date().toISOString(),
    campaign: {
      id: CAMPAIGN.id,
      client: CAMPAIGN.client,
      trade: CAMPAIGN.trade,
      market: CAMPAIGN.market,
      service: CAMPAIGN.service,
      operator: CAMPAIGN.operator,
      started: CAMPAIGN.started,
      days_running: days,
      status: 'live',
    },
    headline: {
      posts_published: posts,
      group_placements: placements,
      groups_in_rotation: CAMPAIGN.pool.groups,
      audience_in_rotation: CAMPAIGN.pool.combined_membership,
      clicks: humanClicks,
      quote_requests: attributed,
      towns_producing_leads: towns,
      organic_placements: placements - paidPlacements,
      paid_placements: paidPlacements,
    },
    totals: {
      posts_published: posts,
      group_placements: placements,
      membership_per_placement: membership,
      clicks_human: humanClicks,
      clicks_all_including_bots: allClicks,
      quote_requests_attributed: attributed,
      quote_requests_all_sources: leads.length,
      organic_placements: placements - paidPlacements,
      paid_placements: paidPlacements,
      landed_on_quote_page: funnel.landed || 0,
      started_the_form: funnel.started || 0,
      submitted_the_form: funnel.submitted || 0,
      legacy_posts_not_counted: legacy,
    },
    rates: {
      placements_per_week: per(placements, days / 7),
      clicks_per_100_placements: per(humanClicks * 100, placements),
      placements_per_quote_request: attributed ? Math.round(placements / attributed) : null,
      form_completion_pct: funnel.started
        ? Number(((funnel.submitted / funnel.started) * 100).toFixed(1)) : null,
    },
    pool_as_of: CAMPAIGN.pool.as_of,
    daily,
    definitions: {
      posts_published: 'Posts written and actually published, confirmed by the '
        + 'operator marking them done. Scheduled-but-unposted work is excluded.',
      group_placements: 'One post placed in one group. A single post placed in '
        + 'eight groups counts as one post and eight placements.',
      groups_in_rotation: 'Distinct Facebook groups currently eligible to '
        + 'receive a post, each counted once.',
      audience_in_rotation: 'Combined membership of those distinct groups, each '
        + 'group counted ONCE. This is the honest audience figure.',
      membership_per_placement: 'Combined membership summed over every '
        + 'placement, so a group counts again each time it is posted to. It is '
        + 'NOT unique people and must never be described as people reached.',
      clicks: 'Clicks on a campaign tracking link with known bots excluded. '
        + 'clicks_all_including_bots is published alongside it so the filtering '
        + 'is visible rather than taken on trust.',
      quote_requests: 'Quote forms submitted that carry a campaign tracking id. '
        + 'quote_requests_all_sources counts every quote the business received '
        + 'in the period, including walk-ins and referrals this campaign cannot '
        + 'claim credit for.',
      organic_placements: 'Posts placed in community groups at no media cost. '
        + 'This is the bulk of the service.',
      paid_placements: 'Placements in a group that charges for business posts. '
        + 'Counted from the data, not asserted, so the split stays true as soon '
        + 'as a bought slot runs. No dollar figure is published here because '
        + 'the feed does not hold one -- do not infer spend from this number.',
    },
  };

  return new Response(JSON.stringify(body, null, 2), {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'cache-control': 'public, max-age=1800',
    },
  });
}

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
  d1940: { post: 'First company photo', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p6-paid', term: 'g-smithtown-paid', members: 13000, at: '2027-01-11T17:00', week: 14, batch: 'b-270111-paid', link: 'body', groups: 1 },
  d1939: { post: 'Four generations in Suffolk', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p7-paid', term: 'g-smithtown-paid', members: 13000, at: '2027-01-07T17:30', week: 14, batch: 'b-270107-paid', link: 'body', groups: 1 },
  d1919: { post: 'Ready for another LI winter', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p3-paid', term: 'g-smithtown-paid', members: 13000, at: '2027-01-04T17:00', week: 13, batch: 'b-270104-paid', link: 'body', groups: 1 },
  d1070: { post: 'First company photo', group: 'Patchogue/ East Patchogue Virtual Yard Sale', content: 'p6-crew', term: 'g-patchogueeastpatchoguevi', members: 98000, at: '2026-12-07T19:30', week: 9, batch: 'b-261207-p6-crew', link: 'body', groups: 5 },
  d1073: { post: 'First company photo', group: 'Westhampton Beach Area Community LOCAL', content: 'p6-crew', term: 'g-westhamptonbeachareacomm', members: 65000, at: '2026-12-08T12:35', week: 9, batch: 'b-261208-p6-crew', link: 'body', groups: 4 },
  d1075:  { post: 'As a father', group: 'Hey Long Island... Do U Remember....?', content: 'p8-asafather', term: 'g-heylongislanddouremember', members: 295000, at: '2026-12-08T17:10', week: 9, batch: 'b-261208-p8-asafather', link: 'comment' },
  d1076:  { post: 'The socks photo', group: 'Long Island History', content: 'p9-socks', term: 'g-longislandhistory', members: 175000, at: '2026-12-08T19:30', week: 9, batch: 'b-261208-p9-socks', link: 'comment' },
  d1087: { post: 'The socks photo', group: 'Long Island Businesses', content: 'p9-socks', term: 'g-longislandbusinesses', members: 90000, at: '2026-12-08T14:55', week: 9, batch: 'b-261208-p9-socks', link: 'body', groups: 7 },
  d1123: { post: 'The socks photo', group: 'Syosset', content: 'p9-socks', term: 'g-syosset', members: 22000, at: '2026-12-10T15:40', week: 9, batch: 'b-261210-p9-socks', link: 'body', groups: 8 },
  d1125: { post: 'First company photo', group: 'You really know you\'re from Huntington if...', content: 'p6-crew', term: 'g-youreallyknowyourefromhu', members: 7000, at: '2026-12-10T19:30', week: 9, batch: 'b-261210-p6-crew', link: 'body', groups: 4 },
  d1142: { post: 'The socks photo', group: 'local businesses East Meadow', content: 'p9-socks', term: 'g-localbusinesseseastmeado', members: 41232, at: '2026-12-11T15:40', week: 9, batch: 'b-261211-p9-socks', link: 'body', groups: 9 },
  d1143: { post: 'As a father', group: 'The Huntington High School Rock', content: 'p8-asafather', term: 'g-thehuntingtonhighschoolr', members: 13267, at: '2026-12-11T19:30', week: 9, batch: 'b-261211-p8-asafather', link: 'body', groups: 5 },
  d1166: { post: 'Four generations in Suffolk', group: 'Parents of Huntington', content: 'p7-generations', term: 'g-parentsofhuntington', members: 28000, at: '2026-12-12T16:40', week: 9, batch: 'b-261212-p7-generations', link: 'body', groups: 3 },
  d1176: { post: 'The socks photo', group: 'Centerport & Greenlawn Businesses Residents News & Events', content: 'p9-socks', term: 'g-centerportgreenlawnbusin', members: 22000, at: '2026-12-12T19:30', week: 9, batch: 'b-261212-p9-socks', link: 'body', groups: 3 },
  d1187:  { post: 'Four generations in Suffolk', group: 'Commack Connected', content: 'p7-generations', term: 'g-commackconnected', members: 1000, at: '2026-12-13T17:10', week: 9, batch: 'b-261213-p7-generations', link: 'comment' },
  d1189:  { post: 'The socks photo', group: 'East Islip, N.Y. 11730', content: 'p9-socks', term: 'g-eastislipny11730', members: 6000, at: '2026-12-13T19:30', week: 9, batch: 'b-261213-p9-socks', link: 'body' },
  d1227: { post: 'As a father', group: 'Suffolk County NY - buy, sell, exchange', content: 'p8-asafather', term: 'g-suffolkcountynybuysellex', members: 0, at: '2026-12-15T19:30', week: 10, batch: 'b-261215-p8-asafather', link: 'body', groups: 4 },
  d1233:  { post: 'The socks photo', group: 'Long Island Small Business Owners', content: 'p9-socks', term: 'g-longislandsmallbusinesso', members: 0, at: '2026-12-15T13:30', week: 10, batch: 'b-261215-p9-socks', link: 'body' },
  d1279: { post: 'As a father', group: 'East Quogue News', content: 'p8-asafather', term: 'g-eastquoguenews', members: 23000, at: '2026-12-17T19:30', week: 10, batch: 'b-261217-p8-asafather', link: 'body', groups: 4 },
  d1292: { post: 'Four generations in Suffolk', group: 'Long Island Events', content: 'p7-generations', term: 'g-longislandevents', members: 40000, at: '2026-12-17T15:40', week: 10, batch: 'b-261217-p7-generations', link: 'body', groups: 3 },
  d1303: { post: 'First company photo', group: 'Port Jefferson, Setauket, Stony Brook & Mount Sinai Recommendations', content: 'p6-crew', term: 'g-portjeffersonsetauketsto', members: 75000, at: '2026-12-18T16:40', week: 10, batch: 'b-261218-p6-crew', link: 'body', groups: 9 },
  d1309: { post: 'The socks photo', group: 'Everything Babylon', content: 'p9-socks', term: 'g-everythingbabylon', members: 72000, at: '2026-12-18T19:30', week: 10, batch: 'b-261218-p9-socks', link: 'body', groups: 6 },
  d1316: { post: 'As a father', group: 'LONG ISLAND MOMS', content: 'p8-asafather', term: 'g-longislandmoms', members: 148000, at: '2026-12-18T13:45', week: 10, batch: 'b-261218-p8-asafather', link: 'body', groups: 6 },
  d1352: { post: 'Four generations in Suffolk', group: 'MT. SINAI/MILLER PLACE COMMUNITY BUSINESS', content: 'p7-generations', term: 'g-mtsinaimillerplacecommun', members: 80000, at: '2026-12-19T14:55', week: 10, batch: 'b-261219-p7-generations', link: 'body', groups: 5 },
  d1362:  { post: 'The socks photo', group: 'Mastic Beach, NY: Support Your Neighbors!', content: 'p9-socks', term: 'g-masticbeachnysupportyour', members: 3000, at: '2026-12-19T17:10', week: 10, batch: 'b-261219-p9-socks', link: 'body' },
  d1364:  { post: 'The socks photo', group: 'Commack Connected', content: 'p9-socks', term: 'g-commackconnected', members: 1000, at: '2026-12-19T19:30', week: 10, batch: 'b-261219-p9-socks', link: 'comment' },
  d1390:  { post: 'The socks photo', group: 'Shirley and the Mastics. Our Town, Our Community, Our Home!', content: 'p9-socks', term: 'g-shirleyandthemasticsourt', members: 57000, at: '2026-12-21T17:10', week: 11, batch: 'b-261221-p9-socks', link: 'comment' },
  d1398: { post: 'The socks photo', group: 'Westbury Moms And Dads', content: 'p9-socks', term: 'g-westburymomsanddads', members: 44000, at: '2026-12-21T19:30', week: 11, batch: 'b-261221-p9-socks', link: 'body', groups: 4 },
  d1411: { post: 'The socks photo', group: 'WHAT\'S UP MONTAUK', content: 'p9-socks', term: 'g-whatsupmontauk', members: 101000, at: '2026-12-22T08:00', week: 11, batch: 'b-261222-p9-socks', link: 'body', groups: 10 },
  d1413: { post: 'First company photo', group: 'Long Island Mom’s and Dad’s', content: 'p6-crew', term: 'g-longislandmomsanddads', members: 89000, at: '2026-12-22T13:45', week: 11, batch: 'b-261222-p6-crew', link: 'body', groups: 8 },
  d1432: { post: 'The socks photo', group: 'You\'re probably from Sayville if......', content: 'p9-socks', term: 'g-youreprobablyfromsayvill', members: 30000, at: '2026-12-22T19:30', week: 11, batch: 'b-261222-p9-socks', link: 'body', groups: 5 },
  d1439: { post: 'As a father', group: 'Center Moriches, NY', content: 'p8-asafather', term: 'g-centermorichesny', members: 34000, at: '2026-12-22T10:50', week: 11, batch: 'b-261222-p8-asafather', link: 'body', groups: 6 },
  d1441: { post: 'Four generations in Suffolk', group: 'You know you grew up in Greenport when...', content: 'p7-generations', term: 'g-youknowyougrewupingreenp', members: 38000, at: '2026-12-22T16:40', week: 11, batch: 'b-261222-p7-generations', link: 'body', groups: 6 },
  d1446: { post: 'The socks photo', group: 'Everything Babylon', content: 'p9-socks', term: 'g-everythingbabylon', members: 32000, at: '2026-12-23T13:45', week: 11, batch: 'b-261223-p9-socks', link: 'body', groups: 10 },
  d1460: { post: 'As a father', group: 'Brentwood Neighborhood', content: 'p8-asafather', term: 'g-brentwoodneighborhood', members: 14000, at: '2026-12-23T16:40', week: 11, batch: 'b-261223-p8-asafather', link: 'body', groups: 6 },
  d1467: { post: 'The socks photo', group: 'Sayville Businesses', content: 'p9-socks', term: 'g-sayvillebusinesses', members: 4000, at: '2026-12-23T19:30', week: 11, batch: 'b-261223-p9-socks', link: 'body', groups: 5 },
  d1481: { post: 'First company photo', group: 'The OFFICIAL Patchogue-Medford Mom’s & Dad’s Group', content: 'p6-crew', term: 'g-theofficialpatchoguemedf', members: 12000, at: '2026-12-24T11:50', week: 11, batch: 'b-261224-p6-crew', link: 'body', groups: 2 },
  d1483: { post: 'Four generations in Suffolk', group: 'Oceanside Stories NY', content: 'p7-generations', term: 'g-oceansidestoriesny', members: 11000, at: '2026-12-24T19:30', week: 11, batch: 'b-261224-p7-generations', link: 'body', groups: 2 },
  d1486:  { post: 'As a father', group: 'East Rockaway, NY Community', content: 'p8-asafather', term: 'g-eastrockawaynycommunity', members: 5000, at: '2026-12-24T15:40', week: 11, batch: 'b-261224-p8-asafather', link: 'body' },
  d1501: { post: 'The socks photo', group: 'Hampton Bays Bulletin Board (NOT buy and sell)', content: 'p9-socks', term: 'g-hamptonbaysbulletinboard', members: 46000, at: '2026-12-26T19:30', week: 11, batch: 'b-261226-p9-socks', link: 'body', groups: 3 },
  d1514:  { post: 'The socks photo', group: 'Commack Connected', content: 'p9-socks', term: 'g-commackconnected', members: 1000, at: '2026-12-26T17:10', week: 11, batch: 'b-261226-p9-socks', link: 'comment' },
  d1525: { post: 'Four generations in Suffolk', group: 'Center Moriches Community Posts', content: 'p7-generations', term: 'g-centermorichescommunityp', members: 33000, at: '2026-12-28T14:55', week: 12, batch: 'b-261228-p7-generations', link: 'body', groups: 6 },
  d1534: { post: 'The socks photo', group: 'Patchogue Community NY', content: 'p9-socks', term: 'g-patchoguecommunityny', members: 24000, at: '2026-12-28T19:30', week: 12, batch: 'b-261228-p9-socks', link: 'body', groups: 5 },
  d1553: { post: 'The socks photo', group: 'Syosset', content: 'p9-socks', term: 'g-syosset', members: 111000, at: '2026-12-28T17:10', week: 12, batch: 'b-261228-p9-socks', link: 'body', groups: 10 },
  d1569: { post: 'The socks photo', group: 'The Huntington High School Rock', content: 'p9-socks', term: 'g-thehuntingtonhighschoolr', members: 1857, at: '2026-12-29T19:30', week: 12, batch: 'b-261229-p9-socks', link: 'body', groups: 3 },
  d1577: { post: 'Four generations in Suffolk', group: 'Nesconset Neighbors United', content: 'p7-generations', term: 'g-nesconsetneighborsunited', members: 6111, at: '2026-12-29T16:40', week: 12, batch: 'b-261229-p7-generations', link: 'body', groups: 5 },
  d1625: { post: 'First company photo', group: 'Amityville-Copiague-Lindenhurst Community Group', content: 'p6-crew', term: 'g-amityvillecopiaguelinden', members: 2000, at: '2026-12-30T16:40', week: 12, batch: 'b-261230-p6-crew', link: 'body', groups: 8 },
  d1631: { post: 'The socks photo', group: 'Our Town: Deer Park NY 11729. 10 years on Facebook.🎉🎉🎉🎊🎊', content: 'p9-socks', term: 'g-ourtowndeerparkny1172910', members: 0, at: '2026-12-31T11:50', week: 12, batch: 'b-261231-p9-socks', link: 'body', groups: 4 },
  d1632: { post: 'Four generations in Suffolk', group: 'Centereach moms', content: 'p7-generations', term: 'g-centereachmoms', members: 0, at: '2026-12-31T15:40', week: 12, batch: 'b-261231-p7-generations', link: 'body', groups: 2 },
  d1633: { post: 'First company photo', group: 'Lindenhurst Village Moms', content: 'p6-crew', term: 'g-lindenhurstvillagemoms', members: 0, at: '2026-12-31T19:30', week: 12, batch: 'b-261231-p6-crew', link: 'body', groups: 3 },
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
  d1661: { post: 'As a father', group: 'Happy Days In Hampton Bays', content: 'p8-asafather', term: 'g-happydaysinhamptonbays', members: 20000, at: '2026-12-07T10:50', week: 9, batch: 'b-261207-p8-asafather', link: 'body', groups: 3 },
  d1662: { post: 'Four generations in Suffolk', group: 'West Babylon NY Moms & Dads', content: 'p7-generations', term: 'g-westbabylonnymomsdads', members: 59000, at: '2026-12-07T13:45', week: 9, batch: 'b-261207-p7-generations', link: 'body', groups: 5 },
  d1663: { post: 'The socks photo', group: 'Miller Place Parents & Communities', content: 'p9-socks', term: 'g-millerplaceparentscomm', members: 106000, at: '2026-12-07T16:40', week: 9, batch: 'b-261207-p9-socks', link: 'body', groups: 9 },
  d1665: { post: 'As a father', group: 'Long Island Moms | Things To Do, Events & Local Businesses', content: 'p8-asafather', term: 'g-longislandmomsthingsto', members: 55000, at: '2026-12-08T08:00', week: 9, batch: 'b-261208-p8-asafather', link: 'body', groups: 4 },
  d1666: { post: 'Four generations in Suffolk', group: 'Going Local Long Island Community', content: 'p7-generations', term: 'g-goinglocallongislandco', members: 64000, at: '2026-12-08T10:20', week: 9, batch: 'b-261208-p7-generations', link: 'body', groups: 3 },
  d1667: { post: 'The socks photo', group: 'Rocky Point Friends & Rentals', content: 'p9-socks', term: 'g-rockypointfriendsrenta', members: 54000, at: '2026-12-09T08:00', week: 9, batch: 'b-261209-p9-socks', link: 'body', groups: 9 },
  d1668: { post: 'First company photo', group: 'Kings Park Downtown', content: 'p6-crew', term: 'g-kingsparkdowntown', members: 34000, at: '2026-12-09T11:50', week: 9, batch: 'b-261209-p6-crew', link: 'body', groups: 7 },
  d1669: { post: 'As a father', group: 'Miller Place / Sound Beach Community', content: 'p8-asafather', term: 'g-millerplacesoundbeachc', members: 20000, at: '2026-12-09T15:40', week: 9, batch: 'b-261209-p8-asafather', link: 'body', groups: 4 },
  d1670: { post: 'Four generations in Suffolk', group: 'Bay Shore Community Group', content: 'p7-generations', term: 'g-bayshorecommunitygroup', members: 21000, at: '2026-12-09T19:30', week: 9, batch: 'b-261209-p7-generations', link: 'body', groups: 4 },
  d1673: { post: 'As a father', group: 'The OFFICIAL Patchogue-Medford Mom’s & Dad’s Group', content: 'p8-asafather', term: 'g-theofficialpatchogueme', members: 30000, at: '2026-12-10T08:00', week: 9, batch: 'b-261210-p8-asafather', link: 'body', groups: 4 },
  d1674: { post: 'Four generations in Suffolk', group: 'Centereach moms', content: 'p7-generations', term: 'g-centereachmoms', members: 51000, at: '2026-12-10T11:50', week: 9, batch: 'b-261210-p7-generations', link: 'body', groups: 4 },
  d1675: { post: 'First company photo', group: 'East Islip, N.Y. 11730', content: 'p6-crew', term: 'g-eastislipny11730', members: 116352, at: '2026-12-11T08:00', week: 9, batch: 'b-261211-p6-crew', link: 'body', groups: 7 },
  d1676: { post: 'Four generations in Suffolk', group: 'Amityville Families & Community Group', content: 'p7-generations', term: 'g-amityvillefamiliescomm', members: 19522, at: '2026-12-11T11:50', week: 9, batch: 'b-261211-p7-generations', link: 'body', groups: 6 },
  d1677: { post: 'The socks photo', group: 'Huntington Matters Community Forum', content: 'p9-socks', term: 'g-huntingtonmatterscommu', members: 138528, at: '2026-12-12T08:00', week: 9, batch: 'b-261212-p9-socks', link: 'body', groups: 10 },
  d1678: { post: 'First company photo', group: 'Islip Terrace And All Of The Islips', content: 'p6-crew', term: 'g-islipterraceandallofth', members: 66000, at: '2026-12-12T10:50', week: 9, batch: 'b-261212-p6-crew', link: 'body', groups: 7 },
  d1679: { post: 'As a father', group: 'East Islip, N.Y. 11730', content: 'p8-asafather', term: 'g-eastislipny11730', members: 30000, at: '2026-12-12T13:45', week: 9, batch: 'b-261212-p8-asafather', link: 'body', groups: 5 },
  d1681: { post: 'First company photo', group: 'Huntington Matters Community Forum', content: 'p6-crew', term: 'g-huntingtonmatterscommu', members: 131926, at: '2026-12-13T08:00', week: 9, batch: 'b-261213-p6-crew', link: 'body', groups: 8 },
  d1682: { post: 'As a father', group: 'Northport Village, NY', content: 'p8-asafather', term: 'g-northportvillageny', members: 68000, at: '2026-12-13T10:20', week: 9, batch: 'b-261213-p8-asafather', link: 'body', groups: 6 },
  d1683: { post: 'Four generations in Suffolk', group: 'Islip Terrace And All Of The Islips', content: 'p7-generations', term: 'g-islipterraceandallofth', members: 47741, at: '2026-12-13T12:35', week: 9, batch: 'b-261213-p7-generations', link: 'body', groups: 4 },
  d1684: { post: 'The socks photo', group: 'Islip Town New York Community', content: 'p9-socks', term: 'g-isliptownnewyorkcommun', members: 97000, at: '2026-12-13T14:55', week: 9, batch: 'b-261213-p9-socks', link: 'body', groups: 10 },
  d1686:  { post: 'As a father', group: 'Shirley and the Mastics. Our Town, Our Community, Our Home!', content: 'p8-asafather', term: 'g-shirleyandthemasticsou', members: 57000, at: '2026-12-14T08:00', week: 10, batch: 'b-261214-p8-asafather', link: 'comment' },
  d1687: { post: 'Four generations in Suffolk', group: 'Happy Days In Hampton Bays', content: 'p7-generations', term: 'g-happydaysinhamptonbays', members: 32000, at: '2026-12-14T10:50', week: 10, batch: 'b-261214-p7-generations', link: 'body', groups: 5 },
  d1688: { post: 'The socks photo', group: 'West Babylon NY Moms & Dads', content: 'p9-socks', term: 'g-westbabylonnymomsdads', members: 61091, at: '2026-12-14T13:45', week: 10, batch: 'b-261214-p9-socks', link: 'body', groups: 10 },
  d1689: { post: 'First company photo', group: 'Miller Place Parents & Communities', content: 'p6-crew', term: 'g-millerplaceparentscomm', members: 11000, at: '2026-12-14T16:40', week: 10, batch: 'b-261214-p6-crew', link: 'body', groups: 6 },
  d1690: { post: 'As a father', group: 'Centereach moms', content: 'p8-asafather', term: 'g-centereachmoms', members: 7125, at: '2026-12-14T19:30', week: 10, batch: 'b-261214-p8-asafather', link: 'body', groups: 4 },
  d1691: { post: 'Four generations in Suffolk', group: 'Bay Ridge Talk', content: 'p7-generations', term: 'g-bayridgetalk', members: 33000, at: '2026-12-15T08:00', week: 10, batch: 'b-261215-p7-generations', link: 'body', groups: 5 },
  d1692: { post: 'The socks photo', group: 'Long Island Moms | Things To Do, Events & Local Businesses', content: 'p9-socks', term: 'g-longislandmomsthingsto', members: 9000, at: '2026-12-15T11:50', week: 10, batch: 'b-261215-p9-socks', link: 'body', groups: 10 },
  d1693: { post: 'First company photo', group: 'Going Local Long Island Community', content: 'p6-crew', term: 'g-goinglocallongislandco', members: 8000, at: '2026-12-15T15:40', week: 10, batch: 'b-261215-p6-crew', link: 'body', groups: 7 },
  d1694: { post: 'As a father', group: 'Rocky Point Friends & Rentals', content: 'p8-asafather', term: 'g-rockypointfriendsrenta', members: 26000, at: '2026-12-16T08:00', week: 10, batch: 'b-261216-p8-asafather', link: 'body', groups: 7 },
  d1695: { post: 'Four generations in Suffolk', group: 'Kings Park Downtown', content: 'p7-generations', term: 'g-kingsparkdowntown', members: 11000, at: '2026-12-16T11:50', week: 10, batch: 'b-261216-p7-generations', link: 'body', groups: 5 },
  d1696: { post: 'The socks photo', group: 'Miller Place / Sound Beach Community', content: 'p9-socks', term: 'g-millerplacesoundbeachc', members: 73000, at: '2026-12-16T15:40', week: 10, batch: 'b-261216-p9-socks', link: 'body', groups: 9 },
  d1697: { post: 'First company photo', group: 'Bay Shore Community Group', content: 'p6-crew', term: 'g-bayshorecommunitygroup', members: 2000, at: '2026-12-16T19:30', week: 10, batch: 'b-261216-p6-crew', link: 'body', groups: 5 },
  d1700: { post: 'The socks photo', group: 'The OFFICIAL Patchogue-Medford Mom’s & Dad’s Group', content: 'p9-socks', term: 'g-theofficialpatchogueme', members: 60000, at: '2026-12-17T08:00', week: 10, batch: 'b-261217-p9-socks', link: 'body', groups: 10 },
  d1701: { post: 'First company photo', group: 'Centereach moms', content: 'p6-crew', term: 'g-centereachmoms', members: 39000, at: '2026-12-17T11:50', week: 10, batch: 'b-261217-p6-crew', link: 'body', groups: 7 },
  d1702: { post: 'Four generations in Suffolk', group: 'East Islip, N.Y. 11730', content: 'p7-generations', term: 'g-eastislipny11730', members: 77000, at: '2026-12-18T08:00', week: 10, batch: 'b-261218-p7-generations', link: 'body', groups: 6 },
  d1703: { post: 'The socks photo', group: 'Amityville Families & Community Group', content: 'p9-socks', term: 'g-amityvillefamiliescomm', members: 132000, at: '2026-12-18T10:50', week: 10, batch: 'b-261218-p9-socks', link: 'body', groups: 10 },
  d1704: { post: 'First company photo', group: 'Wantagh Mammas', content: 'p6-crew', term: 'g-wantaghmammas', members: 114528, at: '2026-12-19T08:00', week: 10, batch: 'b-261219-p6-crew', link: 'body', groups: 8 },
  d1705: { post: 'As a father', group: 'Islip Terrace And All Of The Islips', content: 'p8-asafather', term: 'g-islipterraceandallofth', members: 95000, at: '2026-12-19T10:20', week: 10, batch: 'b-261219-p8-asafather', link: 'body', groups: 6 },
  d1706: { post: 'The socks photo', group: 'East Islip, N.Y. 11730', content: 'p9-socks', term: 'g-eastislipny11730', members: 189000, at: '2026-12-19T12:35', week: 10, batch: 'b-261219-p9-socks', link: 'body', groups: 10 },
  d1708: { post: 'As a father', group: 'Mom Life Long Island', content: 'p8-asafather', term: 'g-momlifelongisland', members: 84528, at: '2026-12-20T08:00', week: 10, batch: 'b-261220-p8-asafather', link: 'body', groups: 6 },
  d1709: { post: 'Four generations in Suffolk', group: 'Islip Terrace And All Of The Islips', content: 'p7-generations', term: 'g-islipterraceandallofth', members: 24000, at: '2026-12-20T11:50', week: 10, batch: 'b-261220-p7-generations', link: 'body', groups: 4 },
  d1710: { post: 'First company photo', group: 'THE ORIGINAL Islip This & That', content: 'p6-crew', term: 'g-theoriginalislipthisth', members: 102000, at: '2026-12-20T15:40', week: 10, batch: 'b-261220-p6-crew', link: 'body', groups: 5 },
  d1715: { post: 'The socks photo', group: 'Riverhead/Flanders Community Group', content: 'p9-socks', term: 'g-riverheadflanderscommu', members: 37139, at: '2026-12-20T19:30', week: 10, batch: 'b-261220-p9-socks', link: 'body', groups: 5 },
  d1717: { post: 'The socks photo', group: 'Happy Days In Hampton Bays', content: 'p9-socks', term: 'g-happydaysinhamptonbays', members: 82000, at: '2026-12-21T08:00', week: 11, batch: 'b-261221-p9-socks', link: 'body', groups: 10 },
  d1718: { post: 'First company photo', group: 'West Babylon NY Moms & Dads', content: 'p6-crew', term: 'g-westbabylonnymomsdads', members: 74000, at: '2026-12-21T10:20', week: 11, batch: 'b-261221-p6-crew', link: 'body', groups: 9 },
  d1719: { post: 'As a father', group: 'Miller Place Parents & Communities', content: 'p8-asafather', term: 'g-millerplaceparentscomm', members: 62000, at: '2026-12-21T12:35', week: 11, batch: 'b-261221-p8-asafather', link: 'body', groups: 8 },
  d1720: { post: 'Four generations in Suffolk', group: 'Centereach moms', content: 'p7-generations', term: 'g-centereachmoms', members: 31000, at: '2026-12-21T14:55', week: 11, batch: 'b-261221-p7-generations', link: 'body', groups: 7 },
  d1721: { post: 'First company photo', group: 'Miller Place / Sound Beach Community', content: 'p6-crew', term: 'g-millerplacesoundbeachc', members: 21000, at: '2026-12-23T08:00', week: 11, batch: 'b-261223-p6-crew', link: 'body', groups: 10 },
  d1722: { post: 'Four generations in Suffolk', group: 'Kings Park Moms and Dads', content: 'p7-generations', term: 'g-kingsparkmomsanddads', members: 15000, at: '2026-12-23T10:50', week: 11, batch: 'b-261223-p7-generations', link: 'body', groups: 6 },
  d1723: { post: 'The socks photo', group: 'Centereach moms', content: 'p9-socks', term: 'g-centereachmoms', members: 18000, at: '2026-12-24T08:00', week: 11, batch: 'b-261224-p9-socks', link: 'body', groups: 4 },
  d1724: { post: 'As a father', group: 'Wantagh Mammas', content: 'p8-asafather', term: 'g-wantaghmammas', members: 91000, at: '2026-12-26T08:00', week: 11, batch: 'b-261226-p8-asafather', link: 'body', groups: 5 },
  d1725: { post: 'The socks photo', group: 'Islip Terrace And All Of The Islips', content: 'p9-socks', term: 'g-islipterraceandallofth', members: 80000, at: '2026-12-26T10:20', week: 11, batch: 'b-261226-p9-socks', link: 'body', groups: 10 },
  d1726: { post: 'First company photo', group: 'East Islip Parents', content: 'p6-crew', term: 'g-eastislipparents', members: 93528, at: '2026-12-26T12:35', week: 11, batch: 'b-261226-p6-crew', link: 'body', groups: 9 },
  d1727: { post: 'Four generations in Suffolk', group: 'East Islip, N.Y. 11730', content: 'p7-generations', term: 'g-eastislipny11730', members: 70000, at: '2026-12-26T14:55', week: 11, batch: 'b-261226-p7-generations', link: 'body', groups: 5 },
  d1730: { post: 'Four generations in Suffolk', group: 'Mom Life Long Island', content: 'p7-generations', term: 'g-momlifelongisland', members: 77398, at: '2026-12-27T08:00', week: 11, batch: 'b-261227-p7-generations', link: 'body', groups: 5 },
  d1731: { post: 'First company photo', group: 'Islip Terrace And All Of The Islips', content: 'p6-crew', term: 'g-islipterraceandallofth', members: 100741, at: '2026-12-27T11:50', week: 11, batch: 'b-261227-p6-crew', link: 'body', groups: 5 },
  d1732: { post: 'As a father', group: 'THE ORIGINAL Islip This & That', content: 'p8-asafather', term: 'g-theoriginalislipthisth', members: 18528, at: '2026-12-27T15:40', week: 11, batch: 'b-261227-p8-asafather', link: 'body', groups: 4 },
  d1733: { post: 'The socks photo', group: 'East Islip, N.Y. 11730', content: 'p9-socks', term: 'g-eastislipny11730', members: 42000, at: '2026-12-27T19:30', week: 11, batch: 'b-261227-p9-socks', link: 'body', groups: 4 },
  d1740:  { post: 'The socks photo', group: 'Shirley and the Mastics. Our Town, Our Community, Our Home!', content: 'p9-socks', term: 'g-shirleyandthemasticsou', members: 57000, at: '2026-12-28T08:00', week: 12, batch: 'b-261228-p9-socks', link: 'comment' },
  d1741: { post: 'First company photo', group: 'Miller Place Parents & Communities', content: 'p6-crew', term: 'g-millerplaceparentscomm', members: 40000, at: '2026-12-28T10:20', week: 12, batch: 'b-261228-p6-crew', link: 'body', groups: 9 },
  d1742: { post: 'As a father', group: 'Centereach moms', content: 'p8-asafather', term: 'g-centereachmoms', members: 29000, at: '2026-12-28T12:35', week: 12, batch: 'b-261228-p8-asafather', link: 'body', groups: 7 },
  d1743: { post: 'The socks photo', group: 'Bay Ridge Talk', content: 'p9-socks', term: 'g-bayridgetalk', members: 53220, at: '2026-12-29T08:00', week: 12, batch: 'b-261229-p9-socks', link: 'body', groups: 10 },
  d1744: { post: 'First company photo', group: 'Long Island Moms | Things To Do, Events & Local Businesses', content: 'p6-crew', term: 'g-longislandmomsthingsto', members: 33879, at: '2026-12-29T10:50', week: 12, batch: 'b-261229-p6-crew', link: 'body', groups: 9 },
  d1745: { post: 'As a father', group: 'Going Local Long Island Community', content: 'p8-asafather', term: 'g-goinglocallongislandco', members: 58522, at: '2026-12-29T13:45', week: 12, batch: 'b-261229-p8-asafather', link: 'body', groups: 7 },
  d1746: { post: 'Four generations in Suffolk', group: 'Rocky Point Friends & Rentals', content: 'p7-generations', term: 'g-rockypointfriendsrenta', members: 12000, at: '2026-12-30T08:00', week: 12, batch: 'b-261230-p7-generations', link: 'body', groups: 6 },
  d1747: { post: 'The socks photo', group: 'Kings Park Downtown', content: 'p9-socks', term: 'g-kingsparkdowntown', members: 9000, at: '2026-12-30T10:50', week: 12, batch: 'b-261230-p9-socks', link: 'body', groups: 10 },
  d1748: { post: 'As a father', group: 'Miller Place / Sound Beach Community', content: 'p8-asafather', term: 'g-millerplacesoundbeachc', members: 3000, at: '2026-12-30T13:45', week: 12, batch: 'b-261230-p8-asafather', link: 'body', groups: 7 },
  d1750: { post: 'The socks photo', group: 'Kings Park Moms and Dads', content: 'p9-socks', term: 'g-kingsparkmomsanddads', members: 2000, at: '2026-12-30T19:30', week: 12, batch: 'b-261230-p9-socks', link: 'body', groups: 5 },
  d1752: { post: 'As a father', group: 'The OFFICIAL Patchogue-Medford Mom’s & Dad’s Group', content: 'p8-asafather', term: 'g-theofficialpatchogueme', members: 6000, at: '2026-12-31T08:00', week: 12, batch: 'b-261231-p8-asafather', link: 'body', groups: 4 },

  // Paid placement: 3x/week (Mon/Wed/Fri, 3-7pm NY). Added 2026-12-05.
  d1753: { post: 'First company photo', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p6-crew', term: 'g-saintjamessmithtowninfor', members: 13000, at: '2026-12-07T16:10', week: 9, batch: 'b-261207-p6-crew', link: 'body' },
  d1754: { post: 'Four generations in Suffolk', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p7-generations', term: 'g-saintjamessmithtowninfor', members: 13000, at: '2026-12-09T17:40', week: 9, batch: 'b-261209-p7-generations', link: 'body' },
  d1755: { post: 'As a father', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p8-asafather', term: 'g-saintjamessmithtowninfor', members: 13000, at: '2026-12-11T17:40', week: 9, batch: 'b-261211-p8-asafather', link: 'body' },
  d1756: { post: 'The socks photo', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p9-socks', term: 'g-saintjamessmithtowninfor', members: 13000, at: '2026-12-14T17:40', week: 10, batch: 'b-261214-p9-socks', link: 'body' },
  d1757: { post: 'Most roofers say replace', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p4-replacerepair', term: 'g-saintjamessmithtowninfor', members: 13000, at: '2026-12-16T17:10', week: 10, batch: 'b-261216-p6-crew', link: 'body' },
  d1758: { post: 'Icicles and ice dams', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p12-icedams', term: 'g-saintjamessmithtowninfor', members: 13000, at: '2026-12-18T16:15', week: 10, batch: 'b-261218-p7-generations', link: 'body' },
  d1759: { post: 'What we found up there', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p13-whatwefound', term: 'g-saintjamessmithtowninfor', members: 13000, at: '2026-12-21T17:00', week: 11, batch: 'b-261221-p8-asafather', link: 'body' },
  d1760: { post: 'Once the crew leaves', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p2-aftercare', term: 'g-saintjamessmithtowninfor', members: 13000, at: '2026-12-23T18:35', week: 11, batch: 'b-261223-p9-socks', link: 'body' },
  d1761: { post: 'Between Christmas and New Year', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p11-betweenholidays', term: 'g-saintjamessmithtowninfor', members: 13000, at: '2026-12-28T16:15', week: 12, batch: 'b-261228-p6-crew', link: 'body' },
  d1762: { post: 'We’ll pay the first $1,000', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p15-jan15', term: 'g-saintjamessmithtowninfor', members: 13000, at: '2026-12-30T18:30', week: 13, batch: 'b-261230-p7-generations', link: 'body' },
  d1763: { post: 'Merry Christmas from JAGG', group: 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP', content: 'p14-christmas', term: 'g-saintjamessmithtowninfor', members: 13000, at: '2026-12-24T16:00', week: 11, batch: 'b-261224-p14-christmas', link: 'body' },
    d1764: { post: 'The socks photo', group: 'Long Island History', content: 'p9-thesocks', term: 'g-longislandhistory', members: 318000, at: '2026-12-21T08:00', week: 11, batch: 'b-261221-p9', link: 'body', groups: 10 },
    d1765: { post: 'First company photo', group: 'SHIRLEY - MASTIC’S - MORICHES - SMITH POINT', content: 'p6-firstcom', term: 'g-shirleymasticsmoriches', members: 37000, at: '2026-12-21T10:30', week: 11, batch: 'b-261221-p6', link: 'body', groups: 10 },
    d1766: { post: 'Just finished - full roof', group: 'East Northport Chamber of Commerce Facebook Group', content: 'p1-justfini', term: 'g-eastnorthportchamberof', members: 180366, at: '2026-12-21T13:00', week: 11, batch: 'b-261221-p1', link: 'body', groups: 10 },
    d1767: { post: 'Four generations in Suffolk', group: 'Center Moriches Community News', content: 'p7-fourgene', term: 'g-centermorichescommunit', members: 52000, at: '2026-12-21T15:30', week: 11, batch: 'b-261221-p7', link: 'body', groups: 9 },
    d1768: { post: 'Most roofers say replace', group: 'Port Jefferson Community NY', content: 'p4-mostroof', term: 'g-portjeffersoncommunity', members: 23000, at: '2026-12-21T18:00', week: 11, batch: 'b-261221-p4', link: 'body', groups: 9 },
    d1769: { post: 'As a father', group: 'Long Island Moms and dads group', content: 'p8-asafathe', term: 'g-longislandmomsanddadsg', members: 146000, at: '2026-12-22T08:00', week: 11, batch: 'b-261222-p8', link: 'body', groups: 10 },
    d1770: { post: 'Ready for another LI winter', group: 'Westbury Moms And Dads', content: 'p3-readyfor', term: 'g-westburymomsanddads', members: 37000, at: '2026-12-22T10:30', week: 11, batch: 'b-261222-p3', link: 'body', groups: 10 },
    d1771: { post: 'What we found up there', group: 'COMMACK MOMS & DADS', content: 'p1-whatwefo', term: 'g-commackmomsdads', members: 137086, at: '2026-12-22T13:00', week: 11, batch: 'b-261222-p1', link: 'body', groups: 10 },
    d1772: { post: 'Once the crew leaves', group: 'Long Island Moms | Things To Do, Events & Local Businesses', content: 'p2-oncethec', term: 'g-longislandmomsthingsto', members: 47000, at: '2026-12-22T15:30', week: 11, batch: 'b-261222-p2', link: 'body', groups: 9 },
    d1773: { post: 'Icicles and ice dams', group: 'Centereach | Lake Grove Community', content: 'p3-iciclesa', term: 'g-centereachlakegrovecom', members: 21000, at: '2026-12-22T18:00', week: 11, batch: 'b-261222-p3', link: 'body', groups: 9 },
    d1774: { post: 'First company photo', group: 'Kings Park Community', content: 'p6-firstcom', term: 'g-kingsparkcommunity', members: 122000, at: '2026-12-23T08:00', week: 11, batch: 'b-261223-p6', link: 'body', groups: 9 },
    d1775: { post: 'The socks photo', group: 'Holbrook Happenings', content: 'p9-thesocks', term: 'g-holbrookhappenings', members: 38000, at: '2026-12-23T10:30', week: 11, batch: 'b-261223-p9', link: 'body', groups: 9 },
    d1776: { post: 'Four generations in Suffolk', group: 'Kings Park Moms and Dads', content: 'p7-fourgene', term: 'g-kingsparkmomsanddads', members: 95810, at: '2026-12-23T13:00', week: 11, batch: 'b-261223-p7', link: 'body', groups: 9 },
    d1777: { post: 'Just finished - full roof', group: 'Holtsville Neighbors Yard Sale', content: 'p1-justfini', term: 'g-holtsvilleneighborsyar', members: 82000, at: '2026-12-23T15:30', week: 11, batch: 'b-261223-p1', link: 'body', groups: 9 },
    d1778: { post: 'As a father', group: 'Islip That & This', content: 'p8-asafathe', term: 'g-islipthatthis', members: 39000, at: '2026-12-23T18:00', week: 11, batch: 'b-261223-p8', link: 'body', groups: 9 },
    d1779: { post: 'Merry Christmas from JAGG', group: 'Patchogue: From the Past to the Present', content: 'p6-merrychr', term: 'g-patchoguefromthepastto', members: 119000, at: '2026-12-24T08:00', week: 11, batch: 'b-261224-p6', link: 'body', groups: 10 },
    d1780: { post: 'Merry Christmas from JAGG', group: 'The OFFICIAL Patchogue-Medford Mom’s & Dad’s Group', content: 'p6-merrychr', term: 'g-theofficialpatchogueme', members: 33000, at: '2026-12-24T10:00', week: 11, batch: 'b-261224-p6', link: 'body', groups: 10 },
    d1781: { post: 'Before January 15', group: 'You really know you\'re from Huntington if...', content: 'p7-beforeja', term: 'g-youreallyknowyourefrom', members: 114547, at: '2026-12-24T12:00', week: 11, batch: 'b-261224-p7', link: 'body', groups: 10 },
    d1782: { post: 'First company photo', group: 'Long Island History', content: 'p6-firstcom', term: 'g-longislandhistory', members: 302000, at: '2026-12-28T08:00', week: 12, batch: 'b-261228-p6', link: 'body', groups: 7 },
    d1783: { post: 'Four generations in Suffolk', group: 'Lindenhurst, NY - Events around town', content: 'p7-fourgene', term: 'g-lindenhurstnyeventsaro', members: 38000, at: '2026-12-28T11:30', week: 12, batch: 'b-261228-p7', link: 'body', groups: 7 },
    d1784: { post: 'Icicles and ice dams', group: 'West Babylon NY Moms & Dads', content: 'p3-iciclesa', term: 'g-westbabylonnymomsdads', members: 16000, at: '2026-12-28T15:00', week: 12, batch: 'b-261228-p3', link: 'body', groups: 7 },
    d1785: { post: 'Just finished - full roof', group: 'LONG ISLAND MOMS', content: 'p1-justfini', term: 'g-longislandmoms', members: 191000, at: '2026-12-29T08:00', week: 12, batch: 'b-261229-p1', link: 'body', groups: 8 },
    d1786: { post: 'Most roofers say replace', group: 'Going Local Long Island Community', content: 'p4-mostroof', term: 'g-goinglocallongislandco', members: 34000, at: '2026-12-29T11:30', week: 12, batch: 'b-261229-p4', link: 'body', groups: 7 },
    d1787: { post: 'Once the crew leaves', group: 'Bethpage Moms', content: 'p2-oncethec', term: 'g-bethpagemoms', members: 10125, at: '2026-12-29T15:00', week: 12, batch: 'b-261229-p2', link: 'body', groups: 7 },
    d1788: { post: 'Ready for another LI winter', group: 'Long Island Mom’s and Dad’s', content: 'p3-readyfor', term: 'g-longislandmomsanddads', members: 158000, at: '2026-12-30T08:00', week: 13, batch: 'b-261230-p3', link: 'body', groups: 7 },
    d1789: { post: 'The socks photo', group: 'Best of Hampton Bays, NY', content: 'p9-thesocks', term: 'g-bestofhamptonbaysny', members: 39000, at: '2026-12-30T11:30', week: 13, batch: 'b-261230-p9', link: 'body', groups: 7 },
    d1790: { post: 'What we found up there', group: 'Kings Park Downtown', content: 'p1-whatwefo', term: 'g-kingsparkdowntown', members: 14000, at: '2026-12-30T15:00', week: 13, batch: 'b-261230-p1', link: 'body', groups: 7 },
    d1791: { post: 'As a father', group: 'Long Beach City', content: 'p8-asafathe', term: 'g-longbeachcity', members: 149000, at: '2026-12-31T08:00', week: 13, batch: 'b-261231-p8', link: 'body', groups: 7 },
    d1792: { post: 'Before January 15', group: 'North Babylon Community Group', content: 'p7-beforeja', term: 'g-northbabyloncommunityg', members: 36000, at: '2026-12-31T11:30', week: 13, batch: 'b-261231-p7', link: 'body', groups: 7 },
    d1793: { post: 'First company photo', group: 'Lindenhurst Moms', content: 'p6-firstcom', term: 'g-lindenhurstmoms', members: 13655, at: '2026-12-31T15:00', week: 13, batch: 'b-261231-p6', link: 'body', groups: 7 },
    d1794: { post: 'Four generations in Suffolk', group: 'Long Island History', content: 'p7-fourgene', term: 'g-longislandhistory', members: 313000, at: '2027-01-01T09:00', week: 13, batch: 'b-270101-p7', link: 'body', groups: 10 },
    d1795: { post: 'Icicles and ice dams', group: 'Lindenhurst, NY - Events around town', content: 'p3-iciclesa', term: 'g-lindenhurstnyeventsaro', members: 47000, at: '2027-01-01T14:00', week: 13, batch: 'b-270101-p3', link: 'body', groups: 10 },
    d1796: { post: 'Most roofers say replace', group: 'Huntington Matters Community Forum', content: 'p4-mostroof', term: 'g-huntingtonmatterscommu', members: 115528, at: '2027-01-02T09:00', week: 13, batch: 'b-270102-p4', link: 'body', groups: 8 },
    d1797: { post: 'The socks photo', group: 'Mom Life Long Island', content: 'p9-thesocks', term: 'g-momlifelongisland', members: 113000, at: '2027-01-03T09:00', week: 13, batch: 'b-270103-p9', link: 'body', groups: 6 },
    d1798: { post: 'What we found up there', group: 'Moms and Dads of Massapequa', content: 'p1-whatwefo', term: 'g-momsanddadsofmassapequ', members: 9139, at: '2027-01-03T14:00', week: 13, batch: 'b-270103-p1', link: 'body', groups: 5 },
    d1799: { post: 'Before January 15', group: 'Shirley and the Mastics. Our Town, Our Community, Our Home!', content: 'p7-beforeja', term: 'g-shirleyandthemasticsou', members: 226000, at: '2027-01-04T08:00', week: 13, batch: 'b-270104-p7', link: 'body', groups: 10 },
    d1800: { post: 'First company photo', group: 'Center Moriches Community News', content: 'p6-firstcom', term: 'g-centermorichescommunit', members: 67000, at: '2027-01-04T11:00', week: 13, batch: 'b-270104-p6', link: 'body', groups: 10 },
    d1801: { post: 'Four generations in Suffolk', group: 'Westhampton Beach Area Community LOCAL', content: 'p7-fourgene', term: 'g-westhamptonbeachareaco', members: 34000, at: '2027-01-04T14:00', week: 13, batch: 'b-270104-p7', link: 'body', groups: 10 },
    d1802: { post: 'Icicles and ice dams', group: 'You know you grew up in Greenport when...', content: 'p3-iciclesa', term: 'g-youknowyougrewupingree', members: 13366, at: '2027-01-04T17:00', week: 13, batch: 'b-270104-p3', link: 'body', groups: 9 },
    d1803: { post: 'Icicles and ice dams', group: 'LONG ISLAND MOMS', content: 'p3-iciclesa', term: 'g-longislandmoms', members: 273000, at: '2027-01-05T08:00', week: 13, batch: 'b-270105-p3', link: 'body', groups: 9 },
    d1804: { post: 'Just finished - full roof', group: 'What’s Happening East Meadow', content: 'p1-justfini', term: 'g-whatshappeningeastmead', members: 71000, at: '2027-01-05T10:30', week: 13, batch: 'b-270105-p1', link: 'body', groups: 9 },
    d1805: { post: 'Most roofers say replace', group: 'lindenhurst dads and moms', content: 'p4-mostroof', term: 'g-lindenhurstdadsandmoms', members: 35000, at: '2027-01-05T13:00', week: 13, batch: 'b-270105-p4', link: 'body', groups: 9 },
    d1806: { post: 'Once the crew leaves', group: 'Mastic Beach Community Group', content: 'p2-oncethec', term: 'g-masticbeachcommunitygr', members: 19000, at: '2027-01-05T15:30', week: 13, batch: 'b-270105-p2', link: 'body', groups: 8 },
    d1807: { post: 'Ready for another LI winter', group: 'West Islip Dads', content: 'p3-readyfor', term: 'g-westislipdads', members: 10086, at: '2027-01-05T18:00', week: 13, batch: 'b-270105-p3', link: 'body', groups: 8 },
    d1808: { post: 'Ready for another LI winter', group: 'Long Island Moms Group', content: 'p3-readyfor', term: 'g-longislandmomsgroup', members: 63000, at: '2026-12-30T08:00', week: 13, batch: 'b-261230-p3', link: 'body', groups: 8 },
    d1809: { post: 'The socks photo', group: 'Bayport-Blue Point Parents, Friends & Family', content: 'p9-thesocks', term: 'g-bayportbluepointparent', members: 7809, at: '2026-12-30T11:30', week: 13, batch: 'b-261230-p9', link: 'body', groups: 8 },
    d1810: { post: 'What we found up there', group: 'Manor Woods - Manorville, NY', content: 'p1-whatwefo', term: 'g-manorwoodsmanorvilleny', members: 21308, at: '2026-12-30T15:00', week: 13, batch: 'b-261230-p1', link: 'body', groups: 7 },
    d1811: { post: 'As a father', group: 'Commack in the 60s, 70s and 80s.', content: 'p8-asafathe', term: 'g-commackinthe60s70sand8', members: 38000, at: '2026-12-31T08:00', week: 13, batch: 'b-261231-p8', link: 'body', groups: 9 },
    d1812: { post: 'Before January 15', group: 'Everything copiague.', content: 'p7-beforeja', term: 'g-everythingcopiague', members: 7480, at: '2026-12-31T11:30', week: 13, batch: 'b-261231-p7', link: 'body', groups: 8 },
    d1813: { post: 'First company photo', group: 'AEPi Long Island Alumni Association', content: 'p6-firstcom', term: 'g-aepilongislandalumnias', members: 55563, at: '2026-12-31T15:00', week: 13, batch: 'b-261231-p6', link: 'body', groups: 8 },
    d1814: { post: 'Four generations in Suffolk', group: 'Long Island & NYC Places Before 1999', content: 'p7-fourgene', term: 'g-longislandnycplacesbef', members: 36000, at: '2027-01-01T09:00', week: 13, batch: 'b-270101-p7', link: 'body', groups: 10 },
    d1815: { post: 'Icicles and ice dams', group: 'Women Of East Islip', content: 'p3-iciclesa', term: 'g-womenofeastislip', members: 52858, at: '2027-01-01T14:00', week: 13, batch: 'b-270101-p3', link: 'body', groups: 10 },
    d1816: { post: 'Most roofers say replace', group: 'Sayville Moms', content: 'p4-mostroof', term: 'g-sayvillemoms', members: 120528, at: '2027-01-02T09:00', week: 13, batch: 'b-270102-p4', link: 'body', groups: 9 },
    d1817: { post: 'The socks photo', group: 'Mt. Sinai, Sound Beach, Miller Place, Rocky Point Community Collective', content: 'p9-thesocks', term: 'g-mtsinaisoundbeachmille', members: 118000, at: '2027-01-03T09:00', week: 13, batch: 'b-270103-p9', link: 'body', groups: 7 },
    d1818: { post: 'What we found up there', group: 'Moms and Dads of Massapequa', content: 'p1-whatwefo', term: 'g-momsanddadsofmassapequ', members: 13139, at: '2027-01-03T14:00', week: 13, batch: 'b-270103-p1', link: 'body', groups: 6 },
    d1819: { post: 'Before January 15', group: 'Happenings In Huntington', content: 'p7-beforeja', term: 'g-happeningsinhuntington', members: 33000, at: '2027-01-04T08:00', week: 13, batch: 'b-270104-p7', link: 'body', groups: 9 },
    d1820: { post: 'First company photo', group: 'Setauket Elementary School Alumni', content: 'p6-firstcom', term: 'g-setauketelementaryscho', members: 182255, at: '2027-01-04T10:30', week: 13, batch: 'b-270104-p6', link: 'body', groups: 9 },
    d1821: { post: 'Four generations in Suffolk', group: 'Shirley and the Mastics. Our Town, Our Community, Our Home!', content: 'p7-fourgene', term: 'g-shirleyandthemasticsou', members: 211000, at: '2027-01-04T13:00', week: 13, batch: 'b-270104-p7', link: 'body', groups: 9 },
    d1822: { post: 'Icicles and ice dams', group: 'Hampton Bays Bulletin Board (NOT buy and sell)', content: 'p3-iciclesa', term: 'g-hamptonbaysbulletinboa', members: 79000, at: '2027-01-04T15:30', week: 13, batch: 'b-270104-p3', link: 'body', groups: 9 },
    d1823: { post: 'Just finished - full roof', group: 'Port Jefferson, Setauket, Stony Brook & Mount Sinai Recommendations', content: 'p1-justfini', term: 'g-portjeffersonsetaukets', members: 41000, at: '2027-01-04T18:00', week: 13, batch: 'b-270104-p1', link: 'body', groups: 9 },
    d1824: { post: 'Icicles and ice dams', group: 'Port Jefferson, Setauket and Stony Brook Moms!', content: 'p3-iciclesa', term: 'g-portjeffersonsetauketa', members: 30000, at: '2027-01-05T08:00', week: 13, batch: 'b-270105-p3', link: 'body', groups: 9 },
    d1825: { post: 'Just finished - full roof', group: 'Ancestors of Eastport, Happy Adventure, and Sandy Cove!', content: 'p1-justfini', term: 'g-ancestorsofeastporthap', members: 93235, at: '2027-01-05T10:30', week: 13, batch: 'b-270105-p1', link: 'body', groups: 9 },
    d1826: { post: 'Most roofers say replace', group: 'Long Island Mom’s and Dad’s', content: 'p4-mostroof', term: 'g-longislandmomsanddads', members: 208000, at: '2027-01-05T13:00', week: 13, batch: 'b-270105-p4', link: 'body', groups: 9 },
    d1827: { post: 'Once the crew leaves', group: 'Glen Head-Glenwood-Sea Cliff-Brookville-Greenvale-Roslyn Harbor Neighbors', content: 'p2-oncethec', term: 'g-glenheadglenwoodseacli', members: 81000, at: '2027-01-05T15:30', week: 13, batch: 'b-270105-p2', link: 'body', groups: 9 },
    d1828: { post: 'Ready for another LI winter', group: 'Montauk Village', content: 'p3-readyfor', term: 'g-montaukvillage', members: 43000, at: '2027-01-05T18:00', week: 13, batch: 'b-270105-p3', link: 'body', groups: 9 },
    d1829: { post: 'Ready for another LI winter', group: 'Long Island Moms Group', content: 'p3-readyfor', term: 'g-longislandmomsgroup', members: 63000, at: '2026-12-30T08:00', week: 13, batch: 'b-261230-p3', link: 'body', groups: 8 },
    d1830: { post: 'The socks photo', group: 'Bayport-Blue Point Parents, Friends & Family', content: 'p9-thesocks', term: 'g-bayportbluepointparent', members: 7656, at: '2026-12-30T11:30', week: 13, batch: 'b-261230-p9', link: 'body', groups: 8 },
    d1831: { post: 'What we found up there', group: 'Friends of Azurest - Sag Harbor', content: 'p1-whatwefo', term: 'g-friendsofazurestsaghar', members: 21202, at: '2026-12-30T15:00', week: 13, batch: 'b-261230-p1', link: 'body', groups: 7 },
    d1832: { post: 'As a father', group: 'Commack in the 60s, 70s and 80s.', content: 'p8-asafathe', term: 'g-commackinthe60s70sand8', members: 38000, at: '2026-12-31T08:00', week: 13, batch: 'b-261231-p8', link: 'body', groups: 9 },
    d1833: { post: 'Before January 15', group: 'Everything copiague.', content: 'p7-beforeja', term: 'g-everythingcopiague', members: 7255, at: '2026-12-31T11:30', week: 13, batch: 'b-261231-p7', link: 'body', groups: 8 },
    d1834: { post: 'First company photo', group: 'Long Island History', content: 'p6-firstcom', term: 'g-longislandhistory', members: 230000, at: '2026-12-31T15:00', week: 13, batch: 'b-261231-p6', link: 'body', groups: 8 },
    d1835: { post: 'Four generations in Suffolk', group: 'Long Island & NYC Places Before 1999', content: 'p7-fourgene', term: 'g-longislandnycplacesbef', members: 36000, at: '2027-01-01T09:00', week: 13, batch: 'b-270101-p7', link: 'body', groups: 10 },
    d1836: { post: 'Icicles and ice dams', group: 'Women Of East Islip', content: 'p3-iciclesa', term: 'g-womenofeastislip', members: 66235, at: '2027-01-01T14:00', week: 13, batch: 'b-270101-p3', link: 'body', groups: 10 },
    d1837: { post: 'Most roofers say replace', group: 'Sayville Moms', content: 'p4-mostroof', term: 'g-sayvillemoms', members: 108528, at: '2027-01-02T09:00', week: 13, batch: 'b-270102-p4', link: 'body', groups: 9 },
    d1838: { post: 'The socks photo', group: 'Mt. Sinai, Sound Beach, Miller Place, Rocky Point Community Collective', content: 'p9-thesocks', term: 'g-mtsinaisoundbeachmille', members: 112000, at: '2027-01-03T09:00', week: 13, batch: 'b-270103-p9', link: 'body', groups: 6 },
    d1839: { post: 'What we found up there', group: 'Sound Beach Community', content: 'p1-whatwefo', term: 'g-soundbeachcommunity', members: 8139, at: '2027-01-03T14:00', week: 13, batch: 'b-270103-p1', link: 'body', groups: 5 },
    d1840: { post: 'Before January 15', group: 'Happenings In Huntington', content: 'p7-beforeja', term: 'g-happeningsinhuntington', members: 33000, at: '2027-01-04T08:00', week: 13, batch: 'b-270104-p7', link: 'body', groups: 9 },
    d1841: { post: 'First company photo', group: 'Setauket Elementary School Alumni', content: 'p6-firstcom', term: 'g-setauketelementaryscho', members: 64117, at: '2027-01-04T10:30', week: 13, batch: 'b-270104-p6', link: 'body', groups: 9 },
    d1842: { post: 'Four generations in Suffolk', group: 'Long Island Mom’s and Dad’s', content: 'p7-fourgene', term: 'g-longislandmomsanddads', members: 163000, at: '2027-01-04T13:00', week: 13, batch: 'b-270104-p7', link: 'body', groups: 9 },
    d1843: { post: 'Icicles and ice dams', group: 'Bayport Blue Point Community', content: 'p3-iciclesa', term: 'g-bayportbluepointcommun', members: 55000, at: '2027-01-04T15:30', week: 13, batch: 'b-270104-p3', link: 'body', groups: 9 },
    d1844: { post: 'Just finished - full roof', group: 'Happy Days In Hampton Bays', content: 'p1-justfini', term: 'g-happydaysinhamptonbays', members: 30000, at: '2027-01-04T18:00', week: 13, batch: 'b-270104-p1', link: 'body', groups: 9 },
    d1845: { post: 'Icicles and ice dams', group: 'Port Jefferson, Setauket and Stony Brook Moms!', content: 'p3-iciclesa', term: 'g-portjeffersonsetauketa', members: 30000, at: '2027-01-05T08:00', week: 13, batch: 'b-270105-p3', link: 'body', groups: 9 },
    d1846: { post: 'Just finished - full roof', group: 'Ancestors of Eastport, Happy Adventure, and Sandy Cove!', content: 'p1-justfini', term: 'g-ancestorsofeastporthap', members: 93043, at: '2027-01-05T10:30', week: 13, batch: 'b-270105-p1', link: 'body', groups: 9 },
    d1847: { post: 'Most roofers say replace', group: 'Long Island Moms and dads group', content: 'p4-mostroof', term: 'g-longislandmomsanddadsg', members: 150000, at: '2027-01-05T13:00', week: 13, batch: 'b-270105-p4', link: 'body', groups: 9 },
    d1848: { post: 'Once the crew leaves', group: 'The People Of Lindenhurst', content: 'p2-oncethec', term: 'g-thepeopleoflindenhurst', members: 58000, at: '2027-01-05T15:30', week: 13, batch: 'b-270105-p2', link: 'body', groups: 9 },
    d1849: { post: 'Ready for another LI winter', group: 'East Islip NY Uncensored', content: 'p3-readyfor', term: 'g-eastislipnyuncensored', members: 26000, at: '2027-01-05T18:00', week: 13, batch: 'b-270105-p3', link: 'body', groups: 9 },
    d1850: { post: 'Ready for another LI winter', group: 'Long Island Moms Group', content: 'p3-readyfor', term: 'g-longislandmomsgroup', members: 67000, at: '2026-12-30T08:00', week: 13, batch: 'b-261230-p3', link: 'body', groups: 9 },
    d1851: { post: 'The socks photo', group: 'Hauppauge School District Community', content: 'p9-thesocks', term: 'g-hauppaugeschooldistric', members: 9000, at: '2026-12-30T11:30', week: 13, batch: 'b-261230-p9', link: 'body', groups: 8 },
    d1852: { post: 'What we found up there', group: 'Lindenhurst Middle School Parents and Faculty  that Care', content: 'p1-whatwefo', term: 'g-lindenhurstmiddleschoo', members: 19730, at: '2026-12-30T15:00', week: 13, batch: 'b-261230-p1', link: 'body', groups: 8 },
    d1853: { post: 'As a father', group: 'Commack in the 60s, 70s and 80s.', content: 'p8-asafathe', term: 'g-commackinthe60s70sand8', members: 41000, at: '2026-12-31T08:00', week: 13, batch: 'b-261231-p8', link: 'body', groups: 9 },
    d1854: { post: 'Before January 15', group: 'Rocky Point-Shoreham-Sound Beach-Miller Place-Ridge & Wading River Friends', content: 'p7-beforeja', term: 'g-rockypointshorehamsoun', members: 9000, at: '2026-12-31T11:30', week: 13, batch: 'b-261231-p7', link: 'body', groups: 8 },
    d1855: { post: 'First company photo', group: 'Patchogue Medford Community Giving', content: 'p6-firstcom', term: 'g-patchoguemedfordcommun', members: 219110, at: '2026-12-31T15:00', week: 13, batch: 'b-261231-p6', link: 'body', groups: 8 },
    d1856: { post: 'Four generations in Suffolk', group: 'Long Island & NYC Places Before 1999', content: 'p7-fourgene', term: 'g-longislandnycplacesbef', members: 42000, at: '2027-01-01T09:00', week: 13, batch: 'b-270101-p7', link: 'body', groups: 10 },
    d1857: { post: 'Icicles and ice dams', group: 'Alumni of Bayport-Blue Point Schools', content: 'p3-iciclesa', term: 'g-alumniofbayportbluepoi', members: 9458, at: '2027-01-01T14:00', week: 13, batch: 'b-270101-p3', link: 'body', groups: 10 },
    d1858: { post: 'Most roofers say replace', group: 'Sayville Moms', content: 'p4-mostroof', term: 'g-sayvillemoms', members: 108528, at: '2027-01-02T09:00', week: 13, batch: 'b-270102-p4', link: 'body', groups: 9 },
    d1859: { post: 'The socks photo', group: 'Mt. Sinai, Sound Beach, Miller Place, Rocky Point Community Collective', content: 'p9-thesocks', term: 'g-mtsinaisoundbeachmille', members: 111000, at: '2027-01-03T09:00', week: 13, batch: 'b-270103-p9', link: 'body', groups: 7 },
    d1860: { post: 'What we found up there', group: 'Sound Beach Neighbors', content: 'p1-whatwefo', term: 'g-soundbeachneighbors', members: 14139, at: '2027-01-03T14:00', week: 13, batch: 'b-270103-p1', link: 'body', groups: 6 },
    d1861: { post: 'Before January 15', group: 'Happenings In Huntington', content: 'p7-beforeja', term: 'g-happeningsinhuntington', members: 36000, at: '2027-01-04T08:00', week: 13, batch: 'b-270104-p7', link: 'body', groups: 9 },
    d1862: { post: 'First company photo', group: 'Central Islip Moms  & Dads', content: 'p6-firstcom', term: 'g-centralislipmomsdads', members: 9860, at: '2027-01-04T10:30', week: 13, batch: 'b-270104-p6', link: 'body', groups: 9 },
    d1863: { post: 'Four generations in Suffolk', group: 'Rocky Point Community NY', content: 'p7-fourgene', term: 'g-rockypointcommunityny', members: 191040, at: '2027-01-04T13:00', week: 13, batch: 'b-270104-p7', link: 'body', groups: 9 },
    d1864: { post: 'Icicles and ice dams', group: 'Lake Grove/Centereach Long Island NY', content: 'p3-iciclesa', term: 'g-lakegrovecentereachlon', members: 89000, at: '2027-01-04T15:30', week: 13, batch: 'b-270104-p3', link: 'body', groups: 9 },
    d1865: { post: 'Just finished - full roof', group: 'SHIRLEY - MASTIC’S - MORICHES - SMITH POINT', content: 'p1-justfini', term: 'g-shirleymasticsmoriches', members: 44000, at: '2027-01-04T18:00', week: 13, batch: 'b-270104-p1', link: 'body', groups: 9 },
    d1866: { post: 'Icicles and ice dams', group: 'Port Jefferson, Setauket and Stony Brook Moms!', content: 'p3-iciclesa', term: 'g-portjeffersonsetauketa', members: 35000, at: '2027-01-05T08:00', week: 13, batch: 'b-270105-p3', link: 'body', groups: 9 },
    d1867: { post: 'Just finished - full roof', group: 'Long Island Moms Connection', content: 'p1-justfini', term: 'g-longislandmomsconnecti', members: 9838, at: '2027-01-05T10:30', week: 13, batch: 'b-270105-p1', link: 'body', groups: 9 },
    d1868: { post: 'Most roofers say replace', group: 'Citizens of Sag Harbor', content: 'p4-mostroof', term: 'g-citizensofsagharbor', members: 207938, at: '2027-01-05T13:00', week: 13, batch: 'b-270105-p4', link: 'body', groups: 9 },
    d1869: { post: 'Once the crew leaves', group: 'Neighbors of Quogue Westhampton Speonk Remsenburg Eastport Manorville', content: 'p2-oncethec', term: 'g-neighborsofquoguewesth', members: 88000, at: '2027-01-05T15:30', week: 13, batch: 'b-270105-p2', link: 'body', groups: 9 },
    d1870: { post: 'Ready for another LI winter', group: 'Port Jefferson, Setauket, Stony Brook & Mount Sinai Recommendations', content: 'p3-readyfor', term: 'g-portjeffersonsetaukets', members: 41000, at: '2027-01-05T18:00', week: 13, batch: 'b-270105-p3', link: 'body', groups: 9 },
    d1871: { post: 'The socks photo', group: 'Long Island Moms Group', content: 'p9-thesocks', term: 'g-longislandmomsgroup', members: 63000, at: '2026-12-30T08:00', week: 13, batch: 'b-261230-p9', link: 'body', groups: 7 },
    d1872: { post: 'We’ll pay the first $1,000', group: 'Mount Sinai Residents Q & A', content: 'p7-wellpayt', term: 'g-mountsinairesidentsqa', members: 10000, at: '2026-12-30T11:45', week: 13, batch: 'b-261230-p7', link: 'body', groups: 7 },
    d1873: { post: 'What we found up there', group: 'Saint James Community Care', content: 'p1-whatwefo', term: 'g-saintjamescommunitycar', members: 5580, at: '2026-12-30T15:15', week: 13, batch: 'b-261230-p1', link: 'body', groups: 6 },
    d1874: { post: 'As a father', group: 'Suffolk High School Alumni Association', content: 'p8-asafathe', term: 'g-suffolkhighschoolalumn', members: 20649, at: '2026-12-30T19:00', week: 13, batch: 'b-261230-p8', link: 'body', groups: 6 },
    d1875: { post: 'As a father', group: 'Commack in the 60s, 70s and 80s.', content: 'p8-asafathe', term: 'g-commackinthe60s70sand8', members: 39000, at: '2026-12-31T08:00', week: 13, batch: 'b-261231-p8', link: 'body', groups: 8 },
    d1876: { post: 'Four generations in Suffolk', group: 'Long Island Moms Village | Support & Community', content: 'p7-fourgene', term: 'g-longislandmomsvillages', members: 9000, at: '2026-12-31T11:45', week: 13, batch: 'b-261231-p7', link: 'body', groups: 7 },
    d1877: { post: 'Icicles and ice dams', group: 'Long Island Girlies Who Link 20’s and 30’s', content: 'p3-iciclesa', term: 'g-longislandgirlieswholi', members: 180110, at: '2026-12-31T15:15', week: 13, batch: 'b-261231-p3', link: 'body', groups: 7 },
    d1878: { post: 'Most roofers say replace', group: 'WHAT\'S UP MONTAUK', content: 'p4-mostroof', term: 'g-whatsupmontauk', members: 55000, at: '2026-12-31T19:00', week: 13, batch: 'b-261231-p4', link: 'body', groups: 7 },
    d1879: { post: 'Most roofers say replace', group: 'Long Island & NYC Places Before 1999', content: 'p4-mostroof', term: 'g-longislandnycplacesbef', members: 38000, at: '2027-01-01T08:00', week: 13, batch: 'b-270101-p4', link: 'body', groups: 8 },
    d1880: { post: 'Once the crew leaves', group: 'LONG ISLAND DISCUSSIONS & FUN', content: 'p2-oncethec', term: 'g-longislanddiscussionsf', members: 10000, at: '2027-01-01T11:45', week: 13, batch: 'b-270101-p2', link: 'body', groups: 8 },
    d1881: { post: 'Ready for another LI winter', group: 'East Islip and Islips against Greenview Properties on Main and Bayview', content: 'p3-readyfor', term: 'g-eastislipandislipsagai', members: 64021, at: '2027-01-01T15:15', week: 13, batch: 'b-270101-p3', link: 'body', groups: 8 },
    d1882: { post: 'We’ll pay the first $1,000', group: 'Neighbors of Quogue Westhampton Speonk Remsenburg Eastport Manorville', content: 'p7-wellpayt', term: 'g-neighborsofquoguewesth', members: 61000, at: '2027-01-01T19:00', week: 13, batch: 'b-270101-p7', link: 'body', groups: 7 },
    d1883: { post: 'We’ll pay the first $1,000', group: 'Sayville Moms', content: 'p7-wellpayt', term: 'g-sayvillemoms', members: 93000, at: '2027-01-02T10:00', week: 13, batch: 'b-270102-p7', link: 'body', groups: 5 },
    d1884: { post: 'What we found up there', group: 'East Islip, N.Y. 11730', content: 'p1-whatwefo', term: 'g-eastislipny11730', members: 15528, at: '2027-01-02T19:00', week: 13, batch: 'b-270102-p1', link: 'body', groups: 4 },
    d1885: { post: 'Four generations in Suffolk', group: 'Mt. Sinai, Sound Beach, Miller Place, Rocky Point Community Collective', content: 'p7-fourgene', term: 'g-mtsinaisoundbeachmille', members: 111000, at: '2027-01-03T10:00', week: 13, batch: 'b-270103-p7', link: 'body', groups: 7 },
    d1886: { post: 'Once the crew leaves', group: 'Sound Beach Neighbors', content: 'p2-oncethec', term: 'g-soundbeachneighbors', members: 14139, at: '2027-01-03T19:00', week: 13, batch: 'b-270103-p2', link: 'body', groups: 6 },
    d1887: { post: 'First company photo', group: 'Happenings In Huntington', content: 'p6-firstcom', term: 'g-happeningsinhuntington', members: 34000, at: '2027-01-04T08:00', week: 13, batch: 'b-270104-p6', link: 'body', groups: 8 },
    d1888: { post: 'Four generations in Suffolk', group: 'Long Island Music Connection', content: 'p7-fourgene', term: 'g-longislandmusicconnect', members: 10000, at: '2027-01-04T10:15', week: 13, batch: 'b-270104-p7', link: 'body', groups: 8 },
    d1889: { post: 'Icicles and ice dams', group: 'Long Island Together (LIT) Parents & Community', content: 'p3-iciclesa', term: 'g-longislandtogetherlitp', members: 135858, at: '2027-01-04T12:30', week: 13, batch: 'b-270104-p3', link: 'body', groups: 8 },
    d1890: { post: 'Just finished - full roof', group: 'Long Island Community & Neighbors', content: 'p1-justfini', term: 'g-longislandcommunitynei', members: 81000, at: '2027-01-04T14:30', week: 13, batch: 'b-270104-p1', link: 'body', groups: 7 },
    d1891: { post: 'Most roofers say replace', group: 'Copiague Friends and Neighbors', content: 'p4-mostroof', term: 'g-copiaguefriendsandneig', members: 38000, at: '2027-01-04T16:45', week: 13, batch: 'b-270104-p4', link: 'body', groups: 7 },
    d1892: { post: 'Once the crew leaves', group: 'Wading River Shoreham Local Businesses', content: 'p2-oncethec', term: 'g-wadingrivershorehamloc', members: 24000, at: '2027-01-04T19:00', week: 13, batch: 'b-270104-p2', link: 'body', groups: 7 },
    d1893: { post: 'Just finished - full roof', group: 'Port Jefferson, Setauket and Stony Brook Moms!', content: 'p1-justfini', term: 'g-portjeffersonsetauketa', members: 33000, at: '2027-01-05T08:00', week: 13, batch: 'b-270105-p1', link: 'body', groups: 8 },
    d1894: { post: 'Most roofers say replace', group: 'Bayport- Blue Point Parents', content: 'p4-mostroof', term: 'g-bayportbluepointparent', members: 10000, at: '2027-01-05T10:15', week: 13, batch: 'b-270105-p4', link: 'body', groups: 8 },
    d1895: { post: 'Once the crew leaves', group: 'Hauppauge High School Friends', content: 'p2-oncethec', term: 'g-hauppaugehighschoolfri', members: 156756, at: '2027-01-05T12:30', week: 13, batch: 'b-270105-p2', link: 'body', groups: 8 },
    d1896: { post: 'Ready for another LI winter', group: 'Patchogue Long Island NY', content: 'p3-readyfor', term: 'g-patchoguelongislandny', members: 78000, at: '2027-01-05T14:30', week: 13, batch: 'b-270105-p3', link: 'body', groups: 7 },
    d1897: { post: 'The socks photo', group: 'Deer Park Community', content: 'p9-thesocks', term: 'g-deerparkcommunity', members: 39000, at: '2027-01-05T16:45', week: 13, batch: 'b-270105-p9', link: 'body', groups: 7 },
    d1898: { post: 'We’ll pay the first $1,000', group: 'Mastic Beach, NY: Support Your Neighbors!', content: 'p7-wellpayt', term: 'g-masticbeachnysupportyo', members: 20000, at: '2027-01-05T19:00', week: 13, batch: 'b-270105-p7', link: 'body', groups: 7 },
    d1899: { post: 'Free roof inspection listing', group: 'Center Moriches Buy and Sell', content: 'listing-inspection', term: 'g-centermorichesbuyandse', members: 15000, at: '2026-12-30T12:30', week: 13, batch: 'l-261230', link: 'listing', groups: 1, kind: 'listing' },
    d1900: { post: 'Free roof inspection listing', group: 'Patchogue/ East Patchogue Virtual Yard Sale', content: 'listing-inspection', term: 'g-patchogueeastpatchogue', members: 26000, at: '2026-12-30T18:00', week: 13, batch: 'l-261230', link: 'listing', groups: 1, kind: 'listing' },
    d1901: { post: 'Free roof inspection listing', group: 'Center Moriches Buy and Sell', content: 'listing-inspection', term: 'g-centermorichesbuyandse', members: 15000, at: '2026-12-31T12:30', week: 13, batch: 'l-261231', link: 'listing', groups: 1, kind: 'listing' },
    d1902: { post: 'Free roof inspection listing', group: 'Holtsville Neighbors Yard Sale', content: 'listing-inspection', term: 'g-holtsvilleneighborsyar', members: 16000, at: '2026-12-31T18:00', week: 13, batch: 'l-261231', link: 'listing', groups: 1, kind: 'listing' },
    d1903: { post: 'Free roof inspection listing', group: 'Center Moriches Buy and Sell', content: 'listing-inspection', term: 'g-centermorichesbuyandse', members: 15000, at: '2027-01-01T17:00', week: 13, batch: 'l-270101', link: 'listing', groups: 1, kind: 'listing' },
    d1904: { post: 'Free roof inspection listing', group: 'Center Moriches Buy and Sell', content: 'listing-inspection', term: 'g-centermorichesbuyandse', members: 15000, at: '2027-01-02T12:30', week: 13, batch: 'l-270102', link: 'listing', groups: 1, kind: 'listing' },
    d1905: { post: 'Free roof inspection listing', group: 'Patchogue/ East Patchogue Virtual Yard Sale', content: 'listing-inspection', term: 'g-patchogueeastpatchogue', members: 26000, at: '2027-01-02T18:00', week: 13, batch: 'l-270102', link: 'listing', groups: 1, kind: 'listing' },
    d1906: { post: 'Free roof inspection listing', group: 'Center Moriches Buy and Sell', content: 'listing-inspection', term: 'g-centermorichesbuyandse', members: 15000, at: '2027-01-03T12:30', week: 13, batch: 'l-270103', link: 'listing', groups: 1, kind: 'listing' },
    d1907: { post: 'Free roof inspection listing', group: 'Holtsville Neighbors Yard Sale', content: 'listing-inspection', term: 'g-holtsvilleneighborsyar', members: 16000, at: '2027-01-03T18:00', week: 13, batch: 'l-270103', link: 'listing', groups: 1, kind: 'listing' },
    d1908: { post: 'Free roof inspection listing', group: 'Center Moriches Buy and Sell', content: 'listing-inspection', term: 'g-centermorichesbuyandse', members: 15000, at: '2027-01-04T17:00', week: 13, batch: 'l-270104', link: 'listing', groups: 1, kind: 'listing' },
    d1909: { post: 'Free roof inspection listing', group: 'Center Moriches Buy and Sell', content: 'listing-inspection', term: 'g-centermorichesbuyandse', members: 15000, at: '2027-01-05T12:30', week: 13, batch: 'l-270105', link: 'listing', groups: 1, kind: 'listing' },
    d1910: { post: 'Free roof inspection listing', group: 'Patchogue/ East Patchogue Virtual Yard Sale', content: 'listing-inspection', term: 'g-patchogueeastpatchogue', members: 26000, at: '2027-01-05T18:00', week: 13, batch: 'l-270105', link: 'listing', groups: 1, kind: 'listing' },
    d1911: { post: 'What we found up there', group: 'Everything Babylon', content: 'p1-whatwefo', term: 'g-everythingbabylon', members: 6000, at: '2027-01-01T18:00', week: 13, batch: 'b-270101-p1', link: 'body', groups: 1 },
    d1912: { post: 'What we found up there', group: 'Long Island History', content: 'p1-whatwefo', term: 'g-longislandhistory', members: 286000, at: '2027-01-03T17:30', week: 13, batch: 'b-270103-p1', link: 'body', groups: 6 },
    d1913: { post: 'As a father', group: 'Selden Community-Post your Ads here', content: 'p8-asafathe', term: 'g-seldencommunitypostyou', members: 14528, at: '2027-01-03T19:30', week: 13, batch: 'b-270103-p8', link: 'body', groups: 5 },
    d1914: { post: 'We’ll pay the first $1,000', group: 'Patchogue: From the Past to the Present', content: 'p7-wellpayt', term: 'g-patchoguefromthepastto', members: 51000, at: '2027-01-04T17:30', week: 13, batch: 'b-270104-p7', link: 'body', groups: 7 },
    d1915: { post: 'What we found up there', group: 'Miller Place Community - The Towne Square', content: 'p1-whatwefo', term: 'g-millerplacecommunityth', members: 7366, at: '2027-01-04T19:30', week: 13, batch: 'b-270104-p1', link: 'body', groups: 6 },
    d1916: { post: 'Four generations in Suffolk', group: 'Shirley/Mastic/Mastic Beach/Manorville/Moriches Community Group', content: 'p7-fourgene', term: 'g-shirleymasticmasticbea', members: 40000, at: '2027-01-05T17:30', week: 13, batch: 'b-270105-p7', link: 'body', groups: 8 },
    d1917: { post: 'Icicles and ice dams', group: 'West Islip Dads', content: 'p3-iciclesa', term: 'g-westislipdads', members: 10086, at: '2027-01-05T19:30', week: 13, batch: 'b-270105-p3', link: 'body', groups: 8 },
    d1918: { post: 'As a father', group: 'Everything Babylon', content: 'p8-asafathe', term: 'g-everythingbabylon', members: 6000, at: '2027-01-04T18:00', week: 13, batch: 'b-270104-p8', link: 'body', groups: 1 },
    d1920: { post: 'Ready for another LI winter', group: 'Long Island History', content: 'p3-readyfor', term: 'g-longislandhistory', members: 262000, at: '2027-01-06T10:00', week: 14, batch: 'b-270106-p3', link: 'body', groups: 8 },
    d1921: { post: 'The socks photo', group: 'Mastics/shirley Moriches Community Group', content: 'p9-thesocks', term: 'g-masticsshirleymoriches', members: 21056, at: '2027-01-06T19:00', week: 14, batch: 'b-270106-p9', link: 'body', groups: 8 },
    d1922: { post: 'What we found up there', group: 'Long Island Mom’s and Dad’s', content: 'p1-whatwefo', term: 'g-longislandmomsanddads', members: 136000, at: '2027-01-07T10:00', week: 14, batch: 'b-270107-p1', link: 'body', groups: 8 },
    d1923: { post: 'As a father', group: 'West Islip Moms AND Dads', content: 'p8-asafathe', term: 'g-westislipmomsanddads', members: 18004, at: '2027-01-07T19:00', week: 14, batch: 'b-270107-p8', link: 'body', groups: 8 },
    d1924: { post: 'Icicles and ice dams', group: 'Eastport, Manorville, Speonk, Center.East.Moriches  Community', content: 'p3-iciclesa', term: 'g-eastportmanorvillespeo', members: 119000, at: '2027-01-08T10:00', week: 14, batch: 'b-270108-p3', link: 'body', groups: 8 },
    d1925: { post: 'Most roofers say replace', group: 'Amityville Families & Community Group', content: 'p4-mostroof', term: 'g-amityvillefamiliescomm', members: 17754, at: '2027-01-08T19:00', week: 14, batch: 'b-270108-p4', link: 'body', groups: 7 },
    d1926: { post: 'Ready for another LI winter', group: 'East Patchogue Community', content: 'p3-readyfor', term: 'g-eastpatchoguecommunity', members: 94000, at: '2027-01-09T10:00', week: 14, batch: 'b-270109-p3', link: 'body', groups: 6 },
    d1927: { post: 'We’ll pay the first $1,000', group: 'East Islip, N.Y. 11730', content: 'p7-wellpayt', term: 'g-eastislipny11730', members: 22574, at: '2027-01-09T19:00', week: 14, batch: 'b-270109-p7', link: 'body', groups: 6 },
    d1928: { post: 'As a father', group: 'Town of Babylon group', content: 'p8-asafathe', term: 'g-townofbabylongroup', members: 100000, at: '2027-01-10T10:00', week: 14, batch: 'b-270110-p8', link: 'body', groups: 8 },
    d1929: { post: 'Four generations in Suffolk', group: 'Sayville Community', content: 'p7-fourgene', term: 'g-sayvillecommunity', members: 17153, at: '2027-01-10T19:00', week: 14, batch: 'b-270110-p7', link: 'body', groups: 8 },
    d1930: { post: 'As a father', group: 'Shirley and the Mastics. Our Town, Our Community, Our Home!', content: 'p8-asafathe', term: 'g-shirleyandthemasticsou', members: 136000, at: '2027-01-11T10:00', week: 14, batch: 'b-270111-p8', link: 'body', groups: 8 },
    d1931: { post: 'First company photo', group: 'North Lawrence Community', content: 'p6-firstcom', term: 'g-northlawrencecommunity', members: 17543, at: '2027-01-11T19:00', week: 14, batch: 'b-270111-p6', link: 'body', groups: 7 },
    d1932: { post: 'Icicles and ice dams', group: 'LONG ISLAND MOMS', content: 'p3-iciclesa', term: 'g-longislandmoms', members: 165000, at: '2027-01-12T10:00', week: 14, batch: 'b-270112-p3', link: 'body', groups: 8 },
    d1933: { post: 'Just finished - full roof', group: 'Sayville Moms and Dads', content: 'p1-justfini', term: 'g-sayvillemomsanddads', members: 18000, at: '2027-01-12T19:00', week: 14, batch: 'b-270112-p1', link: 'body', groups: 8 },
    d1934: { post: 'First company photo', group: 'Everything Babylon', content: 'p6-firstcom', term: 'g-everythingbabylon', members: 6000, at: '2027-01-08T18:00', week: 14, batch: 'b-270108-p6', link: 'body', groups: 1 },
    d1935: { post: 'The socks photo', group: 'Long Island History', content: 'p9-thesocks', term: 'g-longislandhistory', members: 179000, at: '2027-01-09T18:00', week: 14, batch: 'b-270109-p9', link: 'body', groups: 2 },
    d1936: { post: 'Once the crew leaves', group: 'Islip Terrace And All Of The Islips', content: 'p2-oncethec', term: 'g-islipterraceandallofth', members: 42574, at: '2027-01-10T18:00', week: 14, batch: 'b-270110-p2', link: 'body', groups: 5 },
    d1937: { post: 'Four generations in Suffolk', group: 'Long Island Mom’s and Dad’s', content: 'p7-fourgene', term: 'g-longislandmomsanddads', members: 97000, at: '2027-01-11T18:00', week: 14, batch: 'b-270111-p7', link: 'body', groups: 7 },
    d1938: { post: 'Ready for another LI winter', group: 'Patchogue: From the Past to the Present', content: 'p3-readyfor', term: 'g-patchoguefromthepastto', members: 50000, at: '2027-01-12T18:00', week: 14, batch: 'b-270112-p3', link: 'body', groups: 5 },
    d1941: { post: 'Icicles and ice dams', group: 'Everything Babylon', content: 'p3-iciclesa', term: 'g-everythingbabylon', members: 6000, at: '2027-01-11T18:00', week: 14, batch: 'b-270111-p3', link: 'body', groups: 1 },
    d1942: { post: 'The socks photo', group: 'Long Island History', content: 'p9-thesocks', term: 'g-longislandhistory', members: 179000, at: '2027-01-12T18:00', week: 14, batch: 'b-270112-p9', link: 'body', groups: 2 },
    d1943: { post: 'As a father', group: 'Long Island Locals', content: 'p8-asafathe', term: 'g-longislandlocals', members: 172200, at: '2027-01-01T17:00', week: 13, batch: 'b-270101-p8', link: 'body', groups: 13 },
    d1944: { post: 'Four generations in Suffolk', group: 'Kings Park, NY Families', content: 'p7-fourgene', term: 'g-kingsparknyfamilies', members: 50600, at: '2027-01-01T18:30', week: 13, batch: 'b-270101-p7', link: 'body', groups: 13 },
    d1945: { post: 'First company photo', group: 'North Fork Neighbors', content: 'p6-firstcom', term: 'g-northforkneighbors', members: 78800, at: '2027-01-01T20:00', week: 13, batch: 'b-270101-p6', link: 'body', groups: 12 },
    d1946: { post: 'Four generations in Suffolk', group: 'Hauppauge moms', content: 'p7-fourgene', term: 'g-hauppaugemoms', members: 16300, at: '2027-01-04T17:30', week: 13, batch: 'b-270104-p7', link: 'body', groups: 7 },
    d1947: { post: 'First company photo', group: 'Long Island Marketplace', content: 'p6-firstcom', term: 'g-longislandmarketplace', members: 173900, at: '2027-01-04T19:30', week: 13, batch: 'b-270104-p6', link: 'body', groups: 6 },
    d1948: { post: 'Just finished - full roof', group: 'Bayport-Blue Point Recommendation\'s', content: 'p1-justfini', term: 'g-bayportbluepointrecomm', members: 12800, at: '2027-01-05T17:30', week: 13, batch: 'b-270105-p1', link: 'body', groups: 6 },
    d1949: { post: 'Most roofers say replace', group: 'Long Island Authentic Reviews Of Restaurants And Businesses', content: 'p4-mostroof', term: 'g-longislandauthenticrev', members: 88000, at: '2027-01-05T19:30', week: 13, batch: 'b-270105-p4', link: 'body', groups: 6 },
    d1950: { post: 'We’ll pay the first $1,000', group: 'Eastport Community Bulletin Board', content: 'p7-wellpayt', term: 'g-eastportcommunitybulle', members: 18900, at: '2027-01-06T17:00', week: 14, batch: 'b-270106-p7', link: 'body', groups: 7 },
    d1951: { post: 'What we found up there', group: 'Long Island - Free Stuff', content: 'p1-whatwefo', term: 'g-longislandfreestuff', members: 266200, at: '2027-01-06T18:30', week: 14, batch: 'b-270106-p1', link: 'body', groups: 7 },
    d1952: { post: 'As a father', group: 'Three Village & Port Jefferson Community', content: 'p8-asafathe', term: 'g-threevillageportjeffer', members: 53800, at: '2027-01-06T20:00', week: 14, batch: 'b-270106-p8', link: 'body', groups: 7 },
    d1953: { post: 'Ready for another LI winter', group: 'Suffolk county business ads', content: 'p3-readyfor', term: 'g-suffolkcountybusinessa', members: 148300, at: '2027-01-07T17:00', week: 14, batch: 'b-270107-p3', link: 'body', groups: 7 },
    d1954: { post: 'We’ll pay the first $1,000', group: 'Hamptons-to-NYC Happenings', content: 'p7-wellpayt', term: 'g-hamptonstonychappening', members: 57900, at: '2027-01-07T18:30', week: 14, batch: 'b-270107-p7', link: 'body', groups: 7 },
    d1955: { post: 'Once the crew leaves', group: 'Polish Town Civic Association Riverhead New York 11901', content: 'p2-oncethec', term: 'g-polishtowncivicassocia', members: 42500, at: '2027-01-07T20:00', week: 14, batch: 'b-270107-p2', link: 'body', groups: 6 },
    d1956: { post: 'Four generations in Suffolk', group: 'Local Businesses Of Deer Park & North Babylon', content: 'p7-fourgene', term: 'g-localbusinessesofdeerp', members: 198200, at: '2027-01-08T17:00', week: 14, batch: 'b-270108-p7', link: 'body', groups: 7 },
    d1957: { post: 'Just finished - full roof', group: 'Long Island Homes and Apartments', content: 'p1-justfini', term: 'g-longislandhomesandapar', members: 163000, at: '2027-01-08T18:30', week: 14, batch: 'b-270108-p1', link: 'body', groups: 7 },
    d1958: { post: 'Once the crew leaves', group: 'Amityville-Copiague-Lindenhurst Community Group', content: 'p2-oncethec', term: 'g-amityvillecopiaguelind', members: 71850, at: '2027-01-08T20:00', week: 14, batch: 'b-270108-p2', link: 'body', groups: 7 },
    d1959: { post: 'Just finished - full roof', group: 'Hey Long Island… Do You Remember?', content: 'p1-justfini', term: 'g-heylongislanddoyoureme', members: 47400, at: '2027-01-11T17:30', week: 14, batch: 'b-270111-p1', link: 'body', groups: 6 },
    d1960: { post: 'Most roofers say replace', group: 'East Quogue News', content: 'p4-mostroof', term: 'g-eastquoguenews', members: 90900, at: '2027-01-11T19:30', week: 14, batch: 'b-270111-p4', link: 'body', groups: 6 },
    d1961: { post: 'We’ll pay the first $1,000', group: 'Long Island New York Sunrises and Sunsets - (LINYSS)', content: 'p7-wellpayt', term: 'g-longislandnewyorksunri', members: 114900, at: '2027-01-12T17:30', week: 14, batch: 'b-270112-p7', link: 'body', groups: 7 },
    d1962: { post: 'What we found up there', group: 'Copiague Moms', content: 'p1-whatwefo', term: 'g-copiaguemoms', members: 65200, at: '2027-01-12T19:30', week: 14, batch: 'b-270112-p1', link: 'body', groups: 6 },
    d1963: { post: 'The socks photo', group: 'Ronkonkoma Neighborhood  Watch 11779', content: 'p9-thesocks', term: 'g-ronkonkomaneighborhood', members: 7800, at: '2027-01-04T18:00', week: 13, batch: 'b-270104-p9', link: 'body', groups: 2 },
    d1964: { post: 'Icicles and ice dams', group: 'Celebrate St James Community Group', content: 'p3-iciclesa', term: 'g-celebratestjamescommun', members: 18800, at: '2027-01-01T18:00', week: 13, batch: 'b-270101-p3', link: 'body', groups: 3 },
    d1965: { post: 'We’ll pay the first $1,000', group: 'Chambers of Commerce - Long Island', content: 'p7-wellpayt', term: 'g-chambersofcommercelong', members: 4800, at: '2027-01-04T18:00', week: 13, batch: 'b-270104-p7', link: 'body', groups: 1 },
    d1966: { post: 'What we found up there', group: 'Center Moriches and Local Horse Community News', content: 'p1-whatwefo', term: 'g-centermorichesandlocal', members: 4000, at: '2027-01-05T18:00', week: 13, batch: 'b-270105-p1', link: 'body', groups: 2 },
    d1967: { post: 'Ready for another LI winter', group: 'Long Island Moms & Business Owners', content: 'p3-readyfor', term: 'g-longislandmomsbusiness', members: 11400, at: '2027-01-08T18:00', week: 14, batch: 'b-270108-p3', link: 'body', groups: 1 },
    d1968: { post: 'Once the crew leaves', group: 'Kings Park Community', content: 'p2-oncethec', term: 'g-kingsparkcommunity', members: 94000, at: '2027-01-13T10:00', week: 15, batch: 'b-270113-p2', link: 'body', groups: 8 },
    d1969: { post: 'Ready for another LI winter', group: 'Sayville Community', content: 'p3-readyfor', term: 'g-sayvillecommunity', members: 20125, at: '2027-01-13T19:00', week: 15, batch: 'b-270113-p3', link: 'body', groups: 8 },
    d1970: { post: 'We’ll pay the first $1,000', group: 'Long Island Mom’s and Dad’s', content: 'p7-wellpayt', term: 'g-longislandmomsanddads', members: 131000, at: '2027-01-14T10:00', week: 15, batch: 'b-270114-p7', link: 'body', groups: 8 },
    d1971: { post: 'What we found up there', group: 'Mount Sinai-miller place community no rules', content: 'p1-whatwefo', term: 'g-mountsinaimillerplacec', members: 21655, at: '2027-01-14T19:00', week: 15, batch: 'b-270114-p1', link: 'body', groups: 8 },
    d1972: { post: 'Four generations in Suffolk', group: 'Long Island History', content: 'p7-fourgene', term: 'g-longislandhistory', members: 277000, at: '2027-01-15T08:00', week: 15, batch: 'b-270115-p7', link: 'body', groups: 8 },
    d1973: { post: 'Icicles and ice dams', group: 'Amityville Families & Community Group', content: 'p3-iciclesa', term: 'g-amityvillefamiliescomm', members: 76200, at: '2027-01-15T10:15', week: 15, batch: 'b-270115-p3', link: 'body', groups: 8 },
    d1974: { post: 'Most roofers say replace', group: 'The Elder Care Community Of Long Island', content: 'p4-mostroof', term: 'g-theeldercarecommunityo', members: 76600, at: '2027-01-15T12:30', week: 15, batch: 'b-270115-p4', link: 'body', groups: 8 },
    d1975: { post: 'Once the crew leaves', group: 'Patchogue-Medford Community Uncensored', content: 'p2-oncethec', term: 'g-patchoguemedfordcommun', members: 38900, at: '2027-01-15T14:30', week: 15, batch: 'b-270115-p2', link: 'body', groups: 8 },
    d1976: { post: 'Ready for another LI winter', group: 'Islip Community', content: 'p3-readyfor', term: 'g-islipcommunity', members: 19700, at: '2027-01-15T16:45', week: 15, batch: 'b-270115-p3', link: 'body', groups: 7 },
    d1977: { post: 'We’ll pay the first $1,000', group: 'Moms And Dads Shirley/mastic/mastic Beach/moriches', content: 'p7-wellpayt', term: 'g-momsanddadsshirleymast', members: 76700, at: '2027-01-15T19:00', week: 15, batch: 'b-270115-p7', link: 'body', groups: 7 },
    d1978: { post: 'Once the crew leaves', group: 'East Patchogue Community', content: 'p2-oncethec', term: 'g-eastpatchoguecommunity', members: 94000, at: '2027-01-16T10:00', week: 15, batch: 'b-270116-p2', link: 'body', groups: 6 },
    d1979: { post: 'Ready for another LI winter', group: 'East Islip, N.Y. 11730', content: 'p3-readyfor', term: 'g-eastislipny11730', members: 22574, at: '2027-01-16T19:00', week: 15, batch: 'b-270116-p3', link: 'body', groups: 6 },
    d1980: { post: 'What we found up there', group: 'Town of Babylon group', content: 'p1-whatwefo', term: 'g-townofbabylongroup', members: 89000, at: '2027-01-17T08:00', week: 15, batch: 'b-270117-p1', link: 'body', groups: 6 },
    d1981: { post: 'As a father', group: 'Sound Beach Neighbors', content: 'p8-asafathe', term: 'g-soundbeachneighbors', members: 26000, at: '2027-01-17T13:30', week: 15, batch: 'b-270117-p8', link: 'body', groups: 6 },
    d1982: { post: 'Four generations in Suffolk', group: 'Centereach | Lake Grove Community', content: 'p7-fourgene', term: 'g-centereachlakegrovecom', members: 9153, at: '2027-01-17T19:00', week: 15, batch: 'b-270117-p7', link: 'body', groups: 6 },
    d1983: { post: 'Once the crew leaves', group: 'Shirley and the Mastics. Our Town, Our Community, Our Home!', content: 'p2-oncethec', term: 'g-shirleyandthemasticsou', members: 159000, at: '2027-01-18T08:00', week: 15, batch: 'b-270118-p2', link: 'body', groups: 8 },
    d1984: { post: 'As a father', group: 'Rocky Point & Local Surrounding Businesses/Organizations', content: 'p8-asafathe', term: 'g-rockypointlocalsurroun', members: 46000, at: '2027-01-18T10:15', week: 15, batch: 'b-270118-p8', link: 'body', groups: 8 },
    d1985: { post: 'First company photo', group: 'Port Jefferson Community NY', content: 'p6-firstcom', term: 'g-portjeffersoncommunity', members: 22000, at: '2027-01-18T12:30', week: 15, batch: 'b-270118-p6', link: 'body', groups: 8 },
    d1986: { post: 'Four generations in Suffolk', group: 'Miller Place Community - The Towne Square', content: 'p7-fourgene', term: 'g-millerplacecommunityth', members: 16566, at: '2027-01-18T14:30', week: 15, batch: 'b-270118-p7', link: 'body', groups: 8 },
    d1987: { post: 'Icicles and ice dams', group: 'South Setauket, NY 11720 Community Group', content: 'p3-iciclesa', term: 'g-southsetauketny11720co', members: 22400, at: '2027-01-18T16:45', week: 15, batch: 'b-270118-p3', link: 'body', groups: 8 },
    d1988: { post: 'Just finished - full roof', group: 'East Islip Beautification Committee', content: 'p1-justfini', term: 'g-eastislipbeautificatio', members: 175400, at: '2027-01-18T19:00', week: 15, batch: 'b-270118-p1', link: 'body', groups: 7 },
    d1989: { post: 'Four generations in Suffolk', group: 'LONG ISLAND MOMS', content: 'p7-fourgene', term: 'g-longislandmoms', members: 204000, at: '2027-01-19T08:00', week: 15, batch: 'b-270119-p7', link: 'body', groups: 9 },
    d1990: { post: 'Icicles and ice dams', group: 'Deer Park Community', content: 'p3-iciclesa', term: 'g-deerparkcommunity', members: 44000, at: '2027-01-19T10:15', week: 15, batch: 'b-270119-p3', link: 'body', groups: 8 },
    d1991: { post: 'Just finished - full roof', group: 'You\'re probably from Sayville if......', content: 'p1-justfini', term: 'g-youreprobablyfromsayvi', members: 19000, at: '2027-01-19T12:30', week: 15, batch: 'b-270119-p1', link: 'body', groups: 8 },
    d1992: { post: 'Most roofers say replace', group: 'Yaphank News', content: 'p4-mostroof', term: 'g-yaphanknews', members: 11809, at: '2027-01-19T14:30', week: 15, batch: 'b-270119-p4', link: 'body', groups: 8 },
    d1993: { post: 'Once the crew leaves', group: 'Nesconset Neighbors United', content: 'p2-oncethec', term: 'g-nesconsetneighborsunit', members: 15977, at: '2027-01-19T16:45', week: 15, batch: 'b-270119-p2', link: 'body', groups: 8 },
    d1994: { post: 'Ready for another LI winter', group: 'Long Island Marketplace', content: 'p3-readyfor', term: 'g-longislandmarketplace', members: 150100, at: '2027-01-19T19:00', week: 15, batch: 'b-270119-p3', link: 'body', groups: 8 },
    d1995: { post: 'Most roofers say replace', group: 'Long Island History', content: 'p4-mostroof', term: 'g-longislandhistory', members: 265000, at: '2027-01-20T08:00', week: 16, batch: 'b-270120-p4', link: 'body', groups: 8 },
    d1996: { post: 'Once the crew leaves', group: 'Mastics/shirley Moriches Community Group', content: 'p2-oncethec', term: 'g-masticsshirleymoriches', members: 35966, at: '2027-01-20T11:45', week: 16, batch: 'b-270120-p2', link: 'body', groups: 8 },
    d1997: { post: 'Ready for another LI winter', group: 'Lindenhurst Village Moms', content: 'p3-readyfor', term: 'g-lindenhurstvillagemoms', members: 24700, at: '2027-01-20T15:15', week: 16, batch: 'b-270120-p3', link: 'body', groups: 7 },
    d1998: { post: 'The socks photo', group: 'Comsewogue Businesses and Classifieds', content: 'p9-thesocks', term: 'g-comsewoguebusinessesan', members: 248800, at: '2027-01-20T19:00', week: 16, batch: 'b-270120-p9', link: 'body', groups: 7 },
    d1999: { post: 'The socks photo', group: 'Long Island Mom’s and Dad’s', content: 'p9-thesocks', term: 'g-longislandmomsanddads', members: 136000, at: '2027-01-21T08:00', week: 16, batch: 'b-270121-p9', link: 'body', groups: 8 },
    d2000: { post: 'We’ll pay the first $1,000', group: 'Sayville Community', content: 'p7-wellpayt', term: 'g-sayvillecommunity', members: 16994, at: '2027-01-21T11:45', week: 16, batch: 'b-270121-p7', link: 'body', groups: 8 },
    d2001: { post: 'What we found up there', group: 'Mount Sinai Resident\'s Open Forum', content: 'p1-whatwefo', term: 'g-mountsinairesidentsope', members: 23700, at: '2027-01-21T15:15', week: 16, batch: 'b-270121-p1', link: 'body', groups: 8 },
    d2002: { post: 'As a father', group: 'Bohemia’s Small Businesses', content: 'p8-asafathe', term: 'g-bohemiassmallbusinesse', members: 191000, at: '2027-01-21T19:00', week: 16, batch: 'b-270121-p8', link: 'body', groups: 7 },
    d2003: { post: 'As a father', group: 'Eastport, Manorville, Speonk, Center.East.Moriches  Community', content: 'p8-asafathe', term: 'g-eastportmanorvillespeo', members: 117000, at: '2027-01-22T08:00', week: 16, batch: 'b-270122-p8', link: 'body', groups: 8 },
    d2004: { post: 'Four generations in Suffolk', group: 'Amityville Families & Community Group', content: 'p7-fourgene', term: 'g-amityvillefamiliescomm', members: 22454, at: '2027-01-22T11:45', week: 16, batch: 'b-270122-p7', link: 'body', groups: 8 },
    d2005: { post: 'Icicles and ice dams', group: 'Three Village & Port Jefferson Community', content: 'p3-iciclesa', term: 'g-threevillageportjeffer', members: 70900, at: '2027-01-22T15:15', week: 16, batch: 'b-270122-p3', link: 'body', groups: 8 },
    d2006: { post: 'Most roofers say replace', group: 'LONG ISLAND LOCAL BUSINESS PROMOTING', content: 'p4-mostroof', term: 'g-longislandlocalbusines', members: 63050, at: '2027-01-22T19:00', week: 16, batch: 'b-270122-p4', link: 'body', groups: 8 },
    d2007: { post: 'Most roofers say replace', group: 'East Patchogue Community', content: 'p4-mostroof', term: 'g-eastpatchoguecommunity', members: 105000, at: '2027-01-23T10:00', week: 16, batch: 'b-270123-p4', link: 'body', groups: 8 },
    d2008: { post: 'Once the crew leaves', group: 'Islip Town New York Community', content: 'p2-oncethec', term: 'g-isliptownnewyorkcommun', members: 40274, at: '2027-01-23T19:00', week: 16, batch: 'b-270123-p2', link: 'body', groups: 7 },
    d2009: { post: 'We’ll pay the first $1,000', group: 'Town of Babylon group', content: 'p7-wellpayt', term: 'g-townofbabylongroup', members: 88000, at: '2027-01-24T08:00', week: 16, batch: 'b-270124-p7', link: 'body', groups: 6 },
    d2010: { post: 'What we found up there', group: 'Sound Beach Neighbors', content: 'p1-whatwefo', term: 'g-soundbeachneighbors', members: 25000, at: '2027-01-24T13:30', week: 16, batch: 'b-270124-p1', link: 'body', groups: 6 },
    d2011: { post: 'As a father', group: 'Miller Place Parents & Communities', content: 'p8-asafathe', term: 'g-millerplaceparentscomm', members: 6153, at: '2027-01-24T19:00', week: 16, batch: 'b-270124-p8', link: 'body', groups: 5 },
    d2012: { post: 'Four generations in Suffolk', group: 'Shirley and the Mastics. Our Town, Our Community, Our Home!', content: 'p7-fourgene', term: 'g-shirleyandthemasticsou', members: 141000, at: '2027-01-25T08:00', week: 16, batch: 'b-270125-p7', link: 'body', groups: 8 },
    d2013: { post: 'Once the crew leaves', group: 'Wake Up Lake!', content: 'p2-oncethec', term: 'g-wakeuplake', members: 23543, at: '2027-01-25T11:45', week: 16, batch: 'b-270125-p2', link: 'body', groups: 8 },
    d2014: { post: 'As a father', group: 'Lindenhurst Community Cares - Lindenhurst Community Coalition', content: 'p8-asafathe', term: 'g-lindenhurstcommunityca', members: 61400, at: '2027-01-25T15:15', week: 16, batch: 'b-270125-p8', link: 'body', groups: 8 },
    d2015: { post: 'First company photo', group: 'Lindenhurst in Business', content: 'p6-firstcom', term: 'g-lindenhurstinbusiness', members: 270900, at: '2027-01-25T19:00', week: 16, batch: 'b-270125-p6', link: 'body', groups: 8 },
    d2016: { post: 'First company photo', group: 'LONG ISLAND MOMS', content: 'p6-firstcom', term: 'g-longislandmoms', members: 169000, at: '2027-01-26T08:00', week: 16, batch: 'b-270126-p6', link: 'body', groups: 8 },
    d2017: { post: 'Four generations in Suffolk', group: 'Commack Community Forum', content: 'p7-fourgene', term: 'g-commackcommunityforum', members: 21000, at: '2027-01-26T10:45', week: 16, batch: 'b-270126-p7', link: 'body', groups: 7 },
    d2018: { post: 'Icicles and ice dams', group: 'Deer Park NY Community Group', content: 'p3-iciclesa', term: 'g-deerparknycommunitygro', members: 36800, at: '2027-01-26T13:30', week: 16, batch: 'b-270126-p3', link: 'body', groups: 7 },
    d2019: { post: 'Just finished - full roof', group: 'Long Island Business Owners and Professionals Network Group', content: 'p1-justfini', term: 'g-longislandbusinessowne', members: 239000, at: '2027-01-26T16:15', week: 16, batch: 'b-270126-p1', link: 'body', groups: 7 },
    d2020: { post: 'Most roofers say replace', group: 'Long Island Events', content: 'p4-mostroof', term: 'g-longislandevents', members: 71000, at: '2027-01-26T19:00', week: 16, batch: 'b-270126-p4', link: 'body', groups: 7 },
    d2021: { post: 'Just finished - full roof', group: 'Long Island History', content: 'p1-justfini', term: 'g-longislandhistory', members: 260000, at: '2027-01-27T10:00', week: 17, batch: 'b-270127-p1', link: 'body', groups: 8 },
    d2022: { post: 'Most roofers say replace', group: 'Sayville Community', content: 'p4-mostroof', term: 'g-sayvillecommunity', members: 21125, at: '2027-01-27T19:00', week: 17, batch: 'b-270127-p4', link: 'body', groups: 8 },
    d2023: { post: 'Ready for another LI winter', group: 'Long Island Mom’s and Dad’s', content: 'p3-readyfor', term: 'g-longislandmomsanddads', members: 133000, at: '2027-01-28T10:00', week: 17, batch: 'b-270128-p3', link: 'body', groups: 8 },
    d2024: { post: 'The socks photo', group: 'Mount Sinai-miller place community no rules', content: 'p9-thesocks', term: 'g-mountsinaimillerplacec', members: 21655, at: '2027-01-28T19:00', week: 17, batch: 'b-270128-p9', link: 'body', groups: 8 },
    d2025: { post: 'What we found up there', group: 'Eastport, Manorville, Speonk, Center.East.Moriches  Community', content: 'p1-whatwefo', term: 'g-eastportmanorvillespeo', members: 115000, at: '2027-01-29T08:00', week: 17, batch: 'b-270129-p1', link: 'body', groups: 8 },
    d2026: { post: 'As a father', group: 'Port Jefferson, Setauket, Stony Brook & Mount Sinai Recommendations', content: 'p8-asafathe', term: 'g-portjeffersonsetaukets', members: 24000, at: '2027-01-29T10:15', week: 17, batch: 'b-270129-p8', link: 'body', groups: 8 },
    d2027: { post: 'Four generations in Suffolk', group: 'Long Island Locals', content: 'p7-fourgene', term: 'g-longislandlocals', members: 123100, at: '2027-01-29T12:30', week: 17, batch: 'b-270129-p7', link: 'body', groups: 8 },
    d2028: { post: 'Icicles and ice dams', group: 'Patchogue-Medford Community Uncensored', content: 'p3-iciclesa', term: 'g-patchoguemedfordcommun', members: 38900, at: '2027-01-29T14:30', week: 17, batch: 'b-270129-p3', link: 'body', groups: 8 },
    d2029: { post: 'Most roofers say replace', group: 'Islip Community', content: 'p4-mostroof', term: 'g-islipcommunity', members: 19700, at: '2027-01-29T16:45', week: 17, batch: 'b-270129-p4', link: 'body', groups: 7 },
    d2030: { post: 'Once the crew leaves', group: 'Moms And Dads Shirley/mastic/mastic Beach/moriches', content: 'p2-oncethec', term: 'g-momsanddadsshirleymast', members: 76700, at: '2027-01-29T19:00', week: 17, batch: 'b-270129-p2', link: 'body', groups: 7 },
    d2031: { post: 'Icicles and ice dams', group: 'East Patchogue Community', content: 'p3-iciclesa', term: 'g-eastpatchoguecommunity', members: 90000, at: '2027-01-30T10:00', week: 17, batch: 'b-270130-p3', link: 'body', groups: 6 },
    d2032: { post: 'Most roofers say replace', group: 'Islip That & This', content: 'p4-mostroof', term: 'g-islipthatthis', members: 20574, at: '2027-01-30T19:00', week: 17, batch: 'b-270130-p4', link: 'body', groups: 6 },
    d2033: { post: 'Ready for another LI winter', group: 'Town of Babylon group', content: 'p3-readyfor', term: 'g-townofbabylongroup', members: 87000, at: '2027-01-31T08:00', week: 17, batch: 'b-270131-p3', link: 'body', groups: 6 },
    d2034: { post: 'We’ll pay the first $1,000', group: 'Sound Beach Neighbors', content: 'p7-wellpayt', term: 'g-soundbeachneighbors', members: 25000, at: '2027-01-31T13:30', week: 17, batch: 'b-270131-p7', link: 'body', groups: 6 },
    d2035: { post: 'What we found up there', group: 'Miller Place Parents & Communities', content: 'p1-whatwefo', term: 'g-millerplaceparentscomm', members: 6153, at: '2027-01-31T19:00', week: 17, batch: 'b-270131-p1', link: 'body', groups: 5 },
    d2036: { post: 'As a father', group: 'Shirley and the Mastics. Our Town, Our Community, Our Home!', content: 'p8-asafathe', term: 'g-shirleyandthemasticsou', members: 157000, at: '2027-02-01T08:00', week: 17, batch: 'b-270201-p8', link: 'body', groups: 8 },
    d2037: { post: 'Four generations in Suffolk', group: 'Best of Hampton Bays, NY', content: 'p7-fourgene', term: 'g-bestofhamptonbaysny', members: 42000, at: '2027-02-01T10:15', week: 17, batch: 'b-270201-p7', link: 'body', groups: 8 },
    d2038: { post: 'Once the crew leaves', group: 'North Babylon Times & Memories', content: 'p2-oncethec', term: 'g-northbabylontimesmemor', members: 20000, at: '2027-02-01T12:30', week: 17, batch: 'b-270201-p2', link: 'body', groups: 8 },
    d2039: { post: 'First company photo', group: 'Center Moriches, NY', content: 'p6-firstcom', term: 'g-centermorichesny', members: 25266, at: '2027-02-01T14:30', week: 17, batch: 'b-270201-p6', link: 'body', groups: 8 },
    d2040: { post: 'Icicles and ice dams', group: 'Holbrook Moms (NY based)', content: 'p3-iciclesa', term: 'g-holbrookmomsnybased', members: 24500, at: '2027-02-01T16:45', week: 17, batch: 'b-270201-p3', link: 'body', groups: 8 },
    d2041: { post: 'Just finished - full roof', group: 'Shoreham/Wading River Community Group (Original)', content: 'p1-justfini', term: 'g-shorehamwadingrivercom', members: 55200, at: '2027-02-01T19:00', week: 17, batch: 'b-270201-p1', link: 'body', groups: 7 },
    d2042: { post: 'As a father', group: 'LONG ISLAND MOMS', content: 'p8-asafathe', term: 'g-longislandmoms', members: 206000, at: '2027-02-02T08:00', week: 17, batch: 'b-270202-p8', link: 'body', groups: 9 },
    d2043: { post: 'First company photo', group: 'Going Local Long Island Community', content: 'p6-firstcom', term: 'g-goinglocallongislandco', members: 52000, at: '2027-02-02T10:15', week: 17, batch: 'b-270202-p6', link: 'body', groups: 9 },
    d2044: { post: 'Four generations in Suffolk', group: 'You\'re probably from Sayville if......', content: 'p7-fourgene', term: 'g-youreprobablyfromsayvi', members: 19000, at: '2027-02-02T12:30', week: 17, batch: 'b-270202-p7', link: 'body', groups: 8 },
    d2045: { post: 'Icicles and ice dams', group: 'Yaphank News', content: 'p3-iciclesa', term: 'g-yaphanknews', members: 11809, at: '2027-02-02T14:30', week: 17, batch: 'b-270202-p3', link: 'body', groups: 8 },
    d2046: { post: 'Just finished - full roof', group: 'Nesconset Neighbors United', content: 'p1-justfini', term: 'g-nesconsetneighborsunit', members: 17377, at: '2027-02-02T16:45', week: 17, batch: 'b-270202-p1', link: 'body', groups: 8 },
    d2047: { post: 'Most roofers say replace', group: 'Center Moriches and Local Horse Community News', content: 'p4-mostroof', term: 'g-centermorichesandlocal', members: 266700, at: '2027-02-02T19:00', week: 17, batch: 'b-270202-p4', link: 'body', groups: 8 },
    d2048: { post: 'Ready for another LI winter', group: 'Everything Babylon', content: 'p3-readyfor', term: 'g-everythingbabylon', members: 6000, at: '2027-01-29T18:00', week: 17, batch: 'b-270129-p3', link: 'body', groups: 1 },
    d2049: { post: 'First company photo', group: 'Long Island History', content: 'p6-firstcom', term: 'g-longislandhistory', members: 198000, at: '2027-01-30T18:00', week: 17, batch: 'b-270130-p6', link: 'body', groups: 4 },
    d2050: { post: 'The socks photo', group: 'Long Island Mom’s and Dad’s', content: 'p9-thesocks', term: 'g-longislandmomsanddads', members: 108574, at: '2027-01-31T18:00', week: 17, batch: 'b-270131-p9', link: 'body', groups: 7 },
    d2051: { post: 'Ready for another LI winter', group: 'Commack Community Group', content: 'p3-readyfor', term: 'g-commackcommunitygroup', members: 21000, at: '2027-02-01T18:00', week: 17, batch: 'b-270201-p3', link: 'body', groups: 3 },
    d2052: { post: 'Once the crew leaves', group: 'Kings Park Community', content: 'p2-oncethec', term: 'g-kingsparkcommunity', members: 103000, at: '2027-01-13T09:00', week: 15, batch: 'b-270113-p2', link: 'body', groups: 10 },
    d2053: { post: 'Ready for another LI winter', group: 'Kings Park Downtown', content: 'p3-readyfor', term: 'g-kingsparkdowntown', members: 33425, at: '2027-01-13T19:00', week: 15, batch: 'b-270113-p3', link: 'body', groups: 9 },
    d2054: { post: 'We’ll pay the first $1,000', group: 'Long Island Mom’s and Dad’s', content: 'p7-wellpayt', term: 'g-longislandmomsanddads', members: 140000, at: '2027-01-14T09:00', week: 15, batch: 'b-270114-p7', link: 'body', groups: 10 },
    d2055: { post: 'What we found up there', group: 'Wyandanch Stand Up..', content: 'p1-whatwefo', term: 'g-wyandanchstandup', members: 28155, at: '2027-01-14T19:00', week: 15, batch: 'b-270114-p1', link: 'body', groups: 9 },
    d2056: { post: 'Four generations in Suffolk', group: 'Long Island History', content: 'p7-fourgene', term: 'g-longislandhistory', members: 292000, at: '2027-01-15T07:00', week: 15, batch: 'b-270115-p7', link: 'body', groups: 12 },
    d2057: { post: 'Icicles and ice dams', group: 'Farmingville Moms', content: 'p3-iciclesa', term: 'g-farmingvillemoms', members: 137800, at: '2027-01-15T11:30', week: 15, batch: 'b-270115-p3', link: 'body', groups: 12 },
    d2058: { post: 'Most roofers say replace', group: 'Patchogue-Medford Community Uncensored', content: 'p4-mostroof', term: 'g-patchoguemedfordcommun', members: 49100, at: '2027-01-15T16:00', week: 15, batch: 'b-270115-p4', link: 'body', groups: 11 },
    d2059: { post: 'Once the crew leaves', group: 'Babylon Village Strong 🧡', content: 'p2-oncethec', term: 'g-babylonvillagestrong', members: 77400, at: '2027-01-15T20:30', week: 15, batch: 'b-270115-p2', link: 'body', groups: 11 },
    d2060: { post: 'Once the crew leaves', group: 'East Patchogue Community', content: 'p2-oncethec', term: 'g-eastpatchoguecommunity', members: 100000, at: '2027-01-16T09:00', week: 15, batch: 'b-270116-p2', link: 'body', groups: 7 },
    d2061: { post: 'Ready for another LI winter', group: 'Islip That & This', content: 'p3-readyfor', term: 'g-islipthatthis', members: 34274, at: '2027-01-16T19:00', week: 15, batch: 'b-270116-p3', link: 'body', groups: 7 },
    d2062: { post: 'What we found up there', group: 'Town of Babylon group', content: 'p1-whatwefo', term: 'g-townofbabylongroup', members: 104000, at: '2027-01-17T09:00', week: 15, batch: 'b-270117-p1', link: 'body', groups: 9 },
    d2063: { post: 'As a father', group: 'Wading River Shoreham Local Businesses', content: 'p8-asafathe', term: 'g-wadingrivershorehamloc', members: 20153, at: '2027-01-17T19:00', week: 15, batch: 'b-270117-p8', link: 'body', groups: 9 },
    d2064: { post: 'Once the crew leaves', group: 'Shirley and the Mastics. Our Town, Our Community, Our Home!', content: 'p2-oncethec', term: 'g-shirleyandthemasticsou', members: 187000, at: '2027-01-18T07:00', week: 15, batch: 'b-270118-p2', link: 'body', groups: 12 },
    d2065: { post: 'As a father', group: 'Babylon Advertising - Town of Babylon - Babylon, NY', content: 'p8-asafathe', term: 'g-babylonadvertisingtown', members: 40000, at: '2027-01-18T11:30', week: 15, batch: 'b-270118-p8', link: 'body', groups: 12 },
    d2066: { post: 'First company photo', group: 'Miller Place Community - The Towne Square', content: 'p6-firstcom', term: 'g-millerplacecommunityth', members: 29366, at: '2027-01-18T16:00', week: 15, batch: 'b-270118-p6', link: 'body', groups: 12 },
    d2067: { post: 'Four generations in Suffolk', group: 'Melville Moms', content: 'p7-fourgene', term: 'g-melvillemoms', members: 182300, at: '2027-01-18T20:30', week: 15, batch: 'b-270118-p7', link: 'body', groups: 11 },
    d2068: { post: 'Four generations in Suffolk', group: 'LONG ISLAND MOMS', content: 'p7-fourgene', term: 'g-longislandmoms', members: 226000, at: '2027-01-19T07:00', week: 15, batch: 'b-270119-p7', link: 'body', groups: 12 },
    d2069: { post: 'Icicles and ice dams', group: 'The Other Deer Park NY Community Group!', content: 'p3-iciclesa', term: 'g-theotherdeerparknycomm', members: 39000, at: '2027-01-19T11:30', week: 15, batch: 'b-270119-p3', link: 'body', groups: 12 },
    d2070: { post: 'Just finished - full roof', group: 'You Know You Grew Up in Bayport-Blue Point When...', content: 'p1-justfini', term: 'g-youknowyougrewupinbayp', members: 19686, at: '2027-01-19T16:00', week: 15, batch: 'b-270119-p1', link: 'body', groups: 12 },
    d2071: { post: 'Most roofers say replace', group: 'Smithtown Neighborhood Association', content: 'p4-mostroof', term: 'g-smithtownneighborhooda', members: 155300, at: '2027-01-19T20:30', week: 15, batch: 'b-270119-p4', link: 'body', groups: 12 },
    d2072: { post: 'Most roofers say replace', group: 'Long Island History', content: 'p4-mostroof', term: 'g-longislandhistory', members: 278000, at: '2027-01-20T07:00', week: 16, batch: 'b-270120-p4', link: 'body', groups: 11 },
    d2073: { post: 'Once the crew leaves', group: 'Kings Park Downtown', content: 'p2-oncethec', term: 'g-kingsparkdowntown', members: 90766, at: '2027-01-20T13:00', week: 16, batch: 'b-270120-p2', link: 'body', groups: 10 },
    d2074: { post: 'Ready for another LI winter', group: 'Suffolk County Business Networking', content: 'p3-readyfor', term: 'g-suffolkcountybusinessn', members: 260900, at: '2027-01-20T20:00', week: 16, batch: 'b-270120-p3', link: 'body', groups: 10 },
    d2075: { post: 'The socks photo', group: 'Long Island Mom’s and Dad’s', content: 'p9-thesocks', term: 'g-longislandmomsanddads', members: 149000, at: '2027-01-21T07:00', week: 16, batch: 'b-270121-p9', link: 'body', groups: 11 },
    d2076: { post: 'We’ll pay the first $1,000', group: 'Im So Bellport', content: 'p7-wellpayt', term: 'g-imsobellport', members: 30894, at: '2027-01-21T13:00', week: 16, batch: 'b-270121-p7', link: 'body', groups: 11 },
    d2077: { post: 'What we found up there', group: 'Long Island Business Minds', content: 'p1-whatwefo', term: 'g-longislandbusinessmind', members: 199400, at: '2027-01-21T20:00', week: 16, batch: 'b-270121-p1', link: 'body', groups: 10 },
    d2078: { post: 'As a father', group: 'Eastport, Manorville, Speonk, Center.East.Moriches  Community', content: 'p8-asafathe', term: 'g-eastportmanorvillespeo', members: 129000, at: '2027-01-22T07:00', week: 16, batch: 'b-270122-p8', link: 'body', groups: 11 },
    d2079: { post: 'Four generations in Suffolk', group: 'Three Village and Port Jefferson Families', content: 'p7-fourgene', term: 'g-threevillageandportjef', members: 89054, at: '2027-01-22T13:00', week: 16, batch: 'b-270122-p7', link: 'body', groups: 11 },
    d2080: { post: 'Icicles and ice dams', group: 'Suffolk county business ads', content: 'p3-iciclesa', term: 'g-suffolkcountybusinessa', members: 252900, at: '2027-01-22T20:00', week: 16, batch: 'b-270122-p3', link: 'body', groups: 11 },
    d2081: { post: 'Most roofers say replace', group: 'East Patchogue Community', content: 'p4-mostroof', term: 'g-eastpatchoguecommunity', members: 105000, at: '2027-01-23T09:00', week: 16, batch: 'b-270123-p4', link: 'body', groups: 8 },
    d2082: { post: 'Once the crew leaves', group: 'Islip Town New York Community', content: 'p2-oncethec', term: 'g-isliptownnewyorkcommun', members: 40274, at: '2027-01-23T19:00', week: 16, batch: 'b-270123-p2', link: 'body', groups: 7 },
    d2083: { post: 'We’ll pay the first $1,000', group: 'Town of Babylon group', content: 'p7-wellpayt', term: 'g-townofbabylongroup', members: 103000, at: '2027-01-24T09:00', week: 16, batch: 'b-270124-p7', link: 'body', groups: 9 },
    d2084: { post: 'What we found up there', group: 'Wading River Shoreham Local Businesses', content: 'p1-whatwefo', term: 'g-wadingrivershorehamloc', members: 16153, at: '2027-01-24T19:00', week: 16, batch: 'b-270124-p1', link: 'body', groups: 8 },
    d2085: { post: 'Four generations in Suffolk', group: 'Shirley and the Mastics. Our Town, Our Community, Our Home!', content: 'p7-fourgene', term: 'g-shirleyandthemasticsou', members: 156000, at: '2027-01-25T07:00', week: 16, batch: 'b-270125-p7', link: 'body', groups: 11 },
    d2086: { post: 'Once the crew leaves', group: 'Port Jefferson Community NY', content: 'p2-oncethec', term: 'g-portjeffersoncommunity', members: 59643, at: '2027-01-25T13:00', week: 16, batch: 'b-270125-p2', link: 'body', groups: 11 },
    d2087: { post: 'As a father', group: 'Babylon Mom\'s Networking Group', content: 'p8-asafathe', term: 'g-babylonmomsnetworkingg', members: 207400, at: '2027-01-25T20:00', week: 16, batch: 'b-270125-p8', link: 'body', groups: 11 },
    d2088: { post: 'First company photo', group: 'LONG ISLAND MOMS', content: 'p6-firstcom', term: 'g-longislandmoms', members: 185000, at: '2027-01-26T07:00', week: 16, batch: 'b-270126-p6', link: 'body', groups: 12 },
    d2089: { post: 'Four generations in Suffolk', group: 'Mount Sinai Community', content: 'p7-fourgene', term: 'g-mountsinaicommunity', members: 47800, at: '2027-01-26T13:00', week: 16, batch: 'b-270126-p7', link: 'body', groups: 12 },
    d2090: { post: 'Icicles and ice dams', group: 'Bohemia’s Small Businesses', content: 'p3-iciclesa', term: 'g-bohemiassmallbusinesse', members: 194550, at: '2027-01-26T20:00', week: 16, batch: 'b-270126-p3', link: 'body', groups: 12 },
    d2091: { post: 'Just finished - full roof', group: 'Long Island History', content: 'p1-justfini', term: 'g-longislandhistory', members: 269000, at: '2027-01-27T09:00', week: 17, batch: 'b-270127-p1', link: 'body', groups: 10 },
    d2092: { post: 'Most roofers say replace', group: 'Unofficial Port Jefferson Village Hot Topics', content: 'p4-mostroof', term: 'g-unofficialportjefferso', members: 83425, at: '2027-01-27T19:00', week: 17, batch: 'b-270127-p4', link: 'body', groups: 9 },
    d2093: { post: 'Ready for another LI winter', group: 'Long Island Mom’s and Dad’s', content: 'p3-readyfor', term: 'g-longislandmomsanddads', members: 142000, at: '2027-01-28T09:00', week: 17, batch: 'b-270128-p3', link: 'body', groups: 10 },
    d2094: { post: 'The socks photo', group: 'Wyandanch Stand Up..', content: 'p9-thesocks', term: 'g-wyandanchstandup', members: 34955, at: '2027-01-28T19:00', week: 17, batch: 'b-270128-p9', link: 'body', groups: 9 },
    d2095: { post: 'What we found up there', group: 'Eastport, Manorville, Speonk, Center.East.Moriches  Community', content: 'p1-whatwefo', term: 'g-eastportmanorvillespeo', members: 129000, at: '2027-01-29T07:00', week: 17, batch: 'b-270129-p1', link: 'body', groups: 11 },
    d2096: { post: 'As a father', group: 'Lindenhurst Moms', content: 'p8-asafathe', term: 'g-lindenhurstmoms', members: 69300, at: '2027-01-29T11:30', week: 17, batch: 'b-270129-p8', link: 'body', groups: 11 },
    d2097: { post: 'Four generations in Suffolk', group: 'Farmingdale11735people', content: 'p7-fourgene', term: 'g-farmingdale11735people', members: 52500, at: '2027-01-29T16:00', week: 17, batch: 'b-270129-p7', link: 'body', groups: 11 },
    d2098: { post: 'Icicles and ice dams', group: 'Eyes on Kings Park', content: 'p3-iciclesa', term: 'g-eyesonkingspark', members: 78400, at: '2027-01-29T20:30', week: 17, batch: 'b-270129-p3', link: 'body', groups: 11 },
    d2099: { post: 'Icicles and ice dams', group: 'East Patchogue Community', content: 'p3-iciclesa', term: 'g-eastpatchoguecommunity', members: 96000, at: '2027-01-30T09:00', week: 17, batch: 'b-270130-p3', link: 'body', groups: 7 },
    d2100: { post: 'Most roofers say replace', group: 'Selden Community-Post your Ads here', content: 'p4-mostroof', term: 'g-seldencommunitypostyou', members: 32274, at: '2027-01-30T19:00', week: 17, batch: 'b-270130-p4', link: 'body', groups: 7 },
    d2101: { post: 'Ready for another LI winter', group: 'Town of Babylon group', content: 'p3-readyfor', term: 'g-townofbabylongroup', members: 102000, at: '2027-01-31T09:00', week: 17, batch: 'b-270131-p3', link: 'body', groups: 9 },
    d2102: { post: 'We’ll pay the first $1,000', group: 'Sound Beach Community', content: 'p7-wellpayt', term: 'g-soundbeachcommunity', members: 16153, at: '2027-01-31T19:00', week: 17, batch: 'b-270131-p7', link: 'body', groups: 8 },
    d2103: { post: 'As a father', group: 'Shirley and the Mastics. Our Town, Our Community, Our Home!', content: 'p8-asafathe', term: 'g-shirleyandthemasticsou', members: 171000, at: '2027-02-01T07:00', week: 17, batch: 'b-270201-p8', link: 'body', groups: 10 },
    d2104: { post: 'Four generations in Suffolk', group: 'Wake Up Lake!', content: 'p7-fourgene', term: 'g-wakeuplake', members: 40000, at: '2027-02-01T10:30', week: 17, batch: 'b-270201-p7', link: 'body', groups: 10 },
    d2105: { post: 'Once the crew leaves', group: 'You know you grew up in Greenport when...', content: 'p2-oncethec', term: 'g-youknowyougrewupingree', members: 24066, at: '2027-02-01T14:00', week: 17, batch: 'b-270201-p2', link: 'body', groups: 10 },
    d2106: { post: 'First company photo', group: 'Ronkonkoma Neighborhood  Watch 11779', content: 'p6-firstcom', term: 'g-ronkonkomaneighborhood', members: 33700, at: '2027-02-01T17:30', week: 17, batch: 'b-270201-p6', link: 'body', groups: 10 },
    d2107: { post: 'Icicles and ice dams', group: 'Shoreham/Wading River Community Group (Original)', content: 'p3-iciclesa', term: 'g-shorehamwadingrivercom', members: 56100, at: '2027-02-01T21:00', week: 17, batch: 'b-270201-p3', link: 'body', groups: 9 },
    d2108: { post: 'As a father', group: 'LONG ISLAND MOMS', content: 'p8-asafathe', term: 'g-longislandmoms', members: 222000, at: '2027-02-02T07:00', week: 17, batch: 'b-270202-p8', link: 'body', groups: 11 },
    d2109: { post: 'First company photo', group: 'Babylon Village Connection', content: 'p6-firstcom', term: 'g-babylonvillageconnecti', members: 45000, at: '2027-02-02T10:30', week: 17, batch: 'b-270202-p6', link: 'body', groups: 10 },
    d2110: { post: 'Four generations in Suffolk', group: 'Riverhead Group', content: 'p7-fourgene', term: 'g-riverheadgroup', members: 19000, at: '2027-02-02T14:00', week: 17, batch: 'b-270202-p7', link: 'body', groups: 10 },
    d2111: { post: 'Icicles and ice dams', group: 'COMMACK MOMS & DADS', content: 'p3-iciclesa', term: 'g-commackmomsdads', members: 18486, at: '2027-02-02T17:30', week: 17, batch: 'b-270202-p3', link: 'body', groups: 10 },
    d2112: { post: 'Just finished - full roof', group: 'Lindenhurst, NY', content: 'p1-justfini', term: 'g-lindenhurstny', members: 270400, at: '2027-02-02T21:00', week: 17, batch: 'b-270202-p1', link: 'body', groups: 10 },
    d2113: { post: 'We’ll pay the first $1,000', group: 'Long Island Locals', content: 'p7-wellpayt', term: 'g-longislandlocals', members: 71300, at: '2027-01-28T18:00', week: 17, batch: 'b-270128-p7', link: 'body', groups: 3 },
    d2114: { post: 'Ready for another LI winter', group: 'Everything Babylon', content: 'p3-readyfor', term: 'g-everythingbabylon', members: 6000, at: '2027-01-29T18:00', week: 17, batch: 'b-270129-p3', link: 'body', groups: 1 },
    d2115: { post: 'First company photo', group: 'Long Island History', content: 'p6-firstcom', term: 'g-longislandhistory', members: 198000, at: '2027-01-30T18:00', week: 17, batch: 'b-270130-p6', link: 'body', groups: 4 },
    d2116: { post: 'The socks photo', group: 'Long Island Mom’s and Dad’s', content: 'p9-thesocks', term: 'g-longislandmomsanddads', members: 126274, at: '2027-01-31T18:00', week: 17, batch: 'b-270131-p9', link: 'body', groups: 9 },
    d2117: { post: 'Ready for another LI winter', group: 'Commack Community Group', content: 'p3-readyfor', term: 'g-commackcommunitygroup', members: 41600, at: '2027-02-01T18:00', week: 17, batch: 'b-270201-p3', link: 'body', groups: 6 },
    d2118: { post: 'Most roofers say replace', group: 'Patchogue: From the Past to the Present', content: 'p4-mostroof', term: 'g-patchoguefromthepastto', members: 54700, at: '2027-02-02T18:00', week: 17, batch: 'b-270202-p4', link: 'body', groups: 7 },
    d2119: { post: 'We’ll pay the first $1,000', group: 'Long Island Locals', content: 'p7-wellpayt', term: 'g-longislandlocals', members: 71300, at: '2027-01-29T18:00', week: 17, batch: 'b-270129-p7', link: 'body', groups: 3 },
    d2120: { post: 'We’ll pay the first $1,000', group: 'Everything Babylon', content: 'p7-wellpayt', term: 'g-everythingbabylon', members: 23700, at: '2027-02-01T18:00', week: 17, batch: 'b-270201-p7', link: 'body', groups: 3 },
    d2121: { post: 'Once the crew leaves', group: 'Long Island History', content: 'p2-oncethec', term: 'g-longislandhistory', members: 198000, at: '2027-02-02T18:00', week: 17, batch: 'b-270202-p2', link: 'body', groups: 4 },
    d2122: { post: 'What we found up there', group: 'Long Island Locals', content: 'p1-whatwefo', term: 'g-longislandlocals', members: 71300, at: '2027-02-01T18:00', week: 17, batch: 'b-270201-p1', link: 'body', groups: 3 },
    d2123: { post: 'Ready for another LI winter', group: 'Small Businesses of Long Island', content: 'p3-readyfor', term: 'g-smallbusinessesoflongi', members: 17700, at: '2027-02-02T18:00', week: 17, batch: 'b-270202-p3', link: 'body', groups: 2 },
    d2124: { post: 'The socks photo', group: 'Long Island Locals', content: 'p9-thesocks', term: 'g-longislandlocals', members: 71300, at: '2027-02-02T18:00', week: 17, batch: 'b-270202-p9', link: 'body', groups: 3 },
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
  // A slug we no longer carry is still a real post if it is shaped like one of
  // ours -- d1757, w411, r113017, we11282, sm1214. Those come from superseded
  // week pages and used to vanish without a trace. Anything else hitting this
  // Worker is a scanner walking for .env, wp-admin and xmlrpc.php, and writing
  // those rows is what once put "wp-login.php" in the post report.
  const slugShaped = /^[a-z]{1,3}\d{3,10}$/.test(slug);
  if (env.DB && (entry || slugShaped)) {
    const now = new Date();
    ctx.waitUntil(env.DB.prepare(
      `INSERT INTO clicks (slug, ts, day, city, region, country, device, bot, ua,
                           ip, ref, lang, asn, colo, known)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(slug, now.toISOString(), localDay(now), cf.city || null, cf.region || null,
            cf.country || null, /mobile|android|iphone/i.test(ua) ? 'mobile' : 'desktop',
            isBot ? 1 : 0, ua.slice(0, 200) || null,
            request.headers.get('cf-connecting-ip') || null,
            (request.headers.get('referer') || '').slice(0, 300) || null,
            (request.headers.get('accept-language') || '').slice(0, 60) || null,
            cf.asn ? String(cf.asn) : null, cf.colo || null,
            entry ? 1 : 0)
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

  const fcf = request.cf || {};
  const now = new Date();
  ctx.waitUntil(env.DB.prepare(
    `INSERT INTO funnel (sid, step, slug, mobile, ts, day,
                         ip, ua, ref, city, region, country)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(sid, step) DO NOTHING`)
    .bind(sid, step, slug, b.mobile ? 1 : 0, now.toISOString(), localDay(now),
          request.headers.get('cf-connecting-ip') || null,
          ua.slice(0, 200) || null,
          (String(b.ref || '') || request.headers.get('referer') || '').slice(0, 300) || null,
          fcf.city || null, fcf.region || null, fcf.country || null)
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
    // Upsert, never REPLACE. This statement names eight columns; the table has
    // fifteen. INSERT OR REPLACE deletes the old row first, so running this
    // over a lead the form had already written wiped its name, phone, email and
    // address, and replaced a slug the form knew with the null AccuLynx gives.
    // That happened to one December lead on Dec 28 2026.
    //
    // The form's slug comes from rtw_pid on the submission itself and is the
    // better source, so an existing one wins; AccuLynx only fills a gap. The
    // contact columns are not named here at all and are therefore left alone.
    await env.DB.batch(matched.map((r) => env.DB.prepare(
      `INSERT INTO leads
         (job_id, created, day, lead_source, slug, town, trade, synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(job_id) DO UPDATE SET
         lead_source = excluded.lead_source,
         slug        = COALESCE(leads.slug,  excluded.slug),
         town        = COALESCE(leads.town,  excluded.town),
         trade       = COALESCE(leads.trade, excluded.trade),
         synced_at   = excluded.synced_at`)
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
