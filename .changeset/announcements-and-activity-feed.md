---
"@politeshop/lib": minor
---

Added announcement and activity feed fetching: `getModuleAnnouncements()`, `getModuleAnnouncement()`, `getModulePosts()`, `getRecentAnnouncements()`, `getClassList()` and `getEnrolledUser()` on `POLITELib`, backed by new `POLITE.getNews()` / `getClassList()` / `getFeed()` and `Brightspace.getEnrolledUser()` / `getActivityFeedPage()`. Announcement and post attachments are returned with their URLs; politelib does not fetch files. New dependency: `html-entities`.
