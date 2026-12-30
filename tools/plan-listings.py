#!/usr/bin/env python3
"""Put Marketplace-style listings on a week page, one group per listing.

The Post module batches: one card, nine groups, one tracking link, and no way
afterwards to say which of the nine produced the lead. groupposting.com's
Listing module does not batch -- the composer says "One group for now" -- so
every listing is its own group and its own slug. That is per-group attribution
for free, which is the one thing the post lane cannot give us.

Listing cards are appended to a day, not dealt into it, and plan-week.py's
splice() preserves them the way it preserves a paid card. Running the weekly
planner after this will not wipe them.

Usage:
  tools/plan-listings.py --week 13 --day 2026-12-30 --groups groups.txt
  tools/plan-listings.py --week 13 --day 2026-12-30 --groups groups.txt --dry-run

groups.txt is one group per line, members after a pipe:
  Suffolk County Mom's | 22000
  Long Island Moms Group | 67000
"""
import re, html, datetime, argparse, os, sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REVIEW = os.path.join(REPO, 'public', 'review')
INDEX = os.path.join(REPO, 'worker', 'index.js')

# The listing itself. Price and Condition are what the composer asks for; a
# service has neither, and $0 / New are the only answers that are not a lie.
TITLE = 'Free Roof Inspection - JAGG Roofing, Lic. HI-73023'
PRICE = '0'
CONDITION = 'New'
PHOTO = 'pL'            # listing-photos.zip, built roof-first
ZIP = 'listing'
# The post packs lead with a family shot. That is right for a community post and
# wrong here: Marketplace is browsed as a wall of thumbnails, so the first image
# has to be the thing being listed. listing-photos.zip is ordered for that --
# aerial finished roof, crew working, detail work -- with the one family frame
# last. Upload in filename order and the thumbnail takes care of itself.
NOTE = 'Upload in filename order (01 first). The first image is the Marketplace thumbnail.'
# The January offer is quoted exactly as the post library states it. If that
# wording ever changes, change it in both places or the listing will contradict
# the posts running in the same groups the same week.
BODY = [
    "Free roof inspection, anywhere in Suffolk County. No charge, no pressure, "
    "and no obligation to book anything.",
    "I'm Jacob Giannelli, owner of JAGG Roofing, Siding and Windows. License "
    "HI-73023. My family has been part of Suffolk County for over 100 years, so "
    "I am not hard to find in the spring when you have a question about the work.",
    "We go up, photograph everything, and walk you through what we found in "
    "plain terms before anyone talks about price. If a repair will get you "
    "another ten years, we will tell you that instead of selling you a roof.",
    "Replacing your roof this year? We will pay the first $1,000 on any full "
    "roof or full home siding installation booked before February 15. Booked, "
    "not finished. We schedule the work for when the weather cooperates, so a "
    "booking now can still be a spring install.",
]
CTA = 'Book the free inspection here:'


def read_groups(path):
    out = []
    for raw in open(path):
        line = raw.strip()
        if not line or line.startswith('#'):
            continue
        name, _, mem = line.partition('|')
        name = name.strip()
        mem = re.sub(r'[^\d]', '', mem)
        if not name:
            continue
        out.append({'n': name, 'm': int(mem) if mem else 0})
    return out


def times_for(n):
    """Spread across the afternoon, never closer than 20 minutes apart.

    Deliberately NOT the post window. Post cards sit at 8:00 AM and 7:00 PM on
    every weekday, and a listing scheduled on the same minute just queues
    behind them. Afternoon also suits the format: buy/sell groups sort by most
    recent, so a listing posted at 8am is buried by the time anyone browses."""
    if n == 1:
        return [17 * 60]                      # 5:00 PM, when the feed is busy
    step = max(20, (330) // (n - 1))          # 12:30 PM to 6:00 PM
    return [min(12 * 60 + 30 + step * i, 18 * 60) for i in range(n)]


def hhmm(mins):
    h, m = divmod(mins, 60)
    return '%d:%02d %s' % (h if h <= 12 else h - 12, m, 'AM' if h < 12 else 'PM')


def next_slug():
    src = open(INDEX).read()
    return max(int(x) for x in re.findall(r'\bd(\d{4}):\s*\{', src)) + 1


def build(groups, day, week, start):
    esc = lambda x: html.escape(x, quote=True)
    cards, links, mem_total = [], [], 0
    for i, (g, t) in enumerate(zip(groups, times_for(len(groups)))):
        slug = 'd%d' % (start + i)
        url = 'https://go.jagg-roofing.com/' + slug
        mem_total += g['m']
        desc_plain = '&#10;&#10;'.join(esc(p) for p in BODY + [CTA]) + '&#10;' + esc(url)
        body_html = ''.join('<p>%s</p>' % esc(p) for p in BODY) + \
            '<p>%s<br><a class="lnk nosel" href="%s">%s</a></p>' % (esc(CTA), url, url)
        term = 'g-' + re.sub(r'[^a-z0-9]', '', g['n'].lower())[:22]
        links.append(
            "    %s: { post: 'Free roof inspection listing', group: '%s', "
            "content: 'listing-inspection', term: '%s', members: %d, at: '%sT%02d:%02d', "
            "week: %d, batch: 'l-%s', link: 'listing', groups: 1, kind: 'listing' },"
            % (slug, g['n'].replace("'", "\\'"), term, g['m'], day,
               *divmod(t, 60), week, day.replace('-', '')[2:]))
        cards.append(
            '<article class="card listing"><div class="slot">'
            '<span class="listbadge">LISTING</span><span class="num">%s</span>1 group'
            '<span class="pt">Free roof inspection</span></div>'
            '<div class="glist"><b>List this in 1 group</b><ol>'
            '<li><span class="gname">%s</span><span class="gmem">%s members</span></li>'
            '</ol></div>'
            '<dl class="lfields"><dt>Title</dt><dd>%s</dd><dt>Price</dt><dd>$%s</dd>'
            '<dt>Condition</dt><dd>%s</dd></dl>'
            '<p class="lnote">%s</p>'
            '<div class="copy"><b>Description</b>%s</div>'
            '<div class="grid"><div class="row2">'
            '<div class="cell %s-0"></div><div class="cell %s-1"></div></div><div class="row3">'
            '<div class="cell %s-2"></div><div class="cell %s-3"></div>'
            '<div class="cell c-ov %s-4"><span class="more">+5</span></div></div></div>'
            '<div class="acts"><span class="mem">%s members</span>'
            '<button class="cp" data-copy="%s">Copy title</button>'
            '<button class="cp cp2" data-copy="%s">Copy description</button>'
            '<a class="dl" href="/review/images/%s-photos.zip" download>Photos</a>'
            '<button class="done" data-slug="%s" aria-pressed="false">Mark listed</button>'
            '<span class="pstat"></span></div></article>'
            % (hhmm(t), esc(g['n']), format(g['m'], ','), esc(TITLE), PRICE, CONDITION,
               esc(NOTE), body_html, PHOTO, PHOTO, PHOTO, PHOTO, PHOTO, format(g['m'], ','),
               esc(TITLE), desc_plain, ZIP, slug))
    return cards, links, mem_total


def sort_by_time(seg):
    """Put a day's cards in clock order.

    Listings are appended, so without this the day reads 8:00, 11:45, 3:15,
    7:00, 12:30, 6:00 -- and whoever is working the page top to bottom posts
    the six o'clock listing after the seven o'clock card, or misses it."""
    def mins(t):
        m = re.match(r'(\d+):(\d+)\s*(AM|PM)', t.strip())
        h, mi, ap = int(m.group(1)), int(m.group(2)), m.group(3)
        if ap == 'PM' and h != 12:
            h += 12
        if ap == 'AM' and h == 12:
            h = 0
        return h * 60 + mi
    cards = re.findall(r'<article class="card[^"]*">.*?</article>', seg, re.S)
    if not cards:
        return seg
    head = seg[:seg.find(cards[0])]
    keyed = [(mins(re.search(r'<span class="num">([^<]*)</span>', c).group(1)), i, c)
             for i, c in enumerate(cards)]
    return head + ''.join(c for _, _, c in sorted(keyed))


def append_to_day(week, day, cards, mem_total):
    path = os.path.join(REVIEW, 'week%d.html' % week)
    s = open(path).read()
    m = re.search(r'<section class="day" data-date="%s"' % day, s)
    if not m:
        sys.exit('week%d.html has no day section for %s -- scaffold it first' % (week, day))
    end = s.find('</section>', m.start())
    seg = s[m.start():end]
    n_old = len(re.findall(r'<article class="card', seg))
    g_old = len(re.findall(r'<span class="gname">', seg))
    mem_old = int(re.search(r'(\d[\d,]*) members</span></h2>', seg).group(1).replace(',', ''))
    dt = datetime.date.fromisoformat(day)
    h2 = '<h2>%s<span class="dcount">%d posts · %d groups · %s members</span></h2>' % (
        dt.strftime('%A, %B %-d'), n_old + len(cards), g_old + len(cards),
        format(mem_old + mem_total, ','))
    seg = re.sub(r'<h2>.*?</h2>', h2, seg, count=1, flags=re.S) + ''.join(cards)
    seg = sort_by_time(seg)       # Jacob works the page top to bottom
    s = s[:m.start()] + seg + s[end:]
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


# PAUSED 2026-12-30. Three buy/sell groups cannot carry a listing every day
# inside their own gaps: Center Moriches is 3 days, the two yard-sale groups
# are 14. Running it daily put seven posts into Center Moriches in seven days.
# Lift this once there are six or more buy/sell groups in the registry.
PAUSED = True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--week', type=int, required=True)
    ap.add_argument('--day', required=True)
    ap.add_argument('--groups', required=True)
    ap.add_argument('--dry-run', action='store_true')
    a = ap.parse_args()
    if PAUSED:
        sys.exit('plan-listings is paused -- see the note at the top of this file.')

    groups = read_groups(a.groups)
    if not groups:
        sys.exit('no groups in %s' % a.groups)
    start = next_slug()
    cards, links, mem = build(groups, a.day, a.week, start)
    print('%s  %d listings, %s members, slugs d%d-d%d'
          % (a.day, len(groups), format(mem, ','), start, start + len(groups) - 1))
    for g in groups:
        print('   %-55s %9s' % (g['n'][:55], format(g['m'], ',')))
    if a.dry_run:
        return
    add_links(links)
    tp, tg = append_to_day(a.week, a.day, cards, mem)
    print('\nweek%d now carries %d cards over %d groups' % (a.week, tp, tg))


if __name__ == '__main__':
    main()
