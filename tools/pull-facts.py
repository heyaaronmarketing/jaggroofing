#!/usr/bin/env python3
"""Pull groups on a FACT about JAGG, never on the wording of an ads rule.

Aaron, 31 December: "no advertising doesn't mean no... I do not want them
excluded unless we have a solid fact based reason." So a group that merely says
no promotion stays in rotation, flagged. What is pulled here is narrower:

  wrong-place   the group is not on Long Island at all. Holbrook turned out to
                be Holbrook ARIZONA, the North Shore Community Hub is the north
                shore of OAHU, West Village Moms is Manhattan.
  thread-only   ads must be COMMENTED on the group's own thread. GPP creates
                new posts and cannot comment, and Aaron is not available to do
                it by hand -- his instruction of 31 December.
  not-eligible  the group requires a member JAGG cannot be: a mom, a woman, a
                chamber of commerce, a realtor, a nonprofit, a dues-paying
                member of that group's own organisation, one of its sponsors,
                or a horse business. Every post is refused on sight, which is
                the same silent failure that cost 66 placements this week.

Groups whose purpose is a different product -- furniture, free items, sunset
photographs, home listings -- are deliberately NOT pulled. Aaron asked for the
C tier tested across the board, and whether a roofing post survives in a
furniture group is exactly what the test answers.

Keyed on the group ID out of the URL. Never on the name: Long Island has three
separate groups called "Long Island Events" and two called "Long Island
Marketplace", and keying on the name pulled the wrong Marketplace on the first
attempt -- the 69.8k one, which actually permits business posts in Discussions.

Usage:  tools/pull-facts.py [--dry-run]
"""
import json, re, os, sys

RULES = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                     'public', 'review', 'rules.html')

PULL = {
 '387019663163279':  ('wrong-place', 'Holbrook Moms', 'Holbrook, ARIZONA, not Holbrook NY'),
 '542104919216423':  ('wrong-place', 'The North Shore Community Hub', 'north shore of OAHU, not Long Island'),
 '143470859659908':  ('wrong-place', 'West Village Moms', 'West Village, Manhattan'),
 '682746235165322':  ('thread-only', 'Northport-East Northport Community Forum', 'ads must be commented in the designated pinned post'),
 '661040584847245':  ('thread-only', 'The REAL Parents of Huntington', 'ads go as comments in the Saturday small-business thread'),
 '481168385285162':  ('thread-only', 'Patchogue Parents', 'ads only as comments under posts the admin team shares'),
 '270326440043147':  ('not-eligible', 'Long Island Women Networking', 'women only'),
 '220316909734020':  ('not-eligible', 'Long Island Moms & Business Owners', 'member must be a mom who owns the business'),
 '760338650651992':  ('not-eligible', 'Chambers of Commerce - Long Island', 'chambers of commerce only'),
 '1490245217885733': ('not-eligible', 'Long Island Realtors, Lenders, Attorneys & Home Inspectors', 'those four trades only'),
 '248063104536343':  ('not-eligible', 'Huntington County Neighbors', 'no business advertising unless a nonprofit'),
 '365540833842274':  ('not-eligible', 'Celebrate St James Community Group', 'promotion only for dues-paying Members of Celebrate St. James'),
 '1482651272036204': ('not-eligible', 'Long Island Marketplace (122k)', 'only the group’s own sponsors are approved'),
 '752513178153804':  ('not-eligible', 'Center Moriches Local Horse Community News', 'horse, farm and rider items only'),
}
STATUS = {'wrong-place': 'Not in the service area',
          'thread-only': 'Thread-only — cannot be posted by GPP',
          'not-eligible': 'Not eligible — see cond'}


def main():
    src = open(RULES).read()
    m = re.search(r'(\[\s*\{.*?\}\s*\])\s*;', src, re.S)
    G = json.loads(m.group(1))
    if json.dumps(G, ensure_ascii=False, separators=(',', ':')) != m.group(1):
        sys.exit('rules.html JSON does not round-trip -- refusing to write')
    gid = lambda g: (re.search(r'/groups/(\d+)', g.get('u') or '') or [None, None])[1]

    hit, miss = [], dict(PULL)
    for g in G:
        k = gid(g)
        if k in PULL:
            kind, label, why = PULL[k]
            miss.pop(k, None)
            if g.get('pool'):
                g['pool'] = False
                g['status'] = STATUS[kind]
                g['why'] = '%s: %s (read 2026-12-31)' % (kind, why)
                hit.append((kind, g['n'], g.get('m') or 0))
    for kind in ('wrong-place', 'thread-only', 'not-eligible'):
        sel = [x for x in hit if x[0] == kind]
        print('%s — %d groups, %s members'
              % (kind, len(sel), format(sum(x[2] for x in sel), ',')))
        for _, n, mm in sorted(sel, key=lambda x: -x[2]):
            print('   %8s  %s' % (format(mm, ','), n[:60]))
    if miss:
        print('\nnot found or already out of pool: %s'
              % ', '.join(v[1] for v in miss.values()))
    pool = [g for g in G if g.get('pool') and g.get('promo') != 'banned']
    print('\npool %d groups, %s members'
          % (len(pool), format(sum(g.get('m') or 0 for g in pool), ',')))
    if '--dry-run' in sys.argv:
        print('\n--dry-run: nothing written')
        return
    open(RULES, 'w').write(src[:m.start(1)]
                           + json.dumps(G, ensure_ascii=False, separators=(',', ':'))
                           + src[m.end(1):])
    print('wrote rules.html')


if __name__ == '__main__':
    main()
