#!/usr/bin/env python3
"""Refresh the pool snapshot inside worker/index.js CAMPAIGN.

/api/group-campaign.json computes everything else live from D1, but the number
of DISTINCT groups in rotation and their real combined membership come from the
registry, which the worker cannot read at runtime -- rules.html is a static
asset, not a binding. So those two live in a constant, and this keeps them
honest.

They are the only figures in the feed a reader would take as "the audience",
so a stale value here is the one that would actually mislead. Run it after any
change to the pool, and check the printed delta.

Usage:  tools/campaign-meta.py [--dry-run]
"""
import re, os, json, datetime, argparse

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RULES = os.path.join(HERE, 'public', 'review', 'rules.html')
WORKER = os.path.join(HERE, 'worker', 'index.js')
PAID = 'SAINT JAMES / SMITHTOWN INFORMATIVE GROUP'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true')
    a = ap.parse_args()

    G = json.loads(re.search(r'(\[\s*\{.*?\}\s*\])\s*;', open(RULES).read(), re.S).group(1))
    pool = [g for g in G
            if g.get('pool') and g.get('promo') != 'banned' and g.get('n') != PAID]
    groups = len(pool)
    members = sum(int(g.get('m') or 0) for g in pool)
    today = datetime.date.today().isoformat()

    s = open(WORKER).read()
    m = re.search(r'pool: \{ groups: (\d+), combined_membership: (\d+), as_of: \'([\d-]+)\' \}', s)
    if not m:
        raise SystemExit('CAMPAIGN.pool not found in worker/index.js')
    was = (int(m.group(1)), int(m.group(2)), m.group(3))
    print('pool  groups %d -> %d   membership %s -> %s   as_of %s -> %s'
          % (was[0], groups, format(was[1], ','), format(members, ','), was[2], today))
    if was[:2] == (groups, members) and was[2] == today:
        print('no change'); return
    if a.dry_run:
        print('(dry run)'); return

    new = ("pool: { groups: %d, combined_membership: %d, as_of: '%s' }"
           % (groups, members, today))
    open(WORKER, 'w').write(s[:m.start()] + new + s[m.end():])
    print('worker/index.js updated')


if __name__ == '__main__':
    main()
