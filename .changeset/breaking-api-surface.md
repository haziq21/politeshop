---
"@politeshop/lib": major
---

`POLITE.getContentHTML()` is removed in favor of the now-public cookie-authenticated `POLITE.fetch()`; `getQuizzesPage()` now takes `{ url }` instead of `{ urlOrPath }`. All POLITE API paths now use the latest versions POLITEMall reports (`lp` 1.64, `le` 1.100, previously 1.0/1.46/1.49 and 1.75). Acronyms are now treated as words in camelCase: `getImageUrl()`, `HtmlActivity`, `previewUrl`/`sourceUrl`/`thumbnailUrl`, `TocModule`/`TocTopic`.
