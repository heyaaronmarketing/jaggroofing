#!/usr/bin/env python3
"""Take one group off a card and fix that card's counts.

Used when a group's rules turn out to be stricter than the registry said and a
placement already on the page becomes illegal. Removing the <li> alone leaves
the card claiming a group count and a members figure it no longer has, and the
member total is what the day header adds up.

Usage:  tools/drop-group.py --week 13 --day 2027-01-05 --group "Name"
"""
import re, os, sys, html, argparse

REVIEW = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                      'public', 'review')


def fix_card(card, name):
    li = [m for m in re.finditer(
        r'<li><span class="gname">([^<]*)</span><span class="gmem">([\d,]+) members</span></li>', card)]
    hit = [m for m in li if html.unescape(m.group(1)) == name]
    if not hit:
        return None
    card = card.replace(hit[0].group(0), '', 1)
    keep = [m for m in li if m not in hit]
    n = len(keep)
    mem = sum(int(m.group(2).replace(',', '')) for m in keep)
    s_ = '' if n == 1 else 's'
    card = re.sub(r'</span>\d+ group s?\s*<span class="pt">',
                  '</span>%d group%s<span class="pt">' % (n, s_), card)
    card = re.sub(r'(</span>)\d+ groups?(<span class="pt">)',
                  r'\g<1>%d group%s\g<2>' % (n, s_), card)
    card = re.sub(r'<b>Post this to \d+ groups?</b>',
                  '<b>Post this to %d group%s</b>' % (n, s_), card)
    card = re.sub(r'<div class="sub">\d+ groups? · [\d,]+ members',
                  '<div class="sub">%d group%s · %s members' % (n, s_, format(mem, ',')), card)
    card = re.sub(r'<span class="mem">[\d,]+ members</span>',
                  '<span class="mem">%s members</span>' % format(mem, ','), card)
    return card


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--week', type=int, required=True)
    ap.add_argument('--day', required=True)
    ap.add_argument('--group', required=True)
    a = ap.parse_args()
    p = os.path.join(REVIEW, 'week%d.html' % a.week)
    s = open(p).read()
    st = [m for m in re.finditer(r'<section class="day" data-date="([^"]+)"', s)]
    seg = next(((m.start(), st[i + 1].start() if i + 1 < len(st) else s.find('</main>'))
                for i, m in enumerate(st) if m.group(1) == a.day), None)
    if not seg:
        sys.exit('no %s on week%d' % (a.day, a.week))
    body = s[seg[0]:seg[1]]
    for card in re.findall(r'<article class="card[^"]*">.*?</article>', body, re.S):
        new = fix_card(card, a.group)
        if new:
            # A card whose last group goes is a dead line on the page: it still
            # renders a time, a title, a copy block and a Done button with
            # nothing to post. Dropping the 106 non-member groups emptied five
            # cards at once, and the 8:00 AM slot on 1 January went live reading
            # "0 groups" before this was caught. Take the whole card away.
            if not re.search(r'<span class="gname">', new):
                print('card %s had only %r left -- removing the card'
                      % ((re.search(r'data-slug="([^"]+)"', new) or [None, '?'])[1], a.group))
                new = ''
            body = body.replace(card, new, 1)
            # the day header counts members too
            gl = re.findall(r'<span class="gmem">([\d,]+) members</span>', body)
            cards = len(re.findall(r'<article class="card', body))
            body = re.sub(r'<span class="dcount">.*?</span>',
                          '<span class="dcount">%d posts · %d groups · %s members</span>'
                          % (cards, len(gl), format(sum(int(x.replace(',', '')) for x in gl), ',')),
                          body, count=1, flags=re.S)
            open(p, 'w').write(s[:seg[0]] + body + s[seg[1]:])
            print('removed %r from %s (card now %d groups)'
                  % (a.group, a.day, len(re.findall(r'gname', new))))
            return
    sys.exit('%r is not on %s' % (a.group, a.day))


if __name__ == '__main__':
    main()
