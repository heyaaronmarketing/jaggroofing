#!/usr/bin/env python3
"""Put groups from a read list into the registry as untested trial rows.

The 31 December membership export turned up 197 groups Jacob is already in that
the registry had never heard of -- 156 of them Suffolk or LI-wide. Aaron's call
on 31 December was to test all of them, A, B and C tiers across the board,
against a 30-lead January.

Every row goes in pool:true with days '—', which allowed_weekdays() reads as
"no rule on record" and limits to Mon-Fri. Nothing untested can take a weekend
slot, which is reserved for groups whose rules actually name a weekend day.

The tier rides along in a `tier` field so the planner can rank untested groups:
a town group reaches homeowners, a business group reaches other contractors,
and a nostalgia or for-sale group reaches neither. Without it the planner deals
virgin groups by size alone and the week opens on a 182k events group.

Usage:  tools/add-groups.py READLIST.csv [--dry-run]
"""
import csv, json, re, os, sys, argparse

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RULES = os.path.join(REPO, 'public', 'review', 'rules.html')
WHY = ("joined but never in the registry; added 2026-12-31 off the membership "
       "export, for the across-the-board test Aaron called at a 30-lead January")


def norm(s):
    s = (s or '').lower()
    s = re.sub(r"['‘’ʼ`]", '', s)
    s = re.sub(r'[^a-z0-9]+', ' ', s).strip()
    prev = None
    while prev != s:
        prev, s = s, re.sub(r'\b([a-z]) ([a-z])\b', r'\1\2', s)
    return s


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('csvfile')
    ap.add_argument('--dry-run', action='store_true')
    a = ap.parse_args()

    src = open(RULES).read()
    m = re.search(r'(\[\s*\{.*?\}\s*\])\s*;', src, re.S)
    G = json.loads(m.group(1))
    if json.dumps(G, ensure_ascii=False, separators=(',', ':')) != m.group(1):
        sys.exit('rules.html JSON does not round-trip -- refusing to write')

    have_id = {(re.search(r'/groups/(\d+)', g.get('u') or '') or [None, None])[1]
               for g in G}
    # Names are NOT unique and must never decide this. Long Island has three
    # separate groups called "Long Island Events", two called "Long Island
    # Marketplace", two "Long Island Small Business Owners". Deduping on the
    # name dropped 6 real groups on 31 December and, worse, the read then
    # matched their rules onto the surviving namesake by name -- so one row
    # ended up holding the 122k group's URL beside the 69.8k group's rules and
    # member count. Only fall back to the name for a registry row with no URL
    # at all, where there is no ID to compare.
    have_nm = {norm(g['n']) for g in G if not (g.get('u') or '').strip()}
    for g in G:
        g.setdefault('tier', '')          # existing rows rank ahead of untested

    rows = list(csv.DictReader(open(a.csvfile, encoding='utf-8-sig')))
    added, skipped = [], 0
    for r in rows:
        gid = (r.get('group_id') or '').strip()
        name = (r.get('group_name') or '').strip()
        if gid in have_id or norm(name) in have_nm:
            skipped += 1
            continue
        tier = (r.get('tier') or '').strip().upper()
        liwide = bool(re.search(r'long island|suffolk|\bli\b|hampton|north fork',
                                name, re.I))
        row = {
            'g': 'T', 'why': WHY, 'n': name,
            'u': 'https://facebook.com/groups/%s/' % gid,
            'm': int(r.get('members') or 0), 'town': '', 'mi': None, 'band': '',
            'county': 'LI-wide' if liwide else 'Suffolk',
            'vis': 'not read', 'status': 'Untested — rules unread',
            'promo': '', 'days': '—', 'pw': None, 'cap': '—', 'cond': '',
            'rule': 'NOT READ — on the muse read list of 2026-12-31',
            'pool': True, 'gap': 14, 'sched': 'trial', 'asks': '', 'all': '',
            'notes': 'tier %s on the read list: %s' % (tier, (r.get('category') or '').strip()),
            'tier': tier,
        }
        added.append(row)
        have_id.add(gid)   # not the name: see the dedupe note above

    from collections import Counter
    c = Counter(r['tier'] for r in added)
    print('read list: %d rows | already in the registry: %d | adding: %d'
          % (len(rows), skipped, len(added)))
    for t in 'BAC':
        v = [r for r in added if r['tier'] == t]
        if v:
            print('   tier %s  %3d groups  %9s members'
                  % (t, len(v), format(sum(r['m'] for r in v), ',')))
    pool = [g for g in G + added if g.get('pool') and g.get('promo') != 'banned']
    print('pool goes from %d to %d groups'
          % (len([g for g in G if g.get('pool') and g.get('promo') != 'banned']), len(pool)))

    if a.dry_run:
        print('\n--dry-run: nothing written')
        return
    G.extend(added)
    open(RULES, 'w').write(src[:m.start(1)]
                           + json.dumps(G, ensure_ascii=False, separators=(',', ':'))
                           + src[m.end(1):])
    print('\nwrote rules.html -- registry is now %d rows' % len(G))


if __name__ == '__main__':
    main()
