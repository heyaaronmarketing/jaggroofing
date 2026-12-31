#!/usr/bin/env python3
"""Check every still-future placement against the registry as it stands now.

Run this after ANY edit to rules.html. Three times now a registry correction has
quietly made a placement on a live page illegal, because the page is written once
and the rules keep moving under it:

  Centereach | Lake Grove  gained a Wed/Sun rule and was sitting on a Tuesday
  Long Island Community    gained a Fri rule and was sitting on a Monday
  Long Beach City          was taken out of the pool as Nassau, and still posted

The first two were caught by hand. The third was not: it went out at 07:58 on
31 December, against the client's standing ask that Nassau stay out of rotation.
A page is not the record of what the rules allow, so it has to be re-checked
against them rather than trusted.

Usage:  tools/validate.py [--from YYYY-MM-DD]   (default: today)
"""
import json, re, os, sys, glob, html, datetime, argparse

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DAYMAP = {'mon': 0, 'tue': 1, 'wed': 2, 'thu': 3, 'fri': 4, 'sat': 5, 'sun': 6}
DAYN = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']


def allowed_weekdays(g):
    """Mirror of plan-week.allowed_weekdays -- keep the two in step."""
    s = (g.get('days') or '').strip().lower()
    if s in ('any day', 'any'):
        return set(range(7))
    if not s or s in ('—', '-'):
        return set(range(5))
    return {v for k, v in DAYMAP.items() if k in s} or set(range(5))


def registry():
    src = open(os.path.join(REPO, 'public', 'review', 'rules.html')).read()
    m = re.search(r'(\[\s*\{.*?\}\s*\])\s*;', src, re.S)
    return {g['n']: g for g in json.loads(m.group(1))}


def placements(frm):
    """(file, date, group name) for every placement on or after frm."""
    for f in sorted(glob.glob(os.path.join(REPO, 'public', 'review', 'week*.html'))):
        s = open(f).read()
        for ds, seg in re.findall(
                r'<section class="day" data-date="(\d{4}-\d{2}-\d{2})"(.*?)'
                r'(?=<section class="day"|\Z)', s, re.S):
            d = datetime.date.fromisoformat(ds)
            if d < frm:
                continue
            for nm in re.findall(r'<span class="gname">([^<]*)</span>', seg):
                yield os.path.basename(f), d, html.unescape(nm)


def structure(path):
    """Cards outside a day section, and day headers that disagree with the cards.

    An emptied card is the other way round: it renders fully and posts nothing.

    A card appended after a day's </section> still LOOKS right on the week page,
    because it renders just above the next day's heading. It is wrong in the one
    place it matters: /review/today and ?day= filter by REMOVING the other
    section.day elements, so a card outside every section is never removed and
    shows up on every single day. That is how a paid card and a top-up card both
    ended up on all seven days of week 13 while the week view looked correct.
    """
    s = open(path).read()
    faults, depth = [], 0
    for m in re.finditer(r'<section class="day"[^>]*>|</section>|<article class="card', s):
        g = m.group(0)
        if g.startswith('<section'):
            depth += 1
        elif g == '</section>':
            depth -= 1
        elif depth == 0:
            faults.append('a card sits OUTSIDE every day section (offset %d)' % m.start())
    for ds, seg in re.findall(r'<section class="day" data-date="(\d{4}-\d{2}-\d{2})">'
                              r'(.*?)</section>', s, re.S):
        c = len(re.findall(r'<article class="card', seg))
        g = len(re.findall(r'<span class="gname">', seg))
        dc = re.search(r'<span class="dcount">([^<]*)</span>', seg)
        if dc and not re.match(r'%d posts \u00b7 %d groups' % (c, g), dc.group(1)):
            faults.append('%s header says %r but holds %d cards / %d groups'
                          % (ds, dc.group(1).split(' \u00b7 members')[0], c, g))
    for card in re.findall(r'<article class="card[^"]*">.*?</article>', s, re.S):
        if not re.search(r'<span class="gname">', card):
            faults.append('card %s is EMPTY -- a time, a title and a Done button '
                          'with nothing to post'
                          % (re.search(r'data-slug="([^"]+)"', card) or [None, '?'])[1])
    tc = len(re.findall(r'<article class="card', s))
    tg = len(re.findall(r'<span class="gname">', s))
    h = re.search(r'\b(\d+) posts to (\d+) groups', s)
    if h and (int(h.group(1)) != tc or int(h.group(2)) != tg):
        faults.append('page header says %r but holds %d cards / %d groups'
                      % (h.group(0), tc, tg))
    return faults


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--from', dest='frm', default=datetime.date.today().isoformat())
    a = ap.parse_args()
    frm = datetime.date.fromisoformat(a.frm)
    reg = registry()

    bad = 0
    # Only pages that still carry a day we are going to post. Weeks 1-8 are the
    # retired series, and the live series changed its own header convention
    # along the way -- week 9 reads "247 posts to 162 groups" meaning
    # placements-then-groups, week 13 reads "45 posts to 277 groups" meaning
    # cards-then-placements. Checking a page nobody posts from only buries the
    # one finding that matters.
    for f in sorted(glob.glob(os.path.join(REPO, 'public', 'review', 'week*.html'))):
        dates = re.findall(r'<section class="day" data-date="(\d{4}-\d{2}-\d{2})"', open(f).read())
        if not any(datetime.date.fromisoformat(d) >= frm for d in dates):
            continue
        for msg in structure(f):
            print('STRUCTURE  %-14s %s' % (os.path.basename(f), msg))
            bad += 1

    faults = {'day rule': [], 'promo banned': [], 'out of pool': [], 'not in registry': []}
    n = 0
    for f, d, nm in placements(frm):
        n += 1
        g = reg.get(nm)
        if not g:
            faults['not in registry'].append((f, d, nm, ''))
            continue
        if d.weekday() not in allowed_weekdays(g):
            faults['day rule'].append((f, d, nm, 'days=%s' % (g.get('days') or '—')))
        if g.get('promo') == 'banned':
            faults['promo banned'].append((f, d, nm, ''))
        if not g.get('pool'):
            faults['out of pool'].append((f, d, nm, (g.get('why') or '')[:70]))

    print('%d placements on or after %s, across %d week pages'
          % (n, frm, len({f for f, _, _ in placements(frm)})))
    for kind, rows in faults.items():
        print('\n%-16s %d' % (kind, len(rows)))
        for f, d, nm, extra in rows:
            bad += 1
            print('   %-14s %s %s  %-44s %s'
                  % (f, d, DAYN[d.weekday()], nm[:44], extra))
    print('\n%s' % ('CLEAN' if not bad else '%d PROBLEM(S) -- fix before the next post' % bad))
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main())
