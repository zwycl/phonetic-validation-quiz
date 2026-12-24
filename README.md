# Phonetic Listening Quiz (Static Web Bundle)

This static web app presents 340 open-license speech tokens interleaved across 34 sets of 10 items.

* **Ruleless blind interface.** Items are shuffled across languages and contrasts with neutral `Set 01`–`Set 34` headings, neutral `q001`–`q340` item IDs, `[?]`-masked target slots, per-item randomized button order, and optional collapsed utterance text.
* **Offline answer key.** Source rules, corpus provenance, model identities, and system predictions are excluded from `items.json` and stored offline in the private key.

## Local preview

```bash
python3 -m http.server 8000
# Open http://localhost:8000
```

## Saving and exporting progress

* **Automatic browser saving.** Every selection saves to `localStorage` under the entered annotator name.
* **Backup and restore.** Use **Save Backup** and **Load Backup** to move progress between machines.
* **Download results.** Click **Download Results** to export both `.json` and `.csv` annotation tables.
