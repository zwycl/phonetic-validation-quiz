# Phonetic Listening Quiz (Static Web Bundle)

This static web app presents 340 open-license speech tokens organized into 34 shuffled sound-contrast sets of 10 items.

* **Ruleless blind interface.** The sidebar lists each set only by its randomized sound choices (`x vs y vs z`) with no rule names, directions, or corpus labels. Every item shows the language name and utterance text (when available in the recording) by default, masks the target slot as `[?]`, uses neutral `q001`–`q340` IDs, and randomizes button order independently per item.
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
