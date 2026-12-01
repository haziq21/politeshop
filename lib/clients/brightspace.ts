import type z from "zod";

import { decodeJwt } from "jose";

import { brightspaceTokenClaims } from "../schema/brightspace";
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
  #api: { sequences: SirenFetch; activities: SirenFetch; contentService: SirenFetch; assignments: SirenFetch };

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
    this.#api = this.#createApis({ signal: config.signal, fetch: config.fetch });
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

  /** One fetcher per Brightspace API. Each request gets a valid session first, so an expired token is never sent. */
  #createApis(transport: { signal?: AbortSignal; fetch?: typeof fetch }) {
    const siren =
      (api: string): SirenFetch =>
      async (url) => {
        const { token, tenantId } = await this.#validSession();
        const apiFetch = createFetch({
          baseURL: `https://${tenantId}.${api}.api.brightspace.com`,
          headers: { Authorization: `Bearer ${token}` },
          ...transport,
        });
        return sirenEntity.parse(await (await apiFetch(url)).json());
      };

    return {
      sequences: siren("sequences"),
      activities: siren("activities"),
      contentService: siren("content-service"),
      assignments: siren("assignments"),
    };
  }

  // ── Sequences API (sequences.api.brightspace.com) ────────────────────────────

  /**
   * GET /{moduleId}/activity/{topicId}?filterOnDatesAndDepth=0
   *
   * Fetches a Siren entity representing a single activity (topic) in a module.
   * Used for document-embed activities to discover the preview PDF URL.
   */
  getActivity({ moduleId, topicId }: { moduleId: string; topicId: string | number }): Promise<SirenEntity> {
    return this.#api.sequences(`/${moduleId}/activity/${topicId}?filterOnDatesAndDepth=0`);
  }

  // ── Activities API (activities.api.brightspace.com) ──────────────────────────

  /**
   * GET /old/activities/{orgId}_2000_{dropboxId}/usages/{moduleId}/users/{userId}
   *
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

  // ── Content Service API (content-service.api.brightspace.com) ────────────────

  /**
   * GET /topics/{moduleId}/{activityId}
   *
   * Fetches thumbnail metadata for a ContentService topic (typically a video).
   * The returned entity contains a `thumbnail` sub-entity whose `properties.src`
   * is a time-limited thumbnail image URL.
   */
  getTopicThumbnail({ moduleId, activityId }: { moduleId: string; activityId: string }): Promise<SirenEntity> {
    return this.#api.contentService(`/topics/${moduleId}/${activityId}`);
  }

  /**
   * GET /topics/{moduleId}/{activityId}/media
   *
   * Fetches media metadata for a ContentService topic (typically a video).
   * The returned entity's `properties.src` is a time-limited URL for the
   * video file itself.
   */
  getTopicMedia({ moduleId, activityId }: { moduleId: string; activityId: string }): Promise<SirenEntity> {
    return this.#api.contentService(`/topics/${moduleId}/${activityId}/media`);
  }
}

function parseToken(token: string): Session {
  return { token, ...brightspaceTokenClaims.parse(decodeJwt(token)) };
}
