'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const test = require('node:test');

const { createServer } = require('./index');
const searchFunction = require('./api/who-icd/search');
const detailsFunction = require('./api/who-icd/details');

function jsonResponse(status, body) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
    });
}

async function listen(t, options = {}) {
    const server = createServer({
        clientId: 'test-client',
        clientSecret: 'test-secret',
        logger: { error() {} },
        ...options,
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => server.close(resolve)));

    return `http://127.0.0.1:${server.address().port}`;
}

async function listenHandler(t, handler) {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
        handler.close?.();

        return new Promise((resolve) => server.close(resolve));
    });

    return `http://127.0.0.1:${server.address().port}`;
}

test('Vercel function entry points handle their API paths', async (t) => {
    const searchBaseUrl = await listenHandler(t, searchFunction);
    const detailsBaseUrl = await listenHandler(t, detailsFunction);
    const searchResponse = await fetch(`${searchBaseUrl}/api/who-icd/search`);
    const detailsResponse = await fetch(`${detailsBaseUrl}/api/who-icd/details?entity_path=https%3A%2F%2Fexample.com`);

    assert.equal(searchResponse.status, 422);
    assert.equal(detailsResponse.status, 422);
});

test('search returns the localized WHO result shape', async (t) => {
    const calls = [];
    const baseUrl = await listen(t, {
        fetchImpl: async (url, options) => {
            calls.push({ url: String(url), options });

            if (String(url).includes('connect/token')) {
                return jsonResponse(200, { access_token: 'test-token' });
            }

            return jsonResponse(200, {
                destinationEntities: [
                    {
                        id: 'http://id.who.int/icd/release/11/2026-01/mms/669367341/unspecified',
                        title: { '@value': 'صداع &amp; نصفي' },
                        theCode: '8A80.Z',
                    },
                    {
                        id: 'https://example.com/icd/entity/123',
                        title: 'Untrusted entity',
                    },
                ],
            });
        },
    });

    const response = await fetch(`${baseUrl}/api/who-icd/search?q=migraine`, {
        headers: { 'accept-language': 'ar-SA, en;q=0.8' },
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), [
        {
            name: 'صداع & نصفي',
            description: 'رمز ICD-11: 8A80.Z',
            category: 'ICD-11',
            monogram: '8A',
            code: '8A80.Z',
            entityPath: '/icd/release/11/2026-01/mms/669367341/unspecified',
        },
    ]);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].options.method, 'POST');
    assert.match(calls[0].options.headers.authorization, /^Basic /);
    assert.equal(calls[1].options.headers.authorization, 'Bearer test-token');
    assert.equal(calls[1].options.headers['accept-language'], 'ar');
    assert.equal(calls[1].options.headers['api-version'], 'v2');
});

test('details validates entity paths and returns related terms', async (t) => {
    const calls = [];
    const baseUrl = await listen(t, {
        fetchImpl: async (url) => {
            calls.push(String(url));

            if (String(url).includes('connect/token')) {
                return jsonResponse(200, { access_token: 'test-token' });
            }

            return jsonResponse(200, {
                title: { '@value': '<b>Migraine</b>' },
                code: '8A80.Z',
                definition: { '@value': 'A &amp; B' },
                indexTerm: [
                    {
                        label: { '@value': 'Headache' },
                        foundationReference: 'http://id.who.int/icd/entity/123',
                    },
                    {
                        label: { '@value': 'Headache' },
                        foundationReference: 'http://id.who.int/icd/entity/456',
                    },
                    {
                        label: 'Sensitive outside link',
                        foundationReference: 'https://example.com/icd/entity/789',
                    },
                ],
            });
        },
    });
    const response = await fetch(`${baseUrl}/api/who-icd/details?entity_path=%2Ficd%2Fentity%2F123`);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
        name: 'Migraine',
        code: '8A80.Z',
        classification: 'ICD-11 Foundation',
        definition: 'A & B',
        terms: [
            { name: 'Headache', entityPath: '/icd/entity/123' },
            { name: 'Sensitive outside link', entityPath: null },
        ],
    });
    assert.equal(calls.length, 2);

    const invalidResponse = await fetch(`${baseUrl}/api/who-icd/details?entity_path=https%3A%2F%2Fexample.com%2Fanything`);

    assert.equal(invalidResponse.status, 422);
    assert.deepEqual(await invalidResponse.json(), { message: 'Invalid WHO ICD entity path.' });
    assert.equal(calls.length, 2);
});

test('rejects invalid search inputs and enforces the request limit', async (t) => {
    let upstreamRequests = 0;
    const baseUrl = await listen(t, {
        fetchImpl: async () => {
            upstreamRequests += 1;
            return jsonResponse(200, { access_token: 'test-token' });
        },
    });

    const notFound = await fetch(`${baseUrl}/other`);
    assert.equal(notFound.status, 404);

    const missingQuery = await fetch(`${baseUrl}/api/who-icd/search`);
    assert.equal(missingQuery.status, 422);
    assert.equal((await missingQuery.json()).errors.q[0], 'The q field is required.');

    const shortQuery = await fetch(`${baseUrl}/api/who-icd/search?q=a`);
    assert.equal(shortQuery.status, 422);
    assert.equal((await shortQuery.json()).errors.q[0], 'The q field must be at least 2 characters.');

    const arrayQuery = await fetch(`${baseUrl}/api/who-icd/search?q%5B%5D=migraine`);
    assert.equal(arrayQuery.status, 422);
    assert.equal((await arrayQuery.json()).errors.q[0], 'The q field must be a string.');

    const longQuery = await fetch(`${baseUrl}/api/who-icd/search?q=${'a'.repeat(121)}`);
    assert.equal(longQuery.status, 422);
    assert.equal((await longQuery.json()).errors.q[0], 'The q field must not be greater than 120 characters.');
    assert.equal(upstreamRequests, 0);

    for (let attempt = 0; attempt < 26; attempt += 1) {
        await fetch(`${baseUrl}/api/who-icd/search`);
    }

    const limitedRequest = await fetch(`${baseUrl}/api/who-icd/search`);
    assert.equal(limitedRequest.status, 429);
    assert.equal(upstreamRequests, 0);
});

test('returns service unavailable when WHO credentials are missing', async (t) => {
    const errors = [];
    const baseUrl = await listen(t, {
        clientId: '',
        clientSecret: '',
        logger: { error: (message) => errors.push(message) },
        fetchImpl: async () => {
            assert.fail('WHO must not be contacted without credentials.');
        },
    });
    const response = await fetch(`${baseUrl}/api/who-icd/search?q=migraine`);
    const secondResponse = await fetch(`${baseUrl}/api/who-icd/search?q=headache`);

    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { message: 'WHO ICD service is temporarily unavailable.' });
    assert.equal(secondResponse.status, 503);
    assert.deepEqual(errors, ['WHO ICD credentials are not configured.']);
});
