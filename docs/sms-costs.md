# SMS setup and costs

Checked December 18, 2026. Nothing in this project purchases a number, upgrades an account, enables paid features, or sends SMS while `SMS_ENABLED=false`.

US example only: Twilio currently lists a $0.0083 base charge per inbound or outbound SMS segment. Leased local numbers are $1.15/month; toll-free numbers are $2.15/month. Carrier surcharges are additional, with outgoing long-code examples around $0.0035–$0.005 per segment. Failed messages may also incur processing charges. Destination, number type, taxes, registration and account pricing change the total. [Official US pricing](https://www.twilio.com/en-us/sms/pricing/us).

At 100 incoming and 100 outgoing single-segment texts monthly, base message charges are about $1.66; adding local number rental gives $2.81 before carrier, registration and other charges. Long replies, emoji and non-Latin text can create multiple billable segments. This is an illustration, not a monthly cap or quote.

US application messaging from local 10-digit numbers requires A2P 10DLC registration, including personal hobby projects. Review brand/campaign charges in your account before purchase. Toll-free messaging uses separate verification, and Twilio's toll-free onboarding page (checked December 18, 2026) says verification needs a paid account, not a trial, and that unverified toll-free numbers cannot send SMS to the US and Canada. Trial accounts also cannot register for A2P 10DLC, so plan on a paid account for US sending. [Registration requirements](https://www.twilio.com/docs/messaging/compliance/a2p-10dlc), [toll-free verification](https://www.twilio.com/docs/messaging/compliance/toll-free/console-onboarding).

## Connect a number

1. Choose a legitimate SMS provider account and inspect its complete number, usage and registration charges. This project uses Twilio; you must approve any purchase yourself.
2. Put your own account SID, auth token, Twilio number and your owner phone number in local `.env`. Never commit credentials or paste them into chat. Owner phones must be full E.164 strings such as `+15551234567`.
3. Run the server and expose only its SMS webhook through a trusted HTTPS tunnel or reverse proxy. Set `PUBLIC_BASE_URL` to its stable external origin; set the Twilio number's incoming-message webhook to `https://your-host/webhooks/twilio` with method POST. Proxy rewriting must preserve the configured canonical URL used for signature checks.
4. Keep the local dashboard behind its bearer token. Do not expose the dashboard or model server as unauthenticated public services.
5. Set a small outgoing daily segment limit and short reply length. Turn `SMS_ENABLED=true` only after reviewing your costs and configuring the account. Set provider billing alerts as well.

The application's daily limit covers reserved **outgoing reply segments** only. Incoming messages, number rental, other apps using the account, taxes, registration, and provider fees can still bill. Rejected incoming SMS may already have incurred provider charges before our webhook runs. The application is not an account-wide dollar spending cap. No server subscription is needed if the laptop stays running and reachable; local electricity and Internet remain your responsibility.

## Delivery and restart behavior

Outgoing reservations conservatively use 152 GSM-7 units or 66 UTF-16 units per multipart segment to cover US/Canada toll-free senders; single-message capacities remain 160/70. GSM escape pairs and emoji surrogate pairs remain together. This can reserve more segments than a local-number provider ultimately bills. See [Twilio's segment calculator notes](https://github.com/TwilioDevEd/message-segment-calculator#segmentscount). The app's limit remains a reservation limit, not an account-wide billing cap.

Inbound jobs are stored before acknowledgement. Repeated signed deliveries of the same message SID are deduplicated permanently by the store. The worker stores the response, then reserves outgoing segments and marks the job `sending` in one atomic store mutation (`reserveAndMarkSending`), keyed to the job: a failed write or a restart cannot double-charge the budget, and a job that already holds a reservation or is `sending`/`sent` never reserves again. Once Twilio returns a message SID the job is saved as `sent`; a later audit or log failure is non-fatal and never moves it back to `sending`. An exception from the Twilio request itself leaves the job `sending` with an uncertain-delivery error.

Jobs left in `processing` or `sending` after interruption are not automatically replayed: tool execution or SMS delivery might already have happened. Inspect the job and Twilio delivery log before manually reconciling it. This trades automatic recovery for avoiding duplicate actions and duplicate charges. `sent` means accepted by Twilio, not necessarily delivered by the carrier. `budget_exceeded` is a terminal state by design: the job retains the answer locally, is never replayed automatically (not the next UTC day, not after the limit is raised), and has no automatic send path; resend manually after review. Run one application process against a given data directory.

## Opt-out and help keywords

Per Twilio's [advanced opt-out documentation](https://www.twilio.com/docs/messaging/tutorials/advanced-opt-out) (checked December 18, 2026), default keywords are opt-out STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, REVOKE, OPTOUT; opt-in START, UNSTOP, YES; help HELP, INFO. Twilio matches case-insensitively. The page does not specify punctuation handling, so the webhook matches only the whole trimmed body: `stop.` is not treated as a keyword. Keyword messages are acknowledged and never become agent jobs.
