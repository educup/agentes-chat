import { LICENSE_URL } from "@agenteschat/client/lib/about";
import { FORK_PRIVACY } from "@agenteschat/client/lib/fork-privacy";
import { brand } from "@agenteschat/i18n/brand";
import { DOCS_SITE } from "@agenteschat/i18n/docs";
import { Button, MenuItem, MoreMenu, Section, SettingRow, Switch } from "@agenteschat/ui";
import { type ReactNode, useEffect, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { useHost } from "../../app";
import { EDUCUP_RELEASES } from "../../control/distribution";
import { AUTO_UPDATE_PREF, autoUpdateOn, noteLines } from "../../control/version";
import { readPref, type UpdateCheck, useAppInfo, useLocalServer } from "../../hooks";
import { hintFor } from "../../ui/settings";
import { useToast } from "../../ui/Toast";
import { clock } from "../../ui/time";
import { writeAutoUpdate } from "./fixes";

/**
 * App settings › Updates (ADR 0036 §9): one group, the version's row first with its state and Check now, or Update and
 * reopen when one is out. One click downloads the signed update, with its progress and Cancel under that row, installs
 * it and reopens the app. When that can't happen (a release without the updater bundle, a failed or stalled download, a
 * Linux package) the download and, on a Mac, the manual steps come back.
 */
export function Updates({ update }: { update: UpdateCheck }) {
  const { t } = useTranslation();
  if (EDUCUP_RELEASES) return <ManualUpdates releaseUrl={EDUCUP_RELEASES} version={update.version} />;
  if (FORK_PRIVACY) {
    return (
      <div className="dk-group" data-focus="updates">
        <Section title={t("desktop.prefs.updates.title")}>
          <SettingRow title={t("desktop.settings.app.version", { version: update.version ?? "…" })} />
        </Section>
      </div>
    );
  }
  return <UpdateControls update={update} />;
}

function ManualUpdates({ releaseUrl, version }: { releaseUrl: string; version: string | null }) {
  const { t } = useTranslation();
  const host = useHost();
  return (
    <div className="dk-group" data-focus="updates">
      <Section title={t("desktop.prefs.updates.title")}>
        <SettingRow title={t("desktop.settings.app.version", { version: version ?? "…" })}>
          <Button size="sm" icon="download" onClick={() => void host.openExternal(releaseUrl).catch(() => {})}>
            {t("desktop.prefs.updates.checkNow")}
          </Button>
        </SettingRow>
      </Section>
    </div>
  );
}

export function UpdateControls({ update }: { update: UpdateCheck }) {
  const { t, i18n } = useTranslation();
  const host = useHost();
  const toast = useToast();
  const { latest, available, required } = update.state;
  const [installing, setInstalling] = useState(false);
  const [progress, setProgress] = useState<{ got: number; total: number | null } | null>(null);
  const [manual, setManual] = useState(false);
  const local = useLocalServer();
  // Installing at night is on by default; the essentials follow a change here (`writeAutoUpdate`).
  const [auto, setAuto] = useState(() => autoUpdateOn(readPref<boolean | null>(AUTO_UPDATE_PREF, null)));
  useEffect(() => {
    const reread = () => setAuto(autoUpdateOn(readPref<boolean | null>(AUTO_UPDATE_PREF, null)));
    window.addEventListener("storage", reread);
    return () => window.removeEventListener("storage", reread);
  }, []);
  const details = useAppInfo()?.details;
  useEffect(() => host.onUpdateProgress((got, total) => setProgress({ got, total })), [host]);

  const install = async () => {
    setInstalling(true);
    setProgress(null);
    try {
      // true: the app is about to reopen as the new version; the card stays until then.
      if (await host.installUpdate()) return;
      setManual(true);
    } catch (e) {
      // Cancel: nothing was installed, and Update and reopen is back.
      if (e !== "cancelled") {
        toast(t("desktop.prefs.updates.installFailed"), "alert");
        setManual(true);
      }
    }
    setInstalling(false);
  };
  const percent = progress?.total ? Math.min(100, Math.floor((progress.got / progress.total) * 100)) : 0;
  // Whole: it installs now (seconds), and there is nothing left to cancel.
  const whole = percent === 100;

  const copyDetails = async (line: string) => {
    try {
      await navigator.clipboard.writeText(line);
      toast(t("desktop.common.copied"), "copy");
    } catch {
      toast(t("desktop.common.error"), "alert");
    }
  };

  const checkNow = async () => {
    const result = await update.check();
    if (!result) toast(t("desktop.prefs.updates.checkFailed"), "alert");
    else if (!result.available) toast(t("desktop.prefs.updates.latestAlready"));
  };

  // Known newer and installable here: the version's row offers it, and shows its download under it while it runs.
  const installNow = available && latest && !manual;
  const checked = update.checkedAt
    ? t("desktop.prefs.updates.lastCheck", { time: clock(new Date(update.checkedAt).toISOString(), i18n.language) })
    : t("desktop.prefs.updates.neverChecked");

  return (
    <div className="dk-group" data-focus="updates">
      <Section title={t("desktop.prefs.updates.title")}>
        <SettingRow
          title={t("desktop.settings.app.version", { version: update.version ?? "…" })}
          hint={
            local.run ? hintFor(t, t("desktop.prefs.updates.title"), t("desktop.server.updatesWithApp")) : undefined
          }
          status={
            // Its state in words, in its colour (never a pill). Before any check nothing is known: that alone.
            required ? (
              <span>
                <span className="dk-sx__warn">{t("desktop.prefs.updates.required")}</span>
                {` · ${checked}`}
              </span>
            ) : available && latest ? (
              <span>
                <span className="dk-sx__warn">{t("desktop.prefs.updates.newer", { version: latest.version })}</span>
                {` · ${checked}`}
              </span>
            ) : update.checkedAt ? (
              <span>
                <span className="dk-sx__ok">{t("desktop.prefs.updates.upToDate")}</span>
                {` · ${checked}`}
              </span>
            ) : (
              checked
            )
          }
          under={
            installNow &&
            installing && (
              <div className="dk-upd" aria-live="polite">
                <div className="dk-upd__line">
                  <span className="dk-upd__label">
                    {whole ? t("desktop.prefs.updates.installing") : t("desktop.prefs.updates.downloading")}
                  </span>
                  {!whole && (
                    <Button
                      size="sm"
                      className="dk-upd__cancel"
                      onClick={() => void host.cancelUpdate().catch(() => {})}
                    >
                      {t("desktop.common.cancel")}
                    </Button>
                  )}
                </div>
                <div
                  className="dk-bar"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={progress?.total ? percent : undefined}
                  aria-label={t("desktop.prefs.updates.downloading")}
                >
                  <span style={{ width: `${percent}%` }} />
                </div>
              </div>
            )
          }
        >
          {installNow ? (
            !installing && (
              <Button size="sm" variant="primary" icon="download" onClick={() => void install()}>
                {t("desktop.prefs.updates.install")}
              </Button>
            )
          ) : (
            <Button size="sm" loading={update.checking} onClick={() => void checkNow()}>
              {t("desktop.prefs.updates.checkNow")}
            </Button>
          )}
          {details && (
            <MoreMenu>
              <MenuItem icon="copy" onSelect={() => void copyDetails(details)}>
                {t("desktop.prefs.updates.copyDetails")}
              </MenuItem>
            </MoreMenu>
          )}
        </SettingRow>
        <SettingRow
          htmlFor="auto-update"
          title={t("desktop.prefs.updates.autoInstall")}
          hint={hintFor(t, t("desktop.prefs.updates.autoInstall"), t("desktop.prefs.updates.autoInstallDesc"))}
        >
          <Switch
            id="auto-update"
            checked={auto}
            onCheckedChange={(on) => {
              setAuto(on);
              writeAutoUpdate(on);
            }}
          />
        </SettingRow>
      </Section>

      {available && latest && (
        <>
          {manual && (
            <Section title={t("desktop.prefs.updates.howTitle")}>
              {host.platform === "mac" ? (
                <ol className="dk-steps-list">
                  <li>{t("desktop.prefs.updates.step1")}</li>
                  <li>{t("desktop.prefs.updates.step2")}</li>
                  <li>{t("desktop.prefs.updates.step3")}</li>
                </ol>
              ) : (
                <p className="dk-help">{t("desktop.prefs.updates.installerNote")}</p>
              )}
              <div className="dk-ver__acts">
                <Button variant="primary" icon="download" onClick={() => void host.openExternal(latest.url)}>
                  {t("desktop.prefs.updates.download", { version: latest.version })}
                </Button>
                <span className="dk-help">{t("desktop.prefs.updates.keepNote")}</span>
              </div>
            </Section>
          )}
          {noteLines(latest.notes).length > 0 && (
            <Section title={t("desktop.prefs.updates.whatsNew", { version: latest.version })}>
              <ul className="dk-changes">
                {noteLines(latest.notes).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </Section>
          )}
        </>
      )}
    </div>
  );
}

/** An outside page, opened in the browser. */
function Out({ href, children }: { href: string; children?: ReactNode }) {
  const host = useHost();
  return (
    <button type="button" className="ac-link dk-link" onClick={() => void host.openExternal(href).catch(() => {})}>
      {children}
    </button>
  );
}

/**
 * App settings › About: with the server here, its versions and the way to Jev's key (its owner sets it on the web,
 * and the app has no session there to read it with); then AGPL-3.0's Appropriate Legal Notices and the attribution
 * the section 7(b) term in NOTICE requires, with no setting that hides them.
 */
export function About() {
  const { t } = useTranslation();
  const host = useHost();
  const local = useLocalServer();
  const address = local.publicUrl ?? local.url ?? "";
  const running = local.phase === "running";
  // This link offers the bundled desktop's source. The server's own About page uses its deployed SOURCE_URL.
  const desktopSource = import.meta.env.VITE_DESKTOP_SOURCE_URL ?? brand.sourceUrl;
  return (
    <div className="dk-group" data-focus="about">
      <Section title={t("settings.section.about")}>
        {local.run && local.installedVersion && (
          <SettingRow title={t("desktop.server.installedVersion")} status={local.installedVersion} />
        )}
        {local.run && local.serverVersion && (
          <SettingRow title={t("desktop.server.internalVersion")} status={local.serverVersion} />
        )}
        {local.run && (
          <SettingRow
            title={t("desktop.server.jev")}
            hint={hintFor(t, t("desktop.server.jev"), t("desktop.server.jevText"))}
          >
            <Button
              size="sm"
              disabled={!running}
              onClick={() => void host.openExternal(`${address}/?open=jev`).catch(() => {})}
            >
              {t("desktop.servers.open")}
            </Button>
          </SettingRow>
        )}
        {/* AGPL-3.0's Appropriate Legal Notices and the 7(b) attribution (NOTICE): always in sight, as one line. */}
        <p className="dk-help">
          <Trans i18nKey="settings.about.basedOn" components={{ site: <Out href={DOCS_SITE} /> }} />
          {" · "}
          <Trans i18nKey="settings.about.license" components={{ license: <Out href={LICENSE_URL} /> }} />{" "}
          <Out href={desktopSource}>{t("settings.about.source")}</Out>
          {" · "}
          {t("settings.about.copyright")}
        </p>
      </Section>
    </div>
  );
}
