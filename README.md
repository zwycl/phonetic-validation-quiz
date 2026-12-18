# Phonetic Label Validation Quiz (GitHub Pages Bundle)

This folder (`site/`) is a self-contained static web app for GitHub Pages containing 600 open-license speech tokens across 40 phonetic contrasts (15 per contrast). Model predictions, linear classifier scores, and Praat verdicts are intentionally excluded from this folder and stored offline in `../private/answer_key.json`.

## 1. Deploy on GitHub Pages

1. Push the contents of `site/` to a GitHub repository (for example, as the root of a dedicated repository or inside `docs/` on `main`).
2. In GitHub repository **Settings -> Pages**, choose **Deploy from a branch** (`main`, `/` or `/docs`).
3. Share the resulting `https://<user>.github.io/<repo>/` link with the phonetician.

To test locally before pushing:

```bash
cd site && python3 -m http.server 8000
# Open http://localhost:8000
```

## 2. How progress is saved and returned

* **Automatic browser saving.** Every click saves immediately to `localStorage` under the annotator's name, so refreshing, closing the tab, or rebooting restores their exact progress.
* **Local backup file.** The **Save Backup** and **Load Backup** buttons save or restore a `.json` file on the annotator's computer so they can switch devices anytime.
* **Download Results (zero setup).** Clicking **Download Results** saves both `.json` and `.csv` files that the annotator can send back by email or shared drive.
* **Optional 1-click online upload to Google Sheets.** To let the annotator submit directly from GitHub Pages with no paid server:
  1. Create a private Google Sheet, open **Extensions -> Apps Script**, and paste the script below.
  2. Click **Deploy -> New deployment -> Web app** (Execute as: **Me**, Who has access: **Anyone**).
  3. Copy the deployment URL into `SUBMIT_URL` inside `config.js`.

```javascript
function doPost(e) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
  var body = e.postData ? e.postData.contents : "{}";
  var data = JSON.parse(body);
  sheet.appendRow([
    new Date(),
    data.annotator || "anonymous",
    data.answeredCount || 0,
    data.totalItems || 0,
    body
  ]);
  return ContentService.createTextOutput(JSON.stringify({ ok: true }))
    .setMimeType(ContentService.MimeType.JSON);
}
```
