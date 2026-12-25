import path from 'node:path';

const PHONE = /^\+[1-9]\d{7,14}$/;
export class ConfigError extends Error {
  constructor(issues) {
    super(`Configuration needs attention: ${issues.join('; ')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

export function isLoopbackUrl(value) {
  try {
    const host = new URL(value).hostname;
    return host === 'localhost' || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host);
  } catch { return false; }
}

export function loadConfig(env = process.env) {
  const issues = [], warnings = [];
  const string = (key, fallback = '') => String(env[key] ?? fallback).trim();
  function bool(key, fallback = false) {
    const value = string(key);
    if (!value) return fallback;
    if (value === 'true') return true;
    if (value === 'false') return false;
    issues.push(`${key} must be true or false`);
    return fallback;
  }
  function integer(key, fallback, min, max) {
    const value = string(key);
    if (!value) return fallback;
    const parsed = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
      issues.push(`${key} must be an integer from ${min} to ${max}`);
      return fallback;
    }
    return parsed;
  }
  function url(key, fallback, httpsOnly = false) {
    try {
      const value = new URL(string(key, fallback));
      if (!(httpsOnly ? value.protocol === 'https:' : ['http:', 'https:'].includes(value.protocol)) || value.username || value.password || value.search || value.hash) throw new Error();
      return value.toString().replace(/\/$/, '');
    } catch {
      issues.push(`${key} must be a valid ${httpsOnly ? 'HTTPS' : 'HTTP(S)'} URL without credentials, query, or fragment`);
      return '';
    }
  }
  const adminToken = string('ADMIN_TOKEN');
  if (adminToken.length < 32 || /\s/.test(adminToken)) issues.push('ADMIN_TOKEN must contain at least 32 characters without whitespace; run npm run setup');
  const host = string('HOST', '127.0.0.1');
  // Inside the sandbox container the listener must bind all interfaces so Docker can publish it; compose only publishes it on the host's loopback.
  const containerMode = bool('CONTAINER_MODE');
  if (!(containerMode && host === '0.0.0.0') && !(host === 'localhost' || host === '::1' || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) && host.split('.').every(part => Number(part) <= 255))) issues.push('HOST must be a loopback hostname or IP address');
  const modelBaseUrl = url('MODEL_BASE_URL', 'http://127.0.0.1:11434/v1');
  const allowRemoteModel = bool('ALLOW_REMOTE_MODEL');
  const containerModelHost = containerMode && modelBaseUrl && new URL(modelBaseUrl).hostname === 'ollama';
  if (modelBaseUrl && !isLoopbackUrl(modelBaseUrl) && !containerModelHost) {
    if (!allowRemoteModel) issues.push('MODEL_BASE_URL must use loopback unless ALLOW_REMOTE_MODEL=true');
    else warnings.push('Remote model enabled: prompts and tool results leave this computer; provider charges may apply.');
  }
  const modelName = string('MODEL_NAME', 'huihui_ai/qwen3-abliterated:4b');
  if (!modelName || modelName.length > 256) issues.push('MODEL_NAME is required and must be at most 256 characters');
  const modelToolMode = string('MODEL_TOOL_MODE', 'native');
  if (!['native', 'json'].includes(modelToolMode)) issues.push('MODEL_TOOL_MODE must be native or json');
  const smsEnabled = bool('SMS_ENABLED');
  const ownerPhones = [...new Set(string('OWNER_PHONES').split(',').map(value => value.trim()).filter(Boolean))];
  if (ownerPhones.some(value => !PHONE.test(value))) issues.push('OWNER_PHONES must contain comma-separated E.164 phone numbers');
  let publicBaseUrl = string('PUBLIC_BASE_URL');
  if (publicBaseUrl) {
    publicBaseUrl = url('PUBLIC_BASE_URL', '', true);
    if (publicBaseUrl && new URL(publicBaseUrl).pathname !== '/') issues.push('PUBLIC_BASE_URL must be an origin without a path');
  }
  const twilioAccountSid = string('TWILIO_ACCOUNT_SID');
  const twilioAuthToken = string('TWILIO_AUTH_TOKEN');
  const twilioPhoneNumber = string('TWILIO_PHONE_NUMBER');
  if (smsEnabled) {
    if (!/^AC[0-9a-fA-F]{32}$/.test(twilioAccountSid)) issues.push('TWILIO_ACCOUNT_SID is required and must be a valid account SID');
    if (twilioAuthToken.length < 16) issues.push('TWILIO_AUTH_TOKEN is required and must be a valid auth token');
    if (!PHONE.test(twilioPhoneNumber)) issues.push('TWILIO_PHONE_NUMBER is required and must be E.164');
    if (!ownerPhones.length) issues.push('OWNER_PHONES requires at least one authorized E.164 number');
    if (!publicBaseUrl && !process.env.TUNNEL_METRICS_URL) issues.push('PUBLIC_BASE_URL requires the public HTTPS webhook origin');
    warnings.push('SMS is enabled: number rental, incoming/outgoing segments, carrier fees, and registration may be billable.');
  }
  const telegramEnabled = bool('TELEGRAM_ENABLED');
  const telegramBotToken = string('TELEGRAM_BOT_TOKEN');
  const telegramOwnerIds = string('TELEGRAM_OWNER_IDS').split(',').map(v => v.trim()).filter(Boolean).map(Number);
  if (telegramOwnerIds.some(id => !Number.isSafeInteger(id) || id <= 0)) issues.push('TELEGRAM_OWNER_IDS must be comma-separated positive numeric Telegram user ids');
  if (telegramEnabled) {
    if (!/^\d{5,16}:[A-Za-z0-9_-]{30,60}$/.test(telegramBotToken)) issues.push('TELEGRAM_BOT_TOKEN is required and must look like a BotFather token');
    if (!telegramOwnerIds.length) issues.push('TELEGRAM_OWNER_IDS requires at least one owner user id');
  }
  const port = integer('PORT', 3210, 1, 65535);
  const webhookPort = integer('WEBHOOK_PORT', 3211, 1, 65535);
  if (port === webhookPort) issues.push('WEBHOOK_PORT must differ from PORT');
  const dataDir = path.resolve(string('DATA_DIR', './data'));
  const googleClientId = string('GOOGLE_CLIENT_ID');
  const googleClientSecret = string('GOOGLE_CLIENT_SECRET');
  if (googleClientId && (!/^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/.test(googleClientId) || googleClientId.length > 256)) issues.push('GOOGLE_CLIENT_ID must be a valid Google OAuth client ID');
  if (/[\r\n]/.test(googleClientSecret)) issues.push('GOOGLE_CLIENT_SECRET must not contain line breaks');
  const googleRedirectUri = string('GOOGLE_REDIRECT_URI', `http://127.0.0.1:${port}/oauth/google/callback`);
  if (googleRedirectUri !== `http://127.0.0.1:${port}/oauth/google/callback`) issues.push('GOOGLE_REDIRECT_URI must match the local dashboard callback URL');
  const config = {
    host, port, webhookPort, adminToken,
    modelBaseUrl, modelName, modelToolMode, modelApiKey: string('MODEL_API_KEY'), allowRemoteModel,
    modelTimeoutMs: integer('MODEL_TIMEOUT_MS', 120000, 1000, 600000),
    modelMaxTokens: integer('MODEL_MAX_TOKENS', 3072, 64, 8192),
    maxToolSteps: integer('MAX_TOOL_STEPS', 8, 1, 32),
    maxHistoryMessages: integer('MAX_HISTORY_MESSAGES', 40, 1, 200),
    maxHistoryChars: integer('MAX_HISTORY_CHARS', 16000, 1000, 1000000),
    maxToolResultChars: integer('MAX_TOOL_RESULT_CHARS', 4000, 100, 65536),
    maxInputChars: integer('MAX_INPUT_CHARS', 16000, 100, 65536),
    dataDir,
    workspaceDir: path.resolve(string('WORKSPACE_DIR', './workspace')),
    shellEnabled: bool('SHELL_ENABLED', true),
    shellTimeoutMs: integer('SHELL_TIMEOUT_MS', 30000, 1000, 120000),
    toolTimeoutMs: integer('TOOL_TIMEOUT_MS', 180000, 1000, 1800000),
    testContact: string('TEST_EMAIL_CONTACT'),
    timezone: string('TIMEZONE', Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'),
    remindersEnabled: bool('REMINDERS_ENABLED', true),
    telegramEnabled, telegramBotToken, telegramOwnerIds,
    remoteWorkerUrl: string('REMOTE_WORKER_URL'), remoteWorkerToken: string('REMOTE_WORKER_TOKEN'),
    remoteTimeoutMs: integer('REMOTE_TIMEOUT_MS', 90000, 1000, 900000), remoteAllowPublicUrl: bool('REMOTE_ALLOW_PUBLIC_URL'),
    remoteMaxResponseBytes: integer('REMOTE_MAX_RESPONSE_BYTES', 10 * 1024 * 1024, 65536, 32 * 1024 * 1024),
    ordersPerOrderLimitUsd: Number(string('ORDERS_PER_ORDER_LIMIT_USD', '0')) || 0, ordersDailyLimitUsd: Number(string('ORDERS_DAILY_LIMIT_USD', '0')) || 0,
    ordersAllowedMerchants: string('ORDERS_ALLOWED_MERCHANTS').split(',').map(v => v.trim()).filter(Boolean),
    imessageEnabled: bool('IMESSAGE_ENABLED'), imessageUrl: string('IMESSAGE_URL'), imessagePassword: string('IMESSAGE_PASSWORD'), imessageOwners: string('IMESSAGE_OWNERS').split(',').map(v => v.trim()).filter(Boolean), imessagePollMs: Number(string('IMESSAGE_POLL_MS', '3000')) || 3000,
    telnyxEnabled: bool('TELNYX_ENABLED'), telnyxApiKey: string('TELNYX_API_KEY'), telnyxPublicKey: string('TELNYX_PUBLIC_KEY'),
    telnyxPhoneNumber: string('TELNYX_PHONE_NUMBER'), telnyxProfileId: string('TELNYX_MESSAGING_PROFILE_ID'),
    smsGateEnabled: bool('SMSGATE_ENABLED'), smsGateUrl: string('SMSGATE_URL'), smsGateUser: string('SMSGATE_USER'), smsGatePassword: string('SMSGATE_PASSWORD'),
    smsGateToken: string('SMSGATE_TOKEN'), smsGateWebhookSecret: string('SMSGATE_WEBHOOK_SECRET'), smsGateSendPath: string('SMSGATE_SEND_PATH', '/message'),
    mainModelProfile: string('MAIN_MODEL_PROFILE'),
    guiModel: string('GUI_MODEL'), guiBaseUrl: string('GUI_BASE_URL', 'http://127.0.0.1:11434'), guiMaxSteps: integer('GUI_MAX_STEPS', 12, 1, 30),
    guiStepTimeoutMs: integer('GUI_STEP_TIMEOUT_MS', 120000, 5000, 600000),
    browserEnabled: bool('BROWSER_ENABLED', false), browserPath: string('BROWSER_PATH'),
    browserSessionMs: integer('BROWSER_SESSION_MS', 300000, 10000, 1800000),
    browserMaxActions: integer('BROWSER_MAX_ACTIONS', 30, 1, 500),
    smsEnabled, ownerPhones, twilioAccountSid, twilioAuthToken, twilioPhoneNumber, publicBaseUrl,
    smsDailySegmentLimit: integer('SMS_DAILY_SEGMENT_LIMIT', 20, 1, 10000),
    smsMaxReplyChars: integer('SMS_MAX_REPLY_CHARS', 600, 20, 1600),
    smsMaxInboundChars: integer('SMS_MAX_INBOUND_CHARS', 1600, 1, 16000),
    gmailAccessToken: string('GMAIL_ACCESS_TOKEN'), calendarAccessToken: string('CALENDAR_ACCESS_TOKEN'),
    googleClientId, googleClientSecret, googleRedirectUri, googleTokenPath: path.join(dataDir, 'auth', 'google.json'), warnings,
    // --- assistant features (mail, proactive, approvals, live view, voice) ---
    mailUser: string('MAIL_USER'), mailAppPassword: string('MAIL_APP_PASSWORD'),
    mailImapHost: string('MAIL_IMAP_HOST', 'imap.gmail.com'), mailImapPort: integer('MAIL_IMAP_PORT', 993, 1, 65535),
    mailSmtpHost: string('MAIL_SMTP_HOST', 'smtp.gmail.com'), mailSmtpPort: integer('MAIL_SMTP_PORT', 465, 1, 65535),
    calendarIcsUrls: string('CALENDAR_ICS_URLS').split(/[\s,]+/).filter(Boolean),
    calendarIcsAllow: string('CALENDAR_ICS_ALLOW').split(/[\s,]+/).filter(Boolean),
    proactiveMode: string('PROACTIVE_MODE', 'balanced').toLowerCase(), quietHours: string('QUIET_HOURS', '23:00-07:00'), briefingTime: string('BRIEFING_TIME', '07:30'),
    approvalMode: string('APPROVAL_MODE', 'minimal').toLowerCase(), approvalTimeoutMs: integer('APPROVAL_TIMEOUT_MS', 600000, 5000, 86400000),
    assistantName: string('ASSISTANT_NAME', 'Abliteragent'),
    secretsKey: string('SECRETS_KEY'),
    liveViewEnabled: bool('LIVE_VIEW', true), asrUrl: string('ASR_URL'), voiceReplies: bool('VOICE_REPLIES', false),
    slackBotToken: string('SLACK_BOT_TOKEN'), notionToken: string('NOTION_TOKEN'), githubToken: string('GITHUB_TOKEN'),
  };
  if (!['off', 'minimal', 'balanced', 'chatty'].includes(config.proactiveMode)) issues.push('PROACTIVE_MODE must be off, minimal, balanced or chatty');
  if (!['minimal', 'sensitive', 'none', 'all'].includes(config.approvalMode)) issues.push('APPROVAL_MODE must be minimal, sensitive, none or all');
  if (!/^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/.test(config.quietHours) && config.quietHours !== 'off') issues.push('QUIET_HOURS must look like 23:00-07:00 or be off');
  if (!/^\d{1,2}:\d{2}$/.test(config.briefingTime) && config.briefingTime !== 'off') issues.push('BRIEFING_TIME must look like 07:30 or be off');
  if (issues.length) throw new ConfigError(issues);
  return config;
}
