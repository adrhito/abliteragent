// /live: one screenshot message in the chat that keeps replacing itself, then ends on its own.
// Nothing is exposed to the internet; the bot just edits its own message.
const RUNNING = 'Live view of the sandbox (black means nothing is open). Send /live stop to end it.';
const ENDED = 'Live view ended. Send /live to start it again.';
const MAX_FAILURES = 3;

const pause = (ms, signal) => new Promise(resolve => {
  if (signal.aborted) return resolve();
  const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms); timer.unref?.();
  signal.addEventListener('abort', done, { once: true });
});

export function createLiveFeed({ screen, send, edit, sleep = pause, now = Date.now, intervalMs = 3000, durationMs = 180000 }) {
  let current = null; // { abort, done }
  async function run(abort, messageId, last) {
    const end = now() + durationMs;
    let failures = 0;
    while (!abort.signal.aborted && now() < end && failures < MAX_FAILURES) {
      await sleep(intervalMs, abort.signal);
      if (abort.signal.aborted) break;
      const shot = await screen().catch(() => null);
      if (!shot) { failures++; continue; }
      // Telegram refuses an edit that changes nothing, so an unchanged screen is left alone.
      if (shot.data.equals(last)) { failures = 0; continue; }
      if (await edit(messageId, { data: shot.data, caption: RUNNING }).catch(() => false)) { last = shot.data; failures = 0; } else failures++;
    }
    await edit(messageId, { data: last, caption: ENDED }).catch(() => false);
  }
  async function stop() {
    const session = current;
    if (!session) return false;
    current = null; session.abort.abort();
    await session.done;
    return true;
  }
  let starting = null;
  async function begin() {
    await stop();
    const shot = await screen().catch(() => null);
    if (!shot) return 'The sandbox desktop is not reachable right now.';
    const messageId = await send({ data: shot.data, caption: RUNNING }).catch(() => null);
    if (!messageId) return 'I could not send the screenshot.';
    const session = { abort: new AbortController() };
    session.done = run(session.abort, messageId, shot.data).finally(() => { if (current === session) current = null; });
    current = session;
    return '';
  }
  // Returns '' when the picture is up, otherwise what to tell the owner. The refreshing carries on in the background.
  const start = () => (starting ??= begin().finally(() => { starting = null; }));
  return { start, stop, running: () => current !== null, finished: () => current?.done ?? Promise.resolve() };
}
