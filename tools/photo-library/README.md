# Photo library records

The photos themselves are not here. These are the records about them, which
existed only on one Mac until Dec 27 2026 and are not recoverable from the
job photos in Drive.

- `catalogue.csv` — 979 rows: file, theme, first_used, times_posted,
  first_group, caption_opening, md5. This is what stops a photo going back to
  a group that has already seen it. Check it before building a new photo set.
- `reusable_labelled.json` — 32 images cleared for reuse across groups.
- `drive-index.json` — manifest of the client job-photo folders.
- `contact-sheet-*.jpg` — visual index of the library, by theme.

Where the actual photos live:

- Shipped, post-ready sets: `public/review/images/post*-photos.zip` in this
  repo (116 photos, renamed and re-encoded; they exist nowhere else).
- Client job originals: Google Drive, owned by yanzamedia@gmail.com and shared
  with Aaron -- shared access, not a backup we control.
- Jacob's family photos and the Facebook-scraped library: local only. If those
  are lost, they have to be asked for again.
