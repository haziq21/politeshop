import { UnsecuredJWT } from "jose";
import { expect, test, vi } from "vite-plus/test";

import { POLITELib } from "./politelib";

/** A `fetch` that answers by request path (and query, when listed), so a test lists only the endpoints it expects. */
function serve(responses: Record<string, unknown>): typeof fetch {
  return async (input) => {
    const url = input as URL;
    const answer = responses[url.pathname + url.search] ?? responses[url.pathname];
    if (answer === undefined) throw new Error(`Unexpected request to ${url.href}`);
    if (answer instanceof Response) return answer;
    return typeof answer === "string" ? new Response(answer) : Response.json(answer);
  };
}

const validToken = new UnsecuredJWT({ tenantid: "11111111-1111-4111-8111-111111111111" })
  .setSubject("12345")
  .setExpirationTime(Math.floor(Date.now() / 1000) + 3600)
  .encode();
const expiredToken = new UnsecuredJWT({ tenantid: "11111111-1111-4111-8111-111111111111" })
  .setSubject("12345")
  .setExpirationTime(1)
  .encode();

const credentials = { d2lSessionVal: "session", d2lSecureSessionVal: "secure", domain: "nplms" };
const richText = { Text: "", Html: "" };

// Response shapes as the APIs send them, with only the quirks each test cares about overridden
const course = { Type: { Id: 3, Code: "", Name: "" }, HomeUrl: null, ImageUrl: null };
const department = { Identifier: "d", Name: "d", Code: "d" };
const fileTopic = {
  Identifier: "100",
  TopicId: 100,
  Title: "Slides",
  Description: richText,
  ActivityType: 1,
  TypeIdentifier: "File",
  Unread: false,
  ToolId: null,
  ToolItemId: null,
  SortOrder: 0,
  IsBroken: false,
  Url: "/content/slides.pptx",
};
const weekToc = (topics: unknown[]) => ({
  Modules: [{ ModuleId: 1, Title: "Week 1", Description: richText, SortOrder: 0, Topics: topics, Modules: [] }],
});
const dropbox = {
  Id: 5,
  Name: "Report",
  CustomInstructions: { Text: "", Html: "<p>Do it</p>" },
  Attachments: [],
  SubmissionType: 0,
  CompletionType: 0,
};
const quiz = {
  QuizId: 1,
  Name: "Quiz",
  Instructions: { Text: richText, IsDisplayed: false },
  Description: { Text: richText, IsDisplayed: false },
  StartDate: "2026-03-01T00:00:00.000Z",
  EndDate: "2026-03-31T00:00:00.000Z",
  DueDate: "2026-03-21T12:00:00.000Z",
  SortOrder: 0,
  SubmissionTimeLimit: { IsEnforced: false, ShowClock: false, TimeLimitValue: 0 },
  AttemptsAllowed: { IsUnlimited: true, NumberOfAttemptsAllowed: null },
  CalcTypeId: 0,
  Shuffle: false,
};

test("getUser returns the user's ID and first name", async () => {
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({
      "/d2l/api/lp/1.64/users/whoami": {
        Identifier: "42",
        FirstName: "Sam",
        LastName: "Tan",
        UniqueName: "sam@example.com",
        ProfileIdentifier: "p",
      },
    }),
  });

  expect(await lib.getUser()).toEqual({ id: "42", name: "Sam" });
});

test("getImageUrl builds the image URL for an institution or module", () => {
  const lib = new POLITELib({ ...credentials, d2lFetchToken: validToken });

  expect(lib.getImageUrl("org-1", { width: 10, height: 20 })).toBe(
    "https://nplms.polite.edu.sg/d2l/api/lp/1.64/courses/org-1/image?width=10&height=20",
  );
});

test("getModules skips non-course enrollments, follows pagination and defaults a missing code to empty", async () => {
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({
      "/d2l/api/lp/1.64/enrollments/myenrollments/": {
        PagingInfo: { Bookmark: "page-2", HasMoreItems: true },
        Items: [
          { OrgUnit: { ...course, Id: 1, Name: "Module 1", Code: "M1" } },
          { OrgUnit: { ...course, Id: 99, Name: "Department", Code: "D", Type: { Id: 1, Code: "", Name: "" } } },
        ],
      },
      "/d2l/api/lp/1.64/enrollments/myenrollments/?bookmark=page-2": {
        PagingInfo: { Bookmark: "", HasMoreItems: false },
        Items: [{ OrgUnit: { ...course, Id: 2, Name: "Module 2", Code: null } }],
      },
    }),
  });

  expect(await lib.getModules()).toEqual([
    { id: "1", name: "Module 1", code: "M1" },
    { id: "2", name: "Module 2", code: "" },
  ]);
});

test("getSemesters returns one semester per module, in order", async () => {
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({
      "/d2l/api/lp/1.64/courses/parentorgunits": [
        { CourseOfferingId: "1", Semester: { Identifier: "s1", Name: " Sem 1 ", Code: "" }, Department: department },
        { CourseOfferingId: "2", Semester: { Identifier: "s2", Name: "Sem 2", Code: "" }, Department: department },
        { CourseOfferingId: "3", Semester: { Identifier: "s1", Name: " Sem 1 ", Code: "" }, Department: department },
      ],
    }),
  });

  expect(await lib.getSemesters(["1", "2", "3"])).toEqual([
    { id: "s1", name: "Sem 1" },
    { id: "s2", name: "Sem 2" },
    { id: "s1", name: "Sem 1" },
  ]);
});

test("getSemesters asks for parent org units 25 modules at a time", async () => {
  const ids = Array.from({ length: 26 }, (_, i) => String(i + 1));
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: async (input) => {
      const requested = (input as URL).searchParams.get("orgUnitIdsCSV")!.split(",");
      if (requested.length > 25) return new Response("", { status: 400 });
      return Response.json(
        requested.map((id) => ({
          CourseOfferingId: id,
          Semester: { Identifier: "s1", Name: "Sem 1", Code: "" },
          Department: department,
        })),
      );
    },
  });

  expect(await lib.getSemesters(ids)).toHaveLength(26);
});

test("getModuleActivities lists each folder before its contents and leaves out broken topics", async () => {
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({
      "/d2l/api/le/1.100/m1/content/toc": {
        Modules: [
          {
            ModuleId: 1,
            Title: "Week 1",
            Description: { Text: "", Html: "<p>Start</p>" },
            SortOrder: 0,
            Topics: [
              {
                ...fileTopic,
                Identifier: "100",
                Title: "Link",
                ActivityType: 2,
                TypeIdentifier: "Link",
                Url: "https://example.com/page",
              },
              { ...fileTopic, Identifier: "101", IsBroken: true, Url: null },
            ],
            Modules: [{ ModuleId: 2, Title: "Readings", Description: richText, SortOrder: 1, Topics: [], Modules: [] }],
          },
        ],
      },
    }),
  });

  expect(await lib.getModuleActivities({ moduleId: "m1" })).toEqual([
    { type: "folder", id: "1", name: "Week 1", description: "<p>Start</p>", sortOrder: 0, parentId: null },
    { type: "web_embed", id: "100", name: "Link", url: "https://example.com/page", sortOrder: 0, parentId: "1" },
    { type: "folder", id: "2", name: "Readings", description: "", sortOrder: 1, parentId: "1" },
  ]);
});

test("getModuleActivities stores the content of an HTML page", async () => {
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({
      "/d2l/api/le/1.100/m1/content/toc": weekToc([{ ...fileTopic, Url: "/content/intro.html" }]),
      "/content/intro.html": "<p>Hello</p>",
    }),
  });

  const [, page] = await lib.getModuleActivities({ moduleId: "m1" });

  expect(page).toMatchObject({ type: "html", content: "<p>Hello</p>" });
});

test("getModuleActivities gives a converted document a preview URL and its expiry", async () => {
  const previewUrl = "https://bucket.s3.amazonaws.com/p.pdf?X-Amz-Date=2026-03-18T04:00:00Z&X-Amz-Expires=3600";
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({
      "/d2l/api/le/1.100/m1/content/toc": weekToc([fileTopic]),
      "/m1/activity/100": {
        class: ["activity"],
        entities: [
          {
            class: ["activity", "file-activity"],
            entities: [
              {
                class: ["file"],
                links: [{ class: ["pdf", "d2l-converted-doc"], rel: ["alternate"], href: previewUrl }],
              },
            ],
          },
        ],
      },
    }),
  });

  const [, doc] = await lib.getModuleActivities({ moduleId: "m1" });

  expect(doc).toMatchObject({
    type: "doc_embed",
    sourceUrl: "https://nplms.polite.edu.sg/content/slides.pptx",
    previewUrl,
    previewUrlExpiry: Temporal.Instant.from("2026-03-18T05:00:00Z"),
  });
});

test("getModuleActivities keeps a document that is still being converted, without a preview", async () => {
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({
      "/d2l/api/le/1.100/m1/content/toc": weekToc([fileTopic]),
      "/m1/activity/100": {
        class: ["activity"],
        entities: [{ class: ["activity", "file-activity"], entities: [{ class: ["file", "processing"] }] }],
      },
    }),
  });

  const [, doc] = await lib.getModuleActivities({ moduleId: "m1" });

  expect(doc).toMatchObject({ type: "doc_embed", previewUrl: undefined, previewUrlExpiry: undefined });
});

test("getModuleActivities gives a video its media and thumbnail URLs with their expiry", async () => {
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({
      "/d2l/api/le/1.100/m1/content/toc": weekToc([{ ...fileTopic, TypeIdentifier: "ContentService", Url: "x" }]),
      "/topics/m1/100/media": {
        class: ["media"],
        properties: { src: "https://t.content-service.brightspace.com/v.mp4?Expires=1773810000" },
      },
      "/topics/m1/100": {
        class: ["topic"],
        entities: [
          { class: ["thumbnail"], properties: { src: "https://t.example.com/thumb.png", expires: "1773900000" } },
        ],
      },
    }),
  });

  const [, video] = await lib.getModuleActivities({ moduleId: "m1" });

  expect(video).toMatchObject({
    type: "video_embed",
    sourceUrl: "https://t.content-service.brightspace.com/v.mp4?Expires=1773810000",
    sourceUrlExpiry: Temporal.Instant.fromEpochMilliseconds(1773810000 * 1000),
    thumbnailUrl: "https://t.example.com/thumb.png",
    thumbnailUrlExpiry: Temporal.Instant.fromEpochMilliseconds(1773900000 * 1000),
  });
});

test("getModuleActivities points submission and quiz topics at their tool item, and keeps unrecognised topics", async () => {
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({
      "/d2l/api/le/1.100/m1/content/toc": weekToc([
        { ...fileTopic, Identifier: "1", ActivityType: 3, ToolItemId: 55 },
        { ...fileTopic, Identifier: "2", ActivityType: 4, ToolItemId: 66 },
        { ...fileTopic, Identifier: "3", ActivityType: 9 },
      ]),
    }),
  });

  expect(await lib.getModuleActivities({ moduleId: "m1" })).toMatchObject([
    { type: "folder" },
    { type: "submission", id: "1", dropboxId: "55" },
    { type: "quiz", id: "2", quizId: "66" },
    { type: "unknown", id: "3" },
  ]);
});

test("getSubmissionDropboxes returns each dropbox's dates, leaving out the ones it doesn't have", async () => {
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({
      "/d2l/api/le/1.100/m1/dropbox/folders/": [
        {
          ...dropbox,
          DueDate: "2026-03-19T12:00:00.000Z",
          Availability: {
            StartDate: "2026-03-01T00:00:00.000Z",
            EndDate: "2026-03-20T00:00:00.000Z",
            StartDateAvailabilityType: 1,
            EndDateAvailabilityType: 1,
          },
        },
        { ...dropbox, Id: 6, DueDate: null, Availability: null },
      ],
    }),
  });

  expect(await lib.getSubmissionDropboxes({ moduleId: "m1" })).toEqual([
    {
      id: "5",
      name: "Report",
      moduleId: "m1",
      description: "<p>Do it</p>",
      dueAt: Temporal.Instant.from("2026-03-19T12:00:00Z"),
      opensAt: Temporal.Instant.from("2026-03-01T00:00:00Z"),
      closesAt: Temporal.Instant.from("2026-03-20T00:00:00Z"),
    },
    { id: "6", name: "Report", moduleId: "m1", description: "<p>Do it</p>", dueAt: null },
  ]);
});

test("getSubmissions returns the user's submissions to a dropbox", async () => {
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({
      "/d2l/api/le/1.100/m1/dropbox/folders/d1/submissions/": [
        {
          Entity: { DisplayName: "Sam", EntityId: 1, EntityType: "User", Active: true },
          Status: 1,
          Feedback: null,
          CompletionDate: null,
          Submissions: [
            {
              Id: 1,
              SubmittedBy: { Identifier: "1", DisplayName: "Sam" },
              SubmissionDate: "2026-03-11T09:00:00.000Z",
              Comment: { Text: "", Html: "<p>v1</p>" },
              Files: [],
            },
          ],
        },
      ],
    }),
  });

  expect(await lib.getSubmissions({ moduleId: "m1", dropboxId: "d1" })).toEqual([
    { id: "1", dropboxId: "d1", submittedAt: Temporal.Instant.from("2026-03-11T09:00:00Z"), comment: "<p>v1</p>" },
  ]);
});

test("getSubmissions returns nothing when the user hasn't submitted to the dropbox", async () => {
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({ "/d2l/api/le/1.100/m1/dropbox/folders/d1/submissions/": [] }),
  });

  expect(await lib.getSubmissions({ moduleId: "m1", dropboxId: "d1" })).toEqual([]);
});

test("getSubmissions falls back to Brightspace for a closed dropbox, which POLITE refuses with a 403", async () => {
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({
      "/d2l/api/le/1.100/m1/dropbox/folders/d1/submissions/": new Response("", { status: 403 }),
      "/d2l/api/lp/1.64/organization/info": { Identifier: "org-1", Name: "Poly", TimeZone: "UTC" },
      "/old/activities/org-1_2000_d1/usages/m1/users/12345": {
        class: ["root"],
        entities: [
          {
            class: ["assignment-submission-list"],
            links: [
              {
                rel: ["item"],
                href: "https://11111111-1111-4111-8111-111111111111.assignments.api.brightspace.com/submissions/77",
              },
            ],
          },
        ],
      },
      "/submissions/77": {
        class: ["submission"],
        entities: [
          { class: ["submission-date"], properties: { date: "2026-03-12T09:00:00.000Z" } },
          { class: ["submission-comment"], properties: { html: "<p>late</p>" } },
        ],
      },
    }),
  });

  expect(await lib.getSubmissions({ moduleId: "m1", dropboxId: "d1" })).toEqual([
    { id: "77", dropboxId: "d1", submittedAt: Temporal.Instant.from("2026-03-12T09:00:00Z"), comment: "<p>late</p>" },
  ]);
});

test("getSubmissions doesn't fall back to Brightspace when POLITE fails for any other reason", async () => {
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({ "/d2l/api/le/1.100/m1/dropbox/folders/d1/submissions/": new Response("", { status: 500 }) }),
  });

  await expect(lib.getSubmissions({ moduleId: "m1", dropboxId: "d1" })).rejects.toThrow("Received 500");
});

test("getQuizzes follows pages, and accepts a quiz with no start, end or due date", async () => {
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({
      "/d2l/api/le/1.100/m1/quizzes/": {
        Next: "/d2l/api/le/1.100/m1/quizzes/?bookmark=2",
        Objects: [{ ...quiz, Name: "Quiz A" }],
      },
      "/d2l/api/le/1.100/m1/quizzes/?bookmark=2": {
        Next: null,
        Objects: [{ ...quiz, QuizId: 2, Name: "Quiz B", StartDate: null, EndDate: null, DueDate: null }],
      },
    }),
  });

  expect(await lib.getQuizzes({ moduleId: "m1" })).toEqual([
    { id: "1", moduleId: "m1", name: "Quiz A", description: "", dueAt: Temporal.Instant.from("2026-03-21T12:00:00Z") },
    { id: "2", moduleId: "m1", name: "Quiz B", description: "", dueAt: null },
  ]);
});

test("aborting the signal also stops a Brightspace request made after a token refresh", async () => {
  const controller = new AbortController();
  let started!: () => void;
  const inFlight = new Promise<void>((resolve) => (started = resolve));
  const lib = new POLITELib({
    ...credentials,
    signal: controller.signal,
    fetch: async (input, init) => {
      const url = input as URL;
      if (url.pathname === "/d2l/home") return new Response(`<script>localStorage.setItem('XSRF.Token','x');</script>`);
      if (url.pathname === "/d2l/lp/auth/oauth2/token")
        return Response.json({ access_token: validToken, expires_at: 0 });
      started();
      return new Promise((_resolve, reject) =>
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)),
      );
    },
  });

  const request = lib.brightspace.getTopicMedia({ moduleId: "m1", activityId: "a1" });
  await inFlight;
  controller.abort();

  await expect(request).rejects.toThrow("aborted");
});

const tokenEndpoints = {
  "/d2l/home": `<script>localStorage.setItem('XSRF.Token','xsrf');</script>`,
  "/d2l/lp/auth/oauth2/token": { access_token: validToken, expires_at: 0 },
};

const media = { class: [], properties: { src: "https://example.com/v.mp4" } };
const brightspaceEndpoints = { ...tokenEndpoints, "/topics/m/a/media": media };
const getMedia = (lib: POLITELib) => lib.brightspace.getTopicMedia({ moduleId: "m", activityId: "a" });
const tokenRequests = (fetch: { mock: { calls: unknown[][] } }) =>
  fetch.mock.calls.map(([url]) => (url as URL).pathname).filter((path) => path.startsWith("/d2l/"));

test("brightspace uses the given token while it is valid", async () => {
  const fetch = vi.fn(serve(brightspaceEndpoints));
  const lib = new POLITELib({ ...credentials, d2lFetchToken: validToken, fetch });

  await getMedia(lib);

  expect(tokenRequests(fetch)).toEqual([]);
});

test("brightspace fetches a token on first use when none was given", async () => {
  const fetch = vi.fn(serve(brightspaceEndpoints));
  const lib = new POLITELib({ ...credentials, fetch });

  await getMedia(lib);

  expect(tokenRequests(fetch)).toEqual(["/d2l/home", "/d2l/lp/auth/oauth2/token"]);
});

test("concurrent brightspace requests share one token fetch", async () => {
  const fetch = vi.fn(serve(brightspaceEndpoints));
  const lib = new POLITELib({ ...credentials, d2lFetchToken: expiredToken, fetch });

  await Promise.all(Array.from({ length: 5 }, () => getMedia(lib)));

  expect(tokenRequests(fetch)).toEqual(["/d2l/home", "/d2l/lp/auth/oauth2/token"]);
});

const newsItem = {
  Id: 1171733,
  Title: "Submission of ASG 1 and Answers to FAQs",
  Body: { Html: "<p>Due Sunday</p>", Text: "Due Sunday" },
  Attachments: [{ FileId: 50152677, FileName: "FAQ.docx", Size: 1208905 }],
  CreatedBy: 233390,
  CreatedDate: "2026-11-16T04:07:51.830Z",
  EndDate: null,
  IsHidden: false,
  IsPinned: true,
  IsPublished: true,
  LastModifiedBy: 233390,
  LastModifiedDate: "2026-11-16T06:51:18.830Z",
  ShowOnlyInCourseOfferings: false,
  StartDate: "2026-11-16T03:33:00.000Z",
};

test("getModuleAnnouncements maps news items, tolerating a deleted author", async () => {
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({
      "/d2l/api/le/1.100/1044459/news/": [newsItem, { ...newsItem, Id: 1, CreatedBy: null, IsPinned: false }],
    }),
  });

  const expected = {
    id: "1171733",
    moduleId: "1044459",
    title: "Submission of ASG 1 and Answers to FAQs",
    content: "<p>Due Sunday</p>",
    postedAt: Temporal.Instant.from("2026-11-16T03:33:00.000Z"),
    createdAt: Temporal.Instant.from("2026-11-16T04:07:51.830Z"),
    editedAt: Temporal.Instant.from("2026-11-16T06:51:18.830Z"),
    authorUserId: "233390",
    attachments: [
      {
        id: "50152677",
        name: "FAQ.docx",
        size: 1208905,
        url: "https://nplms.polite.edu.sg/d2l/api/le/1.100/1044459/news/1171733/attachments/50152677",
      },
    ],
    pinned: true,
  };

  expect(await lib.getModuleAnnouncements({ moduleId: "1044459" })).toEqual([
    expected,
    {
      ...expected,
      id: "1",
      authorUserId: null,
      pinned: false,
      attachments: [
        {
          ...expected.attachments[0]!,
          url: "https://nplms.polite.edu.sg/d2l/api/le/1.100/1044459/news/1/attachments/50152677",
        },
      ],
    },
  ]);
});

const feedItem = {
  type: "Create",
  published: "2024-05-19T07:47:29.471Z",
  actor: "https://11111111-1111-4111-8111-111111111111.enrollments.api.brightspace.com/enrolled-user/e1",
  id: "https://prd.activityfeed.ap-southeast-1.brightspace.com/api/v1/d2l:orgUnit:468283/article/a1",
  object: {
    type: "Article",
    content: "<p>hi</p>",
    attachment: [
      {
        id: "att-1",
        name: "poster.jpg",
        type: "Document",
        url: [
          {
            href: "https://11111111-1111-4111-8111-111111111111.files.api.brightspace.com/6665_645000_468283/usages/468283?topicId=-1&fileId=cG9zdGVyLmpwZw",
            mediaType: "application/vnd.siren+json",
            rel: ["https://files.api.brightspace.com/rels/files"],
          },
          {
            href: "https://nplms.polite.edu.sg/content/enforced/468283-24S1/poster.jpg",
            mediaType: "image/jpeg",
            rel: ["alternate"],
          },
          {
            href: "https://11111111-1111-4111-8111-111111111111.files.api.brightspace.com/6665_645000_468283/usages/468283/data?fileId=cG9zdGVyLmpwZw",
            mediaType: "image/jpeg",
            rel: ["alternate"],
          },
        ],
      },
    ],
  },
};

test("getModulePosts follows the feed's pagination and extracts the author's enrolled-user id", async () => {
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({
      "/api/v1/d2l:orgUnit:468283/article": {
        type: "OrderedCollectionPage",
        orderedItems: [feedItem],
        next: {
          type: "Link",
          href: "https://prd.activityfeed.ap-southeast-1.brightspace.com/api/v1/d2l:orgUnit:468283/article?from=x&pageSize=10",
        },
      },
      "/api/v1/d2l:orgUnit:468283/article?from=x&pageSize=10": {
        type: "OrderedCollectionPage",
        orderedItems: [
          {
            ...feedItem,
            id: feedItem.id.replace("a1", "a2"),
            object: { type: "Article", content: "<p>hi</p>", updated: "2024-05-20T08:00:00.000Z" },
          },
        ],
      },
    }),
  });

  expect(await lib.getModulePosts({ moduleId: "468283" })).toEqual([
    {
      id: "a1",
      moduleId: "468283",
      content: "<p>hi</p>",
      postedAt: Temporal.Instant.from("2024-05-19T07:47:29.471Z"),
      authorEnrolledUserId: "e1",
      attachments: [
        { id: "att-1", name: "poster.jpg", url: "https://nplms.polite.edu.sg/content/enforced/468283-24S1/poster.jpg" },
      ],
    },
    {
      id: "a2",
      moduleId: "468283",
      content: "<p>hi</p>",
      postedAt: Temporal.Instant.from("2024-05-19T07:47:29.471Z"),
      editedAt: Temporal.Instant.from("2024-05-20T08:00:00.000Z"),
      authorEnrolledUserId: "e1",
      attachments: [],
    },
  ]);
});

test("getModulePosts fails loudly on an attachment without a POLITEMall-hosted link", async () => {
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({
      "/api/v1/d2l:orgUnit:468283/article": {
        type: "OrderedCollectionPage",
        orderedItems: [
          {
            ...feedItem,
            object: {
              ...feedItem.object,
              attachment: [
                {
                  id: "att-1",
                  name: "flyer.png",
                  type: "Document",
                  url: [
                    {
                      href: "https://11111111-1111-4111-8111-111111111111.files.api.brightspace.com/6665_645000_468283/usages/468283/data?fileId=Zmx5ZXIucG5n",
                      mediaType: "image/png",
                      rel: ["alternate"],
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
    }),
  });

  await expect(lib.getModulePosts({ moduleId: "468283" })).rejects.toThrow("no POLITEMall-hosted link");
});

test("getClassList maps the module's members", async () => {
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({
      "/d2l/api/le/1.100/468283/classlist/": [{ Identifier: "34612", DisplayName: "NP, LEE CHIN SENG" }],
    }),
  });

  expect(await lib.getClassList({ moduleId: "468283" })).toEqual([{ id: "34612", name: "NP, LEE CHIN SENG" }]);
});

test("getEnrolledUser resolves the enrolled-user id to a display name", async () => {
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({
      "/enrolled-user/e1": {
        class: ["user", "enrolled"],
        entities: [
          {
            class: ["display", "name"],
            rel: ["https://api.brightspace.com/rels/display-name"],
            properties: { name: "LEE CHIN SENG NP" },
          },
          {
            class: ["first", "name"],
            rel: ["https://api.brightspace.com/rels/first-name"],
            properties: { name: "LEE CHIN SENG" },
          },
        ],
      },
    }),
  });

  expect(await lib.getEnrolledUser({ enrolledUserId: "e1" })).toEqual({ id: "e1", name: "LEE CHIN SENG NP" });
});

test("getModuleAnnouncement scrapes the author name and content off the view page", async () => {
  const viewPage = (header: string, body: string) =>
    `<html><body><h1 class="d2l-page-title">A post</h1><div class="d2l-textblock">${header}</div><d2l-html-block html="${body}"></d2l-html-block></body></html>`;
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({
      "/d2l/le/news/1044459/1171733/view": viewPage(
        "Posted by HEALTH &amp; WELLNESS NP",
        "&lt;p&gt;don&#8217;t &amp; more&lt;/p&gt;",
      ),
      "/d2l/le/news/1044459/608742/view": viewPage("Posted 25 June 2021 11:13 AM", "&lt;p&gt;Old&lt;/p&gt;"),
    }),
  });

  expect(await lib.getModuleAnnouncement({ moduleId: "1044459", announcementId: "1171733" })).toEqual({
    authorName: "HEALTH & WELLNESS NP",
    content: "<p>don’t & more</p>",
  });
  expect(await lib.getModuleAnnouncement({ moduleId: "1044459", announcementId: "608742" })).toEqual({
    authorName: null,
    content: "<p>Old</p>",
  });
});

test("getRecentAnnouncements maps the cross-module feed's news items, skipping other types", async () => {
  const since = Temporal.Instant.from("2026-11-01T00:00:00Z");
  const lib = new POLITELib({
    ...credentials,
    d2lFetchToken: validToken,
    fetch: serve({
      [`/d2l/api/lp/1.64/feed/?since=${encodeURIComponent(since.toString())}`]: [
        {
          Type: "News",
          MessageMetaData: { ApiViewUrl: "/d2l/api/le/1.100/468283/news/1171733" },
          Resource: { ...newsItem, IsPinned: undefined },
        },
        {
          Type: "NotANewsItem",
          MessageMetaData: { ApiViewUrl: "/somewhere/else" },
          Resource: { ...newsItem, IsPinned: undefined },
        },
      ],
    }),
  });

  expect(await lib.getRecentAnnouncements({ since })).toEqual([
    {
      id: "1171733",
      moduleId: "468283",
      title: "Submission of ASG 1 and Answers to FAQs",
      content: "<p>Due Sunday</p>",
      postedAt: Temporal.Instant.from("2026-11-16T03:33:00.000Z"),
      createdAt: Temporal.Instant.from("2026-11-16T04:07:51.830Z"),
      editedAt: Temporal.Instant.from("2026-11-16T06:51:18.830Z"),
      authorUserId: "233390",
      attachments: [
        {
          id: "50152677",
          name: "FAQ.docx",
          size: 1208905,
          url: "https://nplms.polite.edu.sg/d2l/api/le/1.100/468283/news/1171733/attachments/50152677",
        },
      ],
    },
  ]);
});
