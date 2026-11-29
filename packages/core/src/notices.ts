import fs from "node:fs";
import path from "node:path";
import { compareVersions, VERSION, WHATS_NEW } from "./version.js";

/**
 * Notices: things the person should hear about without digging, in the app and the CLI alike.
 * A new version, what changed since the last one, and problems that will bite (a local model
 * server that is down, a missing key, a connector that failed to start).
 */
export interface Notice {
  id: string;
  level: "update" | "new" | "warn" | "info";
  title: string;
  body?: string;
  /** What the button does: open a link, open a settings section, or run an engine action. */
  action?: { label: string; url?: string; settings?: string };
  /** Shown until fixed, not dismissible (a warning about something still broken). */
  sticky?: boolean;
}

export interface UpdateSettings {
  /** Check for new versions (default on). Only the public release list is fetched; nothing is sent. */
  check?: boolean;
  /** owner/repo whose GitHub releases are the update feed. */
  repo?: string;
}

export interface ReleaseInfo {
  version: string;
  name: string;
  url: string;
  notes: string;
  publishedAt: string;
}

interface State {
  dismissed: string[];
  lastSeenVersion?: string;
  release?: ReleaseInfo;
  checkedAt?: number;
}

const DAY = 24 * 3600_000;
export const DEFAULT_UPDATE_REPO = "suspiciousMans/Enclave-Harness";

/** The highlights for this version: the newest list at or below it in the same minor series. */
export function whatsNew(version = VERSION): { version: string; items: string[] } | undefined {
  const series = version.split(".").slice(0, 2).join(".");
  const key = Object.keys(WHATS_NEW)
    .filter((k) => k.startsWith(series + ".") && compareVersions(k, version) <= 0)
    .sort(compareVersions)
    .pop();
  return key ? { version: key, items: WHATS_NEW[key] } : undefined;
}

/** Picks the newest published, non-draft release from a GitHub releases list. */
export function newestRelease(list: unknown): ReleaseInfo | undefined {
  if (!Array.isArray(list)) return undefined;
  const ok = list
    .filter((r) => r && !r.draft && typeof r.tag_name === "string" && /^v?\d+\.\d+/.test(r.tag_name))
    .map((r) => ({ version: String(r.tag_name).replace(/^v/i, ""), name: String(r.name || r.tag_name), url: String(r.html_url ?? ""), notes: String(r.body ?? "").slice(0, 2000), publishedAt: String(r.published_at ?? "") }))
    .sort((a, b) => compareVersions(b.version, a.version));
  return ok[0];
}

export class NoticeCenter {
  private state: State;
  private checking?: Promise<void>;
  constructor(
    readonly file: string,
    private opts: { version?: string; fetch?: typeof fetch } = {},
  ) {
    try {
      this.state = { dismissed: [], ...JSON.parse(fs.readFileSync(file, "utf8")) };
    } catch {
      this.state = { dismissed: [] };
    }
  }

  get version() {
    return this.opts.version ?? VERSION;
  }

  private save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.state));
    } catch {
      /* notices are a nicety */
    }
  }

  dismiss(id: string) {
    if (!this.state.dismissed.includes(id)) this.state.dismissed = [...this.state.dismissed.slice(-200), id];
    // Dismissing "what's new" marks this version as seen.
    if (id.startsWith("new:")) this.state.lastSeenVersion = this.version;
    this.save();
  }

  /** Fetches the release list at most once a day (or now with force). Never throws. */
  async checkForUpdate(settings: UpdateSettings = {}, force = false): Promise<ReleaseInfo | undefined> {
    if (settings.check === false) return undefined;
    if (!force && this.state.checkedAt && Date.now() - this.state.checkedAt < DAY / 2) return this.available();
    this.checking ??= (async () => {
      try {
        const repo = settings.repo || DEFAULT_UPDATE_REPO;
        const r = await (this.opts.fetch ?? fetch)(`https://api.github.com/repos/${repo}/releases?per_page=10`, {
          headers: { accept: "application/vnd.github+json", "user-agent": "enclave-harness" },
          signal: AbortSignal.timeout(8000),
        });
        if (r.ok) this.state.release = newestRelease(await r.json());
        this.state.checkedAt = Date.now();
        this.save();
      } catch {
        /* offline is fine */
      } finally {
        this.checking = undefined;
      }
    })();
    await this.checking;
    return this.available();
  }

  /** The newer release, if the last check found one. */
  available(): ReleaseInfo | undefined {
    const r = this.state.release;
    return r && compareVersions(r.version, this.version) > 0 ? r : undefined;
  }

  /** Everything worth showing now, newest concerns first; `health` adds live problems. */
  list(health: Notice[] = []): Notice[] {
    const out: Notice[] = [];
    const r = this.available();
    if (r)
      out.push({
        id: `update:${r.version}`,
        level: "update",
        title: `Enclave ${r.version} is available`,
        body: firstLines(r.notes) || `You have ${this.version}.`,
        action: { label: "Get the update", url: r.url },
      });
    const n = whatsNew(this.version);
    if (n && this.state.lastSeenVersion !== this.version) {
      // A fresh install has nothing "new" to announce; only an upgrade does.
      if (this.state.lastSeenVersion === undefined) {
        this.state.lastSeenVersion = this.version;
        this.save();
      } else out.push({ id: `new:${this.version}`, level: "new", title: `What's new in ${n.version}`, body: n.items.map((i) => `• ${i}`).join("\n") });
    }
    out.push(...health);
    return out.filter((x) => x.sticky || !this.state.dismissed.includes(x.id));
  }
}

const firstLines = (s: string) =>
  s
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .slice(0, 3)
    .join("\n");
