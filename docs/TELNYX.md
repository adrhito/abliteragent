# Text messages through Telnyx

A Twilio alternative that works with an iPhone: you text a Telnyx number and the assistant answers.
Status: tested against mocks only, not yet against a real Telnyx account.

## Setup

1. Create an account at portal.telnyx.com and buy a number that can send SMS.
2. Create a messaging profile and assign the number to it.
3. US numbers must be registered before carriers deliver your texts (10DLC for local numbers, verification for toll-free). Telnyx walks you through it; it has fees and can take days.
4. Collect the API key, the public key (Keys & Credentials), the messaging profile ID and your number.
5. Run `npm run vm:sms -- telnyx` and answer the prompts.

The free tunnel gets a new address on each restart, so the assistant updates the messaging profile's webhook itself.
Only the numbers in `OWNER_PHONES` are answered, every request must carry a valid Telnyx signature, and `SMS_DAILY_SEGMENT_LIMIT` caps outgoing texts.

Turn it off with `npm run vm:sms -- off`. Check prices on Telnyx's pricing page before you rely on it.
