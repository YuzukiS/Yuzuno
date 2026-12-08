import { useState } from "react";
import { api, errorText } from "./api";
import { useLanguage } from "./i18n";
import type { UpdateHandoff } from "./updates";
import { updatesText } from "./updates-text";

/**
 * Whether an update keeps busy local Claude sessions running instead of
 * waiting for them (YN-266, core/src/updates/handoff.rs). Off until the user
 * turns it on; Core reads it when an update starts, so it applies from the
 * next one. Shown only where this Core can do it at all.
 */
export function UpdateHandoffSetting({
  handoff,
  refresh,
}: {
  handoff: UpdateHandoff;
  refresh: () => Promise<void>;
}) {
  const t = updatesText(useLanguage()).handoff;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  async function turn(enabled: boolean) {
    setSaving(true);
    setError("");
    try {
      await api("/updates/handoff", { method: "POST", body: JSON.stringify({ enabled }) });
      await refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="settings-group update-handoff">
      <label className="settings-row">
        <span className="settings-row-main">
          <span className="settings-row-title">{t.title}</span>
          <span className="settings-row-help">{t.help}</span>
          {error && (
            <span className="settings-row-help updates-error" role="alert">
              {error}
            </span>
          )}
        </span>
        <input
          type="checkbox"
          role="switch"
          className="settings-toggle"
          aria-label={t.title}
          checked={handoff.enabled}
          disabled={saving}
          onChange={(event) => void turn(event.target.checked)}
        />
      </label>
    </div>
  );
}
