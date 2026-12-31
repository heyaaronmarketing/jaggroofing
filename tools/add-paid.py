#!/usr/bin/env python3
"""Place a paid-group card by hand, the way paid slots have always been placed.

plan-week.py deliberately skips the paid group (plan-week.py:28) -- the slot is
bought, so a human picks the day. That left no tooling at all, and week 13 ran
with one paid placement when the agreed cadence is two a week (Aaron,
2026-12-30), because the second one simply had to be remembered.

Copy comes from a card already on a LIVE week page (9 and up), never weeks 1-8:
the retired series still carries the dead December offer, and the only card for
"Ready for another LI winter" outside the live series promises "$1,000 off ...
booked before December 15".

Usage:
  tools/add-paid.py --week 13 --day 2027-01-04 --time "5:00 PM" \
                    --title "Ready for another LI winter" [--dry-run]
"""
import re, os, sys, html, argparse, datetime, importlib.util

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REVIEW = os.path.join(REPO, 'public', 'review')
WORKER = os.path.join(REPO, 'worker', 'index.js')
PAID = 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP'
PAID_MEMBERS = 13000
BADGE = 'Paid group · we post 2 of their 3 per week'

_sp = importlib.util.spec_from_file_location('topup', os.path.join(REPO, 'tools', 'topup.py'))
_tu = importlib.util.module_from_spec(_sp)
_sp.loader.exec_module(_tu)


def source_card(title):
    """(copy html, photo prefix, zip path) from the newest LIVE week using title."""
    for n in range(13, 8, -1):
        p = os.path.join(REVIEW, 'week%d.html' % n)
        if not os.path.exists(p):
            continue
        s = open(p).read()
        for card in re.split(r'(?=<article class="card)', s):
            pt = re.search(r'<span class="pt">([^<]*)</span>', card)
            if not pt or html.unescape(pt.group(1)) != title:
                continue
            cp = re.search(r'<div class="copy">(.*?)</div>', card, re.S)
            zp = re.search(r'href="(/review/images/[^"]+)"', card)
            ph = re.search(r'class="cell (p\d+)-\d"', card)
            if cp and zp and ph:
                return cp.group(1), ph.group(1), zp.group(1)
    sys.exit('no live-series card found for title %r' % title)


def next_slug():
    used = [int(x) for x in re.findall(r'\bd(\d{4}):', open(WORKER).read())]
    return 'd%d' % (max(used) + 1)


def plain(copy_html):
    """The copy as plain text for the Copy-post button."""
    t = re.sub(r'<br\s*/?>', '\n', copy_html)
    t = re.sub(r'</p>\s*<p>', '\n\n', t)
    t = re.sub(r'<[^>]+>', '', t)
    return html.unescape(t).strip()


def build(title, tm, slug, copy_html, ph, zp):
    copy_html = copy_html.replace('Hey Long Island', 'Hey Smithtown')
    copy_html = re.sub(r'https://go\.jagg-roofing\.com/[a-z0-9]+',
                       'https://go.jagg-roofing.com/' + slug, copy_html)
    body = plain(copy_html).replace('&', '&amp;').replace('"', '&quot;')
    body = body.replace('\n', '&#10;')
    esc = lambda s: html.escape(s, quote=False)
    cells = ('<div class="grid"><div class="row2">'
             '<div class="cell %s-0"></div><div class="cell %s-1"></div></div>'
             '<div class="row3"><div class="cell %s-2"></div>'
             '<div class="cell %s-3"></div>'
             '<div class="cell c-ov %s-4"><span class="more">+5</span></div>'
             '</div></div>' % (ph, ph, ph, ph, ph))
    return (
        '<article class="card paid"><div class="slot">'
        '<span class="num">%s</span>1 group<span class="pt">%s</span>'
        '<span class="paidbadge">%s</span></div>'
        '<div class="glist"><b>Post this to 1 group</b><ol>'
        '<li><span class="gname">%s</span>'
        '<span class="gmem">%s members</span></li></ol></div>'
        '<header class="fbhead"><img class="av" src="/review/thumbs/avatar.jpg" '
        'alt="Jacob Giannelli"><div><div class="who">Jacob Giannelli</div>'
        '<div class="sub">%s · %s members · <span>%s</span> · \U0001F310</div>'
        '</div></header><div class="copy">%s</div>%s'
        '<div class="bar"><span>Like</span><span>Comment</span><span>Share</span></div>'
        '<div class="acts"><span class="mem">%s members</span>'
        '<button class="cp" data-copy="%s">Copy post</button>'
        '<a class="dl" href="%s" download>Photos</a>'
        '<button class="done" data-slug="%s" aria-pressed="false">Mark scheduled</button>'
        '<span class="pstat" hidden></span></div></article>'
        % (tm, esc(title), BADGE, esc(PAID), format(PAID_MEMBERS, ','),
           esc(PAID), format(PAID_MEMBERS, ','), tm, copy_html, cells,
           format(PAID_MEMBERS, ','), body, zp, slug))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--week', type=int, required=True)
    ap.add_argument('--day', required=True)
    ap.add_argument('--time', required=True)
    ap.add_argument('--title', required=True)
    ap.add_argument('--dry-run', action='store_true')
    a = ap.parse_args()

    p = os.path.join(REVIEW, 'week%d.html' % a.week)
    s = open(p).read()
    m = re.search(r'<section class="day" data-date="%s"(.*?)(?=<section class="day"|\Z)'
                  % re.escape(a.day), s, re.S)
    if not m:
        sys.exit('week %d has no day %s' % (a.week, a.day))
    seg = m.group(1)

    # the bought slot has a 2-day gap of its own; honour it across every page
    last = None
    for f in sorted(os.listdir(REVIEW)):
        if not re.match(r'week\d+\.html$', f):
            continue
        t = open(os.path.join(REVIEW, f)).read()
        for ds, sg in re.findall(r'<section class="day" data-date="(\d{4}-\d{2}-\d{2})"'
                                 r'(.*?)(?=<section class="day"|\Z)', t, re.S):
            if PAID in sg and (last is None or ds > last):
                last = ds
    if last:
        gap = (datetime.date.fromisoformat(a.day) - datetime.date.fromisoformat(last)).days
        print('last paid placement %s -- %d days before %s' % (last, gap, a.day))
        if 0 < gap < 2:
            sys.exit('that is inside the paid group’s 2-day gap')
        if gap <= 0:
            sys.exit('%s already carries a paid placement' % a.day)

    copy_html, ph, zp = source_card(a.title)
    slug = next_slug()
    card = build(a.title, a.time, slug, copy_html, ph, zp)
    print('slug %s, title %r, photos %s' % (slug, a.title, zp))

    # The day regex captures up to the NEXT section, so seg ENDS with the
    # current day's </section>. Appending the card after it puts the card
    # outside every section.day -- where the ?day= filter, which works by
    # removing other sections, can never take it off, so it showed on every
    # single day view. Insert before the close, the way topup.py does.
    newseg = _tu.sort_by_time(
        seg.replace('</section>', card + '</section>', 1) if '</section>' in seg
        else seg + card)
    n = len(re.findall(r'<span class="gname">', newseg))
    posts = len(re.findall(r'<article class="card', newseg))
    mem = sum(int(x.replace(',', '')) for x in
              re.findall(r'<span class="gmem">([\d,]+) members</span>', newseg))
    newseg = re.sub(r'<span class="dcount">[^<]*</span>',
                    '<span class="dcount">%d posts · %d groups · %s members</span>'
                    % (posts, n, format(mem, ',')), newseg, count=1)
    s = s[:m.start(1)] + newseg + s[m.end(1):]

    tot = len(re.findall(r'<span class="gname">', s))
    tc = len(re.findall(r'<article class="card', s))
    s = re.sub(r'\b\d+ posts to \d+ groups', '%d posts to %d groups' % (tc, tot), s, count=1)
    print('day %s -> %d posts / %d groups; page -> %d posts / %d groups'
          % (a.day, posts, n, tc, tot))

    at = datetime.datetime.strptime('%s %s' % (a.day, a.time), '%Y-%m-%d %I:%M %p')
    entry = ("  %s: { post: '%s', group: '%s', content: '%s-paid', "
             "term: 'g-smithtown-paid', members: %d, at: '%s', week: %d, "
             "batch: 'b-%s-paid', link: 'body', groups: 1 },\n"
             % (slug, a.title.replace("'", "\\'"), PAID.replace("'", "\\'"), ph,
                PAID_MEMBERS, at.strftime('%Y-%m-%dT%H:%M'), a.week,
                at.strftime('%y%m%d')))
    w = open(WORKER).read()
    anchor = re.search(r'\n(\s*)d\d{4}: \{', w)
    w2 = w[:anchor.start()] + '\n' + entry.rstrip('\n') + w[anchor.start():]

    if a.dry_run:
        print('\nLINKS entry:\n' + entry.rstrip())
        print('\n--dry-run: nothing written')
        return
    open(p, 'w').write(s)
    open(WORKER, 'w').write(w2)
    print('\nwrote week%d.html and worker/index.js' % a.week)


if __name__ == '__main__':
    main()
