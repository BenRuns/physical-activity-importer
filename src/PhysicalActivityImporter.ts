import {
  Notice,
  Plugin,
  type TAbstractFile,
  TFile,
  TFolder,
  normalizePath,
  requireApiVersion,
} from "obsidian";
import { ActivitiesCSVImporter, CSVImportError } from "./ActivitiesCSVImporter";
import type { Activity } from "./Activity";
import { ActivityImporter } from "./ActivityImporter";
import { OLD_DEFAULT_TEMPLATES } from "./ActivityRenderer";
import { ActivitySerializer } from "./ActivitySerializer";
import { FileSelector } from "./FileSelector";
import { FitImporter } from "./FitImporter";
import {
  GarminActivityImporter,
  GarminImportStopped,
} from "./GarminActivityImporter";
import { GarminApi, GarminApiError } from "./GarminApi";
import { ReimportModal } from "./ReimportModal";
import {
  DEFAULT_SETTINGS,
  type Settings,
  addCalorieProperties,
  calorieProfile,
} from "./Settings";
import { SettingsTab } from "./SettingsTab";
import { StravaApi } from "./StravaApi";

// Lucide icon for the ribbon: https://lucide.dev/icons/activity
const RIBBON_ICON = "activity";
// obsidian://physical-activity-importer, where Strava returns after sign-in
export const PROTOCOL_ACTION = "physical-activity-importer";
const SUCCESS_NOTICE_DURATION = 4000;
const ERROR_NOTICE_DURATION = 8000;
// Obsidian's secret storage (1.11.4+): Strava's sign-in tokens are kept under
// these names, and secrets moved out of data.json get the others.
const STRAVA_ACCESS_TOKEN_SECRET =
  "physical-activity-importer-strava-access-token";
const STRAVA_REFRESH_TOKEN_SECRET =
  "physical-activity-importer-strava-refresh-token";
const STRAVA_CLIENT_SECRET_SECRET =
  "physical-activity-importer-strava-client-secret";
const GARMIN_API_KEY_SECRET = "physical-activity-importer-garmin-api-key";

export default class PhysicalActivityImporter extends Plugin {
  settings: Settings;
  settingsTab: SettingsTab;
  stravaApi: StravaApi;
  garminApi: GarminApi;
  activities: Activity[] = [];
  fileSelector: FileSelector;
  fitFileSelector: FileSelector;
  activitySerializer: ActivitySerializer;

  async onload() {
    await this.loadSettings();

    this.settingsTab = new SettingsTab(this.app, this);
    this.stravaApi = new StravaApi(this.settings.authentication);
    this.garminApi = new GarminApi(() => this.getGarminApiKey(), {
      onRateLimited: (seconds) =>
        new Notice(
          `⏳ Garmin is limiting requests. Waiting ${Math.ceil(seconds / 60)} min, then carrying on...`,
          SUCCESS_NOTICE_DURATION,
        ),
    });
    this.fileSelector = new FileSelector(".csv");
    this.fitFileSelector = new FileSelector(".fit,.zip");
    this.activitySerializer = new ActivitySerializer(this.app, this.settings);

    this.addRibbonIcon(RIBBON_ICON, "Import new activities", () => {
      void this.importNewActivities();
    });

    this.registerObsidianProtocolHandler(PROTOCOL_ACTION, async (args) => {
      this.loadStravaClientSecret();
      await this.stravaApi.exchangeCodeForToken(args.code);
      this.settings.authentication = this.stravaApi.settings;
      await this.saveSettings();

      new Notice(
        "✅ Successfully authenticated with Strava!",
        SUCCESS_NOTICE_DURATION,
      );

      // Refresh the settings tab to update the authentication status
      this.settingsTab.refresh();
    });

    this.addCommand({
      id: "import-new",
      name: "Import new activities",
      callback: () => {
        void this.importNewActivities();
      },
    });

    this.addCommand({
      id: "reimport",
      name: "Re-import activities since a date",
      callback: () => {
        this.openReimportModal();
      },
    });

    this.addCommand({
      id: "import-csv",
      name: "Import Strava activities from bulk export CSV",
      callback: () => {
        void this.importActivitiesFromCSV();
      },
    });

    this.addCommand({
      id: "import-fit",
      name: "Import activities from FIT files",
      callback: () => {
        void this.importActivitiesFromFIT();
      },
    });

    this.addSettingTab(this.settingsTab);
  }

  onunload() {}

  async importActivitiesFromCSV() {
    try {
      const fileContents = await this.fileSelector.selectContents();
      this.activities = await new ActivitiesCSVImporter(fileContents).import();

      await this.serializeActivities(false);
    } catch (error) {
      if (error instanceof CSVImportError) {
        new Notice(
          `🛑 CSV Import Error:\n\n${error.message}`,
          ERROR_NOTICE_DURATION,
        );
      } else {
        console.error("Unexpected error during CSV import:", error);
        new Notice(
          "🛑 An unexpected error occurred during import. Check the console for details.",
          ERROR_NOTICE_DURATION,
        );
      }
    }
  }

  async importActivitiesFromFIT() {
    try {
      const files = await this.fitFileSelector.selectFiles();
      const { activities, errors } = await new FitImporter(
        files,
        calorieProfile(this.settings.calories),
      ).import();
      this.activities = activities;

      if (activities.length > 0) {
        await this.serializeActivities(false);
      }

      if (errors.length > 0) {
        console.error("FIT files that could not be imported:", errors);
        new Notice(
          `🛑 ${errors.length} of ${files.length} FIT files could not be imported:\n\n${errors
            .map(({ file, message }) => `${file}: ${message}`)
            .join("\n")}`,
          ERROR_NOTICE_DURATION,
        );
      }
    } catch (error) {
      console.error("Unexpected error during FIT import:", error);
      new Notice(
        "🛑 An unexpected error occurred during import. Check the console for details.",
        ERROR_NOTICE_DURATION,
      );
    }
  }

  // From the source chosen in settings: Strava or Garmin, never both.
  // `since` (seconds) re-imports activities that started after it, rather
  // than after the last import. Either way, existing notes are skipped.
  async importNewActivities(since?: number) {
    if (this.settings.sync.source === "garmin") {
      await this.importNewGarminActivities(since);
    } else {
      await this.importNewStravaActivities(since);
    }
  }

  openReimportModal() {
    new ReimportModal(
      this.app,
      this.settings.sync.source === "garmin" ? "Garmin" : "Strava",
      (since) => void this.importNewActivities(since),
    ).open();
  }

  private importingNotice(sourceName: string, since?: number) {
    new Notice(
      since === undefined
        ? `🔄 Importing new activities from ${sourceName}...`
        : `🔄 Re-importing activities from ${sourceName} since ${new Date((since + 1) * 1000).toLocaleDateString()}...`,
      SUCCESS_NOTICE_DURATION,
    );
  }

  // The newest start time of the last import and these activities: never
  // earlier, so re-importing doesn't make the next sync fetch old ones again.
  private newestStart(activities: Activity[], last?: number): number {
    return Math.max(
      last ?? 0,
      ...activities.map((activity) => activity.start_date.getTime() / 1000),
    );
  }

  private async importNewGarminActivities(since?: number) {
    if (!this.garminApi.isAuthenticated()) {
      new Notice(
        "🛑 Please add your Garmin API key in the plugin settings.",
        ERROR_NOTICE_DURATION,
      );
      return;
    }

    try {
      this.importingNotice("Garmin", since);

      // Notes and progress are saved after every batch, oldest first, so a
      // long import that stops part-way carries on from there next time.
      let created = 0;
      let existing = 0;
      let failed = 0;
      const importedIds = this.importedActivityIds();
      const { errors, skipped } = await new GarminActivityImporter(
        this.garminApi,
        since ?? this.settings.sync.lastGarminActivityTimestamp,
        calorieProfile(this.settings.calories),
        (start) => importedIds.has(start),
      ).importLatestActivities(async (batch, { done, total }) => {
        const counts = await this.writeActivities(batch.activities);
        created += counts.created;
        existing += counts.existing;
        failed += batch.errors.length;

        // Only move on while every activity so far has imported, so failed
        // ones are tried again next time.
        if (failed === 0 && batch.activities.length > 0) {
          this.settings.sync.lastGarminActivityTimestamp = this.newestStart(
            batch.activities,
            this.settings.sync.lastGarminActivityTimestamp,
          );
        }
        await this.saveSettings();

        if (done < total) {
          new Notice(
            `🔄 Imported ${done} of ${total} activities from Garmin...`,
            SUCCESS_NOTICE_DURATION,
          );
        }
      });

      this.createdNotice(created, existing + skipped, since === undefined);
      if (errors.length > 0) {
        console.error("Garmin activities that could not be imported:", errors);
        new Notice(
          `🛑 ${errors.length} Garmin activities could not be imported and will be tried again next time. Check the console for details.`,
          ERROR_NOTICE_DURATION,
        );
      }

      await this.saveSettings();
    } catch (error) {
      if (error instanceof GarminImportStopped) {
        await this.saveSettings();
        new Notice(
          `🛑 Garmin is limiting requests, so the import stopped after ${error.progress.done} of ${error.progress.total} activities. Run it again later: it carries on from there.`,
          ERROR_NOTICE_DURATION,
        );
        return;
      }
      console.error("Unexpected error during Garmin import:", error);
      new Notice(
        error instanceof GarminApiError
          ? `🛑 ${error.message}`
          : "🛑 An unexpected error occurred during import. Check the console for details.",
        ERROR_NOTICE_DURATION,
      );
    }
  }

  private async importNewStravaActivities(since?: number) {
    this.loadStravaClientSecret();

    try {
      if (!this.stravaApi.isAuthenticated()) {
        new Notice(
          "🛑 Please authenticate with Strava first in the plugin settings.",
          ERROR_NOTICE_DURATION,
        );
        return;
      }

      this.importingNotice("Strava", since);

      this.activities = await new ActivityImporter(
        this.stravaApi,
        since ?? this.settings.sync.lastActivityTimestamp,
      ).importLatestActivities();

      await this.serializeActivities(since === undefined);

      if (this.activities.length > 0) {
        this.settings.sync.lastActivityTimestamp = this.newestStart(
          this.activities,
          this.settings.sync.lastActivityTimestamp,
        );
      }

      await this.saveSettings();
    } catch (error) {
      console.error("Unexpected error during Strava import:", error);
      new Notice(
        "🛑 An unexpected error occurred during import. Check the console for details.",
        ERROR_NOTICE_DURATION,
      );
    }
  }

  async loadSettings() {
    const saved = ((await this.loadData()) as Partial<Settings> | null) ?? {};

    // Merged section by section, so settings added since the last save
    // get their defaults.
    this.settings = {
      authentication: {
        ...DEFAULT_SETTINGS.authentication,
        ...saved.authentication,
      },
      sync: { ...DEFAULT_SETTINGS.sync, ...saved.sync },
      activity: { ...DEFAULT_SETTINGS.activity, ...saved.activity },
      calories: { ...DEFAULT_SETTINGS.calories, ...saved.calories },
    };

    if (OLD_DEFAULT_TEMPLATES.includes(this.settings.activity.template)) {
      this.settings.activity.template = DEFAULT_SETTINGS.activity.template;
    }

    if (requireApiVersion("1.11.4")) {
      const secrets = this.app.secretStorage;
      const auth = this.settings.authentication;
      const inDataJson = Boolean(
        auth.stravaClientSecret ||
          auth.stravaAccessToken ||
          auth.stravaRefreshToken ||
          auth.garminApiKey,
      );

      // Secrets saved in data.json by earlier versions move to secret storage
      if (auth.stravaClientSecret && !auth.stravaClientSecretName) {
        secrets.setSecret(STRAVA_CLIENT_SECRET_SECRET, auth.stravaClientSecret);
        auth.stravaClientSecretName = STRAVA_CLIENT_SECRET_SECRET;
      }
      if (auth.garminApiKey && !auth.garminApiKeyName) {
        secrets.setSecret(GARMIN_API_KEY_SECRET, auth.garminApiKey);
      }
      if (!auth.garminApiKeyName && secrets.getSecret(GARMIN_API_KEY_SECRET)) {
        auth.garminApiKeyName = GARMIN_API_KEY_SECRET;
      }
      auth.garminApiKey = undefined;

      auth.stravaAccessToken =
        auth.stravaAccessToken ||
        secrets.getSecret(STRAVA_ACCESS_TOKEN_SECRET) ||
        undefined;
      auth.stravaRefreshToken =
        auth.stravaRefreshToken ||
        secrets.getSecret(STRAVA_REFRESH_TOKEN_SECRET) ||
        undefined;
      this.loadStravaClientSecret();

      if (inDataJson) {
        await this.saveSettings();
      }
    }
  }

  // Reads the chosen client secret from secret storage, where it may have
  // changed since the plugin loaded.
  loadStravaClientSecret() {
    const auth = this.settings.authentication;
    if (requireApiVersion("1.11.4")) {
      auth.stravaClientSecret =
        (auth.stravaClientSecretName &&
          this.app.secretStorage.getSecret(auth.stravaClientSecretName)) ||
        "";
    }
  }

  async setStravaClientSecretName(name: string | null) {
    this.settings.authentication.stravaClientSecretName = name || undefined;
    this.loadStravaClientSecret();
    await this.saveSettings();
  }

  getGarminApiKey(): string | null {
    const auth = this.settings.authentication;
    if (requireApiVersion("1.11.4")) {
      return auth.garminApiKeyName
        ? this.app.secretStorage.getSecret(auth.garminApiKeyName)
        : null;
    }
    return auth.garminApiKey ?? null;
  }

  async setGarminApiKeyName(name: string | null) {
    this.settings.authentication.garminApiKeyName = name || undefined;
    await this.saveSettings();
  }

  // Before Obsidian 1.11.4, which has no secret storage
  async setGarminApiKey(apiKey: string) {
    this.settings.authentication.garminApiKey = apiKey.trim() || undefined;
    await this.saveSettings();
  }

  // With secret storage, the secrets go there and are left out of data.json.
  async saveSettings() {
    if (requireApiVersion("1.11.4")) {
      const auth = this.settings.authentication;
      const tokens: [string, string | undefined][] = [
        [STRAVA_ACCESS_TOKEN_SECRET, auth.stravaAccessToken],
        [STRAVA_REFRESH_TOKEN_SECRET, auth.stravaRefreshToken],
      ];
      for (const [name, value] of tokens) {
        // Secrets can't be deleted, so a token that's gone is blanked
        if (value || this.app.secretStorage.getSecret(name)) {
          this.app.secretStorage.setSecret(name, value ?? "");
        }
      }

      await this.saveData({
        ...this.settings,
        authentication: {
          ...auth,
          stravaClientSecret: "",
          stravaAccessToken: undefined,
          stravaRefreshToken: undefined,
          garminApiKey: undefined,
        },
      });
    } else {
      await this.saveData(this.settings);
    }
  }

  private async serializeActivities(newLabel: boolean) {
    const { created, existing } = await this.writeActivities(this.activities);
    this.createdNotice(created, existing, newLabel);
  }

  // Activity ids (for Garmin and FIT, the start time in seconds) of the notes
  // in the sync folder, so imports can skip what's already there. Only the
  // sync folder is looked at, never the rest of the vault: a note moved out
  // of it isn't found, and its activity is imported again.
  private importedActivityIds(): Set<number> {
    const ids = new Set<number>();
    const root = syncRootFolder(this.settings.sync.folder);
    const folder = root && this.app.vault.getAbstractFileByPath(root);
    if (!(folder instanceof TFolder)) {
      return ids;
    }

    const visit = (child: TAbstractFile) => {
      if (child instanceof TFolder) {
        child.children.forEach(visit);
      } else if (child instanceof TFile && child.extension === "md") {
        const id = Number(
          this.app.metadataCache.getFileCache(child)?.frontmatter?.id,
        );
        if (Number.isFinite(id)) {
          ids.add(id);
        }
      }
    };
    folder.children.forEach(visit);
    return ids;
  }

  // Writes a note for each activity that doesn't have one yet.
  private async writeActivities(
    activities: Activity[],
  ): Promise<{ created: number; existing: number }> {
    if (addCalorieProperties(this.settings)) {
      await this.saveSettings();
    }

    let created = 0;
    let existing = 0;
    // A note's path depends on its date in the computer's time zone, so after
    // travelling, an activity can map to a different path than its existing
    // note. Matching on id finds the note wherever it is.
    const ids = this.importedActivityIds();

    await Promise.all(
      activities.map(async (activity) => {
        const id = Number(activity.id);
        if (ids.has(id)) {
          existing++;
          return;
        }
        ids.add(id);
        if (await this.activitySerializer.serialize(activity)) {
          created++;
        } else {
          existing++;
        }
      }),
    );

    return { created, existing };
  }

  private createdNotice(created: number, existing: number, newLabel: boolean) {
    let message = `🏃 ${created} ${newLabel ? "new " : ""}activities created`;

    if (existing > 0) {
      message += `, ${existing} already existing`;
    }

    new Notice(`${message}.`, SUCCESS_NOTICE_DURATION);
  }
}

// The fixed part of the folder template, before its first placeholder:
// "physical-activities/{{start_date}}" gives "physical-activities". Every
// imported note is somewhere under it. Empty when the template starts with
// a placeholder, as then notes can be anywhere in the vault.
export function syncRootFolder(template: string): string {
  const placeholder = template.indexOf("{{");
  const fixed =
    placeholder === -1
      ? template
      : template.slice(0, template.lastIndexOf("/", placeholder) + 1);
  const trimmed = fixed.replace(/^\/+|\/+$/g, "");
  return trimmed ? normalizePath(trimmed) : "";
}
