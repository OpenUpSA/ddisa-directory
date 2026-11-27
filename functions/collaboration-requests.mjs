import { normaliseCollaborationRequest } from '../server/lib/submissions.mjs';
import {
  getStore,
  getSupportDesk,
  jsonResponse,
  errorResponse,
  parseJsonBody,
  clientIp,
  RateLimiter,
} from '../server/lib/function-kit.mjs';

const rateLimiter = new RateLimiter();

/**
 * POST /.netlify/functions/collaboration-requests
 * Persists the request (consent flag included), then emails the recipient
 * organisation and posts the request to the Trello board through the same
 * `support-confirmation` Brevo relay the support desk uses. Notifications
 * never fail the submit: the request is already stored.
 */
export async function handler(event) {
  try {
    if (event.httpMethod !== 'POST') {
      return jsonResponse(405, { error: 'Method not allowed.' });
    }
    if (rateLimiter.isLimited(`collaboration:${clientIp(event)}`, 8, 60 * 60 * 1000)) {
      return jsonResponse(429, {
        error: 'Too many collaboration requests from this connection. Try again later.',
      });
    }

    const body = parseJsonBody(event);
    let payload;
    try {
      payload = normaliseCollaborationRequest(body);
    } catch (error) {
      error.status = 400;
      throw error;
    }

    await getStore().createCollaborationRequest(payload);
    try {
      const notifications = await getSupportDesk().notifyCollaboration(payload);
      console.log('Collaboration notifications:', JSON.stringify(notifications));
    } catch (error) {
      console.warn('Collaboration notifications failed:', error.message);
    }
    return jsonResponse(201, {
      ok: true,
      message: 'Your collaboration request has been received.',
    });
  } catch (error) {
    return errorResponse(error);
  }
}
