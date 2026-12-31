#!/usr/bin/env python3
"""Build a week of Facebook-group placements the way the Dec 17 rebuild did.

The rules this encodes, each one paid for by a mistake:

  pool only      Sorting all 369 groups by member count puts "Claude Community"
                 (2.2M), "Jim Rohn Motivation" and "Sopranos Memes & Gabagooning"
                 on Monday morning and calls it 7 million in reach. pool:true is
                 the vetted Long Island set -- 215 groups, about 2M members.
  weekdays only  543 runs over 30 days: Sat 0, Sun 0. Jacob does not post on
                 weekends, so a weekend card is a card that never happens.
  fresh first    Only 210 of 501 groups had ever been tried. Groups that have
                 never heard from us outrank groups we keep going back to.
  round robin    Dealt to the emptiest eligible day, or Monday takes every fresh
                 group and Thursday starves.
  gap aware      254 groups want 14 days between posts. A placement already on a
                 future page counts as a post for that purpose.

Usage:
  tools/plan-week.py --week 12 --days 2026-12-28:45,2026-12-29:45,... \
      --activity ~/Downloads/GPP_Activity_2026-11-18_2026-12-17.csv [--dry-run]
"""
import re, json, csv, html, datetime, argparse, collections, os, sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REVIEW = os.path.join(REPO, 'public', 'review')
INDEX = os.path.join(REPO, 'worker', 'index.js')
PAID = 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP'   # paid slots are placed by hand
DAYMAP = {'mon':0,'tue':1,'wed':2,'thu':3,'fri':4,'sat':5,'sun':6}
SEASONAL = {'Black Friday','Thanksgiving Day','Thanksgiving table',
            'Merry Christmas from JAGG','Between Christmas and New Year'}
# Superseded copy that still parses out of an older page. Without this the old
# version keeps its place in the rotation beside the new one and goes back out
# quoting a deadline that has passed.
RETIRED = {'Before January 15'}      # -> "We’ll pay the first $1,000", Feb 15
GREETING = re.compile(r'Hey Smithtown,')     # town-specific, never for a batch

norm = lambda x: re.sub(r'[^a-z0-9]', '', (x or '').lower())


def load_groups():
    s = open(os.path.join(REVIEW, 'rules.html')).read()
    return json.loads(re.search(r'(\[\{"g":.*?\}\])\s*[;<]', s, re.S).group(1))


def last_posted(activity):
    """Most recent SUCCESSFUL post per group. pending_approval is not a post."""
    out = {}
    rows = list(csv.DictReader(open(activity)))
    key = list(rows[0].keys())[0]          # strip the BOM off run_date
    for r in rows:
        if r['result'] == 'successful':
            n = norm(r['group_name'])
            out[n] = max(out.get(n, ''), r[key][:10])
    return out


def already_scheduled(skip_week):
    """Placements sitting on other week pages -- they bind the gap too."""
    out = {}
    for f in os.listdir(REVIEW):
        m = re.match(r'week(\d+)\.html$', f)
        if not m or int(m.group(1)) == skip_week:
            continue
        s = open(os.path.join(REVIEW, f)).read()
        for sec in re.finditer(r'<section class="day" data-date="([^"]+)"', s):
            d = sec.group(1)
            seg = s[sec.start():s.find('</section>', sec.start())]
            for g in re.findall(r'<span class="gname">([^<]*)</span>', seg):
                n = norm(html.unescape(g))
                out[n] = max(out.get(n, ''), d)
    return out


def allowed_weekdays(d):
    """Which weekdays this group's own rules permit.

    A group whose rules were read and say "Any day" gets all seven. A group
    that names no day at all gets Mon-Fri, not all seven -- those two are not
    the same thing, and lumping them together cost the weekend 25 groups whose
    own rules allow it. Saturday and Sunday
    are reserved for groups whose rules actually name a weekend day, which is
    what "only groups that allow this" has to mean if it is to mean anything:
    a weekend slot spent on an unrestricted group is a slot not spent on one of
    the fifteen groups that can ONLY be reached at the weekend."""
    s = (d.get('days') or '').strip().lower()
    if s in ('any day', 'any'):
        return set(range(7))       # the rules were read and they say any day
    if not s or s in ('\u2014', '-'):
        return set(range(5))       # no rule on record -- weekdays only
    return {v for k, v in DAYMAP.items() if k in s} or set(range(5))


def candidates(groups, last, sched):
    out = []
    for d in groups:
        if d['n'] == PAID or d.get('promo') == 'banned' or not d.get('pool'):
            continue
        gap = d.get('gap') or 14
        seen = max(filter(None, [last.get(norm(d['n'])), sched.get(norm(d['n']))]), default=None)
        free = (datetime.date.fromisoformat(seen) + datetime.timedelta(days=gap)
                if seen else datetime.date(2000, 1, 1))
        out.append({'n': d['n'], 'm': d.get('m') or 0, 'free': free,
                    'days': allowed_weekdays(d), 'virgin': seen is None,
                    'tier': (d.get('tier') or '').upper()})
    # Virgin groups still lead, but rank among themselves by what the audience
    # is, not by how big it is. The 150 groups added on 31 December carry a
    # tier: B reaches homeowners, A reaches other contractors, C reaches
    # neither (nostalgia, for-sale, events). On size alone the week would open
    # on a 182k events group and spend its best slot there. A blank tier is a
    # group already proven in rotation, so it sorts ahead of all three.
    TIER = {'': 0, 'B': 1, 'A': 2, 'C': 3}
    out.sort(key=lambda c: (not c['virgin'], TIER.get(c['tier'], 1), -c['m']))
    return out


def deal(cands, plan):
    """Give each group to the emptiest day it is legal for."""
    byday = collections.OrderedDict((ds, []) for ds, _ in plan)
    cap = dict(plan)
    days = [(ds, datetime.date.fromisoformat(ds)) for ds, _ in plan]
    for c in cands:
        opts = [(len(byday[ds]), ds) for ds, dt in days
                if len(byday[ds]) < cap[ds] and dt.weekday() in c['days'] and c['free'] <= dt]
        if opts:
            byday[min(opts)[1]].append(c)
    return byday


def post_library():
    """Lift each post's copy off the newest page that carries it, preferring a
    multi-group card so no town greeting is baked in."""
    lib = {}
    files = sorted((f for f in os.listdir(REVIEW) if re.match(r'week\d+\.html$', f)),
                   key=lambda f: -int(re.search(r'\d+', f).group()))
    for f in files:
        s = open(os.path.join(REVIEW, f)).read()
        for m in re.finditer(r'<article class="card[^"]*">', s):
            c = s[m.start():s.find('</article>', m.start())]
            pt = re.search(r'<span class="pt">([^<]*)</span>', c)
            ng = re.search(r'Post this to (\d+) group', c)
            dc = re.search(r'data-copy="([^"]*)"', c)
            body = re.search(r'<div class="copy">(.*?)</div><div class="grid">', c, re.S)
            ph = re.findall(r'class="cell (?:c-ov )?(p\d+)-\d"', c)
            zp = re.search(r'images/(post\d+)-photos', c)
            if not (pt and ng and dc and body and ph and zp):
                continue
            title = html.unescape(pt.group(1))
            if title in lib and lib[title]['n'] >= 3:
                continue
            hp = re.findall(r'<p>(.*?)</p>', body.group(1), re.S)
            plain = html.unescape(dc.group(1)).replace('&#10;', '\n').split('\n\n')
            # render() writes the CTA and the link as one block, separated by a
            # single newline. The search below wants the link in a block of its
            # own, so without this split the library cannot read a page the
            # planner itself produced -- it silently fell back to the newest
            # hand-authored page and the copy source froze at week 12. An edit
            # to week 13 then changed nothing about week 14.
            if plain and '\nhttps://go.jagg-roofing.com' in plain[-1]:
                cta_, _, url_ = plain[-1].rpartition('\n')
                plain = plain[:-1] + [cta_, url_]
            i = next((j for j, x in enumerate(plain)
                      if x.startswith('https://go.jagg-roofing.com')), None)
            if i is None or i < 2 or len(hp) < 2 or len(plain[:i-1]) != len(hp) - 1:
                continue
            lib[title] = {'n': int(ng.group(1)), 'photo': ph[0], 'zip': zp.group(1),
                          'html': hp[:-1], 'plain': plain[:i-1], 'cta': plain[i-1]}
    return lib


WEIGHTS = {
    # Relative share of placements, measured 2026-12-29 over every card dated on
    # or before 2026-12-22 (1,224 placements, 765 human clicks, 15 leads that
    # carried a slug). Default 1 for anything not named here.
    #
    #   post                          plc   clk  lead  clk/100  lead/100
    #   Once the crew leaves           89    50     2     56.2      2.25
    #   Four generations in Suffolk   150    97     3     64.7      2.00
    #   As a father                   158   107     3     67.7      1.90
    #   Ready for another LI winter    65    51     1     78.5      1.54
    #   Most roofers say replace       82    60     1     73.2      1.22
    #   First company photo           179   101     2     56.4      1.12
    #   The socks photo               243   126     2     51.9      0.82
    #   Just finished - full roof      94    73     0     77.7      0.00
    #                       campaign 1224   765    15     62.5      1.23
    #
    # Nothing is dropped. Fifteen leads cannot separate 2.25 from 0.82 on their
    # own -- that is two leads against two -- so these weights lean on the one
    # measure that IS well powered, the click rate over 765 clicks, and use the
    # lead rate only to order posts the click rate ties.
    #
    # The socks photo is the clear call: it took 243 placements, a fifth of
    # everything ever posted, while sitting last on click rate AND last but one
    # on leads. It drops from a ninth of the rotation to a twenty-second.
    #
    # Just finished - full roof earns the best click rate and has converted 0 of
    # 73 clicks. That reads badly but is not yet significant (p = 0.24 against
    # the campaign's 2% click-to-lead), so it keeps a share rather than losing
    # one. Revisit it at ~150 clicks.
    'Once the crew leaves': 3,
    'Four generations in Suffolk': 3,
    'As a father': 3,
    'Ready for another LI winter': 2,
    'Most roofers say replace': 2,
    # Posted first on Dec 18-24, so every card is still inside its click window
    # and none of them can be judged yet. Weighted 2 to reach a verdict sooner,
    # not because they have earned one. "We'll pay the first $1,000" was titled
    # "Before January 15" until the offer moved to February; a title naming a
    # date has now been wrong twice, so this one does not name one.
    'We’ll pay the first $1,000': 2,
    'Icicles and ice dams': 2,
    'What we found up there': 2,
}


def weighted_cycle(pool):
    """Titles in rotation order, each repeated WEIGHTS[title] times.

    Built in rounds -- every title once, then every title with weight >= 2, and
    so on -- so the heavy posts are spread through the cycle instead of sitting
    in a block. An unknown title gets weight 1, which is what the rotation did
    for everything before this.
    """
    w = {t: WEIGHTS.get(t, 1) for t in pool}
    return [t for r in range(max(w.values())) for t in sorted(pool) if w[t] > r]


def chunk(lst, n):
    k, r = divmod(len(lst), n)
    out, i = [], 0
    for j in range(n):
        s = k + (1 if j < r else 0)
        out.append(lst[i:i+s]); i += s
    return [c for c in out if c]


def render(byday, lib, titles_for, times_for, week, start_slug):
    esc = lambda x: html.escape(x, quote=True)
    slug_n = start_slug
    days, links = {}, []
    for ds, groups in byday.items():
        if not groups:
            continue
        titles = titles_for(ds, len(groups))
        batches = chunk(groups, len(titles))
        titles = titles[:len(batches)]
        times = times_for(len(batches))
        cards, tot = [], 0
        for ci, (title, grp) in enumerate(zip(titles, batches)):
            v = lib[title]; t = times[ci]
            slug = 'd%d' % slug_n; slug_n += 1
            n = len(grp); mem = sum(g['m'] for g in grp); tot += mem
            url = 'https://go.jagg-roofing.com/' + slug
            hp = [GREETING.sub('Hey Long Island,', p) for p in v['html']]
            pl = [GREETING.sub('Hey Long Island,', p) for p in v['plain']]
            copy = ''.join('<p>%s</p>' % p for p in hp) + \
                '<p>%s<br><a class="lnk nosel" href="%s">%s</a></p>' % (esc(v['cta']), url, url)
            dcopy = '&#10;&#10;'.join(esc(p) for p in pl + [v['cta']]) + '&#10;' + esc(url)
            glist = ''.join('<li><span class="gname">%s</span><span class="gmem">%s members</span></li>'
                            % (esc(g['n']), format(g['m'], ',')) for g in grp)
            p = v['photo']; s_ = '' if n == 1 else 's'
            cards.append(
                '<article class="card"><div class="slot"><span class="num">%s</span>%d group%s'
                '<span class="pt">%s</span></div><div class="glist"><b>Post this to %d group%s</b>'
                '<ol>%s</ol></div><header class="fbhead"><img class="av" src="/review/thumbs/avatar.jpg" '
                'alt="Jacob Giannelli"><div><div class="who">Jacob Giannelli</div>'
                '<div class="sub">%d groups · %s members · <span>%s</span> · 🌐</div></div></header>'
                '<div class="copy">%s</div><div class="grid"><div class="row2">'
                '<div class="cell %s-0"></div><div class="cell %s-1"></div></div><div class="row3">'
                '<div class="cell %s-2"></div><div class="cell %s-3"></div>'
                '<div class="cell c-ov %s-4"><span class="more">+5</span></div></div></div>'
                '<div class="bar"><span>Like</span><span>Comment</span><span>Share</span></div>'
                '<div class="acts"><span class="mem">%s members</span>'
                '<button class="cp" data-copy="%s">Copy post</button>'
                '<a class="dl" href="/review/images/%s-photos.zip" download>Photos</a>'
                '<button class="done" data-slug="%s" aria-pressed="false">Mark scheduled</button>'
                '<span class="pstat" hidden></span></div></article>'
                % (t, n, s_, esc(title), n, s_, glist, n, format(mem, ','), t, copy,
                   p, p, p, p, p, format(mem, ','), dcopy, v['zip'], slug))
            h, mm = t.split(':'); mi, ap = mm.split(' ')
            at = '%s T%02d:%s' % (ds, int(h) % 12 + (12 if ap == 'PM' else 0), mi)
            links.append(
                "    %s: { post: '%s', group: '%s', content: '%s', term: '%s', members: %d, "
                "at: '%s', week: %d, batch: 'b-%s-%s', link: 'body', groups: %d },"
                % (slug, title.replace("'", "\\'"), grp[0]['n'].replace("'", "\\'"),
                   p + '-' + re.sub(r'[^a-z]', '', title.lower())[:8],
                   'g-' + norm(grp[0]['n'])[:22], mem, at.replace(' ', ''), week,
                   ds[2:].replace('-', ''), p, n))
        days[ds] = {'cards': ''.join(cards), 'posts': len(cards),
                    'placements': sum(len(b) for b in batches), 'members': tot}
    return days, links, slug_n


def splice(week, days):
    """Replace each day's dealt cards, keep the hand-placed ones, refresh counts.

    Paid slots and Marketplace listings are both placed by hand -- the planner
    never deals them -- so a rebuild has to carry them through or a week13 run
    would silently delete every listing plan-listings.py put on the page."""
    path = os.path.join(REVIEW, 'week%d.html' % week)
    s = open(path).read()
    kept = set()
    for ds, d in days.items():
        m = re.search(r'<section class="day" data-date="%s"' % ds, s)
        if m:
            end = s.find('</section>', m.start()) + 10
            seg = s[m.start():end]
            paid = re.findall(r'<article class="card (?:paid|listing)">.*?</article>',
                              seg, re.S)
        else:                                    # a day the page does not have yet
            end = m2.end() if (m2 := re.search(r'<section class="day"', s)) else len(s)
            paid = []
        pmem = sum(int(re.search(r'<span class="mem">([\d,]+) members', p).group(1).replace(',', ''))
                   for p in paid)
        pl = d['placements'] + len(paid)
        posts = d['posts'] + len(paid)
        dt = datetime.date.fromisoformat(ds)
        h2 = '<h2>%s<span class="dcount">%d posts · %d groups · %s members</span></h2>' % (
            dt.strftime('%A, %B %-d'), posts, pl, format(d['members'] + pmem, ','))
        block = '<section class="day" data-date="%s">%s%s%s</section>' % (
            ds, h2, ''.join(paid), d['cards'])
        s = (s[:m.start()] + block + s[end:]) if m else s
        kept.add(ds)
    # any day of this page we did not plan (weekend, holiday) goes away
    for sec in reversed(list(re.finditer(r'<section class="day" data-date="([^"]+)"', s))):
        if sec.group(1) not in kept:
            s = s[:sec.start()] + s[s.find('</section>', sec.start()) + 10:]
    tp = len(re.findall(r'<article class="card', s))
    tg = len(re.findall(r'<span class="gname">', s))
    s = re.sub(r'<p>\d+ posts to \d+ groups\.', '<p>%d posts to %d groups.' % (tp, tg), s, count=1)
    open(path, 'w').write(s)
    return tp, tg


def add_links(links):
    src = open(INDEX).read()
    last = None
    for m in re.finditer(r'\n\s*d\d{4}:\s*\{[^}]*\},', src):
        last = m
    src = src[:last.end()] + '\n' + '\n'.join(links) + src[last.end():]
    open(INDEX, 'w').write(src)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--week', type=int, required=True)
    ap.add_argument('--days', required=True, help='YYYY-MM-DD:count,...')
    # Optional. There is no GPP export after 2026-12-17, and the week pages are
    # the standing record of what has been placed -- already_scheduled() reads
    # them, and candidates() takes whichever of the two is later. Leaving it out
    # is the conservative reading: a planned placement counts as a post, which
    # only makes the gap stricter, never looser.
    ap.add_argument('--activity', default=None)
    ap.add_argument('--dry-run', action='store_true')
    a = ap.parse_args()

    plan = [(d.split(':')[0], int(d.split(':')[1])) for d in a.days.split(',')]
    # Weekends used to be refused outright, on the evidence that Jacob had never
    # posted on one. That evidence was real but the conclusion was too broad: it
    # also meant the fifteen pool groups whose rules allow ads ONLY on Sat/Sun
    # could never be dealt a day at all. They sat in the pool, pool:true, and
    # were silently unplaceable -- 199k members of vetted local audience that no
    # amount of weekday effort could ever reach. A weekend date is now allowed,
    # and allowed_weekdays() keeps unrestricted groups out of it.

    # Week 12 ran to December 31 and week 13 started on December 30, so for two
    # days there were two pages carrying the same date. No group was booked
    # twice -- already_scheduled() saw to that -- but Jacob worked the older
    # page, queued its cards, and never saw the newer one or the listings on
    # it. A day belongs to exactly one page.
    clash = []
    for f in sorted(os.listdir(REVIEW)):
        m = re.match(r'week(\d+)\.html$', f)
        if not m or int(m.group(1)) == a.week:
            continue
        have = set(re.findall(r'<section class="day" data-date="([^"]+)"',
                              open(os.path.join(REVIEW, f)).read()))
        for ds, _ in plan:
            if ds in have:
                clash.append('%s is already on %s' % (ds, f))
    if clash:
        sys.exit('refusing to build two plans for one day:\n  ' + '\n  '.join(clash)
                 + '\nMove those days onto this page or drop them from --days.')

    groups = load_groups()
    last = last_posted(os.path.expanduser(a.activity)) if a.activity else {}
    if not a.activity:
        print('no --activity: group history comes from the week pages alone')
    cands = candidates(groups, last,
                       already_scheduled(a.week))
    byday = deal(cands, plan)

    for ds, target in plan:
        got = byday[ds]
        print('%s %s  asked %-3d got %-3d  reach %-11s new-to-us %d' % (
            ds, datetime.date.fromisoformat(ds).strftime('%a'), target, len(got),
            format(sum(g['m'] for g in got), ','), sum(1 for g in got if g['virgin'])))
    total = sum(len(v) for v in byday.values())
    print('\n%d placements, %d distinct groups, reach %s' % (
        total, total, format(sum(g['m'] for v in byday.values() for g in v), ',')))
    short = [ds for ds, t in plan if len(byday[ds]) < t]
    if short:
        print('SHORT on %s -- the vetted pool is exhausted; the fix is Jacob '
              'joining more real Long Island groups, not loading more per day'
              % ', '.join(short))
    if a.dry_run:
        return

    lib = post_library()
    pool = [t for t in lib if t not in SEASONAL and t not in RETIRED]
    order = weighted_cycle(pool)
    def titles_for(ds, n):
        # One card per ~12 placements, up to eight.
        #
        # The card is the unit of Jacob's labour, not the group: one card is one
        # piece of copy, one queue into GPP, one Done click, however many groups
        # hang off it. Measured from placements_done, 19 of his 20 working days
        # in December were finished inside 30 minutes, nearly always before 9am
        # -- he queues the day in one sitting and GPP grinds through it
        # unattended at 7-10 minutes a group. So groups per card costs him
        # almost nothing and buys wall-clock reach.
        #
        # At 12 a card and 8 cards a day the ceiling is 96 placements, which at
        # 8 minutes apiece is about 13 hours of GPP time -- what the 7:00 AM to
        # 9:00 PM window below actually holds.
        k = max(1, min(8, -(-n // 12)))
        i = (datetime.date.fromisoformat(ds).toordinal() * 3) % len(order)
        out = []                       # the cycle repeats titles; a day must not
        for j in range(len(order)):    # carry the same post twice
            t = order[(i + j) % len(order)]
            if t not in out:
                out.append(t)
                if len(out) == k:
                    break
        return out
    def times_for(k):
        # 7:00 AM to 9:00 PM. Aaron, 31 December: "Let's maximize days and
        # hours." The window is GPP's, not Jacob's -- he loads it before 9am and
        # it posts through the day on its own -- so a wider window is a bigger
        # day at no cost to him. The last slot stays late on purpose: 15% of all
        # human clicks land between 6pm and 10pm, on posts made hours earlier.
        return {1: ['10:00 AM'],
                2: ['9:00 AM', '7:00 PM'],
                3: ['7:00 AM', '1:00 PM', '8:00 PM'],
                4: ['7:00 AM', '11:30 AM', '4:00 PM', '8:30 PM'],
                5: ['7:00 AM', '10:30 AM', '2:00 PM', '5:30 PM', '9:00 PM'],
                6: ['7:00 AM', '9:45 AM', '12:30 PM', '3:15 PM', '6:00 PM',
                    '9:00 PM'],
                7: ['7:00 AM', '9:20 AM', '11:40 AM', '2:00 PM', '4:20 PM',
                    '6:40 PM', '9:00 PM'],
                8: ['7:00 AM', '9:00 AM', '11:00 AM', '1:00 PM', '3:00 PM',
                    '5:00 PM', '7:00 PM', '9:00 PM']}[k]

    src = open(INDEX).read()
    start = max(int(x) for x in re.findall(r'\bd(\d{4}):\s*\{', src)) + 1
    days, links, _ = render(byday, lib, titles_for, times_for, a.week, start)
    add_links(links)
    tp, tg = splice(a.week, days)
    print('\nweek%d rebuilt: %d cards, %d placements on the page, %d new links'
          % (a.week, tp, tg, len(links)))


if __name__ == '__main__':
    main()
