import test from 'node:test';
import assert from 'node:assert/strict';
import twilio from 'twilio';
import { createSms, estimateSmsSegments } from '../src/sms/index.js';

function fixture(overrides = {}) {
  const config = {
    smsEnabled: true, ownerPhones: ['+15551234567'], twilioPhoneNumber: '+15557654321',
    twilioAccountSid: `AC${'a'.repeat(32)}`, twilioAuthToken: 'test-only-not-a-real-secret',
    publicBaseUrl: 'https://test.example', smsDailySegmentLimit: 10, smsMaxReplyChars: 480, ...overrides,
  };
  const jobs = new Map();
  const events = [];
  let reserved = 0;
  const sent = [];
  let agentRuns = 0;
  const store = {
    async enqueueSms(job) { if (jobs.has(job.id)) return false; jobs.set(job.id, { ...job }); return true; },
    async pendingSms() { return [...jobs.values()].map(job => ({ ...job })); },
    async updateSms(id, patch) { Object.assign(jobs.get(id), patch); },
    async reserveSmsBudget({ segments, limit }) { if (reserved + segments > limit) return false; reserved += segments; return true; },
    async audit(event) { events.push(event); },
  };
  const agent = { async run() { agentRuns++; return 'Done.'; } };
  const client = { messages: { async create(payload) { sent.push(payload); return { sid: `SM${'b'.repeat(32)}` }; } } };
  const sms = createSms({ config, store, agent, client });
  function request(patch = {}) {
    const params = {
      From: config.ownerPhones[0], To: config.twilioPhoneNumber, AccountSid: config.twilioAccountSid,
      MessageSid: `SM${'1'.repeat(32)}`, Body: 'Do the assignment', NumMedia: '0', ...patch,
    };
    const url = `${config.publicBaseUrl}/webhooks/twilio`;
    return { url, params, signature: twilio.getExpectedTwilioSignature(config.twilioAuthToken, url, params) };
  }
  return { config, jobs, store, agent, client, sms, request, sent, events, get agentRuns() { return agentRuns; } };
}

test('SMS segment estimates account for GSM extensions and UTF-16 emoji', () => {
  assert.equal(estimateSmsSegments('a'.repeat(160)), 1);
  assert.equal(estimateSmsSegments('a'.repeat(161)), 2);
  assert.equal(estimateSmsSegments('^'.repeat(80)), 1);
  assert.equal(estimateSmsSegments('^'.repeat(81)), 2);
  assert.equal(estimateSmsSegments('中'.repeat(70)), 1);
  assert.equal(estimateSmsSegments('中'.repeat(71)), 2);
  assert.equal(estimateSmsSegments('😀'.repeat(35)), 1);
  assert.equal(estimateSmsSegments('😀'.repeat(36)), 2);
  assert.equal(estimateSmsSegments('^'.repeat(152)), 2);
  assert.equal(estimateSmsSegments('^'.repeat(153)), 3);
  assert.equal(estimateSmsSegments('a'.repeat(305)), 3);
  assert.equal(estimateSmsSegments('中'.repeat(133)), 3);
  assert.equal(estimateSmsSegments('😀'.repeat(67)), 3);
  assert.equal(estimateSmsSegments('中'.repeat(65) + '😀' + '中'.repeat(65)), 3);
});

test('forged signatures, URL changes, unknown sender and destination fail closed', async () => {
  const f = fixture();
  assert.equal((await f.sms.handleWebhook({ ...f.request(), signature: 'forged' })).status, 403);
  assert.equal((await f.sms.handleWebhook({ ...f.request(), url: 'https://evil.example/webhooks/twilio' })).status, 403);
  assert.equal((await f.sms.handleWebhook(f.request({ From: '+15559999999' }))).status, 403);
  assert.equal((await f.sms.handleWebhook(f.request({ To: '+15559999999' }))).status, 403);
  assert.equal(f.jobs.size, 0);
});

test('valid inbound is durably queued before acknowledgement, duplicate SID executes once', async () => {
  const f = fixture();
  assert.equal((await f.sms.handleWebhook(f.request())).status, 200);
  assert.equal(f.jobs.size, 1);
  assert.equal(f.agentRuns, 0);
  await f.sms.handleWebhook(f.request());
  await Promise.all([f.sms.processPending(), f.sms.processPending()]);
  await f.sms.processPending();
  assert.equal(f.agentRuns, 1);
  assert.equal(f.sent.length, 1);
  assert.equal([...f.jobs.values()][0].status, 'sent');
  assert.equal([...f.jobs.values()][0].response, 'Done.');
});

test('SMS disabled performs no model execution or billable sends', async () => {
  const f = fixture({ smsEnabled: false });
  assert.equal((await f.sms.handleWebhook(f.request())).status, 503);
  await f.store.enqueueSms({ id: 'local', from: f.config.ownerPhones[0], to: f.config.twilioPhoneNumber, status: 'queued', text: 'hello' });
  await f.sms.processPending();
  assert.equal(f.agentRuns, 0);
  assert.equal(f.sent.length, 0);
});

test('missing credentials reject even if sending is enabled', async () => {
  const f = fixture({ twilioAuthToken: '' });
  assert.equal((await f.sms.handleWebhook(f.request())).status, 503);
  assert.equal(f.sms.status().configured, false);
});

test('daily budget blocks outgoing without calling Twilio', async () => {
  const f = fixture({ smsDailySegmentLimit: 1 });
  await f.sms.handleWebhook(f.request());
  await f.sms.processPending();
  await f.sms.handleWebhook(f.request({ MessageSid: `SM${'2'.repeat(32)}` }));
  await f.sms.processPending();
  assert.equal(f.sent.length, 1);
  assert.equal(f.jobs.get(`SM${'2'.repeat(32)}`).status, 'budget_exceeded');
});

test('extended-character boundary cannot exceed the outgoing segment reservation', async () => {
  const f = fixture({ smsDailySegmentLimit: 2 });
  f.agent.run = async () => '^'.repeat(153);
  await f.sms.handleWebhook(f.request());
  await f.sms.processPending();
  assert.equal(f.sent.length, 0);
  assert.equal([...f.jobs.values()][0].segments, 3);
  assert.equal([...f.jobs.values()][0].status, 'budget_exceeded');
});

test('uncertain delivery and interrupted agent effects are never blindly retried', async () => {
  const f = fixture();
  let sends = 0;
  f.client.messages.create = async () => { sends++; throw new Error('Network disconnected after write'); };
  await f.sms.handleWebhook(f.request());
  await f.sms.processPending();
  await f.sms.processPending();
  assert.equal(sends, 1);
  assert.equal([...f.jobs.values()][0].status, 'sending');
  await f.store.enqueueSms({ id: 'interrupted', from: f.config.ownerPhones[0], to: f.config.twilioPhoneNumber, text: 'do not replay', status: 'processing' });
  const restarted = createSms({ config: f.config, store: f.store, agent: f.agent, client: f.client });
  await restarted.processPending();
  assert.equal(f.agentRuns, 1);
});

test('oversized payload, duplicate form values and media are rejected', async () => {
  const f = fixture();
  assert.equal((await f.sms.handleWebhook(f.request({ Body: 'a'.repeat(1601) }))).status, 400);
  assert.equal((await f.sms.handleWebhook(f.request({ NumMedia: '1' }))).status, 400);
  const req = f.request(); req.params.From = [req.params.From, '+15559999999'];
  assert.equal((await f.sms.handleWebhook(req)).status, 400);
});

test('carrier opt-out and help commands never invoke the agent', async () => {
  const f = fixture();
  assert.equal((await f.sms.handleWebhook(f.request({ Body: 'STOP' }))).status, 200);
  assert.equal(f.jobs.size, 0);
});

test('failed durable enqueue does not acknowledge success', async () => {
  const f = fixture();
  f.store.enqueueSms = async () => { throw new Error('disk full'); };
  await assert.rejects(f.sms.handleWebhook(f.request()), /disk full/);
});

test('closing SMS prevents queued and future jobs from starting', async () => {
  const f = fixture();
  await f.sms.handleWebhook(f.request());
  await f.sms.close();
  await f.sms.processPending();
  assert.equal(f.agentRuns, 0);
  assert.equal(f.sent.length, 0);
  assert.equal([...f.jobs.values()][0].status, 'queued');
  assert.equal((await f.sms.handleWebhook(f.request({ MessageSid: `SM${'2'.repeat(32)}` }))).status, 503);
});

test('close waits for the current job to finish without starting the next queued job', async () => {
  const f = fixture();
  let started, finish;
  const entered = new Promise(resolve => { started = resolve; });
  const continueJob = new Promise(resolve => { finish = resolve; });
  let runs = 0;
  f.agent.run = async () => { runs++; started(); await continueJob; return 'Current job complete'; };
  await f.sms.handleWebhook(f.request());
  await f.sms.handleWebhook(f.request({ MessageSid: `SM${'2'.repeat(32)}` }));
  const worker = f.sms.processPending();
  await entered;
  let closed = false;
  const closing = f.sms.close().then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(closed, false);
  finish();
  await Promise.all([worker, closing]);
  assert.equal(runs, 1);
  assert.equal(f.sent.length, 1);
  assert.equal(f.jobs.get(`SM${'1'.repeat(32)}`).status, 'sent');
  assert.equal(f.jobs.get(`SM${'2'.repeat(32)}`).status, 'queued');
  await f.sms.processPending();
  assert.equal(runs, 1);
});

test('regression: sent stays sent when the post-send audit fails', async () => {
  const f = fixture();
  f.store.audit = async event => { if (event.type === 'sms_sent') throw new Error('audit down'); };
  await f.sms.handleWebhook(f.request());
  await f.sms.processPending();
  const job = [...f.jobs.values()][0];
  assert.equal(f.sent.length, 1);
  assert.equal(job.status, 'sent');
  assert.ok(job.outboundSid);
});

test('regression: provider POST exception stays sending with uncertain-delivery error', async () => {
  const f = fixture();
  f.client.messages.create = async () => { throw new Error('boom'); };
  await f.sms.handleWebhook(f.request());
  await f.sms.processPending();
  const job = [...f.jobs.values()][0];
  assert.equal(job.status, 'sending');
  assert.match(job.error, /uncertain/);
});

test('regression: failed atomic reserve/mark write never double-charges across ticks', async () => {
  const f = fixture();
  let usage = 0, fail = 3;
  f.store.reserveAndMarkSending = async ({ jobId, segments, patch }) => {
    if (fail-- > 0) throw new Error('disk full'); // whole mutation fails: nothing reserved
    const job = f.jobs.get(jobId);
    if (job.reservedDate || job.status !== 'prepared') return 'already_in_flight';
    usage += segments; Object.assign(job, patch, { status: 'sending', reservedDate: 'd' });
    return 'reserved';
  };
  await f.sms.handleWebhook(f.request());
  for (let i = 0; i < 3; i++) await assert.rejects(f.sms.processPending());
  assert.equal(usage, 0);
  await f.sms.processPending();
  await f.sms.processPending();
  assert.equal(usage, 1);
  assert.equal(f.sent.length, 1);
});

test('regression: already_in_flight outcome never sends or reserves again', async () => {
  const f = fixture();
  f.store.reserveAndMarkSending = async () => 'already_in_flight';
  await f.sms.handleWebhook(f.request());
  await f.sms.processPending();
  assert.equal(f.sent.length, 0);
  assert.equal([...f.jobs.values()][0].status, 'prepared');
});

test('regression: budget_exceeded is terminal and never replayed', async () => {
  const f = fixture({ smsDailySegmentLimit: 1 });
  f.agent.run = async () => 'a'.repeat(200);
  await f.sms.handleWebhook(f.request());
  await f.sms.processPending();
  f.config.smsDailySegmentLimit = 50;
  await f.sms.processPending();
  assert.equal(f.sent.length, 0);
  assert.equal([...f.jobs.values()][0].status, 'budget_exceeded');
});

test('regression: documented Twilio keywords are case-insensitive whole-body, punctuation is not', async () => {
  const f = fixture();
  let n = 0;
  const sid = () => `SM${String(++n).padStart(32, '0')}`;
  for (const body of ['REVOKE', 'optout', ' Info ', 'yes', 'Stop', 'unstop', 'HELP', 'quit']) {
    assert.equal((await f.sms.handleWebhook(f.request({ Body: body, MessageSid: sid() }))).status, 200);
  }
  assert.equal(f.jobs.size, 0);
  await f.sms.handleWebhook(f.request({ Body: 'stop.', MessageSid: sid() }));
  await f.sms.handleWebhook(f.request({ Body: 'please stop', MessageSid: sid() }));
  assert.equal(f.jobs.size, 2);
});
