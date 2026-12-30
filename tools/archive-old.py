#!/usr/bin/env python3
"""Make the retired week pages unmistakably dead.

Weeks 1-8 are the first campaign series. It was abandoned on 3 December when
the planner took over -- no card on those pages has been marked done since, and
weeks 5-8 were never worked at all. But they still look like the live pages, so
Jacob can land on one and start posting November copy. Week 8 carried cards for
today until it was cut.

The pages already carry a red "old plan that was replaced" bar, so this adds no
second banner. It greys the cards and takes the Mark scheduled buttons away, so
nothing on them can be marked or read as work outstanding, and refreshes the
header counts, which stopped matching once week 8 lost its ghost days.

Re-running it is safe.

Usage:  tools/archive-old.py [--through 8] [--check]
"""
import re, os, argparse

REVIEW = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                      'public', 'review')
# weeks 1-8 are HTML fragments with no <body> tag, so there is no element to
# hang a scoping class on -- and the whole page is archive, so this is unscoped.
CSS = ('  .card{opacity:.5;filter:grayscale(.65)}\n'
       '  .card:hover{opacity:.85;filter:grayscale(.2)}\n')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--through', type=int, default=8)
    ap.add_argument('--check', action='store_true')
    a = ap.parse_args()
    done = []
    for n in range(1, a.through + 1):
        p = os.path.join(REVIEW, 'week%d.html' % n)
        if not os.path.exists(p):
            continue
        s = o = open(p).read()
        s = re.sub(r'<button class="done"[^>]*>.*?</button>', '', s, flags=re.S)
        s = re.sub(r'<button class="showdone"[^>]*>.*?</button>', '', s, flags=re.S)
        if 'class="supersede"' not in s:
            print('  week%d has no "old plan" bar -- check it by hand' % n)
        if '.card{opacity:.5' not in s:
            i = s.rfind('</style>')
            s = s[:i] + CSS + s[i:]
        # header counts, from what is actually on the page
        cards = len(re.findall(r'<article class="card', s))
        mem = re.findall(r'<span class="gmem">([\d,]+) members</span>', s)
        days = len(re.findall(r'<section class="day"', s))
        s = re.sub(r'\b\d+ posts to \d+ groups across \d+ days? · [\d,]+ members scheduled',
                   '%d posts to %d groups across %d day%s · %s members scheduled'
                   % (cards, len(mem), days, '' if days == 1 else 's',
                      format(sum(int(x.replace(',', '')) for x in mem), ',')), s, count=1)
        if s != o:
            done.append('week%d' % n)
            if not a.check:
                open(p, 'w').write(s)
    print('%s: %s' % ('would change' if a.check else 'archived', ', '.join(done) or 'nothing'))


if __name__ == '__main__':
    main()
