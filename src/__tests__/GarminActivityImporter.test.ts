import { zipSync } from "fflate";
import {
  BATCH_SIZE,
  GarminActivityImporter,
  GarminImportStopped,
} from "../GarminActivityImporter";
import { GarminRateLimitError } from "../GarminApi";
import type { GarminApi } from "../GarminApi";
import { RUN, START, buildFitFile } from "./fitFiles";

// Garmin's downloads: a zip holding the activity's FIT file.
const zippedFitFile = (activityId: number, startTime = START) => {
  const bytes = zipSync({
    [`${activityId}_ACTIVITY.fit`]: new Uint8Array(
      buildFitFile([{ ...RUN, startTime }]),
    ),
  });
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  );
};

const summary = (activityId: number, startTimeGMT: string) => ({
  activityId,
  activityName: `Activity ${activityId}`,
  startTimeGMT,
});

describe("GarminActivityImporter", () => {
  let garminApi: {
    searchActivities: jest.Mock;
    downloadActivity: jest.Mock;
  };

  beforeEach(() => {
    garminApi = {
      searchActivities: jest.fn().mockResolvedValue([]),
      downloadActivity: jest
        .fn()
        .mockImplementation((id: number) => Promise.resolve(zippedFitFile(id))),
    };
  });

  const importer = (lastActivityTimestamp?: number) =>
    new GarminActivityImporter(
      garminApi as unknown as GarminApi,
      lastActivityTimestamp,
    );

  it("imports the latest 30 activities the first time", async () => {
    garminApi.searchActivities.mockResolvedValue([
      {
        activityId: 42,
        activityName: "Forest Park Running",
        description: "Hilly",
        startTimeGMT: "2026-10-25 07:30:00",
      },
    ]);

    const { activities, errors } = await importer().importLatestActivities();

    expect(garminApi.searchActivities).toHaveBeenCalledWith({
      start: 0,
      limit: 30,
    });
    expect(garminApi.downloadActivity).toHaveBeenCalledWith(42);
    expect(errors).toEqual([]);
    expect(activities).toHaveLength(1);
    expect(activities[0]).toMatchObject({
      id: START.getTime() / 1000,
      name: "Forest Park Running",
      description: "Hilly",
      sport_type: "TrailRun",
      distance: 10000,
      url: "https://connect.garmin.com/modern/activity/42",
      source: "Garmin",
    });
  });

  it("keeps the generated name when Garmin has none", async () => {
    garminApi.searchActivities.mockResolvedValue([{ activityId: 42 }]);

    const { activities } = await importer().importLatestActivities();

    expect(activities[0].name).toMatch(/ Trail Run$/);
    expect(activities[0].description).toBe("");
  });

  it("imports only activities after the last import", async () => {
    const last = Date.parse("2026-10-25T07:30:00Z") / 1000;
    garminApi.searchActivities.mockResolvedValue([
      summary(3, "2026-10-26 06:00:00"),
      summary(2, "2026-10-25 07:30:00"),
      summary(1, "2026-10-24 18:00:00"),
    ]);

    await importer(last).importLatestActivities();

    // A day early, to allow for time zones.
    expect(garminApi.searchActivities).toHaveBeenCalledWith({
      start: 0,
      limit: 50,
      startDate: "2026-10-24",
    });
    expect(garminApi.downloadActivity.mock.calls).toEqual([[3]]);
  });

  it("pages through the search results", async () => {
    const last = Date.parse("2026-01-01T00:00:00Z") / 1000;
    const page = (offset: number, count: number) =>
      Array.from({ length: count }, (_, i) =>
        summary(offset + i + 1, "2026-10-25 07:30:00"),
      );
    garminApi.searchActivities
      .mockResolvedValueOnce(page(0, 50))
      .mockResolvedValueOnce(page(50, 50))
      .mockResolvedValueOnce(page(100, 3));

    await importer(last).importLatestActivities();

    expect(
      garminApi.searchActivities.mock.calls.map(([params]) => params.start),
    ).toEqual([0, 50, 100]);
    expect(garminApi.downloadActivity).toHaveBeenCalledTimes(103);
  });

  it("imports more than 500 activities in one go", async () => {
    const last = Date.parse("2021-01-01T00:00:00Z") / 1000;
    const all = Array.from({ length: 520 }, (_, i) =>
      summary(520 - i, `2025-01-01 ${String(i % 24).padStart(2, "0")}:00:00`),
    );
    garminApi.searchActivities.mockImplementation(
      ({ start, limit }: { start: number; limit: number }) =>
        Promise.resolve(all.slice(start, start + limit)),
    );

    await importer(last).importLatestActivities();

    expect(garminApi.searchActivities).toHaveBeenCalledTimes(11);
    expect(garminApi.downloadActivity).toHaveBeenCalledTimes(520);
  });

  it("stops searching after 400 pages", async () => {
    garminApi.searchActivities.mockResolvedValue(
      Array.from({ length: 50 }, (_, i) =>
        summary(i + 1, "2026-10-25 07:30:00"),
      ),
    );
    garminApi.downloadActivity.mockResolvedValue(new ArrayBuffer(0));

    await importer(0).importLatestActivities();

    expect(garminApi.searchActivities).toHaveBeenCalledTimes(400);
  });

  it("downloads the oldest first", async () => {
    garminApi.searchActivities.mockResolvedValue([
      summary(3, "2026-10-26 06:00:00"),
      summary(2, "2026-10-25 07:30:00"),
      summary(1, "2026-10-24 18:00:00"),
    ]);

    await importer(0).importLatestActivities();

    expect(garminApi.downloadActivity.mock.calls).toEqual([[1], [2], [3]]);
  });

  it("hands over each batch as it's downloaded", async () => {
    const count = BATCH_SIZE * 2 + 5;
    garminApi.searchActivities.mockImplementation(
      ({ start, limit }: { start: number; limit: number }) =>
        Promise.resolve(
          Array.from({ length: count }, (_, i) =>
            summary(count - i, "2026-10-25 07:30:00"),
          ).slice(start, start + limit),
        ),
    );
    const batches: [number, number, number][] = [];

    const { activities } = await importer(0).importLatestActivities(
      (batch, { done, total }) => {
        batches.push([batch.activities.length, done, total]);
        return Promise.resolve();
      },
    );

    expect(batches).toEqual([
      [BATCH_SIZE, BATCH_SIZE, count],
      [BATCH_SIZE, BATCH_SIZE * 2, count],
      [5, count, count],
    ]);
    expect(activities).toHaveLength(count);
  });

  it("skips activities that already have notes", async () => {
    garminApi.searchActivities.mockResolvedValue([
      summary(2, "2026-10-25 07:30:00"),
      summary(1, "2026-10-24 18:00:00"),
    ]);
    const imported = Date.parse("2026-10-24T18:00:00Z") / 1000;

    const { skipped } = await new GarminActivityImporter(
      garminApi as unknown as GarminApi,
      0,
      undefined,
      (start) => start === imported,
    ).importLatestActivities();

    expect(garminApi.downloadActivity.mock.calls).toEqual([[2]]);
    expect(skipped).toBe(1);
  });

  it("stops when Garmin keeps limiting requests, handing over what's done", async () => {
    garminApi.searchActivities.mockResolvedValue([
      summary(3, "2026-10-26 06:00:00"),
      summary(2, "2026-10-25 07:30:00"),
      summary(1, "2026-10-24 18:00:00"),
    ]);
    garminApi.downloadActivity.mockImplementation((id: number) =>
      id === 2
        ? Promise.reject(new GarminRateLimitError())
        : Promise.resolve(zippedFitFile(id)),
    );
    const handed: number[] = [];

    await expect(
      importer(0).importLatestActivities((batch) => {
        handed.push(batch.activities.length);
        return Promise.resolve();
      }),
    ).rejects.toEqual(new GarminImportStopped({ done: 1, total: 3 }));
    expect(handed).toEqual([1]);
    expect(garminApi.downloadActivity.mock.calls).toEqual([[1], [2]]);
  });

  it("reports activities that fail and imports the rest", async () => {
    garminApi.searchActivities.mockResolvedValue([
      { activityId: 1 },
      { activityId: 2 },
    ]);
    garminApi.downloadActivity.mockImplementation((id: number) =>
      id === 1
        ? Promise.reject(new Error("Garmin request failed (HTTP 500)"))
        : Promise.resolve(zippedFitFile(id)),
    );

    const { activities, errors } = await importer().importLatestActivities();

    expect(activities).toHaveLength(1);
    expect(errors).toEqual([
      {
        file: "Garmin activity 1",
        message: "Garmin request failed (HTTP 500)",
      },
    ]);
  });

  it("downloads one activity at a time", async () => {
    garminApi.searchActivities.mockResolvedValue([
      { activityId: 1 },
      { activityId: 2 },
    ]);
    let downloading = 0;
    let mostAtOnce = 0;
    garminApi.downloadActivity.mockImplementation(async (id: number) => {
      downloading++;
      mostAtOnce = Math.max(mostAtOnce, downloading);
      await new Promise((resolve) => setImmediate(resolve));
      downloading--;
      return zippedFitFile(id);
    });

    await importer().importLatestActivities();

    expect(mostAtOnce).toBe(1);
  });
});
