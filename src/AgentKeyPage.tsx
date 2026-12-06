import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import type { ApiKey, OnboardingPackage } from './api';
import { formatTime } from './helpers';

// Admin sub-page: one role agent's dedicated API key page (ticket
// db778d3b). The onboarding document view shows no key material at
// all — key handling lives only here, reached from Admin ->
// Onboarding. Per project + role agent: the current key status, a
// rotate action (the full fresh key is shown once, with a copy
// button), and the issuance / rotation history (every key the agent
// ever had, active and revoked).
//
// The one-time display follows the AdminApiKeys pattern (D2): the
// fresh key closes only when the admin confirms "I have saved this
// key" (enabled by copying first), and leaving the page with an
// unsaved key warns instead of discarding it. D2 governs over the
// looser D3 wording ("the same one-time display").
//
// Data comes from existing endpoints only — no new backend route:
// the admin onboarding package resolves the project + role to the
// agent (and enforces the 8594dd73 workflow-role gate: a role
// outside the project's active workflow is 404 agent_not_found, so
// it gets no key page), and the admin per-user keys list carries
// the status and the history (active and revoked rows alike).
// Rotating calls the 3c34953d rotate endpoint.
export default function AgentKeyPage({
  projectId,
  role,
  onBack,
}: {
  projectId: string;
  role: string;
  onBack: () => void;
}) {
  const [pkg, setPkg] = useState<OnboardingPackage | null>(null);
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  // The freshly rotated key: shown exactly once after a rotation,
  // with its own copy button. `confirmRotate` arms the two-step
  // confirmation: rotating invalidates the old key, so any running
  // agent using it breaks.
  const [rotatedKey, setRotatedKey] = useState<string | null>(null);
  const [rotating, setRotating] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  // `keyCopied` latches once the key is copied and stays latched
  // until the key is saved: it enables "I have saved this key",
  // and must never reset on a timer, or the confirm would
  // re-disable itself.
  const [keyCopied, setKeyCopied] = useState(false);
  // The one-time key is unsaved until the admin confirms it: only
  // then may the page be left without a warning.
  const hasUnsavedKey = rotatedKey !== null;
  const [leaving, setLeaving] = useState(false);

  const loadPage = useCallback(async () => {
    setLoading(true);
    setError('');
    setNotice('');
    setRotatedKey(null);
    setConfirmRotate(false);
    setKeyCopied(false);
    try {
      // The package resolves the agent and enforces the workflow
      // gate; its document and bundle are not rendered here.
      const loaded = await api.getOnboardingPackage(projectId, role);
      setPkg(loaded);
      setKeys(await api.adminListApiKeys(loaded.agent.id));
    } catch (err) {
      setPkg(null);
      setKeys([]);
      setError(err instanceof Error ? err.message : 'Failed to load API keys.');
    } finally {
      setLoading(false);
    }
  }, [projectId, role]);

  useEffect(() => {
    void loadPage();
  }, [loadPage]);

  // Fallback copy for browsers where the Clipboard API is
  // unavailable — the deployed site is plain http, not a secure
  // context, so navigator.clipboard is undefined there. Selects a
  // temporary textarea and copies with execCommand; throws when the
  // copy does not take.
  function copyTextFallback(text: string) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    try {
      if (!document.execCommand('copy')) throw new Error('execCommand copy failed');
    } finally {
      document.body.removeChild(area);
    }
  }

  // Copy the freshly rotated key (Clipboard API first, textarea
  // fallback when it is unavailable or fails).
  async function handleCopyKey() {
    if (!rotatedKey) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(rotatedKey);
      } else {
        copyTextFallback(rotatedKey);
      }
    } catch {
      try {
        copyTextFallback(rotatedKey);
      } catch {
        setNotice('Copy failed — select the key text and copy it manually.');
        return;
      }
    }
    setKeyCopied(true);
  }

  // "I have saved this key": the only way the one-time panel closes.
  function handleSavedKey() {
    setRotatedKey(null);
    setKeyCopied(false);
  }

  // Back to onboarding: with an unsaved key, warn instead of
  // silently discarding it.
  function handleBack() {
    if (hasUnsavedKey) {
      setLeaving(true);
      return;
    }
    onBack();
  }

  // "Stay and copy it": drop the warning, keep the key panel.
  function handleStay() {
    setLeaving(false);
  }

  // "Leave without saving": discard the key, then go back.
  function handleLeaveAnyway() {
    setRotatedKey(null);
    setKeyCopied(false);
    setLeaving(false);
    onBack();
  }

  // Rotate this role agent's API key (ticket 3c34953d): the old key
  // stops working immediately, so the first click only arms the
  // confirmation and the second performs the rotation. The fresh key
  // is shown once, below, in the one-time panel: it closes only
  // when the admin confirms it is saved, and leaving the page with
  // it unsaved warns instead of discarding it. The key list is
  // reloaded afterwards, so the old key shows as revoked in the
  // history.
  async function handleRotateKey() {
    if (!pkg || rotating) return;
    if (!confirmRotate) {
      setConfirmRotate(true);
      return;
    }
    setConfirmRotate(false);
    setRotating(true);
    setError('');
    setNotice('');
    try {
      const rotated = await api.rotateOnboardingKey(projectId, role);
      setRotatedKey(rotated.key ?? null);
      setKeyCopied(false);
      setNotice('Key rotated — the old key no longer works. Copy the new key now; it is shown only once.');
      setKeys(await api.adminListApiKeys(pkg.agent.id));
    } catch (err) {
      setRotatedKey(null);
      setError(err instanceof Error ? err.message : 'Failed to rotate the API key.');
    } finally {
      setRotating(false);
    }
  }

  // History reads newest first; the current (active) key is the
  // newest non-revoked row.
  const sortedKeys = [...keys].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  const activeKey = sortedKeys.find((k) => !k.revoked_at) ?? null;

  return (
    <div className="card">
      <p>
        <button type="button" className="link" onClick={handleBack}>
          ← Back to onboarding
        </button>
      </p>
      {error && <div className="banner error">{error}</div>}
      {notice && <div className="banner notice">{notice}</div>}
      {loading && <p className="muted">Loading…</p>}
      {pkg && (
        <>
          <p className="muted">
            {pkg.project.name} · {pkg.role_label} ({pkg.agent.username})
          </p>
          <h3 className="section">Current key</h3>
          {activeKey ? (
            <p>
              <code>{activeKey.key_prefix}…</code>
            </p>
          ) : (
            <p className="muted">No active key for this agent.</p>
          )}
          {activeKey && (
            <p className="muted">
              Created: {formatTime(activeKey.created_at)} · Last used:{' '}
              {activeKey.last_used_at ? formatTime(activeKey.last_used_at) : 'Never'}
            </p>
          )}
          <p>
            <button
              type="button"
              className="link"
              onClick={() => void handleRotateKey()}
              disabled={rotating || loading || rotatedKey !== null}
            >
              {rotating ? 'Rotating…' : 'Rotate key'}
            </button>
          </p>
          {confirmRotate && (
            <p>
              Rotating invalidates the old key immediately — any running agent using it
              stops working until its key file is updated.{' '}
              <button
                type="button"
                className="link"
                onClick={() => void handleRotateKey()}
                disabled={rotating || loading || rotatedKey !== null}
              >
                Confirm rotate
              </button>{' '}
              <button type="button" className="link" onClick={() => setConfirmRotate(false)}>
                Cancel
              </button>
            </p>
          )}
          {rotatedKey && (
            <div className="keypanel">
              <h3>New key — shown only once</h3>
              <p className="warn">
                Copy it now and store it in the agent&apos;s key file. If you leave this page before saving
                it, the key is gone forever — it is never shown again.
              </p>
              <code>{rotatedKey}</code>
              <p>
                <button type="button" className="primary" onClick={() => void handleCopyKey()}>
                  {keyCopied ? 'Copied ✓' : 'Copy key'}
                </button>{' '}
                <button
                  type="button"
                  className="smallbtn ghost"
                  onClick={handleSavedKey}
                  disabled={!keyCopied}
                >
                  I have saved this key
                </button>
              </p>
              <p className="muted">
                The Copy button enables “I have saved this key” — the panel only closes once you confirm.
              </p>
            </div>
          )}
          {leaving && (
            <div className="keypanel">
              <h3>You have not saved the new key yet</h3>
              <p className="warn">
                Leaving now loses the key forever — it was shown only once and is never stored. Copy it
                first, then confirm “I have saved this key”.
              </p>
              <p>
                <button type="button" className="primary" onClick={handleStay}>
                  Stay and copy it
                </button>{' '}
                <button type="button" className="link danger" onClick={handleLeaveAnyway}>
                  Leave without saving
                </button>
              </p>
            </div>
          )}
          <h3 className="section">Issuance history</h3>
          {sortedKeys.length === 0 ? (
            <p className="muted">No keys issued yet for this agent.</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Key</th>
                  <th>Created</th>
                  <th>Issued by</th>
                  <th>Last used</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {sortedKeys.map((k) => (
                  <tr key={k.id}>
                    <td>
                      <code>{k.key_prefix}…</code>
                    </td>
                    <td>{formatTime(k.created_at)}</td>
                    <td>{k.created_by_name ?? 'unknown'}</td>
                    <td>{k.last_used_at ? formatTime(k.last_used_at) : 'Never'}</td>
                    <td>
                      {k.revoked_at ? `Revoked ${formatTime(k.revoked_at)}` : 'Active'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="muted">
            The full key is shown only once, when it is created or rotated — the server
            never stores it, so a lost key can only be replaced by rotating. The
            onboarding document carries no key material; key handling lives only on
            this page.
          </p>
        </>
      )}
    </div>
  );
}
