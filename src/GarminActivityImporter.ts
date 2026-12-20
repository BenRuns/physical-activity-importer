import type { Activity } from "./Activity";
import type { CalorieProfile } from "./Calories";
import { type FitImportResult, FitImporter } from "./FitImporter";
import {
  type GarminActivitySummary,
  type GarminApi,
  GarminRateLimitError,
} from "./GarminApi";

const PER_PAGE = 50;
// With no previous import, only the latest activities, like the Strava sync.
const FIRST_IMPORT_COUNT = 30;
// A guard against a search that never ends: 20,000 activities.
const MAX_PAGES = 400;
// Activities are downloaded oldest first and handed over this many at a
// time, so a long import saves its progress as it goes.
export const BATCH_SIZE = 50;

export interface GarminImportResult extends FitImportResult {
  // Activities left out because they already have notes.
  skipped: number;
}

// Thrown when Garmin is still limiting requests after every retry. Batches
// before it have been handed over, so the import can carry on later.
export class GarminImportStopped extends GarminRateLimitError {
  constructor(readonly progress: ImportProgress) {
    super();
    this.name = "GarminImportStopped";
  }
}

export interface ImportProgress {
  done: number;
  total: number;
}

// Called after each batch is downloaded, with that batch's activities and
// errors. A long import can then save notes and progress batch by batch.
export type BatchHandler = (
  batch: FitImportResult,
  progress: ImportProgress,
) => Promise<void>;

export const garminActivityUrl = (activityId: number) =>
  `https://connect.garmin.com/modern/activity/${activityId}`;

// "2026-10-25 07:30:00" (UTC) in seconds since the epoch.
const startSeconds = (summary: GarminActivitySummary): number | undefined => {
  if (!summary.startTimeGMT) {
    return undefined;
  }
  const time = Date.parse(`${summary.startTimeGMT.replace(" ", "T")}Z`);
  return Number.isNaN(time) ? undefined : time / 1000;
};

// Garmin lists newest first. Importing oldest first means an import that
// stops part-way has everything up to a point, and can carry on from there.
const oldestFirst = (
  summaries: GarminActivitySummary[],
): GarminActivitySummary[] =>
  summaries
    .map((summary, index) => ({ summary, index, start: startSeconds(summary) }))
    .sort(
      (a, b) =>
        (a.start ?? Number.POSITIVE_INFINITY) -
          (b.start ?? Number.POSITIVE_INFINITY) || b.index - a.index,
    )
    .map(({ summary }) => summary);

// Imports activities from Garmin Connect by downloading each one's original
// FIT file, so they come out the same as importing the FIT files by hand.
export class GarminActivityImporter {
  private garminApi: GarminApi;
  private lastActivityTimestamp?: number;
  private profile?: CalorieProfile;
  private isImported: (startSeconds: number) => boolean;

  // `isImported` says whether an activity starting at that time (in seconds)
  // already has a note, so it isn't downloaded again.
  constructor(
    garminApi: GarminApi,
    lastActivityTimestamp?: number,
    profile?: CalorieProfile,
    isImported: (startSeconds: number) => boolean = () => false,
  ) {
    this.garminApi = garminApi;
    this.lastActivityTimestamp = lastActivityTimestamp;
    this.profile = profile;
    this.isImported = isImported;
  }

  // Every activity since the last import, oldest first, however many there
  // are. With `onBatch`, each batch of BATCH_SIZE is handed over as soon as
  // it's downloaded; the result still holds them all.
  async importLatestActivities(
    onBatch?: BatchHandler,
  ): Promise<GarminImportResult> {
    const found = oldestFirst(
      this.lastActivityTimestamp === undefined
        ? await this.garminApi.searchActivities({
            start: 0,
            limit: FIRST_IMPORT_COUNT,
          })
        : await this.activitiesSince(this.lastActivityTimestamp),
    );
    // Downloads are what Garmin limits, so skip activities already imported:
    // re-running an import that stopped part-way picks up where it left off.
    const summaries = found.filter((summary) => {
      const start = startSeconds(summary);
      return start === undefined || !this.isImported(start);
    });

    const result: GarminImportResult = {
      activities: [],
      errors: [],
      skipped: found.length - summaries.length,
    };
    let batch: FitImportResult = { activities: [], errors: [] };

    // One at a time, to go easy on Garmin's servers.
    for (const [index, summary] of summaries.entries()) {
      const name = `Garmin activity ${summary.activityId}`;
      try {
        const data = await this.garminApi.downloadActivity(summary.activityId);
        const { activities, errors } = await new FitImporter(
          [{ name, data }],
          this.profile,
        ).import();

        batch.activities.push(
          ...activities.map((activity) => this.withSummary(activity, summary)),
        );
        batch.errors.push(...errors);
      } catch (error) {
        if (error instanceof GarminRateLimitError) {
          // Hand over what's done, then stop: every request now would fail.
          const progress = { done: index, total: summaries.length };
          await onBatch?.(batch, progress);
          throw new GarminImportStopped(progress);
        }
        batch.errors.push({
          file: name,
          message: error instanceof Error ? error.message : String(error),
        });
      }

      const done = index + 1;
      if (done % BATCH_SIZE === 0 || done === summaries.length) {
        result.activities.push(...batch.activities);
        result.errors.push(...batch.errors);
        await onBatch?.(batch, { done, total: summaries.length });
        batch = { activities: [], errors: [] };
      }
    }

    return result;
  }

  private async activitiesSince(
    timestamp: number,
  ): Promise<GarminActivitySummary[]> {
    // Searching by date is in whole days, so start a day early to allow for
    // time zones, then keep only activities after the last import.
    const startDate = new Date((timestamp - 86400) * 1000)
      .toISOString()
      .slice(0, 10);
    const summaries: GarminActivitySummary[] = [];

    for (let page = 0; page < MAX_PAGES; page++) {
      const results = await this.garminApi.searchActivities({
        start: page * PER_PAGE,
        limit: PER_PAGE,
        startDate,
      });
      summaries.push(...results);
      if (results.length < PER_PAGE) {
        break;
      }
    }

    return summaries.filter((summary) => {
      const start = startSeconds(summary);
      return start === undefined || start > timestamp;
    });
  }

  // Garmin Connect knows things the FIT file doesn't: the activity's name
  // (which you may have changed), its description and its page.
  private withSummary(
    activity: Activity,
    summary: GarminActivitySummary,
  ): Activity {
    return {
      ...activity,
      name: summary.activityName || activity.name,
      description: summary.description || activity.description,
      url: garminActivityUrl(summary.activityId),
      source: "Garmin",
    };
  }
}
