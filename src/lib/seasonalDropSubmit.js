/**
 * Drop submit pipeline shared by the site (clan seasonal board, Delve) and the plugin API: D1
 * drop_inbox is the source of truth, R2 holds the screenshot, and the Discord/sheet/API relays are
 * optional and never fail a saved submit.
 */

import { siteHosts } from './siteDomain.js';
import { mediaUrl } from './media.js';
import { insertDropInbox } from './dropInbox.js';
import { scheduleSubmissionCheck } from './submissionCheck.js';

const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
export const MAX_NOTES_CHARS = 1000;
const MAX_PLUGIN_DATA_BYTES = 8 * 1024;

const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp']);

const SUBMISSION_METHOD_LABELS = {
  discord: 'Discord Webhook',
  sheet: 'Google Sheet',
  api: 'API',
};

/**
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
export function timingSafeEqualString(a, b) {
  const left = new TextEncoder().encode(String(a ?? ''));
  const right = new TextEncoder().encode(String(b ?? ''));
  const len = Math.max(left.length, right.length, 1);
  const x = new Uint8Array(len);
  const y = new Uint8Array(len);
  x.set(left);
  y.set(right);
  let diff = left.length ^ right.length;
  for (let i = 0; i < len; i += 1) diff |= x[i] ^ y[i];
  return diff === 0;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeCatalogKey(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[^a-z0-9 ]/g, '')
    .trim();
}

/**
 * @param {Array<{ boss_key?: string, item_name?: string }>|null|undefined} catalog
 * @param {string} boss
 * @param {string} item
 * @returns {boolean}
 */
export function catalogAllowsDrop(catalog, boss, item) {
  const bossKey = normalizeCatalogKey(boss);
  const itemKey = normalizeCatalogKey(item);
  if (!bossKey || !itemKey) return false;
  return (catalog || []).some(
    (row) =>
      normalizeCatalogKey(row?.boss_key) === bossKey &&
      normalizeCatalogKey(row?.item_name) === itemKey,
  );
}

/**
 * @param {unknown} raw
 * @returns {object|null}
 */
export function parsePluginData(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  const text = String(raw).trim();
  if (!text) return null;
  if (new TextEncoder().encode(text).length > MAX_PLUGIN_DATA_BYTES) {
    throw new Error('data exceeds the 8KB limit');
  }
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('data must be a JSON object');
  }
  return parsed;
}

/**
 * @param {unknown} rawName
 * @returns {string}
 */
export function sanitizeScreenshotName(rawName) {
  return (String(rawName || 'drop.png').replace(/[^a-zA-Z0-9._-]/g, '_') || 'drop.png').slice(
    0,
    80,
  );
}

/**
 * @param {Blob} screenshot
 * @param {{ requireImageType?: boolean }} [opts]
 * @returns {string|null} Error message, or null when valid
 */
export function validateScreenshot(screenshot, { requireImageType = false } = {}) {
  if (!(screenshot instanceof Blob)) return 'screenshot file is required';
  if (typeof screenshot.size === 'number' && screenshot.size > MAX_SCREENSHOT_BYTES) {
    return 'Screenshot exceeds the 8MB limit';
  }
  if (requireImageType) {
    const type = String(screenshot.type || '').toLowerCase();
    if (type && type !== 'application/octet-stream' && !ALLOWED_IMAGE_TYPES.has(type)) {
      return 'screenshot must be PNG, JPEG, or WebP';
    }
  }
  return null;
}

/**
 * @param {object|null|undefined} config Inbox config, or the active seasonal_events row without one.
 * @param {object} env
 * @returns {{ target: 'discord'|'sheet'|'api', destinationUrl: string, logWebhookUrl: string }}
 */
function resolveSeasonalDropDestination(config, env) {
  const targetRaw = String(config?.submission_target || config?.seasonal_submission_target || '')
    .trim()
    .toLowerCase();
  const target = targetRaw === 'sheet' || targetRaw === 'api' ? targetRaw : 'discord';
  const discordWebhookUrl = String(
    config?.discord_webhook_url ||
      config?.drop_discord_webhook_url ||
      env.SEASONAL_DROP_WEBHOOK_URL ||
      '',
  ).trim();
  const sheetWebhookUrl = String(
    config?.sheet_webhook_url ||
      config?.drop_sheet_webhook_url ||
      env.SEASONAL_DROP_SHEET_WEBHOOK_URL ||
      '',
  ).trim();
  const apiUrl = String(
    config?.api_url || config?.drop_api_url || env.SEASONAL_DROP_API_URL || '',
  ).trim();
  const destinationUrl =
    target === 'sheet' ? sheetWebhookUrl : target === 'api' ? apiUrl : discordWebhookUrl;
  const logWebhookUrl = String(
    config?.log_webhook_url ||
      config?.drop_log_webhook_url ||
      env.SEASONAL_DROP_LOG_WEBHOOK_URL ||
      '',
  ).trim();
  return { target, destinationUrl, logWebhookUrl };
}

/**
 * @param {string} webhookUrl
 * @param {object} details
 * @returns {Promise<void>}
 */
async function sendSeasonalSubmissionLog(webhookUrl, details) {
  const url = String(webhookUrl || '').trim();
  if (!url) return;

  const {
    rsn,
    team,
    boss,
    item,
    method,
    screenshotUrl,
    screenshotBlob,
    screenshotName,
    ok,
    statusText,
    detail,
    submittedBy,
    logoUrl,
    timestamp,
  } = details || {};

  const methodLabel = SUBMISSION_METHOD_LABELS[method] || String(method || 'Unknown');
  const statusValue =
    `${ok ? '✅' : '❌'} ${String(statusText || (ok ? 'Submitted successfully' : 'Error'))}`.slice(
      0,
      256,
    );

  const embed = {
    title: 'Seasonal Drop Submission Attempt',
    color: ok ? 0x22c55e : 0xef4444,
    author: {
      name: 'Iron Forged • Seasonal Drops',
      ...(logoUrl ? { icon_url: logoUrl } : {}),
    },
    ...(logoUrl ? { thumbnail: { url: logoUrl } } : {}),
    fields: [
      { name: 'RSN', value: String(rsn || 'Unknown').slice(0, 256) || 'Unknown', inline: true },
      {
        name: 'Team',
        value: String(team || 'Unassigned').slice(0, 256) || 'Unassigned',
        inline: true,
      },
      { name: 'Submission Method', value: methodLabel.slice(0, 256), inline: true },
      { name: 'Boss', value: String(boss || '—').slice(0, 256) || '—', inline: true },
      { name: 'Item', value: String(item || '—').slice(0, 256) || '—', inline: true },
      { name: 'Status', value: statusValue, inline: false },
      ...(detail ? [{ name: 'Detail', value: String(detail).slice(0, 1024) }] : []),
    ],
    footer: { text: `Submitted by ${submittedBy || 'unknown'}`.slice(0, 2048) },
    timestamp: timestamp || new Date().toISOString(),
  };

  try {
    if (screenshotBlob instanceof Blob) {
      const safeName = String(screenshotName || 'drop.png');
      embed.image = { url: `attachment://${safeName}` };
      const form = new FormData();
      form.append('payload_json', JSON.stringify({ embeds: [embed] }));
      form.append('files[0]', screenshotBlob, safeName);
      await fetch(url, { method: 'POST', body: form });
      return;
    }
    if (screenshotUrl) {
      embed.image = { url: screenshotUrl };
    }
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [embed] }),
    });
  } catch (logError) {
    console.warn(`Seasonal drop log webhook failed (non-fatal): ${String(logError).slice(0, 300)}`);
  }
}

/**
 * Uploads the screenshot to R2 and returns its key (the stored value). Best-effort — null on failure.
 *
 * @param {object} env
 * @param {object|null} activeEvent
 * @param {Blob} screenshot
 * @param {string} safeName
 * @returns {Promise<string|null>}
 */
export async function uploadSeasonalScreenshot(env, activeEvent, screenshot, safeName) {
  try {
    if (!env.SUBMISSIONS_BUCKET) return { key: null };
    const eventFolder = String(activeEvent?.id || 'notable_drops').replace(/[^a-zA-Z0-9._-]/g, '_');
    const bytes = new Uint8Array(await screenshot.arrayBuffer());
    const key = `seasonal-drops/${eventFolder}/${Date.now()}-${safeName}`;
    // Never store a client-chosen non-image type: the object is served from our own origins.
    const type = String(screenshot.type || '').toLowerCase();
    await env.SUBMISSIONS_BUCKET.put(key, bytes, {
      httpMetadata: {
        contentType: ALLOWED_IMAGE_TYPES.has(type) ? type : 'application/octet-stream',
      },
    });
    return { key };
  } catch (uploadError) {
    console.warn(
      `Seasonal drop R2 upload failed (non-fatal): ${String(uploadError).slice(0, 300)}`,
    );
    return { key: null };
  }
}

/**
 * Writes the drop to R2 + D1 inbox first. Sheet/Discord/API relay is best-effort.
 *
 * @param {object} env
 * @param {D1Database} db
 * @param {object} input
 * @returns {Promise<{ ok: boolean, status: number, body: object }>}
 */
export async function submitSeasonalDrop(env, db, input) {
  const {
    activeEvent = null,
    inboxConfig = null,
    boss,
    item,
    notes,
    screenshot,
    submitterRsn,
    submittedBy,
    submittedByDiscordId = '',
    teamLabel = 'Unassigned',
    source = 'web',
    client = '',
    pluginData = null,
    eventId = null,
    ctx = null,
  } = input;

  const { target, destinationUrl, logWebhookUrl } = resolveSeasonalDropDestination(
    inboxConfig || activeEvent,
    env,
  );

  const rawName = screenshot instanceof File && screenshot.name ? screenshot.name : 'drop.png';
  const safeName = sanitizeScreenshotName(rawName);
  const submittedAt = new Date().toISOString();
  const uploaded = await uploadSeasonalScreenshot(env, activeEvent, screenshot, safeName);
  const screenshotKey = uploaded.key;
  // Rows store the key; only outbound relays (Discord, sheet) get a full URL.
  const screenshotUrl = screenshotKey
    ? mediaUrl(`https://${siteHosts(env).api}`, screenshotKey)
    : null;
  const incoming = pluginData && typeof pluginData === 'object' ? pluginData : {};
  const storedData = {
    ...incoming,
    rsn: incoming.rsn || submitterRsn || null,
    clan: incoming.clan || (source === 'web' ? 'Iron Forged' : null),
    boss: incoming.boss || boss,
    item_id: incoming.item_id ?? null,
    item_name: incoming.item_name || item,
    date: incoming.date || submittedAt.slice(0, 10),
    time: incoming.time || submittedAt.slice(11, 19),
    event_passphrase: incoming.event_passphrase || incoming.seasonal_event_passphrase || null,
    screenshot_key: screenshotKey,
    screenshot: Boolean(screenshotKey || screenshotUrl),
  };
  const logoUrl = String(
    env.IRONFORGED_LOGO_URL || `https://${siteHosts(env).site}/ironforged-icon.gif`,
  ).trim();
  const submissionId = crypto.randomUUID();

  try {
    await insertDropInbox(db, {
      id: submissionId,
      rsn: submitterRsn,
      boss,
      item,
      notes,
      data: storedData,
      screenshot_url: screenshotKey,
      client,
      source,
      submitted_by: submittedBy,
      submitted_by_discord_id: submittedByDiscordId,
      event_id: eventId || activeEvent?.id || null,
      created_at: submittedAt,
    });
    if (screenshotKey) scheduleSubmissionCheck(env, ctx, submissionId);
  } catch (inboxError) {
    console.error(`Drop inbox write failed: ${String(inboxError).slice(0, 300)}`);
    return {
      ok: false,
      status: 500,
      body: { error: 'Failed to store drop in inbox' },
    };
  }

  let deliveryOk = false;
  let logStatusText = destinationUrl ? '' : 'Stored in inbox (no relay configured)';
  let logDetail = '';

  if (destinationUrl && target === 'discord') {
    const embed = {
      title: 'New Seasonal Drop Submission',
      color: 0xf59e0b,
      fields: [
        { name: 'Boss', value: boss.slice(0, 256), inline: true },
        { name: 'Item', value: item.slice(0, 256), inline: true },
        ...(submitterRsn ? [{ name: 'RSN', value: submitterRsn.slice(0, 256), inline: true }] : []),
        ...(notes ? [{ name: 'Notes', value: notes.slice(0, 1024), inline: false }] : []),
        ...(screenshotUrl
          ? [{ name: 'Image URL', value: screenshotUrl.slice(0, 1024), inline: false }]
          : []),
      ],
      image: { url: `attachment://${safeName}` },
      footer: { text: `Submitted by ${submittedBy}`.slice(0, 2048) },
      timestamp: submittedAt,
    };
    const discordForm = new FormData();
    discordForm.append('payload_json', JSON.stringify({ embeds: [embed] }));
    discordForm.append('files[0]', screenshot, safeName);

    try {
      const dcRes = await fetch(destinationUrl, { method: 'POST', body: discordForm });
      if (!dcRes.ok) {
        logDetail = (await dcRes.text().catch(() => '')).slice(0, 300);
        logStatusText = `Inbox saved; Discord relay failed (HTTP ${dcRes.status})`;
      } else {
        deliveryOk = true;
        logStatusText = 'Submitted successfully';
      }
    } catch (deliveryError) {
      logStatusText = 'Inbox saved; Discord webhook request failed';
      logDetail = String(deliveryError).slice(0, 300);
    }
  } else if (destinationUrl) {
    const payload = {
      event_id: activeEvent?.id || null,
      type: source === 'plugin' ? 'plugin_submission' : 'web_submission',
      source,
      client: client || null,
      boss,
      item,
      notes,
      data: storedData,
      rsn: submitterRsn,
      screenshot_url: screenshotUrl,
      submitted_by: submittedBy,
      submitted_by_discord_id: String(submittedByDiscordId || ''),
      submitted_at: submittedAt,
      submission_id: submissionId,
    };
    try {
      const relayRes = await fetch(destinationUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!relayRes.ok) {
        logDetail = (await relayRes.text().catch(() => '')).slice(0, 300);
        logStatusText = `Inbox saved; ${target} relay failed (HTTP ${relayRes.status})`;
      } else {
        const relayBody = await relayRes.json().catch(() => null);
        if (relayBody && relayBody.ok === false) {
          logDetail = String(relayBody.error || '').slice(0, 300);
          logStatusText = `Inbox saved; ${target} relay rejected the submission`;
        } else {
          deliveryOk = true;
          logStatusText = 'Submitted successfully';
        }
      }
    } catch (deliveryError) {
      logStatusText = `Inbox saved; ${target} relay request failed`;
      logDetail = String(deliveryError).slice(0, 300);
    }
  }

  await sendSeasonalSubmissionLog(logWebhookUrl, {
    rsn: submitterRsn,
    team: teamLabel,
    boss,
    item,
    method: target,
    screenshotUrl,
    screenshotBlob: screenshot,
    screenshotName: safeName,
    ok: true,
    statusText: logStatusText || 'Stored in inbox',
    detail: logDetail,
    submittedBy,
    logoUrl,
    timestamp: submittedAt,
  });

  try {
    await db
      .prepare(
        `INSERT INTO seasonal_drop_submissions (id, rsn, team, boss, item, notes, screenshot_url, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        submissionId,
        submitterRsn,
        '',
        boss,
        item,
        notes || (pluginData ? JSON.stringify(pluginData) : null),
        screenshotKey,
        submittedAt,
      )
      .run();
  } catch (archiveError) {
    console.warn(`Seasonal drop archive failed (non-fatal): ${String(archiveError).slice(0, 300)}`);
  }

  return {
    ok: true,
    status: 200,
    body: {
      success: true,
      inbox: true,
      target,
      relayed: deliveryOk,
      screenshot_url: screenshotUrl,
      submission_id: submissionId,
    },
  };
}
