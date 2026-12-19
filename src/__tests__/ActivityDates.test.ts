import type { Activity } from "../Activity";
import { ActivityRenderer } from "../ActivityRenderer";
import { sessionToActivity } from "../FitImporter";
import type { FitSession } from "../FitImporter";

jest.mock("obsidian", () => ({ stringifyYaml: jest.fn() }));

// Real luxon here (ActivityRenderer.test.ts mocks it).
const folder = (activity: Partial<Activity>) =>
  new ActivityRenderer("{{start_date}}", "yyyy-MM-dd").render({
    id: 1,
    sport_type: "Run",
    start_date: new Date("2026-11-15T00:35:00Z"),
    ...activity,
  } as Activity);

describe("dates in folder and file names", () => {
  test("use the time zone where the activity was recorded", () => {
    // 4:35 pm on the 14th in Seattle (UTC−8) is 9:35 am on the 15th in Tokyo.
    expect(folder({ utc_offset: -8 * 3600 })).toBe("2026-11-14");
    expect(folder({ utc_offset: 9 * 3600 })).toBe("2026-11-15");
  });

  test("don't depend on the computer's time zone", () => {
    const zone = process.env.TZ;
    try {
      for (const tz of ["America/Los_Angeles", "Asia/Tokyo", "UTC"]) {
        process.env.TZ = tz;
        expect(folder({ utc_offset: -8 * 3600 })).toBe("2026-11-14");
      }
    } finally {
      process.env.TZ = zone;
    }
  });

  test("come from FIT files' local time", () => {
    const activity = sessionToActivity(
      {
        start_time: new Date("2026-11-15T00:35:00Z"),
        sport: "running",
      } as FitSession,
      -8 * 3600,
    );
    expect(activity.utc_offset).toBe(-8 * 3600);
    expect(folder(activity)).toBe("2026-11-14");
  });
});
