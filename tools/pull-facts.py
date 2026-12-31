#!/usr/bin/env python3
"""Pull groups on a FACT, never on the wording of a rule.

Aaron, 31 December: "no advertising doesn't mean no... I do not want them
excluded unless we have a solid fact based reason." And again, after the muse
read: "Moms, chambers, and other groups have had successful posts, so I do not
want you to read into this."

He is right and the numbers say so. 29 groups with mom, parents or women in the
name have been posted to twice or more and ALL 29 are still members, LONG
ISLAND MOMS four times over. Of every group posted to twice or more, 128 of 128
are still members. A stated member requirement, a no-advertising rule, a
sponsors-only line: each goes on the card as a condition to write around, never
as a reason to pull.

Two things survive as facts, and only two:

  wrong-place   the group is not on Long Island. Holbrook Moms turned out to be
                Holbrook ARIZONA, The North Shore Community Hub is the north
                shore of OAHU, West Village Moms is Manhattan. No post of any
                wording reaches a Suffolk homeowner there.
  thread-only   ads go in as COMMENTS on the group's own thread. GPP creates
                new posts and cannot comment at all, and Aaron is not available
                to do it by hand -- his instruction of 31 December.

Keyed on the group ID out of the URL, never the name. Long Island has three
separate groups called "Long Island Events" and two called "Long Island
Marketplace"; keying on the name pulled the wrong Marketplace on the first
attempt -- the 69.8k one, which actually permits business posts in Discussions.

Usage:  tools/pull-facts.py [--dry-run]
"""
import json, re, os, sys

RULES = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                     'public', 'review', 'rules.html')

PULL = {
 '387019663163279': ('wrong-place', 'Holbrook Moms',
                     'Holbrook, ARIZONA, not Holbrook NY'),
 '542104919216423': ('wrong-place', 'The North Shore Community Hub',
                     'north shore of OAHU, not Long Island'),
 '143470859659908': ('wrong-place', 'West Village Moms',
                     'West Village, Manhattan, not Long Island'),
 '682746235165322': ('thread-only', 'Northport-East Northport Community Forum',
                     'ads must be commented in the designated pinned post'),
 '661040584847245': ('thread-only', 'The REAL Parents of Huntington',
                     'ads go as comments in the Saturday small-business thread'),
 '481168385285162': ('thread-only', 'Patchogue Parents',
                     'ads only as comments under posts the admin team shares'),
}
STATUS = {
 'wrong-place': 'Not in the service area',
 'thread-only': 'Thread-only ' + chr(8212) + ' cannot be posted by GPP',
}


def main():
    src = open(RULES).read()
    m = re.search(r'(\[\s*\{.*?\}\s*\])\s*;', src, re.S)
    G = json.loads(m.group(1))
    if json.dumps(G, ensure_ascii=False, separators=(',', ':')) != m.group(1):
        sys.exit('rules.html JSON does not round-trip -- refusing to write')

    def gid(g):
        mm = re.search(r'/groups/(\d+)', g.get('u') or '')
        return mm.group(1) if mm else None

    hit, seen = [], set()
    for g in G:
        k = gid(g)
        if k not in PULL:
            continue
        kind, label, why = PULL[k]
        seen.add(k)
        if g.get('pool'):
            g['pool'] = False
            g['status'] = STATUS[kind]
            g['why'] = '%s: %s (read 2026-12-31)' % (kind, why)
            hit.append((kind, g['n'], g.get('m') or 0))
    for kind in ('wrong-place', 'thread-only'):
        sel = [x for x in hit if x[0] == kind]
        print('%s: %d groups, %s members'
              % (kind, len(sel), format(sum(x[2] for x in sel), ',')))
        for _, n, mm in sorted(sel, key=lambda x: -x[2]):
            print('   %8s  %s' % (format(mm, ','), n[:60]))
    missing = [v[1] for k, v in PULL.items() if k not in seen]
    if missing:
        print('\nnot found in the registry: %s' % ', '.join(missing))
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
