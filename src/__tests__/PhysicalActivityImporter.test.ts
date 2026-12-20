import * as fs from "node:fs";
import * as path from "node:path";

import {
  App,
  Notice,
  type PluginManifest,
  TFile,
  TFolder,
  Vault,
  requireApiVersion,
} from "obsidian";
import { ActivityImporter } from "../ActivityImporter";
import { DEFAULT_TEMPLATE, OLD_DEFAULT_TEMPLATES } from "../ActivityRenderer";
import {
  GarminActivityImporter,
  GarminImportStopped,
} from "../GarminActivityImporter";
import { GarminApiError } from "../GarminApi";
import PhysicalActivityImporter, {
  syncRootFolder,
} from "../PhysicalActivityImporter";
import { RUN, buildFitFile, steadyRecords } from "./fitFiles";

jest.mock("obsidian");

// A note, or a folder of notes and folders, as the vault hands them out
const note = (path: string) =>
  Object.assign(new TFile(), { path, extension: path.split(".").pop() });
const folder = (path: string, children: unknown[]) =>
  Object.assign(new TFolder(), { path, children });

// Puts these folders in the vault, by path
const vaultHas = (app: unknown, ...folders: { path: string }[]) =>
  (
    app as { vault: { getAbstractFileByPath: jest.Mock } }
  ).vault.getAbstractFileByPath.mockImplementation((path: string) =>
    folders.find((f) => f.path === path),
  );

const mockGarminImport = jest.fn();

type Batch = { activities: unknown[]; errors: unknown[] };
type OnBatch = (
  batch: Batch,
  progress: { done: number; total: number },
) => Promise<void>;

// Like the real importer: hands each batch to the plugin, then returns them all.
const garminReturns = (...batches: Batch[]) =>
  mockGarminImport.mockImplementation(async (onBatch?: OnBatch) => {
    const total = batches.reduce(
      (n, b) => n + b.activities.length + b.errors.length,
      0,
    );
    let done = 0;
    for (const batch of batches) {
      done += batch.activities.length + batch.errors.length;
      await onBatch?.(batch, { done, total });
    }
    return {
      activities: batches.flatMap((b) => b.activities),
      errors: batches.flatMap((b) => b.errors),
      skipped: 0,
    };
  });
jest.mock("../GarminActivityImporter", () => ({
  ...jest.requireActual("../GarminActivityImporter"),
  GarminActivityImporter: jest.fn().mockImplementation(() => ({
    importLatestActivities: mockGarminImport,
  })),
}));

jest.mock("../ActivityImporter", () => ({
  ActivityImporter: jest.fn().mockImplementation(() => ({
    importLatestActivities: jest.fn().mockResolvedValue([
      {
        id: 12345678,
        name: "Morning Run",
        type: "Run",
        start_date: new Date("2023-04-16T08:00:00Z"),
        elapsed_time: 1800,
        distance: 5000,
        max_heart_rate: 175,
      },
      {
        id: 12345679,
        name: "Evening Ride",
        type: "Ride",
        start_date: new Date("2023-04-16T18:00:00Z"),
        elapsed_time: 3600,
        distance: 20000,
        max_heart_rate: 165,
      },
    ]),
  })),
}));

jest.mock("../FileSelector", () => ({
  FileSelector: jest.fn().mockImplementation(() => ({
    selectFiles: jest.fn(),
    selectContents: jest
      .fn()
      .mockResolvedValue(
        fs.readFileSync(
          path.join(__dirname, "../../assets/activities.csv"),
          "utf8",
        ),
      ),
  })),
}));

jest.mock("../ActivitySerializer", () => ({
  ActivitySerializer: jest.fn().mockImplementation(() => ({
    serialize: jest.fn().mockResolvedValue(true),
  })),
}));

jest.mock("../StravaApi", () => ({
  StravaApi: jest.fn().mockImplementation(() => ({
    isAuthenticated: jest.fn().mockReturnValue(true),
    listActivities: jest.fn().mockResolvedValue([]),
  })),
}));

describe("PhysicalActivityImporter", () => {
  let plugin: PhysicalActivityImporter;
  let app: App;
  let vault: Vault;
  let mockManifest: PluginManifest;

  beforeEach(() => {
    app = new App();
    vault = new Vault();
    app.vault = vault;

    mockManifest = {
      id: "physical-activity-importer",
      name: "Physical Activity Importer",
      version: "1.0.0",
      minAppVersion: "1.4.0",
      description: "Import workouts as notes",
      author: "Your Name",
      authorUrl: "https://github.com/yourusername",
      isDesktopOnly: false,
    };

    plugin = new PhysicalActivityImporter(app, mockManifest);

    // Call onload to initialize fileSelector and activitySerializer
    plugin.onload();
  });

  test("adds a ribbon icon and Strava's sign-in return address", () => {
    expect(plugin.addRibbonIcon).toHaveBeenCalledWith(
      "activity",
      "Import new activities",
      expect.any(Function),
    );
    expect(plugin.registerObsidianProtocolHandler).toHaveBeenCalledWith(
      "physical-activity-importer",
      expect.any(Function),
    );
  });

  test("puts notes in physical-activities by default", async () => {
    await plugin.loadSettings();

    expect(plugin.settings.sync.folder).toBe(
      "physical-activities/{{start_date}}",
    );
  });

  test("Import activities CSV", async () => {
    await plugin.importActivitiesFromCSV();

    expect(plugin.fileSelector.selectContents).toHaveBeenCalledTimes(1);
    expect(plugin.activitySerializer.serialize).toHaveBeenCalledTimes(3);

    const serializedActivities = (
      plugin.activitySerializer.serialize as jest.Mock
    ).mock.calls.map((call) => call[0]);

    expect(serializedActivities[0]).toMatchObject({
      id: 12271989718,
      name: "Lunch Run",
      sport_type: "Run",
      start_date: expect.any(Date),
      elapsed_time: 1955,
      distance: 4551.31982421875,
      max_heart_rate: 165,
      private_note: "Light run. Knee pain 2/10.",
    });

    expect(serializedActivities[1]).toMatchObject({
      id: 12288940553,
      name: "Dynamo Challenge 2024",
      sport_type: "Ride",
      start_date: expect.any(Date),
      elapsed_time: 23198,
      distance: 93131.53125,
      max_heart_rate: 182,
      private_note: "Hand numbness 4/10.",
    });

    expect(serializedActivities[2]).toMatchObject({
      id: 12315055573,
      name: "Lunch Swim",
      sport_type: "Swim",
      start_date: expect.any(Date),
      elapsed_time: 1697,
      distance: 1000,
      max_heart_rate: 158,
    });

    expect(Notice).toHaveBeenCalledWith(
      "🏃 3 activities created.",
      expect.any(Number),
    );
  });

  test("Imports FIT files with estimated calories, adding their properties", async () => {
    const saveSettings = jest.spyOn(plugin, "saveSettings");
    plugin.settings.calories = {
      weightUnit: "kg",
      sex: "male",
      birthYear: 1991,
      weight: 75,
    };
    (plugin.fitFileSelector.selectFiles as jest.Mock).mockResolvedValue([
      {
        name: "run.fit",
        data: buildFitFile([RUN], {
          records: steadyRecords(3600, { heartRate: 150 }),
        }),
      },
    ]);

    await plugin.importActivitiesFromFIT();

    expect(plugin.activitySerializer.serialize).toHaveBeenCalledWith(
      expect.objectContaining({
        calories: 700,
        estimated_calories: 882,
        calories_method: "heart_rate",
      }),
    );
    expect(plugin.settings.activity.frontMatterProperties).toEqual(
      expect.arrayContaining([
        "calories",
        "estimated_calories",
        "calories_method",
      ]),
    );
    expect(saveSettings).toHaveBeenCalled();
  });

  test("Import activities from FIT files", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    (plugin.fitFileSelector.selectFiles as jest.Mock).mockResolvedValue([
      { name: "run.fit", data: buildFitFile([RUN]) },
      { name: "notes.txt", data: new ArrayBuffer(8) },
    ]);

    await plugin.importActivitiesFromFIT();

    expect(plugin.activitySerializer.serialize).toHaveBeenCalledTimes(1);
    expect(plugin.activitySerializer.serialize).toHaveBeenCalledWith(
      expect.objectContaining({ sport_type: "TrailRun", distance: 10000 }),
    );
    expect(Notice).toHaveBeenCalledWith(
      "🏃 1 activities created.",
      expect.any(Number),
    );
    expect(Notice).toHaveBeenCalledWith(
      expect.stringMatching(
        /^🛑 1 of 2 FIT files could not be imported:\n\nnotes.txt: Not a FIT file/,
      ),
      expect.any(Number),
    );
  });

  test("Import new activities", async () => {
    jest
      .spyOn(plugin.activitySerializer, "serialize")
      .mockImplementation((activity) => {
        return Promise.resolve(activity.id === 12345678);
      });

    await plugin.importNewActivities();

    expect(plugin.stravaApi.isAuthenticated).toHaveBeenCalled();
    expect(plugin.activitySerializer.serialize).toHaveBeenCalledTimes(2);
    expect(plugin.settings.sync.lastActivityTimestamp).toBe(
      Math.floor(new Date("2023-04-16T18:00:00Z").getTime() / 1000),
    );

    expect(Notice).toHaveBeenCalledWith(
      "🏃 1 new activities created, 1 already existing.",
      expect.any(Number),
    );
  });

  describe("re-importing from a date", () => {
    const SINCE = Date.parse("2023-04-01T00:00:00Z") / 1000;

    test("fetches from Strava since then, and keeps the last import", async () => {
      plugin.settings.sync.lastActivityTimestamp =
        Date.parse("2023-05-01T00:00:00Z") / 1000;

      await plugin.importNewActivities(SINCE);

      expect(ActivityImporter).toHaveBeenLastCalledWith(
        plugin.stravaApi,
        SINCE,
      );
      // The re-imported activities are older: the next sync carries on from
      // where it was
      expect(plugin.settings.sync.lastActivityTimestamp).toBe(
        Date.parse("2023-05-01T00:00:00Z") / 1000,
      );
      expect(Notice).toHaveBeenCalledWith(
        "🏃 2 activities created.",
        expect.any(Number),
      );
    });

    test("fetches from Garmin since then, and keeps the last import", async () => {
      const secretStorage = (
        app as unknown as {
          secretStorage: { secrets: Record<string, string> };
        }
      ).secretStorage;
      await plugin.loadSettings();
      plugin.settings.sync.source = "garmin";
      plugin.settings.sync.lastGarminActivityTimestamp = SINCE + 86400 * 60;
      secretStorage.secrets.key = "garmin-key";
      await plugin.setGarminApiKeyName("key");
      garminReturns({
        activities: [
          {
            id: SINCE + 3600,
            name: "Run",
            start_date: new Date((SINCE + 3600) * 1000),
          },
        ],
        errors: [],
      });

      await plugin.importNewActivities(SINCE);

      expect(GarminActivityImporter).toHaveBeenLastCalledWith(
        plugin.garminApi,
        SINCE,
        undefined, // no calorie profile set
        expect.any(Function),
      );
      expect(plugin.settings.sync.lastGarminActivityTimestamp).toBe(
        SINCE + 86400 * 60,
      );
    });

    test("moves the last import on when re-imported activities are newer", async () => {
      plugin.settings.sync.lastActivityTimestamp = SINCE - 86400;

      await plugin.importNewActivities(SINCE - 86400 * 30);

      expect(plugin.settings.sync.lastActivityTimestamp).toBe(
        Date.parse("2023-04-16T18:00:00Z") / 1000,
      );
    });
  });

  // The secrets in the mock App's secret storage
  const secrets = () =>
    (app as unknown as { secretStorage: { secrets: Record<string, string> } })
      .secretStorage.secrets;

  describe("with Garmin as the source", () => {
    const garminActivity = (startTime: string) => ({
      id: Date.parse(startTime) / 1000,
      name: "Run",
      start_date: new Date(startTime),
      source: "Garmin",
    });

    beforeEach(async () => {
      jest.spyOn(console, "error").mockImplementation(() => {});
      mockGarminImport.mockReset();
      await plugin.loadSettings();
      plugin.settings.sync.source = "garmin";
      secrets()["my-garmin-key"] = "garmin-key";
      await plugin.setGarminApiKeyName("my-garmin-key");
    });

    test("imports from Garmin, not Strava", async () => {
      garminReturns({
        activities: [
          garminActivity("2026-10-25T07:30:00Z"),
          garminActivity("2026-10-26T07:30:00Z"),
        ],
        errors: [],
      });

      await plugin.importNewActivities();

      expect(plugin.activitySerializer.serialize).toHaveBeenCalledTimes(2);
      expect(plugin.settings.sync.lastGarminActivityTimestamp).toBe(
        Date.parse("2026-10-26T07:30:00Z") / 1000,
      );
      expect(plugin.settings.sync.lastActivityTimestamp).toBeUndefined();
      expect(Notice).toHaveBeenCalledWith(
        "🏃 2 new activities created.",
        expect.any(Number),
      );
    });

    test("doesn't move on when an activity fails", async () => {
      plugin.settings.sync.lastGarminActivityTimestamp = 100;
      garminReturns({
        activities: [garminActivity("2026-10-26T07:30:00Z")],
        errors: [{ file: "Garmin activity 1", message: "HTTP 500" }],
      });

      await plugin.importNewActivities();

      expect(plugin.activitySerializer.serialize).toHaveBeenCalledTimes(1);
      expect(plugin.settings.sync.lastGarminActivityTimestamp).toBe(100);
      expect(Notice).toHaveBeenCalledWith(
        "🛑 1 Garmin activities could not be imported and will be tried again next time. Check the console for details.",
        expect.any(Number),
      );
    });

    test("saves progress after each batch, up to the first failure", async () => {
      plugin.settings.sync.lastGarminActivityTimestamp = 100;
      garminReturns(
        { activities: [garminActivity("2026-10-24T07:30:00Z")], errors: [] },
        {
          activities: [garminActivity("2026-10-26T07:30:00Z")],
          errors: [{ file: "Garmin activity 2", message: "HTTP 500" }],
        },
        { activities: [garminActivity("2026-10-28T07:30:00Z")], errors: [] },
      );

      await plugin.importNewActivities();

      expect(plugin.activitySerializer.serialize).toHaveBeenCalledTimes(3);
      expect(plugin.settings.sync.lastGarminActivityTimestamp).toBe(
        Date.parse("2026-10-24T07:30:00Z") / 1000,
      );
      expect(Notice).toHaveBeenCalledWith(
        "🔄 Imported 1 of 4 activities from Garmin...",
        expect.any(Number),
      );
      expect(Notice).toHaveBeenCalledWith(
        "🏃 3 new activities created.",
        expect.any(Number),
      );
    });

    test("stops when Garmin keeps limiting requests, keeping what's done", async () => {
      plugin.settings.sync.lastGarminActivityTimestamp = 100;
      mockGarminImport.mockImplementation(async (onBatch?: OnBatch) => {
        await onBatch?.(
          { activities: [garminActivity("2026-10-24T07:30:00Z")], errors: [] },
          { done: 1, total: 3 },
        );
        throw new GarminImportStopped({ done: 1, total: 3 });
      });

      await plugin.importNewActivities();

      expect(plugin.settings.sync.lastGarminActivityTimestamp).toBe(
        Date.parse("2026-10-24T07:30:00Z") / 1000,
      );
      expect(Notice).toHaveBeenCalledWith(
        "🛑 Garmin is limiting requests, so the import stopped after 1 of 3 activities. Run it again later: it carries on from there.",
        expect.any(Number),
      );
    });

    test("tells the importer which activities already have notes", async () => {
      const app = plugin.app as unknown as {
        metadataCache: { getFileCache: jest.Mock };
      };
      const root = "physical-activities";
      vaultHas(
        app,
        folder(root, [
          folder(`${root}/2025-10-25`, [
            note(`${root}/2025-10-25/a.md`),
            note(`${root}/2025-10-25/b.md`),
          ]),
          note(`${root}/c.md`),
        ]),
      );
      app.metadataCache.getFileCache.mockImplementation(
        (file: { path: string }) =>
          file.path.endsWith("/a.md")
            ? { frontmatter: { id: 1761377400 } }
            : file.path.endsWith("/b.md")
              ? { frontmatter: { name: "No id" } }
              : null,
      );
      garminReturns({ activities: [], errors: [] });

      await plugin.importNewActivities();

      const isImported = (GarminActivityImporter as unknown as jest.Mock).mock
        .lastCall[3] as (start: number) => boolean;
      expect(isImported(1761377400)).toBe(true);
      expect(isImported(1761377401)).toBe(false);
    });

    test("doesn't write a second note for an activity filed under another date", async () => {
      // Imported in one time zone, re-imported in another: same id, other folder.
      const app = plugin.app as unknown as {
        metadataCache: { getFileCache: jest.Mock };
      };
      const old = garminActivity("2026-11-14T16:00:00Z");
      vaultHas(
        app,
        folder("physical-activities", [
          folder("physical-activities/2026-11-14", [
            note("physical-activities/2026-11-14/x.md"),
          ]),
        ]),
      );
      app.metadataCache.getFileCache.mockReturnValue({
        frontmatter: { id: old.id },
      });
      garminReturns({
        activities: [old, garminActivity("2026-11-15T16:00:00Z")],
        errors: [],
      });

      await plugin.importNewActivities();

      expect(plugin.activitySerializer.serialize).toHaveBeenCalledTimes(1);
      expect(Notice).toHaveBeenCalledWith(
        "🏃 1 new activities created, 1 already existing.",
        expect.any(Number),
      );
    });

    test("only looks for existing notes in the sync folder", async () => {
      const app = plugin.app as unknown as {
        vault: { getMarkdownFiles: jest.Mock };
        metadataCache: { getFileCache: jest.Mock };
      };
      const elsewhere = note("Journal/today.md");
      const pdf = note("physical-activities/route.pdf");
      vaultHas(
        app,
        folder("physical-activities", [pdf]),
        folder("Journal", [elsewhere]),
      );
      garminReturns({ activities: [], errors: [] });

      await plugin.importNewActivities();

      expect(app.vault.getMarkdownFiles).not.toHaveBeenCalled();
      expect(app.metadataCache.getFileCache).not.toHaveBeenCalled();
    });

    test("asks for an API key first", async () => {
      await plugin.setGarminApiKeyName(null);

      await plugin.importNewActivities();

      expect(mockGarminImport).not.toHaveBeenCalled();
      expect(Notice).toHaveBeenCalledWith(
        "🛑 Please add your Garmin API key in the plugin settings.",
        expect.any(Number),
      );
    });

    test("shows Garmin's errors", async () => {
      mockGarminImport.mockRejectedValue(
        new GarminApiError("Garmin rejected the API key."),
      );

      await plugin.importNewActivities();

      expect(Notice).toHaveBeenCalledWith(
        "🛑 Garmin rejected the API key.",
        expect.any(Number),
      );
    });

    test("reads the API key from the chosen secret", () => {
      expect(plugin.getGarminApiKey()).toBe("garmin-key");

      // Changed in Obsidian's secret storage: used straight away
      secrets()["my-garmin-key"] = "new-key";
      expect(plugin.getGarminApiKey()).toBe("new-key");
    });

    test("saves only the secret's name", () => {
      const saved = (plugin.saveData as jest.Mock).mock.lastCall[0];

      expect(saved.authentication.garminApiKeyName).toBe("my-garmin-key");
      expect(JSON.stringify(saved)).not.toContain('"garmin-key"');
    });
  });

  describe("secrets", () => {
    const SECRETS_IN_DATA_JSON = {
      stravaClientId: "client-id",
      stravaClientSecret: "client-secret",
      stravaAccessToken: "access-token",
      stravaRefreshToken: "refresh-token",
      stravaTokenExpiresAt: 1234,
      garminApiKey: "garmin-key",
    };

    const savedAuthentication = () =>
      (plugin.saveData as jest.Mock).mock.lastCall[0].authentication;

    beforeEach(() => {
      (plugin.saveData as jest.Mock).mockClear();
    });

    test("moves secrets saved in data.json into secret storage", async () => {
      (plugin.loadData as jest.Mock).mockResolvedValueOnce({
        authentication: SECRETS_IN_DATA_JSON,
      });

      await plugin.loadSettings();

      expect(secrets()).toEqual({
        "physical-activity-importer-strava-client-secret": "client-secret",
        "physical-activity-importer-strava-access-token": "access-token",
        "physical-activity-importer-strava-refresh-token": "refresh-token",
        "physical-activity-importer-garmin-api-key": "garmin-key",
      });

      // data.json is saved again without them
      expect(JSON.parse(JSON.stringify(savedAuthentication()))).toEqual({
        stravaClientId: "client-id",
        stravaClientSecret: "",
        stravaClientSecretName:
          "physical-activity-importer-strava-client-secret",
        stravaTokenExpiresAt: 1234,
        garminApiKeyName: "physical-activity-importer-garmin-api-key",
      });

      // and the plugin carries on with them
      expect(plugin.settings.authentication).toMatchObject({
        stravaClientSecret: "client-secret",
        stravaAccessToken: "access-token",
        stravaRefreshToken: "refresh-token",
      });
      expect(plugin.getGarminApiKey()).toBe("garmin-key");
    });

    test("loads secrets from secret storage", async () => {
      Object.assign(secrets(), {
        "my-strava-secret": "client-secret",
        "physical-activity-importer-strava-access-token": "access-token",
        "physical-activity-importer-strava-refresh-token": "refresh-token",
      });
      (plugin.loadData as jest.Mock).mockResolvedValueOnce({
        authentication: {
          stravaClientId: "client-id",
          stravaClientSecret: "",
          stravaClientSecretName: "my-strava-secret",
          stravaTokenExpiresAt: 1234,
        },
      });

      await plugin.loadSettings();

      expect(plugin.settings.authentication).toMatchObject({
        stravaClientSecret: "client-secret",
        stravaAccessToken: "access-token",
        stravaRefreshToken: "refresh-token",
      });
      expect(plugin.saveData).not.toHaveBeenCalled();
    });

    test("keeps new Strava tokens out of data.json", async () => {
      await plugin.loadSettings();
      Object.assign(plugin.settings.authentication, {
        stravaAccessToken: "new-access-token",
        stravaRefreshToken: "new-refresh-token",
        stravaTokenExpiresAt: 5678,
      });

      await plugin.saveSettings();

      expect(secrets()["physical-activity-importer-strava-access-token"]).toBe(
        "new-access-token",
      );
      expect(secrets()["physical-activity-importer-strava-refresh-token"]).toBe(
        "new-refresh-token",
      );
      expect(savedAuthentication().stravaAccessToken).toBeUndefined();
      expect(savedAuthentication().stravaRefreshToken).toBeUndefined();
      expect(savedAuthentication().stravaTokenExpiresAt).toBe(5678);
      // Still there for the plugin to use
      expect(plugin.settings.authentication.stravaAccessToken).toBe(
        "new-access-token",
      );
    });

    test("blanks tokens that are gone", async () => {
      secrets()["physical-activity-importer-strava-access-token"] = "old-token";
      await plugin.loadSettings();
      plugin.settings.authentication.stravaAccessToken = undefined;

      await plugin.saveSettings();

      expect(secrets()["physical-activity-importer-strava-access-token"]).toBe(
        "",
      );
      expect(secrets()).not.toHaveProperty(
        "physical-activity-importer-strava-refresh-token",
      );
    });

    test("uses the chosen Strava client secret", async () => {
      await plugin.loadSettings();
      secrets()["my-strava-secret"] = "client-secret";

      await plugin.setStravaClientSecretName("my-strava-secret");

      expect(plugin.settings.authentication.stravaClientSecret).toBe(
        "client-secret",
      );
      expect(savedAuthentication()).toMatchObject({
        stravaClientSecret: "",
        stravaClientSecretName: "my-strava-secret",
      });
    });

    test("reads a changed client secret before importing from Strava", async () => {
      await plugin.loadSettings();
      secrets()["my-strava-secret"] = "old-secret";
      await plugin.setStravaClientSecretName("my-strava-secret");
      secrets()["my-strava-secret"] = "new-secret";

      await plugin.importNewActivities();

      expect(plugin.settings.authentication.stravaClientSecret).toBe(
        "new-secret",
      );
    });

    describe("without secret storage (before Obsidian 1.11.4)", () => {
      beforeEach(() => {
        (requireApiVersion as jest.Mock).mockReturnValue(false);
      });

      afterEach(() => {
        (requireApiVersion as jest.Mock).mockReturnValue(true);
      });

      test("keeps secrets in data.json", async () => {
        (plugin.loadData as jest.Mock).mockResolvedValueOnce({
          authentication: SECRETS_IN_DATA_JSON,
        });

        await plugin.loadSettings();
        await plugin.saveSettings();

        expect(secrets()).toEqual({});
        expect(savedAuthentication()).toMatchObject(SECRETS_IN_DATA_JSON);
        expect(plugin.getGarminApiKey()).toBe("garmin-key");
      });

      test("saves a Garmin API key", async () => {
        await plugin.loadSettings();

        await plugin.setGarminApiKey(" garmin-key ");

        expect(savedAuthentication().garminApiKey).toBe("garmin-key");
        expect(plugin.getGarminApiKey()).toBe("garmin-key");
      });
    });
  });

  describe("loadSettings", () => {
    test("fills in settings added since they were saved", async () => {
      (plugin.loadData as jest.Mock).mockResolvedValueOnce({
        sync: { folder: "Runs" },
      });

      await plugin.loadSettings();

      expect(plugin.settings.sync.folder).toBe("Runs");
      expect(plugin.settings.sync.source).toBe("strava");
      expect(plugin.settings.sync.filename).toBe("{{id}} {{name}}");
    });

    test.each(OLD_DEFAULT_TEMPLATES)(
      "moves old default templates to the new one",
      async (template) => {
        (plugin.loadData as jest.Mock).mockResolvedValueOnce({
          activity: { template },
        });

        await plugin.loadSettings();

        expect(plugin.settings.activity.template).toBe(DEFAULT_TEMPLATE);
      },
    );

    test("keeps a customised template", async () => {
      (plugin.loadData as jest.Mock).mockResolvedValueOnce({
        activity: { template: "# {{name}}" },
      });

      await plugin.loadSettings();

      expect(plugin.settings.activity.template).toBe("# {{name}}");
    });
  });
});

describe("syncRootFolder", () => {
  test.each([
    ["physical-activities/{{start_date}}", "physical-activities"],
    ["Sport/Runs/{{start_date}}/{{name}}", "Sport/Runs"],
    ["Sport/runs-{{start_date}}", "Sport"],
    ["/Workouts/", "Workouts"],
    ["Workouts", "Workouts"],
    ["{{start_date}}", ""],
    ["runs-{{start_date}}", ""],
    ["", ""],
  ])("%p is under %p", (template, root) => {
    expect(syncRootFolder(template)).toBe(root);
  });
});
