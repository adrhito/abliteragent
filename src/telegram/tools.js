// Agent tools that push a screenshot or a file from the sandbox worker to the owner's Telegram chat.
const FILE_MAX = 6 * 1024 * 1024; // the worker's read_base64 limit
const CAPTION_MAX = 1000;
const PATH_MAX = 1024;

const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function fail(message) { return { ok: false, delivered: false, error: message, untrusted: true }; }

function decode(answer) {
  const raw = answer?.base64 ?? answer?.data ?? answer?.content;
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw);
  if (typeof raw === 'string') return Buffer.from(raw.replace(/^data:[^,]*,/, ''), 'base64');
  return null;
}

function validate(args, allowed, required = []) {
  if (args === undefined || args === null) args = {};
  if (!plainObject(args)) return { error: 'Arguments must be an object.' };
  for (const key of Object.keys(args)) if (!allowed.includes(key)) return { error: `Unknown argument: ${key.slice(0, 40)}` };
  for (const key of required) if (typeof args[key] !== 'string' || !args[key].trim()) return { error: `${key} is required.` };
  if (args.caption !== undefined && typeof args.caption !== 'string') return { error: 'caption must be a string.' };
  if (typeof args.path === 'string' && (args.path.length > PATH_MAX || /[\u0000-\u001f]/.test(args.path))) return { error: 'path is invalid.' };
  return { value: { ...args, caption: typeof args.caption === 'string' ? args.caption.slice(0, CAPTION_MAX) : undefined } };
}

export function createTelegramTools({ telegram, remote } = {}) {
  const definitions = () => [
    {
      type: 'function',
      function: {
        name: 'send_screenshot',
        description: 'Take a screenshot of the sandbox desktop and send it to the owner on Telegram. Reports whether it was delivered.',
        parameters: { type: 'object', properties: { caption: { type: 'string', description: 'Optional short caption.' } }, additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'send_file',
        description: 'Send a file from the sandbox (up to 6 MiB) to the owner on Telegram. Reports whether it was delivered.',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string', description: 'Path of the file inside the sandbox.' }, caption: { type: 'string', description: 'Optional short caption.' } },
          required: ['path'], additionalProperties: false,
        },
      },
    },
  ];

  const workerReady = () => Boolean(remote && typeof remote.raw === 'function' && remote.status?.().configured !== false);

  async function screenshot(args) {
    const v = validate(args, ['caption']);
    if (v.error) return fail(v.error);
    if (!workerReady()) return fail('The sandbox worker is not configured, so there is no screen to capture. Nothing was sent.');
    if (!telegram?.sendPhotoToOwner) return fail('Telegram is not available. Nothing was sent.');
    let data;
    try {
      const shot = await remote.raw('/v1/desktop/screenshot');
      data = decode(shot);
      if (!data && typeof shot?.path === 'string') data = decode(await remote.raw('/v1/fs/read_base64', { path: shot.path }));
    } catch { return fail('Could not capture the screen. Nothing was sent.'); }
    if (!data?.length) return fail('The worker returned no screenshot. Nothing was sent.');
    const delivered = await telegram.sendPhotoToOwner({ data, filename: 'screenshot.png', caption: v.value.caption }).catch(() => false);
    return delivered
      ? { ok: true, delivered: true, bytes: data.length, message: 'Screenshot delivered to the owner on Telegram.', untrusted: true }
      : fail('Telegram did not accept the screenshot (not connected, too large, or rejected). It was not delivered.');
  }

  async function file(args) {
    const v = validate(args, ['path', 'caption'], ['path']);
    if (v.error) return fail(v.error);
    if (!workerReady()) return fail('The sandbox worker is not configured. Nothing was sent.');
    if (!telegram?.sendDocumentToOwner) return fail('Telegram is not available. Nothing was sent.');
    let data;
    try { data = decode(await remote.raw('/v1/fs/read_base64', { path: v.value.path })); }
    catch (error) { return fail(`Could not read that file from the sandbox${/exceeds|413/.test(String(error?.message)) ? ' (over 6 MiB)' : ''}. Nothing was sent.`); }
    if (!data?.length) return fail('The file is empty or could not be read. Nothing was sent.');
    if (data.length > FILE_MAX) return fail('The file is larger than 6 MiB. Nothing was sent.');
    const filename = v.value.path.split(/[\\/]/).pop() || 'file';
    const delivered = await telegram.sendDocumentToOwner({ data, filename, caption: v.value.caption }).catch(() => false);
    return delivered
      ? { ok: true, delivered: true, bytes: data.length, filename, message: 'File delivered to the owner on Telegram.', untrusted: true }
      : fail('Telegram did not accept the file (not connected, too large, or rejected). It was not delivered.');
  }

  return {
    connector() {
      return {
        definitions,
        async execute(name, args) {
          if (name === 'send_screenshot') return screenshot(args);
          if (name === 'send_file') return file(args);
          throw new Error(`Unknown tool: ${name}`);
        },
        status: () => ({ name: 'telegram_tools', kind: 'local', configured: Boolean(telegram), connected: Boolean(telegram) && workerReady() }),
      };
    },
  };
}
