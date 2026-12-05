import { decode } from "html-entities";
import { z } from "zod";

import type { TocModule, TocTopic, NewsItem } from "../schema/polite";
import type {
  AnyActivity,
  FolderActivity,
  Module,
  Institution,
  Quiz,
  Semester,
  SubmissionDropbox,
  User,
  Submission,
  Announcement,
  FeedPost,
} from "../types";

import { HTTPError } from "../errors";
import { SirenEntity } from "../schema/siren";
import { instant } from "../schema/temporal";
import { chunk } from "../utils/array";
import { getUrlExpiry, lastPathComponent } from "../utils/url";
import { Brightspace } from "./brightspace";
import { LE_VERSION, POLITE } from "./polite";

/**
 * High-level POLITEMall client.
 *
 * Composes {@link POLITE} (for `*.polite.edu.sg` APIs) and {@link Brightspace}
 * (for `*.api.brightspace.com` APIs) into a single, convenient interface.
 *
 * Both lower-level clients are accessible so callers can reach endpoints not
 * covered by the high-level methods.
 */
export class POLITELib {
  /** Client for `*.polite.edu.sg` APIs. */
  readonly polite: POLITE;

  readonly brightspace: Brightspace;

  constructor(config: {
    /** `d2lSessionVal` cookie value. */
    d2lSessionVal: string;
    /** `d2lSecureSessionVal` cookie value. */
    d2lSecureSessionVal: string;
    /** Subdomain of the POLITEMall site (e.g. `"nplms"`). */
    domain: string;
    /**
     * Brightspace JWT found in localStorage. If not provided,
     * it will be fetched automatically the first time it is needed.
     */
    d2lFetchToken?: string;
    /** Aborts all requests made through this client, including the Brightspace client's. */
    signal?: AbortSignal;
    fetch?: typeof fetch;
  }) {
    const transport = { signal: config.signal, fetch: config.fetch };
    this.polite = new POLITE({
      d2lSessionVal: config.d2lSessionVal,
      d2lSecureSessionVal: config.d2lSecureSessionVal,
      domain: config.domain,
      ...transport,
    });
    this.brightspace = new Brightspace({
      d2lFetchToken: config.d2lFetchToken,
      refreshD2lFetchToken: () => this.polite.getNewFetchToken().then(({ access_token }) => access_token),
      ...transport,
    });
  }

  /** Fetch the user's ID and display name. */
  async getUser(): Promise<User> {
    const data = await this.polite.whoAmI();
    return { id: data.Identifier, name: data.FirstName };
  }

  /** Fetch information about the educational institution the user is in. */
  async getInstitution(): Promise<Institution> {
    const data = await this.polite.getOrganizationInfo();
    return {
      id: data.Identifier,
      name: data.Name,
    };
  }

  /**
   * Return the URL of an institution's or module's image.
   */
  getImageUrl(entityId: string, dim: { width: number; height: number }): string {
    return this.polite.getImageUrl(entityId, dim);
  }

  /**
   * Fetch the modules the user is enrolled in.
   */
  async getModules(): Promise<Module[]> {
    const modules: Module[] = [];
    let bookmark: string | undefined;

    do {
      const page = await this.polite.getMyEnrollments({ bookmark });

      // Modules ("course offerings") are those with OrgUnit.Type.Id === 3
      modules.push(
        ...page.Items.filter((item) => item.OrgUnit.Type.Id === 3).map((item) => ({
          id: item.OrgUnit.Id.toString(),
          name: item.OrgUnit.Name,
          code: item.OrgUnit.Code ?? "",
        })),
      );

      bookmark = page.PagingInfo.HasMoreItems ? page.PagingInfo.Bookmark : undefined;
    } while (bookmark !== undefined);

    return modules;
  }

  /**
   * Return the semester of each of the given modules. The semester at each index
   * corresponds to the module at the same index (i.e. `moduleIds[i]`'s semester is
   * `semesters[i]`), so a semester shared by several modules appears several times.
   */
  async getSemesters(moduleIds: string[]): Promise<Semester[]> {
    // Fetch batches of parentOrgUnits in parallel
    // (they contain semester information)
    return await Promise.all(
      chunk(moduleIds, 25).map((c) => {
        const csv = c.join(",");
        return this.polite.getParentOrgUnits({ orgUnitIdsCSV: csv });
      }),
    ).then((c) =>
      c.flat().map((o) => ({
        id: o.Semester.Identifier,
        name: o.Semester.Name.trim(),
      })),
    );
  }

  /**
   * Fetch a module's activities, folders included, as a flat list. Each activity names its folder
   * in `parentId` (`null` for top-level folders), and a folder always comes before its children.
   *
   * Retrieves the table of contents then recursively parses every folder and
   * topic, making additional requests as needed to resolve activity details.
   */
  async getModuleActivities({ moduleId }: { moduleId: string }): Promise<AnyActivity[]> {
    const toc = await this.polite.getModuleToc({ moduleId });

    const parsed = await Promise.all(
      toc.Modules.map((m: TocModule) => this.#parseFolderActivity({ folder: m, moduleId, parentId: null })),
    );
    return parsed.flat();
  }

  /**
   * Parse a Brightspace "Module" (what POLITELib calls a folder activity)
   * and all of its descendants recursively, folder first.
   *
   * This may issue additional network requests for nested folders and topics.
   */
  async #parseFolderActivity({
    folder,
    moduleId,
    parentId,
  }: {
    folder: TocModule;
    moduleId: string;
    parentId: string | null;
  }): Promise<AnyActivity[]> {
    const folderId = folder.ModuleId.toString();

    // Parse activities and sub-folders in parallel.
    const [activities, folders] = await Promise.all([
      Promise.all(
        folder.Topics.filter((t: TocTopic) => !t.IsBroken).map((t: TocTopic) =>
          this.#parseActivity({ activity: t, moduleId, parentId: folderId }),
        ),
      ),
      Promise.all(
        folder.Modules.map((m: TocModule) => this.#parseFolderActivity({ folder: m, moduleId, parentId: folderId })),
      ),
    ]);

    const self: FolderActivity = {
      type: "folder",
      id: folderId,
      name: folder.Title,
      description: folder.Description.Html,
      sortOrder: folder.SortOrder,
      parentId,
    };
    return [self, ...activities, ...folders.flat()];
  }

  /**
   * Parse a Brightspace "Topic" (what POLITELib calls an activity).
   *
   * This may issue additional network requests to the POLITE or Brightspace
   * APIs depending on the activity type.
   *
   * @throws if `activity.IsBroken` is `true`.
   */
  async #parseActivity({
    activity,
    moduleId,
    parentId,
  }: {
    activity: TocTopic;
    moduleId: string;
    parentId: string;
  }): Promise<AnyActivity> {
    if (activity.IsBroken) throw new Error("parseActivity() cannot handle broken activities");

    const base = {
      id: activity.Identifier,
      name: activity.Title,
      sortOrder: activity.SortOrder,
      parentId,
    };

    if (activity.ActivityType === 1 && activity.TypeIdentifier === "File" && activity.Url.endsWith(".html")) {
      const content = await (await this.polite.fetch(activity.Url)).text();
      return { ...base, type: "html", content };
    }

    if (activity.ActivityType === 1 && activity.TypeIdentifier === "File") {
      const activityEnt = await this.brightspace.getActivity({
        moduleId,
        topicId: activity.TopicId,
      });

      const fileActivityEnt = activityEnt.getChild({ class: "file-activity" });
      const fileEnt = fileActivityEnt.getChild({ class: "file" });
      const previewUrl = fileEnt.findLink({ class: "d2l-converted-doc" })?.href;
      const previewUrlExpiry = previewUrl ? getUrlExpiry(previewUrl) : undefined;

      return {
        ...base,
        type: "doc_embed",
        sourceUrl: new URL(activity.Url, this.polite.baseUrl).href,
        previewUrl,
        previewUrlExpiry,
      };
    }

    if (activity.ActivityType === 1 && activity.TypeIdentifier === "ContentService") {
      const [source, thumbnail] = await Promise.all([
        this.#getContentServiceMediaUrl({
          moduleId,
          activityId: activity.Identifier,
        }),
        this.#getContentServiceThumbnailUrl({
          moduleId,
          activityId: activity.Identifier,
        }),
      ]);

      return {
        ...base,
        type: "video_embed",
        sourceUrl: source.url,
        sourceUrlExpiry: source.urlExpiry,
        thumbnailUrl: thumbnail.url,
        thumbnailUrlExpiry: thumbnail.urlExpiry,
      };
    }

    if (activity.ActivityType === 2) {
      return { ...base, type: "web_embed", url: activity.Url };
    }

    if (activity.ActivityType === 3) {
      if (!activity.ToolItemId) throw new Error("Missing ToolItemId in submission activity");
      return {
        ...base,
        type: "submission",
        dropboxId: activity.ToolItemId.toString(),
      };
    }

    if (activity.ActivityType === 4) {
      if (!activity.ToolItemId) throw new Error("Missing ToolItemId in quiz activity");
      return { ...base, type: "quiz", quizId: activity.ToolItemId.toString() };
    }

    return { ...base, type: "unknown" };
  }

  /** Fetch all submission dropbox folders in a module. */
  async getSubmissionDropboxes({ moduleId }: { moduleId: string }): Promise<SubmissionDropbox[]> {
    const data = await this.polite.getDropboxFolders({ moduleId });
    return data.map((d) => ({
      id: d.Id.toString(),
      name: d.Name,
      moduleId,
      description: d.CustomInstructions.Html,
      dueAt: d.DueDate,
      opensAt: d.Availability?.StartDate,
      closesAt: d.Availability?.EndDate,
    }));
  }

  /**
   * Fetch the authenticated user's submissions for a given dropbox.
   *
   * Two strategies are attempted in order:
   *
   * 1. **POLITE API** — A single request returns all submissions. This is the
   *    preferred path but returns HTTP 403 for dropboxes whose availability
   *    window has closed.
   * 2. **Brightspace Activities API** — Used as a fallback when the POLITE API
   *    fails. Requires one additional request per submission. If `organizationId`
   *    is not provided, it is fetched automatically via {@link getInstitution}.
   *
   * @param params.moduleId - The module (course offering) ID.
   * @param params.dropboxId - The dropbox folder ID.
   * @param params.organizationId - The organisation ID, used by the Brightspace
   *   Activities API path. If omitted and the fallback is needed, it is fetched
   *   automatically via {@link getInstitution}.
   */
  async getSubmissions({
    moduleId,
    dropboxId,
    organizationId,
  }: {
    moduleId: string;
    dropboxId: string;
    organizationId?: string;
  }): Promise<Submission[]> {
    // Try POLITE API first
    try {
      const data = await this.polite.getDropboxSubmissions({
        moduleId,
        dropboxId,
      });
      if (data.length === 0) return [];

      return data[0]!.Submissions.map((sub) => ({
        id: sub.Id.toString(),
        dropboxId,
        submittedAt: sub.SubmissionDate,
        comment: sub.Comment.Html,
      }));
    } catch (error) {
      if (!(error instanceof HTTPError && error.status === 403)) throw error;
    }

    // POLITE refuses a closed dropbox with a 403, so try the Brightspace API instead

    const bs = this.brightspace;
    const ent = await bs.getClosedDropboxSubmissions({
      orgId: organizationId ?? (await this.getInstitution()).id,
      dropboxId,
      moduleId,
    });
    const submissionLinks = ent.getChild({ class: "assignment-submission-list" }).links;
    if (!submissionLinks) return [];

    return Promise.all(
      submissionLinks.map(async (link) => {
        const submissionEnt = await bs.getSubmissionDetails({
          href: link.href,
        });
        return {
          id: lastPathComponent(link.href),
          dropboxId,
          ...this.#parseSubmissionDetails(submissionEnt),
        };
      }),
    );
  }

  #parseSubmissionDetails(ent: SirenEntity): {
    submittedAt: Temporal.Instant;
    comment?: string;
  } {
    const submittedAt = instant.parse(ent.findChild({ class: "submission-date" })?.properties?.date);

    const comment = z
      .string()
      .optional()
      .parse(ent.findChild({ class: "submission-comment" })?.properties?.html);

    return {
      submittedAt,
      comment,
    };
  }

  /**
   * Fetch all quizzes in a module.
   */
  async getQuizzes({ moduleId }: { moduleId: string }): Promise<Quiz[]> {
    const quizzes: Quiz[] = [];
    let nextUrl: string | null = `/d2l/api/le/${LE_VERSION}/${moduleId}/quizzes/`;

    do {
      const page = await this.polite.getQuizzesPage({ url: nextUrl });
      nextUrl = page.Next;

      quizzes.push(
        ...page.Objects.map((d) => ({
          id: d.QuizId.toString(),
          moduleId,
          name: d.Name,
          description: d.Description.Text.Html,
          dueAt: d.DueDate,
        })),
      );
    } while (nextUrl);

    return quizzes;
  }

  /**
   * Fetch all announcements of a module.
   *
   * {@link getClassList} maps `authorUserId` to a name; authors no longer in the
   * classlist may need {@link getModuleAnnouncement}.
   */
  async getModuleAnnouncements({ moduleId }: { moduleId: string }): Promise<Announcement[]> {
    const items = await this.polite.getNews({ moduleId });
    return items.map((item) => this.#toAnnouncement(item, moduleId));
  }

  /**
   * Fetch one announcement's HTML content and author name, scraped from its
   * server-rendered view page.
   *
   * Works for authors no longer in {@link getClassList}; `authorName` is `null`
   * when the page doesn't name the author.
   */
  async getModuleAnnouncement({
    moduleId,
    announcementId,
  }: {
    moduleId: string;
    announcementId: string;
  }): Promise<{ authorName: string | null; content: string | null }> {
    const html = await (await this.polite.fetch(`/d2l/le/news/${moduleId}/${announcementId}/view`)).text();
    const authorName = html.match(/Posted by\s+([^<]+?)\s*</)?.[1] ?? null;
    const content = html.match(/<d2l-html-block html="([^"]*)"/)?.[1] ?? null;
    return {
      authorName: authorName === null ? null : decode(authorName),
      content: content === null ? null : decode(content),
    };
  }

  /**
   * Fetch a module's activity feed posts ("latest posts"), following the feed's
   * pagination.
   *
   * {@link getEnrolledUser} resolves `authorEnrolledUserId` to a name.
   */
  async getModulePosts({ moduleId }: { moduleId: string }): Promise<FeedPost[]> {
    const posts: FeedPost[] = [];
    let next: string | undefined;

    do {
      const page = await this.brightspace.getActivityFeedPage(next ? { next } : { moduleId });
      posts.push(
        ...page.orderedItems.map((item) => {
          const politeAttachmentUrl = (links: { href: string; rel?: string[] }[]) => {
            const url = links.find((l) => l.rel?.includes("alternate") && l.href.startsWith(this.polite.baseUrl))?.href;
            if (!url) throw new Error("Post attachment has no POLITEMall-hosted link");
            return url;
          };
          return {
            id: lastPathComponent(item.id),
            moduleId,
            content: item.object.content,
            postedAt: item.published,
            editedAt: item.object.updated,
            authorEnrolledUserId: lastPathComponent(item.actor),
            attachments: (item.object.attachment ?? []).map((a) => ({
              id: a.id,
              name: a.name,
              url: politeAttachmentUrl(a.url),
            })),
          };
        }),
      );
      next = page.next?.href;
    } while (next);
    return posts;
  }

  /** Fetch all of a module's members, e.g. to map announcement author IDs to names. */
  async getClassList({ moduleId }: { moduleId: string }): Promise<User[]> {
    const members = await this.polite.getClassList({ moduleId });
    return members.map((m) => ({ id: m.Identifier, name: m.DisplayName }));
  }

  /** Resolve an enrolled-user ID to a display name. */
  async getEnrolledUser({ enrolledUserId }: { enrolledUserId: string }): Promise<User> {
    const ent = await this.brightspace.getEnrolledUser({ enrolledUserId });
    const name = z
      .string()
      .parse(ent.getChild({ rel: "https://api.brightspace.com/rels/display-name" }).properties?.name);
    return { id: enrolledUserId, name };
  }

  /**
   * Fetch announcements published after `since`, across all modules, in one
   * request.
   *
   * The feed service only retains recent items (~90 days), so this complements
   * {@link getModuleAnnouncements} rather than replacing it.
   */
  async getRecentAnnouncements({ since }: { since: Temporal.Instant }): Promise<Announcement[]> {
    const items = await this.polite.getFeed({ since });
    return items.flatMap((item) => {
      if (item.Type !== "News") return [];
      const moduleId = item.MessageMetaData.ApiViewUrl.match(/\/d2l\/api\/le\/[\d.]+\/(?<id>\d+)\/news\//)?.groups?.id;
      return moduleId ? [this.#toAnnouncement(item.Resource, moduleId)] : [];
    });
  }

  #toAnnouncement(item: NewsItem, moduleId: string): Announcement {
    return {
      id: item.Id.toString(),
      moduleId,
      title: item.Title,
      content: item.Body.Html,
      postedAt: item.StartDate,
      createdAt: item.CreatedDate,
      editedAt: item.LastModifiedDate,
      authorUserId: item.CreatedBy?.toString() ?? null,
      attachments: item.Attachments.map((a) => ({
        id: a.FileId.toString(),
        name: a.FileName,
        size: a.Size,
        url: `${this.polite.baseUrl}/d2l/api/le/${LE_VERSION}/${moduleId}/news/${item.Id}/attachments/${a.FileId}`,
      })),
      ...(item.IsPinned === undefined ? {} : { pinned: item.IsPinned }),
    };
  }

  async #getContentServiceThumbnailUrl({
    moduleId,
    activityId,
  }: {
    moduleId: string;
    activityId: string;
  }): Promise<{ url: string; urlExpiry: Temporal.Instant | undefined }> {
    const ent = await this.brightspace.getTopicThumbnail({
      moduleId,
      activityId,
    });

    const thumbnailProps = z
      .object({ src: z.string(), expires: z.coerce.number().optional() })
      .parse(ent.findChild({ class: "thumbnail" })?.properties);

    const { src: url } = thumbnailProps;
    // The Content Service exposes the expiry as a Unix timestamp in `expires`.
    const urlExpiry: Temporal.Instant | undefined = thumbnailProps.expires
      ? Temporal.Instant.fromEpochMilliseconds(thumbnailProps.expires * 1000)
      : getUrlExpiry(url);

    return { url, urlExpiry };
  }

  async #getContentServiceMediaUrl({
    moduleId,
    activityId,
  }: {
    moduleId: string;
    activityId: string;
  }): Promise<{ url: string; urlExpiry: Temporal.Instant | undefined }> {
    const ent = await this.brightspace.getTopicMedia({
      moduleId,
      activityId,
    });

    const { src: url } = z.object({ src: z.string() }).parse(ent.properties);

    return { url, urlExpiry: getUrlExpiry(url) };
  }
}
