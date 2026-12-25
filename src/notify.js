// One place that delivers owner-facing messages (Telegram first, SMS as fallback) so proactive features need not know the channel.
export function createNotifier({ config, telegram, sms, store, log = () => {} } = {}) {
  const sent = { ok: 0, failed: 0, lastAt: null, lastError: null };
  const record = ok => { if (ok) { sent.ok += 1; sent.lastAt = new Date().toISOString(); } else sent.failed += 1; return ok; };

  async function notify(text, { urgent = false, kind = 'info', buttons } = {}) {
    const body = String(text ?? '').trim();
    if (!body) return false;
    try {
      if (telegram?.sendToOwner && await telegram.sendToOwner(body, buttons ? { buttons } : undefined)) { await store?.audit?.({ type: 'notified', channel: 'telegram', kind, urgent }); return record(true); }
      if (urgent && config?.smsEnabled && config.ownerPhones?.length && config.twilioPhoneNumber && store?.createPreparedSms) {
        await store.createPreparedSms({ id: `notify-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`, from: config.ownerPhones[0], to: config.twilioPhoneNumber, status: 'prepared', response: body.slice(0, config.smsMaxReplyChars || 600), createdAt: new Date().toISOString(), kind });
        sms?.processPending?.().catch(() => {});
        await store.audit?.({ type: 'notified', channel: 'sms', kind, urgent });
        return record(true);
      }
    } catch (error) { sent.lastError = String(error?.message ?? error).slice(0, 200); log(sent.lastError); }
    return record(false);
  }
  async function notifyPhoto(args) { try { return record(Boolean(await telegram?.sendPhotoToOwner?.(args))); } catch (e) { sent.lastError = String(e?.message ?? e).slice(0, 200); return record(false); } }
  async function notifyFile(args) { try { return record(Boolean(await telegram?.sendDocumentToOwner?.(args))); } catch (e) { sent.lastError = String(e?.message ?? e).slice(0, 200); return record(false); } }
  return { notify, notifyPhoto, notifyFile, status: () => ({ ...sent }) };
}
