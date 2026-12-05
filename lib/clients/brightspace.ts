import type z from "zod";

import { decodeJwt } from "jose";

import { brightspaceTokenClaims, activityFeedPage, type ActivityFeedPage } from "../schema/brightspace";
import { sirenEntity, type SirenEntity } from "../schema/siren";
import { createFetch } from "../utils/fetch";

/** Fetches a path or URL from one Brightspace API, and returns the Siren entity it responds with. */
type SirenFetch = (url: string) => Promise<SirenEntity>;

type Session = { token: string } & z.infer<typeof brightspaceTokenClaims>;

/**
 * Client for `*.api.brightspace.com`.
 */
export class Brightspace {
  #session: Session | null = null;
  #pendingRefresh: Promise<Session> | null = null;
  #refreshToken: () => Promise<string>;
  #transport: { signal?: AbortSignal; fetch?: typeof fetch };
  #api: {
    sequences: SirenFetch;
    activities: SirenFetch;
    contentService: SirenFetch;
    assignments: SirenFetch;
    enrollments: SirenFetch;
    activityFeed: (url: string) => Promise<ActivityFeedPage>;
  };

  /** At least one of `d2lFetchToken` and `refreshD2lFetchToken` is needed. */
  constructor(config: {
    /** Short-lived JWT for Brightspace API authentication. */
    d2lFetchToken?: string;
    /** Returns a new `d2lFetchToken`. Called when a request needs the token and it is missing or expired. */
    refreshD2lFetchToken?: () => Promise<string>;
    signal?: AbortSignal;
    fetch?: typeof fetch;
  }) {
    if (config.d2lFetchToken === undefined && config.refreshD2lFetchToken === undefined) {
      throw new Error("Brightspace needs a d2lFetchToken or a refreshD2lFetchToken");
    }
    if (config.d2lFetchToken !== undefined) this.#session = parseToken(config.d2lFetchToken);
    this.#refreshToken =
      config.refreshD2lFetchToken ??
      (async () => {
        throw new Error("The d2lFetchToken has expired and no refreshD2lFetchToken was given");
      });
    this.#transport = { signal: config.signal, fetch: config.fetch };
    this.#api = this.#createApis();
  }

  /** The session, with its token refreshed first if it has expired. Concurrent callers share one refresh. */
  async #validSession(): Promise<Session> {
    if (this.#session && Temporal.Instant.compare(this.#session.expiry, Temporal.Now.instant()) > 0) {
      return this.#session;
    }
    return (this.#pendingRefresh ??= this.#refreshToken()
      .then((token) => (this.#session = parseToken(token)))
      .finally(() => (this.#pendingRefresh = null)));
  }

  /**
   * A `fetch` for one Brightspace API, which resolves a valid session per request so an expired
   * token is never sent.
   */
  #createAuthenticatedFetch(baseUrl: string | ((session: Session) => string)): typeof fetch {
    return async (input, init) => {
      const session = await this.#validSession();
      const apiFetch = createFetch({
        baseUrl: typeof baseUrl === "function" ? baseUrl(session) : baseUrl,
        headers: { Authorization: `Bearer ${session.token}` },
        ...this.#transport,
      });
      return apiFetch(input, init);
    };
  }

  /** One fetcher per Brightspace API. */
  #createApis() {
    const siren = (api: string): SirenFetch => {
      const apiFetch = this.#createAuthenticatedFetch(
        (session) => `https://${session.tenantId}.${api}.api.brightspace.com`,
      );
      return async (url) => sirenEntity.parse(await (await apiFetch(url)).json());
    };

    const activityFeedFetch = this.#createAuthenticatedFetch("https://prd.activityfeed.ap-southeast-1.brightspace.com");
    const activityFeed = async (url: string): Promise<ActivityFeedPage> =>
      activityFeedPage.parse(await (await activityFeedFetch(url)).json());

    return {
      sequences: siren("sequences"),
      activities: siren("activities"),
      contentService: siren("content-service"),
      assignments: siren("assignments"),
      enrollments: siren("enrollments"),
      activityFeed,
    };
  }

  /**
   * Fetches a Siren entity representing a single activity (topic) in a module.
   * Used for document-embed activities to discover the preview PDF URL.
   */
  getActivity({ moduleId, topicId }: { moduleId: string; topicId: string | number }): Promise<SirenEntity> {
    return this.#api.sequences(`/${moduleId}/activity/${topicId}?filterOnDatesAndDepth=0`);
  }

  /**
   * Fetches submission information for a dropbox that is **closed** (past its
   * availability end date). The POLITE API returns HTTP 403 for closed
   * dropboxes, so this endpoint is used as a fallback.
   *
   * The constant `2000` in the path is the tool ID for dropbox activities.
   */
  async getClosedDropboxSubmissions({
    orgId,
    dropboxId,
    moduleId,
  }: {
    orgId: string;
    dropboxId: string;
    moduleId: string;
  }): Promise<SirenEntity> {
    const userId = (await this.#validSession()).userId;
    return this.#api.activities(`/old/activities/${orgId}_2000_${dropboxId}/usages/${moduleId}/users/${userId}`);
  }

  /**
   * Fetch a submission entity from an **absolute** Brightspace URL.
   *
   * The href values surfaced by {@link getClosedDropboxSubmissions} point to
   * the tenant's `assignments.api.brightspace.com` host. Pass them here
   * directly without modification.
   */
  getSubmissionDetails({ href }: { href: string }): Promise<SirenEntity> {
    return this.#api.assignments(href);
  }

  /** Fetch a module member by their enrolled-user ID. */
  getEnrolledUser({ enrolledUserId }: { enrolledUserId: string }): Promise<SirenEntity> {
    return this.#api.enrollments(`/enrolled-user/${enrolledUserId}`);
  }

  /**
   * Fetches thumbnail metadata for a ContentService topic (typically a video).
   * The returned entity contains a `thumbnail` sub-entity whose `properties.src`
   * is a time-limited thumbnail image URL.
   */
  getTopicThumbnail({ moduleId, activityId }: { moduleId: string; activityId: string }): Promise<SirenEntity> {
    return this.#api.contentService(`/topics/${moduleId}/${activityId}`);
  }

  /**
   * Fetches media metadata for a ContentService topic (typically a video).
   * The returned entity's `properties.src` is a time-limited URL for the
   * video file itself.
   */
  getTopicMedia({ moduleId, activityId }: { moduleId: string; activityId: string }): Promise<SirenEntity> {
    return this.#api.contentService(`/topics/${moduleId}/${activityId}/media`);
  }

  /**
   * Fetch one page of a module's activity feed.
   *
   * The first page is built from `moduleId`; pass the previous page's
   * `next.href` as `next` for subsequent pages.
   */
  getActivityFeedPage({ moduleId, next }: { moduleId?: string; next?: string }): Promise<ActivityFeedPage> {
    if (moduleId === undefined && next === undefined) {
      throw new Error("getActivityFeedPage needs a moduleId or a next");
    }
    return this.#api.activityFeed(next ?? `/api/v1/d2l:orgUnit:${moduleId}/article`);
  }
}

function parseToken(token: string): Session {
  return { token, ...brightspaceTokenClaims.parse(decodeJwt(token)) };
}
