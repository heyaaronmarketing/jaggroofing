#!/usr/bin/env python3
"""Add every still-eligible group to the thinnest legal day left in a week.

The planner deals a week in one pass against a per-day ask. Groups that come
free mid-week, or that the ask had no room for, are simply left out -- so a week
can finish well under what the pool actually allows while groups sit idle inside
their gap for no reason. This sweeps them up and puts them on the emptiest day
whose rules they pass, without touching a card that already exists, so done
marks and slugs survive.

Run it after plan-week.py, and again any day you want to top the week back up.

Usage:  tools/topup.py --week 13 [--from YYYY-MM-DD] [--dry-run]
"""
import re, os, sys, html, datetime, argparse, importlib.util, collections

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('pw', os.path.join(HERE, 'plan-week.py'))
pw = importlib.util.module_from_spec(spec); spec.loader.exec_module(pw)
REVIEW, INDEX = pw.REVIEW, pw.INDEX


def day_sections(s):
    out = []
    starts = [m for m in re.finditer(r'<section class="day" data-date="([^"]+)"', s)]
    for i, m in enumerate(starts):
        end = starts[i + 1].start() if i + 1 < len(starts) else s.find('</main>')
        out.append((m.group(1), m.start(), end if end > 0 else len(s)))
    return out


def recount(s):
    """Rewrite every day header and the page total from the cards actually there.

    Inserting a card changes three counts and this script used to update none of
    them, so a topped-up day kept the planner's original figures: week 14 read
    "2 posts, 15 groups" on a day holding 3 cards and 16. Week 13 only looked
    right because the numbers were repaired by hand afterwards, once per run.
    """
    for ds, seg in re.findall(r'<section class="day" data-date="(\d{4}-\d{2}-\d{2})">'
                              r'(.*?)</section>', s, re.S):
        cards = len(re.findall(r'<article class="card', seg))
        groups = len(re.findall(r'<span class="gname">', seg))
        mem = sum(int(x.replace(',', '')) for x in
                  re.findall(r'<span class="gmem">([\d,]+) members</span>', seg))
        new = ('<span class="dcount">%d posts \u00b7 %d groups \u00b7 %s members</span>'
               % (cards, groups, format(mem, ',')))
        s = s.replace(seg, re.sub(r'<span class="dcount">[^<]*</span>', new, seg, count=1), 1)
    tc = len(re.findall(r'<article class="card', s))
    tg = len(re.findall(r'<span class="gname">', s))
    return re.sub(r'\b\d+ posts to \d+ groups',
                  '%d posts to %d groups' % (tc, tg), s, count=1)


def sort_by_time(seg):
    """Put a day's cards back in clock order after appending to it.

    A card appended to the end of the section reads after 7:00 PM whatever
    time it carries, and Jacob works straight down the page.
    """
    cards = re.findall(r'<article class="card[^"]*">.*?</article>', seg, re.S)
    if len(cards) < 2:
        return seg
    def key(c):
        m = re.search(r'<span class="num">(\d+):(\d+)\s*(AM|PM)</span>', c)
        if not m:
            return 0
        h = int(m.group(1)) % 12 + (12 if m.group(3) == 'PM' else 0)
        return h * 60 + int(m.group(2))
    order = sorted(cards, key=key)
    if order == cards:
        return seg
    for c in cards:
        seg = seg.replace(c, '\x00CARD\x00', 1)
    for c in order:
        seg = seg.replace('\x00CARD\x00', c, 1)
    return seg


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--week', type=int, required=True)
    ap.add_argument('--from', dest='frm', default=datetime.date.today().isoformat())
    # Jacob posts one group at a time, roughly eight minutes apart, from a
    # single personal profile. Turning on the 150 groups of 31 December put 67
    # of them on 1 January alone -- 79 groups in a day, over ten hours, well
    # past the 50 of his heaviest day so far, and exactly the burst that gets a
    # personal profile restricted. The cap spreads the overflow to the next
    # legal day instead of stacking it on the emptiest one.
    ap.add_argument('--max-per-day', type=int, default=90)
    ap.add_argument('--dry-run', action='store_true')
    a = ap.parse_args()

    path = os.path.join(REVIEW, 'week%d.html' % a.week)
    s = open(path).read()
    secs = day_sections(s)
    days = [d for d, _, _ in secs if d >= a.frm]
    if not days:
        sys.exit('no days on week%d at or after %s' % (a.week, a.frm))

    groups = pw.load_groups()
    # The GPP activity export is not kept in the repo, so the week pages are
    # the record of what has been placed. already_scheduled(None) skips no
    # page, so this week's own cards bind the gap too -- without that a group
    # already on Monday would be dealt again on Tuesday.
    last = {}
    sched = pw.already_scheduled(None)
    cands = pw.candidates(groups, last, sched)

    placed = {d: [] for d in days}
    have = {}
    for d, st, en in secs:
        have[d] = (len(re.findall(r'<article class="card', s[st:en])),
                   len(re.findall(r'<span class="gname">', s[st:en])))
    for c in cands:
        opts = [(have[d][1] + len(placed[d]), d) for d in days
                if datetime.date.fromisoformat(d).weekday() in c['days']
                and c['free'] <= datetime.date.fromisoformat(d)
                and have[d][1] + len(placed[d]) < a.max_per_day]
        if opts:
            placed[min(opts)[1]].append(c)
    total = sum(len(v) for v in placed.values())
    for d in days:
        print('   %s  has %2d cards / %3d groups   + %d' % (d, have[d][0], have[d][1], len(placed[d])))
    print('spare groups placed:', total)
    if not total or a.dry_run:
        return

    lib = pw.post_library()
    pool = [t for t in lib if t not in pw.SEASONAL and t not in pw.RETIRED]
    order = pw.weighted_cycle(pool)
    nxt = max(int(x) for x in re.findall(r'\bd(\d{4}): \{', open(INDEX).read())) + 1

    byday = collections.OrderedDict((d, [{'n': c['n'], 'm': c['m']} for c in placed[d]])
                                    for d in days if placed[d])

    def titles_for(ds, n):
        # One card per ~8 groups, like the planner. Jacob posts one group at a
        # time about eight minutes apart, so nineteen groups hung off a single
        # 6:00 PM card is a two-and-a-half hour run from one line on the page.
        k = max(1, min(4, -(-n // 12)))
        st, en = [(x[1], x[2]) for x in secs if x[0] == ds][0]
        used = set(html.unescape(t) for t in re.findall(r'<span class="pt">([^<]*)</span>', s[st:en]))
        i = (datetime.date.fromisoformat(ds).toordinal() * 7) % len(order)
        out = []
        for j in range(len(order)):
            t = order[(i + j) % len(order)]
            if t not in used and t not in out:
                out.append(t)
                if len(out) == k:
                    break
        return out or [order[i]]

    # Late slots. The evening is what the planner under-uses, and 15% of all
    # human clicks land between 6pm and 10pm on posts made hours earlier.
    times_for = lambda k: {1: ['6:00 PM'],
                           2: ['5:30 PM', '8:00 PM'],
                           3: ['5:00 PM', '7:00 PM', '9:00 PM'],
                           4: ['4:30 PM', '6:15 PM', '8:00 PM', '9:30 PM']}[k]

    rendered, links, _ = pw.render(byday, lib, titles_for, times_for, a.week, nxt)

    for ds, info in rendered.items():
        st, en = [(x[1], x[2]) for x in day_sections(s) if x[0] == ds][0]
        seg = s[st:en]
        add = info['cards']
        seg2 = seg.replace('</section>', add + '</section>') if '</section>' in seg else seg + add
        s = s[:st] + sort_by_time(seg2) + s[en:]
    s = recount(s)
    open(path, 'w').write(s)
    pw.add_links(links)
    print('wrote', path, 'and', len(links), 'link records')


if __name__ == '__main__':
    main()
