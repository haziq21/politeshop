import z from "zod";

import { instant } from "./temporal";

export const brightspaceTokenClaims = z
  .object({
    tenantid: z.string().uuid(),
    sub: z.string().regex(/^\d+$/),
    exp: z.number(),
  })
  .transform(({ tenantid, sub, exp }) => ({
    tenantId: tenantid,
    userId: sub,
    expiry: Temporal.Instant.fromEpochMilliseconds(exp * 1000),
  }));

/** A post in a module's Activity Feed (an "Article" in the API's terms). */
export const activityFeedArticle = z.object({
  /** Absolute URL of the article; its last path segment identifies the post. */
  id: z.string(),
  type: z.string(),
  published: instant,
  /** Absolute `enrolled-user` URL of the post's author, whose last path segment is the author ID. */
  actor: z.string(),
  object: z.object({
    type: z.string(),
    /** HTML content of the post. */
    content: z.string(),
    updated: instant.optional(),
    attachment: z
      .array(
        z.object({
          id: z.string(),
          name: z.string(),
          type: z.string(),
          url: z.array(
            z.object({
              href: z.string(),
              mediaType: z.string(),
              rel: z.string().array(),
            }),
          ),
        }),
      )
      .optional(),
  }),
});

/** One page of a module's Activity Feed. */
export const activityFeedPage = z.object({
  orderedItems: activityFeedArticle.array(),
  /** The next page, when there is one. Its `href` is an absolute URL. */
  next: z.object({ href: z.string() }).optional(),
});

export type ActivityFeedPage = z.infer<typeof activityFeedPage>;
