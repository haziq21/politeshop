import { expect, test } from "vite-plus/test";

import { POLITE } from "./polite";

const credentials = { d2lSessionVal: "sess", d2lSecureSessionVal: "secure", domain: "nplms" };
const whoAmI = { Identifier: "1", FirstName: "Sam", LastName: "Tan", UniqueName: "s", ProfileIdentifier: "p" };

test("requests are authenticated with both session cookies", async () => {
  const polite = new POLITE({
    ...credentials,
    fetch: async (_url, init) =>
      new Headers(init?.headers).get("Cookie") === "d2lSessionVal=sess; d2lSecureSessionVal=secure"
        ? Response.json(whoAmI)
        : new Response("", { status: 401 }),
  });

  await expect(polite.whoAmI()).resolves.toMatchObject({ Identifier: "1" });
});

test("getMyEnrollments sends a bookmark containing spaces and & unmangled", async () => {
  const polite = new POLITE({
    ...credentials,
    fetch: async (url) =>
      (url as URL).searchParams.get("bookmark") === "a b&c"
        ? Response.json({ PagingInfo: { Bookmark: "", HasMoreItems: false }, Items: [] })
        : new Response("", { status: 400 }),
  });

  await expect(polite.getMyEnrollments({ bookmark: "a b&c" })).resolves.toMatchObject({ Items: [] });
});

test("getNewFetchToken exchanges the homepage's XSRF token for a Brightspace token", async () => {
  const polite = new POLITE({
    ...credentials,
    fetch: async (url, init) => {
      if ((url as URL).pathname === "/d2l/home") {
        return new Response(`<script>localStorage.setItem('XSRF.Token','xsrf-abc');</script>`);
      }
      return new Headers(init?.headers).get("X-Csrf-Token") === "xsrf-abc"
        ? Response.json({ access_token: "jwt", expires_at: 123 })
        : new Response("", { status: 403 });
    },
  });

  expect(await polite.getNewFetchToken()).toEqual({ access_token: "jwt", expires_at: 123 });
});

test("getNewFetchToken fails clearly when the homepage has no XSRF token", async () => {
  const polite = new POLITE({ ...credentials, fetch: async () => new Response("<html>Please sign in</html>") });

  await expect(polite.getNewFetchToken()).rejects.toThrow("No XSRF token found in homepage");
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
  IsPinned: false,
  IsPublished: true,
  LastModifiedBy: null,
  LastModifiedDate: null,
  StartDate: "2026-11-16T03:33:00.000Z",
};

test("getNews parses a module's announcements", async () => {
  const polite = new POLITE({
    ...credentials,
    fetch: async (url) =>
      (url as URL).pathname === "/d2l/api/le/1.100/1044459/news/"
        ? Response.json([newsItem])
        : new Response("", { status: 404 }),
  });

  expect(await polite.getNews({ moduleId: "1044459" })).toEqual([
    {
      ...newsItem,
      StartDate: Temporal.Instant.from("2026-11-16T03:33:00Z"),
      CreatedDate: Temporal.Instant.from("2026-11-16T04:07:51.830Z"),
    },
  ]);
});

test("getClassList parses the module's members", async () => {
  const polite = new POLITE({
    ...credentials,
    fetch: async (url) =>
      (url as URL).pathname === "/d2l/api/le/1.100/468283/classlist/"
        ? Response.json([{ Identifier: "34612", DisplayName: "NP, LEE CHIN SENG" }])
        : new Response("", { status: 404 }),
  });

  expect(await polite.getClassList({ moduleId: "468283" })).toEqual([
    { Identifier: "34612", DisplayName: "NP, LEE CHIN SENG" },
  ]);
});

test("getFeed requests feed items published after `since`", async () => {
  const since = Temporal.Instant.from("2026-11-01T00:00:00Z");
  const polite = new POLITE({
    ...credentials,
    fetch: async (url) =>
      `${(url as URL).pathname}${(url as URL).search}` ===
      `/d2l/api/lp/1.64/feed/?since=${encodeURIComponent(since.toString())}`
        ? Response.json([
            {
              Type: "News",
              MessageMetaData: { ApiViewUrl: "/d2l/api/le/1.100/468283/news/1171733" },
              Resource: { ...newsItem },
            },
          ])
        : new Response("", { status: 404 }),
  });

  expect(await polite.getFeed({ since })).toHaveLength(1);
});

test("fetch doesn't send the session cookies to another host", async () => {
  const polite = new POLITE({
    ...credentials,
    fetch: async (_url, init) => new Response(new Headers(init?.headers).get("Cookie") ?? "no cookie"),
  });

  expect(await (await polite.fetch("https://evil.example.com/page.html")).text()).toBe("no cookie");
});

test("aborting the signal cancels in-flight requests", async () => {
  const controller = new AbortController();
  const polite = new POLITE({
    ...credentials,
    signal: controller.signal,
    fetch: (_url, init) =>
      new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason))),
  });

  const request = polite.whoAmI();
  controller.abort();

  await expect(request).rejects.toThrow("aborted");
});
