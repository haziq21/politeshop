---
"@politeshop/lib": major
---

`POLITELib.brightspace` is no longer a `Promise`. `Brightspace` now refreshes its own token via `refreshD2lFetchToken`, once for concurrent requests, and no longer has `userId`, `tenantId` or `tokenExpiry`.
