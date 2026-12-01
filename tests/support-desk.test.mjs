import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  buildConfirmationEmail,
  buildSlackMessage,
  buildTrelloCard,
  cleanSupportAttachment,
  normaliseSupportRequest,
  SupportDeskService,
} from '../server/lib/support-desk.mjs';
import { errorResponse } from '../server/lib/function-kit.mjs';
import { handler as supportRequestHandler } from '../functions/support-requests.mjs';
import { handler as supportAdminHandler } from '../functions/support-admin.mjs';

// Deterministic env for handler-based tests (loadEnv never overrides these).
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://unit-test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'service-role-unit-test-key';
process.env.SUPPORT_DESK_MODE = 'preview';

function validRequest(overrides = {}) {
  return {
    requestId: 'qa-request-001',
    fullName: 'Sihle Makanya',
    email: 'sihle@example.org',
    organisation: 'OpenUp',
    country: 'South Africa',
    organisationType: 'Women-led',
    supportType: 'Technical support',
    goal: 'Tool fix or build',
    description: 'The organisation profile will not open in the directory.',
    triedSoFar: 'I refreshed the page and tried a second browser.',
    consent: true,
    ...overrides,
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('support request validation accepts the documented form flow', () => {
  const request = normaliseSupportRequest(validRequest());
  assert.equal(request.email, 'sihle@example.org');
  assert.equal(request.supportType, 'Technical support');
  assert.equal(request.goal, 'Tool fix or build');
  assert.equal(request.consent, true);
});

test('support request validation requires consent and conditional Other details', () => {
  assert.throws(
    () => normaliseSupportRequest(validRequest({ consent: false })),
    /agree to submit/i,
  );
  assert.throws(
    () => normaliseSupportRequest(validRequest({ supportType: 'Other' })),
    /Support type details is required/i,
  );
  assert.throws(
    () => normaliseSupportRequest(validRequest({ organisationType: 'Other' })),
    /Organisation type details is required/i,
  );
});

test('support integrations build the documented Trello, email and Slack content', () => {
  const record = {
    ...normaliseSupportRequest(validRequest()),
    ticketId: 'DDISA-20261106-A1B2C3',
    submittedAt: '2026-11-06T08:00:00.000Z',
    source: 'DDISA web support form',
  };
  const trello = buildTrelloCard(record);
  assert.equal(trello.name, 'Support Request - OpenUp');
  assert.match(trello.desc, /Ticket ID: DDISA-20261106-A1B2C3/);
  assert.match(trello.desc, /Organisation: OpenUp/);

  const email = buildConfirmationEmail(record);
  assert.match(email.subject, /DDISA-20261106-A1B2C3/);
  assert.match(email.text, /Dear Sihle/);
  assert.match(email.text, /We have successfully received and logged/);

  const slack = buildSlackMessage(record, 'https://trello.com/c/example');
  assert.match(slack, /New support ticket received: OpenUp/);
  assert.match(slack, /Trello: https:\/\/trello.com\/c\/example/);
});

test('support attachments are limited to 25 MB', () => {
  const tooLarge = Buffer.alloc(25 * 1024 * 1024 + 1).toString('base64');
  assert.throws(
    () => cleanSupportAttachment({
      dataUrl: `data:application/pdf;base64,${tooLarge}`,
      filename: 'sample.pdf',
    }),
    /25 MB or smaller/i,
  );
});

test('preview support requests are stored locally and can be retried safely', async (context) => {
  const directory = await mkdtemp(resolve(tmpdir(), 'ddisa-support-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const service = new SupportDeskService({
    root: directory,
    env: { SUPPORT_DESK_MODE: 'preview' },
    now: () => new Date('2026-11-06T08:00:00.000Z'),
  });
  const payload = normaliseSupportRequest(validRequest());
  const first = await service.submit(payload, null);
  const second = await service.submit(payload, null);
  assert.equal(first.ticketId, second.ticketId);
  assert.equal(first.preview, true);
  assert.equal(second.preview, true);
  assert.equal(first.integrations.trello, 'not configured in preview');

  const rows = JSON.parse(await readFile(resolve(directory, '.data', 'support-requests.json'), 'utf8'));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ticketId, first.ticketId);
});

test('production support requests create Trello, email and Slack records', async (context) => {
  const directory = await mkdtemp(resolve(tmpdir(), 'ddisa-support-production-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));

  const calls = [];
  const fetchImpl = async (input, options = {}) => {
    const url = String(input);
    const method = options.method || 'GET';
    calls.push({ url, method, body: options.body || '', headers: options.headers || {} });

    if (url.includes('/rest/v1/support_requests?request_id=eq.')) {
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/rest/v1/support_requests?') && method === 'PATCH') {
      return new Response(null, { status: 204 });
    }
    if (url.endsWith('/rest/v1/support_requests')) {
      return method === 'PATCH'
        ? new Response(null, { status: 204 })
        : new Response('', { status: 201 });
    }
    if (url.startsWith('https://api.trello.com/')) {
      throw new Error('Trello must never be called directly from the server');
    }
    if (url.includes('/functions/v1/support-confirmation')) {
      return new Response(JSON.stringify({ ok: true, messageId: 'email-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === 'https://hooks.slack.example/support') {
      return new Response('ok', { status: 200 });
    }
    throw new Error(`Unexpected provider request: ${method} ${url}`);
  };

  const service = new SupportDeskService({
    root: directory,
    fetchImpl,
    now: () => new Date('2026-11-06T08:00:00.000Z'),
    env: {
      SUPPORT_DESK_MODE: 'production',
      SUPABASE_URL: 'https://project.supabase.example',
      SUPABASE_SERVICE_ROLE_KEY: 'server-only-key',
      TRELLO_BOARD_EMAIL: 'list@boards.trello.com',
      SLACK_SUPPORT_WEBHOOK_URL: 'https://hooks.slack.example/support',
    },
  });

  const result = await service.submit(normaliseSupportRequest(validRequest()), null);
  assert.equal(result.preview, false);
  assert.equal(result.integrations.trello.status, 'sent');
  assert.equal(result.integrations.email.status, 'sent');
  assert.equal(result.integrations.slack.status, 'sent');

  // Two emails go out through the support-confirmation relay: first the
  // ticket forwarded to the Trello board (by email), then the requester's
  // confirmation.
  const outbound = calls.filter((call) => call.url.includes('/functions/v1/support-confirmation'));
  assert.equal(outbound.length, 2, 'board forward + confirmation email');
  assert.match(String(outbound[0].headers.Authorization || ''), /^Bearer /);
  const boardMail = JSON.parse(outbound[0].body);
  assert.equal(boardMail.to, 'list@boards.trello.com');
  assert.equal(boardMail.subject, 'Support Request - OpenUp');
  assert.match(boardMail.text, /DDISA-20261106-/);
  const confirmation = JSON.parse(outbound[1].body);
  assert.equal(confirmation.to, 'sihle@example.org');
  assert.match(confirmation.subject, /DDISA-20261106-/);
  assert.match(confirmation.text, /Dear Sihle/);

  const slack = calls.find((call) => call.url === 'https://hooks.slack.example/support');
  assert.match(JSON.parse(slack.body).text, /Trello: forwarded to the board by email/);
  assert.equal(
    calls.filter((call) => call.method === 'PATCH' && call.url.includes('/rest/v1/support_requests?')).length,
    1,
  );
});

test('production mode runs with Supabase alone — Trello and Slack are optional', async (context) => {
  const directory = await mkdtemp(resolve(tmpdir(), 'ddisa-support-supabase-only-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));

  const calls = [];
  const fetchImpl = async (input, options = {}) => {
    const url = String(input);
    const method = options.method || 'GET';
    calls.push({ url, method });
    if (url.includes('/rest/v1/support_requests?request_id=eq.')) {
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/rest/v1/support_requests?') && method === 'PATCH') {
      return new Response(null, { status: 204 });
    }
    if (url.endsWith('/rest/v1/support_requests')) {
      return new Response('', { status: 201 });
    }
    if (url.includes('/functions/v1/support-confirmation')) {
      return new Response(JSON.stringify({ ok: true, messageId: 'email-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected provider request: ${method} ${url}`);
  };

  const service = new SupportDeskService({
    root: directory,
    fetchImpl,
    now: () => new Date('2026-11-06T08:00:00.000Z'),
    env: {
      SUPPORT_DESK_MODE: 'production',
      SUPABASE_URL: 'https://project.supabase.example',
      SUPABASE_SERVICE_ROLE_KEY: 'server-only-key',
    },
  });

  const result = await service.submit(normaliseSupportRequest(validRequest()), null);
  assert.equal(result.preview, false);
  // No TRELLO_BOARD_EMAIL configured: forwarding reports not configured and
  // must never fail the submission.
  assert.equal(result.integrations.trello.status, 'not configured');
  assert.equal(result.integrations.slack.status, 'not configured');
  assert.equal(result.integrations.email.status, 'sent');
  assert.ok(
    !calls.some((call) => call.url.includes('api.trello.com')),
    'Trello must never be called directly from the server',
  );
  assert.ok(
    !calls.some((call) => call.url.includes('hooks.slack')),
    'Slack must not be called without a webhook',
  );
});

test('storage failures surface actionable messages instead of a masked 500', async (context) => {
  const directory = await mkdtemp(resolve(tmpdir(), 'ddisa-support-expose-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));

  // Simulates the live outage: support_requests table missing (PGRST205 404).
  const service = new SupportDeskService({
    root: directory,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          code: 'PGRST205',
          message: "Could not find the table 'public.support_requests' in the schema cache",
        }),
        { status: 404, headers: { 'Content-Type': 'application/json' } },
      ),
    env: {
      SUPPORT_DESK_MODE: 'production',
      SUPABASE_URL: 'https://project.supabase.example',
      SUPABASE_SERVICE_ROLE_KEY: 'server-only-key',
    },
  });

  await assert.rejects(
    () => service.submit(normaliseSupportRequest(validRequest()), null),
    (error) => error.expose === true && /Could not find the table/.test(error.message),
    'supabaseRequest errors must be flagged as expose',
  );

  // The user-facing renderer shows exposed 5xx messages and masks the rest.
  const exposed = errorResponse(
    Object.assign(new Error("Supabase returned 404: Could not find the table 'public.support_requests'"), {
      expose: true,
    }),
  );
  assert.equal(exposed.statusCode, 500);
  assert.match(JSON.parse(exposed.body).error, /Could not find the table/);

  const masked = errorResponse(new Error('internal stack details'));
  assert.match(JSON.parse(masked.body).error, /could not complete that request/);
});

test('preview storage failures expose an actionable message', async (context) => {
  // Root is a FILE, so .data/ cannot be created — mimics a read-only
  // function filesystem (Netlify) running in preview mode.
  const rootFile = resolve(tmpdir(), `ddisa-readonly-${Date.now()}.txt`);
  await writeFile(rootFile, 'not a directory');
  context.after(() => rm(rootFile, { force: true }));

  const service = new SupportDeskService({ root: rootFile, env: { SUPPORT_DESK_MODE: 'preview' } });
  await assert.rejects(
    () => service.submit(normaliseSupportRequest(validRequest()), null),
    (error) =>
      error.expose === true &&
      /Preview ticket storage is unavailable/.test(error.message) &&
      /SUPPORT_DESK_MODE=production/.test(error.message),
  );
});

test('GET on the support function reports the running mode for diagnosis', async () => {
  const response = await supportRequestHandler({ httpMethod: 'GET' });
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.ok, true);
  assert.equal(body.mode, 'preview', 'test environment has no SUPPORT_DESK_MODE set');
  assert.equal(typeof body.supabase, 'boolean');
});

test('the admin handler rejects unauthenticated requests', async () => {
  const response = await supportAdminHandler({ httpMethod: 'GET', headers: {} });
  assert.equal(response.statusCode, 401);
  assert.match(JSON.parse(response.body).error, /Sign in to manage/);
});

test('admin verification requires a session and support_admins membership', async (context) => {
  const directory = await mkdtemp(resolve(tmpdir(), 'ddisa-support-adminauth-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));

  let admins = [];
  const fetchImpl = async (input, options = {}) => {
    const url = String(input);
    if (url.includes('/auth/v1/user')) {
      const auth = String(options.headers?.Authorization || '');
      if (auth === 'Bearer good-jwt') {
        return jsonResponse({ id: 'user-1', email: 'admin@example.org' });
      }
      return jsonResponse({ message: 'JWT expired' }, 401);
    }
    if (url.includes('/rest/v1/support_admins')) return jsonResponse(admins);
    throw new Error(`Unexpected request: ${url}`);
  };
  const service = new SupportDeskService({
    root: directory,
    fetchImpl,
    env: {
      SUPPORT_DESK_MODE: 'production',
      SUPABASE_URL: 'https://project.supabase.example',
      SUPABASE_SERVICE_ROLE_KEY: 'server-only-key',
    },
  });

  await assert.rejects(
    () => service.verifyAdmin(undefined),
    (error) => error.status === 401 && /Sign in to manage/.test(error.message),
    'no header → 401',
  );
  await assert.rejects(
    () => service.verifyAdmin('Bearer expired-jwt'),
    (error) => error.status === 401 && /session has expired/.test(error.message),
    'invalid session → 401',
  );
  await assert.rejects(
    () => service.verifyAdmin('Bearer good-jwt'),
    (error) => error.status === 403 && /not have support-desk admin access/.test(error.message),
    'valid session but not an admin → 403',
  );

  admins = [{ user_id: 'user-1', email: 'admin@example.org' }];
  const admin = await service.verifyAdmin('Bearer good-jwt');
  assert.deepEqual(admin, { id: 'user-1', email: 'admin@example.org' });
});

test('admin actions: list, status change, Trello forward (idempotent) and attachment signing', async (context) => {
  const directory = await mkdtemp(resolve(tmpdir(), 'ddisa-support-admin-actions-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));

  let trelloCalls = 0;
  const patchBodies = [];
  let currentTicket = {
    request_id: 'req-1',
    ticket_id: 'DDISA-20261106-ABCDEF',
    submitted_at: '2026-11-06T08:00:00.000Z',
    full_name: 'Sihle Makanya',
    email: 'sihle@example.org',
    organisation: 'OpenUp',
    country: 'South Africa',
    organisation_type: 'Women-led',
    organisation_type_other: '',
    support_type: 'Technical support',
    support_type_other: '',
    goal: 'Data work',
    goal_other: '',
    description: 'The directory sign-in button does nothing.',
    tried_so_far: '',
    attachment_path: 'DDISA-20261106-ABCDEF/evidence.pdf',
    attachment_name: 'evidence.pdf',
    source: 'DDISA web support form',
    status: 'Received',
    trello_card_id: '',
    trello_card_url: '',
    integrations: {},
  };
  const fetchImpl = async (input, options = {}) => {
    const url = String(input);
    const method = options.method || 'GET';
    if (url.includes('/auth/v1/user')) return jsonResponse({ id: 'user-1', email: 'admin@example.org' });
    if (url.includes('/rest/v1/support_admins')) return jsonResponse([{ user_id: 'user-1', email: 'admin@example.org' }]);
    if (url.includes('/functions/v1/support-confirmation')) {
      trelloCalls += 1;
      return jsonResponse({ ok: true, messageId: 'email-2' });
    }
    if (url.includes('/storage/v1/object/sign/')) {
      return jsonResponse({ signedURL: '/object/sign/support-attachments/x?token=tok' });
    }
    if (url.includes('order=submitted_at.desc')) return jsonResponse([currentTicket]);
    if (method === 'PATCH') {
      const body = JSON.parse(options.body);
      currentTicket = { ...currentTicket, ...body };
      patchBodies.push(body);
      return jsonResponse([currentTicket]);
    }
    if (url.includes('ticket_id=eq.')) return jsonResponse([currentTicket]);
    return jsonResponse([]);
  };
  const service = new SupportDeskService({
    root: directory,
    fetchImpl,
    env: {
      SUPPORT_DESK_MODE: 'production',
      SUPABASE_URL: 'https://project.supabase.example',
      SUPABASE_SERVICE_ROLE_KEY: 'server-only-key',
      TRELLO_BOARD_EMAIL: 'list@boards.trello.com',
    },
  });

  const admin = await service.verifyAdmin('Bearer good-jwt');
  assert.equal(admin.email, 'admin@example.org');

  const list = await service.listTickets();
  assert.equal(list.length, 1);
  assert.equal(list[0].ticketId, 'DDISA-20261106-ABCDEF');
  assert.equal(list[0].organisation, 'OpenUp');

  await assert.rejects(
    () => service.setTicketStatus('DDISA-20261106-ABCDEF', 'Bogus'),
    (error) => error.status === 400 && /Status must be one of/.test(error.message),
  );

  const statusResult = await service.setTicketStatus('DDISA-20261106-ABCDEF', 'In progress');
  assert.equal(statusResult.status, 'In progress');
  assert.equal(patchBodies.at(-1).status, 'In progress');

  const forward = await service.forwardTicketToTrello('DDISA-20261106-ABCDEF');
  assert.equal(forward.alreadyForwarded, false);
  assert.equal(trelloCalls, 1, 'the board email must be sent exactly once');
  assert.equal(patchBodies.at(-1).integrations.trello.status, 'sent');

  const again = await service.forwardTicketToTrello('DDISA-20261106-ABCDEF');
  assert.equal(again.alreadyForwarded, true, 'forwarding twice must not create a second card');
  assert.equal(trelloCalls, 1);

  const signed = await service.signAttachment('DDISA-20261106-ABCDEF');
  assert.ok(
    signed.url.startsWith('https://project.supabase.example/storage/v1/object/sign/'),
    `unexpected signed url: ${signed.url}`,
  );
  assert.equal(signed.expiresIn, 3600);
});

test('link-owner creates or reuses the auth user and points the organisation at it', async (context) => {
  const directory = await mkdtemp(resolve(tmpdir(), 'ddisa-support-owner-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));

  const users = [];
  let patched = null;
  const fetchImpl = async (input, options = {}) => {
    const url = String(input);
    const method = options.method || 'GET';
    if (url.includes('/auth/v1/admin/users')) {
      if (method === 'POST') {
        const created = { id: `new-user-${users.length + 1}`, email: JSON.parse(options.body).email };
        users.push(created);
        return jsonResponse(created, 201);
      }
      return jsonResponse({ users });
    }
    if (method === 'PATCH' && url.includes('/rest/v1/organisations')) {
      patched = JSON.parse(options.body);
      return jsonResponse([{ slug: 'digital-woman-uganda', name: 'Digital Woman Uganda' }]);
    }
    if (url.includes('order=name.asc')) {
      return jsonResponse([
        { slug: 'digital-woman-uganda', name: 'Digital Woman Uganda', owner_email: users[0]?.email || '' },
      ]);
    }
    if (url.includes('slug=eq.digital-woman-uganda')) {
      return jsonResponse([{ slug: 'digital-woman-uganda', name: 'Digital Woman Uganda' }]);
    }
    return jsonResponse([]);
  };
  const service = new SupportDeskService({
    root: directory,
    fetchImpl,
    env: {
      SUPPORT_DESK_MODE: 'production',
      SUPABASE_URL: 'https://project.supabase.example',
      SUPABASE_SERVICE_ROLE_KEY: 'server-only-key',
    },
  });

  const first = await service.linkOrganisationOwner('digital-woman-uganda', 'grantee@example.org');
  assert.equal(first.userCreated, true);
  assert.equal(first.userId, 'new-user-1');
  assert.equal(first.email, 'grantee@example.org');
  assert.deepEqual(patched, { owner_id: 'new-user-1', owner_email: 'grantee@example.org' });

  const second = await service.linkOrganisationOwner('digital-woman-uganda', 'grantee@example.org');
  assert.equal(second.userCreated, false, 'existing users are reused, never duplicated');

  const unlinked = await service.unlinkOrganisationOwner('digital-woman-uganda');
  assert.equal(unlinked.unlinked, true);
  assert.deepEqual(patched, { owner_id: null, owner_email: null });

  const orgs = await service.listOrganisationsForAdmin();
  assert.deepEqual(orgs, [
    { slug: 'digital-woman-uganda', name: 'Digital Woman Uganda', ownerEmail: 'grantee@example.org' },
  ]);

  await assert.rejects(
    () => service.linkOrganisationOwner('no-such-org', 'x@example.org'),
    (error) => error.status === 404,
  );
  await assert.rejects(
    () => service.linkOrganisationOwner('digital-woman-uganda', 'not-an-email'),
    (error) => /email/i.test(error.message),
  );
});

test('create-org validates input and inserts a published organisation', async (context) => {
  const directory = await mkdtemp(resolve(tmpdir(), 'ddisa-support-createorg-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));

  let posted = null;
  let statusToReturn = 201;
  const fetchImpl = async (input, options = {}) => {
    const url = String(input);
    if (url.includes('/rest/v1/organisations') && (options.method || 'GET') === 'POST') {
      posted = JSON.parse(options.body);
      if (statusToReturn !== 201) {
        return new Response('duplicate key value violates unique constraint', { status: statusToReturn });
      }
      return jsonResponse(
        [{ slug: posted.slug, name: posted.name, publication_status: 'published' }],
        201,
      );
    }
    return jsonResponse([]);
  };
  const service = new SupportDeskService({
    root: directory,
    fetchImpl,
    env: {
      SUPPORT_DESK_MODE: 'production',
      SUPABASE_URL: 'https://project.supabase.example',
      SUPABASE_SERVICE_ROLE_KEY: 'server-only-key',
    },
  });

  const created = await service.createOrganisation({
    name: 'Kopano Digital',
    slug: 'kopano-digital',
    country: 'South Africa',
    region: 'Southern Africa',
    cohort: 'Cohort 2',
    summary: 'A test organisation.',
  });
  assert.equal(created.slug, 'kopano-digital');
  assert.equal(created.name, 'Kopano Digital');
  assert.equal(posted.publication_status, 'published', 'admin-created orgs go live immediately');
  assert.equal(posted.country, 'South Africa');
  assert.equal(posted.cohort, 'Cohort 2');

  await assert.rejects(
    () => service.createOrganisation({ name: 'X' }),
    (error) => error.status === 400,
  );
  await assert.rejects(
    () => service.createOrganisation({ name: 'Valid Name', slug: 'Bad Slug!', country: 'South Africa', region: 'Southern Africa' }),
    (error) => error.status === 400 && /address/i.test(error.message),
  );
  await assert.rejects(
    () => service.createOrganisation({ name: 'Valid Name', slug: 'valid-name', country: 'Atlantis', region: 'Southern Africa' }),
    (error) => error.status === 400 && /country/i.test(error.message),
  );

  statusToReturn = 409;
  await assert.rejects(
    () => service.createOrganisation({ name: 'Valid Name', slug: 'valid-name', country: 'South Africa', region: 'Southern Africa' }),
    (error) => error.status === 409 && /already exists/i.test(error.message),
    'duplicate slugs surface a friendly 409',
  );
});

test('collaboration notifications email the organisation and the Trello board', async (context) => {
  const directory = await mkdtemp(resolve(tmpdir(), 'ddisa-collab-notify-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));

  const sent = [];
  const fetchImpl = async (input, options = {}) => {
    const url = String(input);
    if (url.includes('/rest/v1/organisations')) {
      return jsonResponse([{ public_email: 'team@digitalwoman.example' }]);
    }
    if (url.includes('/functions/v1/support-confirmation')) {
      const body = JSON.parse(options.body);
      sent.push(body);
      return jsonResponse({ messageId: `msg-${sent.length}` });
    }
    return jsonResponse([]);
  };
  const service = new SupportDeskService({
    root: directory,
    fetchImpl,
    env: {
      SUPPORT_DESK_MODE: 'production',
      SUPABASE_URL: 'https://project.supabase.example',
      SUPABASE_SERVICE_ROLE_KEY: 'server-only-key',
      TRELLO_BOARD_EMAIL: 'board@trello.example',
    },
  });

  const payload = {
    recipientOrganisation: 'Digital Woman Uganda',
    senderOrganisation: 'Kopano Digital',
    senderName: 'Sam Sender',
    senderEmail: 'sam@kopano.example',
    collaborationType: 'Research and evidence',
    message: 'Let us evaluate your IVR platform together.',
    consentShared: true,
  };
  const outcome = await service.notifyCollaboration(payload);

  assert.equal(outcome.email.status, 'sent');
  assert.equal(outcome.trello.status, 'sent');
  assert.equal(sent.length, 2, 'one mail to the org, one to the Trello board');

  const orgMail = sent.find((mail) => mail.to === 'team@digitalwoman.example');
  const trelloMail = sent.find((mail) => mail.to === 'board@trello.example');
  assert.match(orgMail.subject, /Kopano Digital/);
  assert.match(orgMail.text, /evaluate your IVR platform/);
  assert.ok(orgMail.html, 'the organisation mail carries an HTML body');
  assert.equal(trelloMail.subject, 'Collaboration: Kopano Digital → Digital Woman Uganda');
  assert.match(trelloMail.text, /sam@kopano\.example/);
  assert.match(trelloMail.text, /Consent to share contact details: yes/);
});

test('collaboration notifications degrade gracefully and never throw', async (context) => {
  const directory = await mkdtemp(resolve(tmpdir(), 'ddisa-collab-degrade-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));

  let relayCalls = 0;
  const fetchImpl = async (input) => {
    const url = String(input);
    if (url.includes('/rest/v1/organisations')) return jsonResponse([]); // org has no public email
    if (url.includes('/functions/v1/support-confirmation')) {
      relayCalls += 1;
      return new Response('relay down', { status: 500 });
    }
    return jsonResponse([]);
  };
  const service = new SupportDeskService({
    root: directory,
    fetchImpl,
    env: {
      SUPPORT_DESK_MODE: 'production',
      SUPABASE_URL: 'https://project.supabase.example',
      SUPABASE_SERVICE_ROLE_KEY: 'server-only-key',
      TRELLO_BOARD_EMAIL: 'board@trello.example',
    },
  });

  const payload = {
    recipientOrganisation: 'Nobody Org',
    senderOrganisation: 'Kopano Digital',
    senderName: 'Sam Sender',
    senderEmail: 'sam@kopano.example',
    collaborationType: 'Research',
    message: 'Hello there.',
    consentShared: false,
  };
  const outcome = await service.notifyCollaboration(payload);
  assert.equal(outcome.email.status, 'not found');
  assert.equal(outcome.trello.status, 'failed');
  assert.equal(relayCalls, 1, 'the Trello board is still attempted when the org lookup finds nothing');

  const preview = new SupportDeskService({
    root: directory,
    fetchImpl: async () => { throw new Error('preview must not touch the network'); },
    env: {},
  });
  const previewOutcome = await preview.notifyCollaboration(payload);
  assert.equal(previewOutcome.email.status, 'skipped');
  assert.equal(previewOutcome.trello.status, 'not configured');
});

test('trello forwarding carries the ticket attachment and a signed link', async (context) => {
  const directory = await mkdtemp(resolve(tmpdir(), 'ddisa-trello-attachment-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));

  const relay = [];
  const fetchImpl = async (input, options = {}) => {
    const url = String(input);
    if (url.includes('/storage/v1/object/sign/')) {
      return jsonResponse({ signedURL: '/object/sign/support-attachments/DOC-1/letter.docx?token=abc' });
    }
    if (url.includes('/storage/v1/object/support-attachments/')) {
      return new Response(Buffer.from('PDFBYTES'), { status: 200 });
    }
    if (url.includes('/functions/v1/support-confirmation')) {
      relay.push(JSON.parse(options.body));
      return jsonResponse({ messageId: 'msg-1' });
    }
    return jsonResponse([]);
  };
  const service = new SupportDeskService({
    root: directory,
    fetchImpl,
    env: {
      SUPPORT_DESK_MODE: 'production',
      SUPABASE_URL: 'https://project.supabase.example',
      SUPABASE_SERVICE_ROLE_KEY: 'server-only-key',
      TRELLO_BOARD_EMAIL: 'board@trello.example',
    },
  });

  const outcome = await service.forwardCardToTrello({
    ticketId: 'DDISA-20261127-TEST01',
    submittedAt: '2026-11-27T10:00:00.000Z',
    fullName: 'Test Person',
    email: 'person@example.org',
    organisation: 'Test Organisation',
    country: 'Uganda',
    organisationType: 'CBO',
    supportType: 'Data',
    goal: 'Data work',
    description: 'Please help with our data.',
    triedSoFar: '',
    source: 'DDISA web support form',
    status: 'Received',
    attachment: { filename: 'letter.docx', storagePath: 'DDISA-20261127-TEST01/letter.docx' },
  });

  assert.equal(outcome.status, 'sent');
  assert.equal(relay.length, 1);
  const mail = relay[0];
  assert.equal(mail.to, 'board@trello.example');
  assert.ok(mail.attachments, 'the file rides the board email');
  assert.equal(mail.attachments[0].name, 'letter.docx');
  assert.equal(mail.attachments[0].contentType, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.equal(mail.attachments[0].content, Buffer.from('PDFBYTES').toString('base64'));
  assert.match(mail.text, /### Attachment/);
  assert.match(mail.text, /letter\.docx/);
  assert.match(mail.text, /object\/sign/);
});

test('confirmation email carries the requester attachment when storage has it', async (context) => {
  const directory = await mkdtemp(resolve(tmpdir(), 'ddisa-confirmation-attachment-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));

  const relay = [];
  const fetchImpl = async (input, options = {}) => {
    const url = String(input);
    if (url.includes('/storage/v1/object/support-attachments/')) {
      return new Response(Buffer.from('IMAGEBYTES'), { status: 200 });
    }
    if (url.includes('/functions/v1/support-confirmation')) {
      relay.push(JSON.parse(options.body));
      return jsonResponse({ messageId: 'msg-1' });
    }
    return jsonResponse([]);
  };
  const service = new SupportDeskService({
    root: directory,
    fetchImpl,
    env: {
      SUPPORT_DESK_MODE: 'production',
      SUPABASE_URL: 'https://project.supabase.example',
      SUPABASE_SERVICE_ROLE_KEY: 'server-only-key',
    },
  });

  const outcome = await service.sendConfirmationEmail({
    ticketId: 'DDISA-20261201-TEST01',
    fullName: 'Test Person',
    organisation: 'Test Organisation',
    supportType: 'Data',
    submittedAt: '2026-12-01T10:00:00.000Z',
    description: 'Please help with our data.',
    attachment: { filename: 'photo.png', storagePath: 'DDISA-20261201-TEST01/photo.png' },
  });

  assert.equal(outcome.status, 'sent');
  assert.equal(relay.length, 1);
  assert.ok(relay[0].attachments, 'the file rides the confirmation email');
  assert.equal(relay[0].attachments[0].name, 'photo.png');
  assert.equal(relay[0].attachments[0].contentType, 'image/png');
  assert.equal(relay[0].attachments[0].content, Buffer.from('IMAGEBYTES').toString('base64'));
});

test('confirmation email still sends when storage cannot be read', async (context) => {
  const directory = await mkdtemp(resolve(tmpdir(), 'ddisa-confirmation-no-storage-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));

  const relay = [];
  const fetchImpl = async (input, options = {}) => {
    const url = String(input);
    if (url.includes('/storage/v1/object/support-attachments/')) {
      return new Response('boom', { status: 500 });
    }
    if (url.includes('/functions/v1/support-confirmation')) {
      relay.push(JSON.parse(options.body));
      return jsonResponse({ messageId: 'msg-1' });
    }
    return jsonResponse([]);
  };
  const service = new SupportDeskService({
    root: directory,
    fetchImpl,
    env: {
      SUPPORT_DESK_MODE: 'production',
      SUPABASE_URL: 'https://project.supabase.example',
      SUPABASE_SERVICE_ROLE_KEY: 'server-only-key',
    },
  });

  const outcome = await service.sendConfirmationEmail({
    ticketId: 'DDISA-20261201-TEST02',
    fullName: 'Test Person',
    organisation: 'Test Organisation',
    supportType: 'Data',
    submittedAt: '2026-12-01T10:00:00.000Z',
    description: 'Please help with our data.',
    attachment: { filename: 'photo.png', storagePath: 'DDISA-20261201-TEST02/photo.png' },
  });

  assert.equal(outcome.status, 'sent');
  assert.equal(relay.length, 1);
  assert.equal(relay[0].attachments, undefined, 'no file, but the mail still went');
});

test('the edge relay sends Brevo its singular `attachment` field', async () => {
  // Brevo ignores unknown keys and answers 200: with only the plural
  // `attachments` key the mail went out with no file (2026-12 investigation).
  const source = await readFile(
    new URL('../supabase/functions/support-confirmation/index.ts', import.meta.url),
    'utf8',
  );
  assert.match(source, /body\.attachment = attachments\.map/);
  assert.match(source, /body\.attachments = attachments;/);
});

test('trello forwarding still delivers the card when the file cannot ride along', async (context) => {
  const directory = await mkdtemp(resolve(tmpdir(), 'ddisa-trello-nofile-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));

  const relay = [];
  const fetchImpl = async (input, options = {}) => {
    const url = String(input);
    if (url.includes('/storage/v1/object/sign/')) {
      return jsonResponse({ signedURL: '/object/sign/support-attachments/DOC-2/scan.pdf?token=abc' });
    }
    if (url.includes('/storage/v1/object/support-attachments/')) {
      return new Response('storage exploded', { status: 500 });
    }
    if (url.includes('/functions/v1/support-confirmation')) {
      relay.push(JSON.parse(options.body));
      return jsonResponse({ messageId: 'msg-2' });
    }
    return jsonResponse([]);
  };
  const service = new SupportDeskService({
    root: directory,
    fetchImpl,
    env: {
      SUPPORT_DESK_MODE: 'production',
      SUPABASE_URL: 'https://project.supabase.example',
      SUPABASE_SERVICE_ROLE_KEY: 'server-only-key',
      TRELLO_BOARD_EMAIL: 'board@trello.example',
    },
  });

  const outcome = await service.forwardCardToTrello({
    ticketId: 'DDISA-20261127-TEST02',
    submittedAt: '2026-11-27T10:00:00.000Z',
    fullName: 'Test Person',
    email: 'person@example.org',
    organisation: 'Test Organisation',
    country: 'Uganda',
    organisationType: 'CBO',
    supportType: 'Data',
    goal: 'Data work',
    description: 'Please help with our data.',
    triedSoFar: '',
    source: 'DDISA web support form',
    status: 'Received',
    attachment: { filename: 'scan.pdf', storagePath: 'DDISA-20261127-TEST02/scan.pdf' },
  });

  assert.equal(outcome.status, 'sent', 'the card still lands on the board');
  assert.equal(relay.length, 1);
  assert.equal(relay[0].attachments, undefined, 'no file attached when storage fails');
  assert.match(relay[0].text, /scan\.pdf/);
  assert.match(relay[0].text, /object\/sign/, 'the signed link is still in the card');
});
