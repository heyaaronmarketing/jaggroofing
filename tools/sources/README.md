# Hand-read rule sources

Rules Aaron read off the groups' own About tabs and handed back as CSV. Kept here
because `~/GIT/jagg-fb-groups` is not a git repository and `~/Downloads` is not a
source: three files called `rules.csv`, `rules (1).csv` and `rules (2).csv` were
once sitting there at the same time, only the newest corrected, and the build was
silently reading the oldest.

Fold one into the registry with:

    tools/ingest-rules-csv.py tools/sources/FILE.csv --dry-run
    tools/ingest-rules-csv.py tools/sources/FILE.csv
    tools/validate.py                 # ALWAYS -- a registry edit can make a
                                      # placement already on a live page illegal

| file | read | what it covers |
|---|---|---|
| `weekend_rules_2026-12-31.csv` | 2026-12-31 | 23 groups whose rules name a weekend advertising day |

`eligibility_notes` is the column that matters most: it is where "JAGG does NOT
qualify" lives. Huntington Matters Community Forum is 64,000 members and allows
ads on exactly the two days we are short of, but only to Town of Huntington
businesses — it had already taken eight placements before that column arrived.

## membership exports -- NOT kept here

Jacob's Facebook group list, as Aaron exports it, lives in
`~/GIT/jagg-fb-groups/data/membership_<date>.csv` and is git-ignored here.
This repo is public, and the export is his whole membership -- alumni groups,
political groups, pet groups -- not just the groups JAGG posts to. Only what
the sync derives (pool flags on groups already in the registry) belongs in the
repo. Columns: "group link" (the /groups/<id>/ URL), name, size, tags; the file
carries a UTF-8 BOM, so read it with encoding='utf-8-sig'.

That list is the authority on what can be posted at all, and nothing checked
against it until Aaron noticed the 8:00 AM card on 1 January listed eight groups
and he was a member of none of them. `tools/sync-membership.py` folds it in:
37% of the pool -- 106 groups taking 22% of every future placement -- turned out
to be groups he is not in. GPP marks a CARD done rather than a group, so those
placements failed silently and still read as posted.

Run `tools/sync-membership.py <export.csv>` first thing whenever a new export
arrives, then `tools/validate.py --from <today>`, which shows the dropped groups
as "out of pool". The 31 December export is trustworthy: every group recorded as
joined in the November rounds 2 and 3 is still on it.
