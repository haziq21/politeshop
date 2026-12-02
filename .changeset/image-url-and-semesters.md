---
"@politeshop/lib": major
---

`POLITELib.getInstitutionImageURL()` is now `getImageURL(entityId, { width, height })`, for institutions and modules. `getModulesAndSemesters()` is replaced by `getModules()` and `getSemesters(moduleIds)`, which returns each module's semester in the same order.
