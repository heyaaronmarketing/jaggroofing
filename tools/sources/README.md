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
