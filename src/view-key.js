// A key that can only read the conversation, derived from the admin token so the launcher and server agree without storing it.
import { createHmac } from 'node:crypto';
export const viewKey = adminToken => createHmac('sha256', String(adminToken)).update('abliteragent:conversation-view').digest('hex');
