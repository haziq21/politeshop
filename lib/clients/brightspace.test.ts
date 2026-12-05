import { UnsecuredJWT } from "jose";
import { expect, test, vi } from "vite-plus/test";

import { Brightspace } from "./brightspace";

const token = new UnsecuredJWT({ tenantid: "11111111-1111-4111-8111-111111111111" })
  .setSubject("12345")
  .setExpirationTime("1h")
  .encode();

test("a token whose tenant or user could redirect requests is rejected", () => {
  const forge = (claims: { tenantid: string; sub: string }) =>
    new UnsecuredJWT({ tenantid: claims.tenantid }).setSubject(claims.sub).setExpirationTime("1h").encode();

  expect(() => new Brightspace({ d2lFetchToken: forge({ tenantid: "169.254.169.254/#", sub: "1" }) })).toThrow();
  expect(
    () => new Brightspace({ d2lFetchToken: forge({ tenantid: "11111111-1111-4111-8111-111111111111", sub: "../x" }) }),
  ).toThrow();
  expect(
    () => new Brightspace({ d2lFetchToken: forge({ tenantid: "11111111-1111-4111-8111-111111111111", sub: "abc" }) }),
  ).toThrow();
});

test("it needs a token or a way to get one", () => {
  expect(() => new Brightspace({})).toThrow();
});

const other = new UnsecuredJWT({ tenantid: "22222222-2222-4222-8222-222222222222" })
  .setSubject("67890")
  .setExpirationTime("1h")
  .encode();
const expired = new UnsecuredJWT({ tenantid: "11111111-1111-4111-8111-111111111111" })
  .setSubject("12345")
  .setExpirationTime(1)
  .encode();
const okFetch: typeof fetch = async () => Response.json({ class: [] });

test("a valid token is not refreshed", async () => {
  const refresh = vi.fn(async () => other);
  const brightspace = new Brightspace({ d2lFetchToken: token, refreshD2lFetchToken: refresh, fetch: okFetch });

  await brightspace.getActivity({ moduleId: "m", topicId: 1 });

  expect(refresh).not.toHaveBeenCalled();
});

test("the refreshed token, with its tenant and user, is used from then on", async () => {
  const requests: { url: string; authorization: string | null }[] = [];
  const refresh = vi.fn(async () => other);
  const brightspace = new Brightspace({
    d2lFetchToken: expired,
    refreshD2lFetchToken: refresh,
    fetch: async (url, init) => {
      requests.push({ url: (url as URL).href, authorization: new Headers(init?.headers).get("Authorization") });
      return Response.json({ class: [] });
    },
  });

  await brightspace.getClosedDropboxSubmissions({ orgId: "o", dropboxId: "d", moduleId: "m" });
  await brightspace.getClosedDropboxSubmissions({ orgId: "o", dropboxId: "d", moduleId: "m" });

  expect(refresh).toHaveBeenCalledOnce();
  expect(requests).toEqual(
    Array(2).fill({
      url: "https://22222222-2222-4222-8222-222222222222.activities.api.brightspace.com/old/activities/o_2000_d/usages/m/users/67890",
      authorization: `Bearer ${other}`,
    }),
  );
});

test("concurrent requests share one refresh", async () => {
  const refresh = vi.fn(async () => token);
  const brightspace = new Brightspace({ refreshD2lFetchToken: refresh, fetch: okFetch });

  await Promise.all(Array.from({ length: 5 }, () => brightspace.getTopicMedia({ moduleId: "m", activityId: "a" })));

  expect(refresh).toHaveBeenCalledOnce();
});

test("a failed refresh is retried by the next request", async () => {
  const refresh = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(token);
  const brightspace = new Brightspace({ refreshD2lFetchToken: refresh, fetch: okFetch });

  await expect(brightspace.getActivity({ moduleId: "m", topicId: 1 })).rejects.toThrow("offline");
  await expect(brightspace.getActivity({ moduleId: "m", topicId: 1 })).resolves.toBeDefined();
  expect(refresh).toHaveBeenCalledTimes(2);
});

test("without a way to refresh, a request with an expired token fails clearly", async () => {
  const brightspace = new Brightspace({ d2lFetchToken: expired, fetch: okFetch });

  await expect(brightspace.getActivity({ moduleId: "m", topicId: 1 })).rejects.toThrow("no refreshD2lFetchToken");
});

test("requests are authenticated with the token, and the response is parsed as a Siren entity", async () => {
  const brightspace = new Brightspace({
    d2lFetchToken: token,
    fetch: async (_url, init) =>
      new Headers(init?.headers).get("Authorization") === `Bearer ${token}`
        ? Response.json({ class: ["media"], properties: { src: "https://example.com/v.mp4" } })
        : new Response("", { status: 401 }),
  });

  const media = await brightspace.getTopicMedia({ moduleId: "m", activityId: "a" });

  expect(media.properties).toEqual({ src: "https://example.com/v.mp4" });
});

test("each API is requested from its own host on the tenant", async () => {
  const hosts: string[] = [];
  const brightspace = new Brightspace({
    d2lFetchToken: token,
    fetch: async (url) => {
      hosts.push((url as URL).host);
      return Response.json({ class: [] });
    },
  });

  await brightspace.getActivity({ moduleId: "m", topicId: 1 });
  await brightspace.getClosedDropboxSubmissions({ orgId: "o", dropboxId: "d", moduleId: "m" });
  await brightspace.getTopicThumbnail({ moduleId: "m", activityId: "a" });
  await brightspace.getTopicMedia({ moduleId: "m", activityId: "a" });

  expect(hosts).toEqual([
    "11111111-1111-4111-8111-111111111111.sequences.api.brightspace.com",
    "11111111-1111-4111-8111-111111111111.activities.api.brightspace.com",
    "11111111-1111-4111-8111-111111111111.content-service.api.brightspace.com",
    "11111111-1111-4111-8111-111111111111.content-service.api.brightspace.com",
  ]);
});

test("getSubmissionDetails only sends the token to the tenant's assignments API", async () => {
  const brightspace = new Brightspace({
    d2lFetchToken: token,
    fetch: async (_url, init) =>
      Response.json({ class: [], properties: { authorization: new Headers(init?.headers).get("Authorization") } }),
  });

  const own = await brightspace.getSubmissionDetails({
    href: "https://11111111-1111-4111-8111-111111111111.assignments.api.brightspace.com/submissions/1",
  });
  const elsewhere = await brightspace.getSubmissionDetails({ href: "https://evil.example.com/submissions/1" });
  const otherTenant = await brightspace.getSubmissionDetails({
    href: "https://22222222-2222-4222-8222-222222222222.assignments.api.brightspace.com/submissions/1",
  });

  expect(own.properties?.authorization).toBe(`Bearer ${token}`);
  expect(elsewhere.properties?.authorization).toBeNull();
  expect(otherTenant.properties?.authorization).toBeNull();
});

test("getEnrolledUser resolves a member from the tenant's enrollments API as a Siren entity", async () => {
  const enrolledUser = {
    class: ["user", "enrolled"],
    entities: [
      {
        class: ["display", "name"],
        rel: ["https://api.brightspace.com/rels/display-name"],
        properties: { name: "LEE CHIN SENG NP" },
      },
    ],
    links: [{ rel: ["self"], href: "https://t.enrollments.api.brightspace.com/enrolled-user/e1" }],
  };
  const brightspace = new Brightspace({
    d2lFetchToken: token,
    fetch: async (url, init) =>
      (url as URL).host === "11111111-1111-4111-8111-111111111111.enrollments.api.brightspace.com" &&
      (url as URL).pathname === "/enrolled-user/e1" &&
      new Headers(init?.headers).get("Authorization") === `Bearer ${token}`
        ? Response.json(enrolledUser)
        : new Response("", { status: 404 }),
  });

  const ent = await brightspace.getEnrolledUser({ enrolledUserId: "e1" });

  expect(ent.getChild({ rel: "https://api.brightspace.com/rels/display-name" }).properties?.name).toBe(
    "LEE CHIN SENG NP",
  );
});

test("getActivityFeedPage reads the Activity Feed API on its regional host", async () => {
  const page = {
    type: "OrderedCollectionPage",
    orderedItems: [
      {
        type: "Create",
        published: "2024-05-19T07:47:29.471Z",
        actor: "https://t.enrollments.api.brightspace.com/enrolled-user/e1",
        id: "https://prd.activityfeed.ap-southeast-1.brightspace.com/api/v1/d2l:orgUnit:m/article/a1",
        object: { type: "Article", content: "<p>hi</p>" },
      },
    ],
  };
  const urls: string[] = [];
  const brightspace = new Brightspace({
    d2lFetchToken: token,
    fetch: async (url, init) => {
      urls.push((url as URL).href);
      return urls.length === 1 &&
        (url as URL).href === "https://prd.activityfeed.ap-southeast-1.brightspace.com/api/v1/d2l:orgUnit:m/article" &&
        new Headers(init?.headers).get("Authorization") === `Bearer ${token}`
        ? Response.json({
            ...page,
            next: {
              type: "Link",
              href: "https://prd.activityfeed.ap-southeast-1.brightspace.com/api/v1/d2l:orgUnit:m/article?from=x",
            },
          })
        : urls.length === 2 &&
            (url as URL).href ===
              "https://prd.activityfeed.ap-southeast-1.brightspace.com/api/v1/d2l:orgUnit:m/article?from=x"
          ? Response.json(page)
          : new Response("", { status: 404 });
    },
  });

  const first = await brightspace.getActivityFeedPage({ moduleId: "m" });
  const second = await brightspace.getActivityFeedPage({ next: first.next!.href });

  expect(first.orderedItems).toHaveLength(1);
  expect(first.orderedItems[0]!.object.content).toBe("<p>hi</p>");
  expect(second.orderedItems).toHaveLength(1);
  expect(() => brightspace.getActivityFeedPage({})).toThrow("needs a moduleId or a next");
  expect(urls).toEqual([
    "https://prd.activityfeed.ap-southeast-1.brightspace.com/api/v1/d2l:orgUnit:m/article",
    "https://prd.activityfeed.ap-southeast-1.brightspace.com/api/v1/d2l:orgUnit:m/article?from=x",
  ]);
});
