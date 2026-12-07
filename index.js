'use strict';

const http = require('node:http');

const WHO_API = 'https://id.who.int';
const WHO_TOKEN_URL = 'https://icdaccessmanagement.who.int/connect/token';
const RELEASE = '2026-01';
const TOKEN_TTL_MS = 3_300_000;
const UPSTREAM_TIMEOUT_MS = 10_000;
const MAX_RESULTS = 30;
const MAX_TERMS = 12;

const textFallbacks = {
    en: {
        unknownCondition: 'Unknown condition',
        icdCode: (code) => `ICD-11 code ${code}`,
        condition: 'WHO ICD-11 condition',
    },
    ar: {
        unknownCondition: 'حالة غير معروفة',
        icdCode: (code) => `رمز ICD-11: ${code}`,
        condition: 'حالة في التصنيف الدولي للأمراض ICD-11',
    },
};

function isValidEntityPath(entityPath) {
    return typeof entityPath === 'string'
        && (/^\/icd\/release\/11\/2026-01\/mms\/\d+(?:\/[A-Za-z0-9._~-]+)?$/.test(entityPath)
            || /^\/icd\/entity\/\d+$/.test(entityPath));
}

function entityPathFromUri(uri) {
    if (typeof uri !== 'string') {
        return null;
    }

    let parsed;

    try {
        parsed = new URL(uri);
    } catch {
        return null;
    }

    if (!['http:', 'https:'].includes(parsed.protocol)
        || parsed.hostname.toLowerCase() !== 'id.who.int'
        || !isValidEntityPath(parsed.pathname)) {
        return null;
    }

    return parsed.pathname;
}

function decodeHtmlEntities(value) {
    const namedEntities = {
        amp: '&',
        apos: '\'',
        gt: '>',
        lt: '<',
        nbsp: '\u00a0',
        quot: '"',
    };

    return value.replace(/&(#(?:x[\da-f]+|\d+)|[a-z][a-z\d]+);/gi, (entity, value) => {
        if (value[0] !== '#') {
            return namedEntities[value.toLowerCase()] ?? entity;
        }

        const codePoint = value[1].toLowerCase() === 'x'
            ? Number.parseInt(value.slice(2), 16)
            : Number.parseInt(value.slice(1), 10);

        return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
            ? String.fromCodePoint(codePoint)
            : entity;
    });
}

function textValue(value) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        value = value['@value'];
    }

    if (typeof value !== 'string') {
        return null;
    }

    return decodeHtmlEntities(value.replace(/<\/?[^>]+>/g, ''));
}

function getLocale(request) {
    const language = request.headers['accept-language']?.split(',')[0]?.trim().slice(0, 2).toLowerCase();

    return language === 'ar' ? 'ar' : 'en';
}

function jsonResponse(response, status, body) {
    response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
    });
    response.end(JSON.stringify(body));
}

function validationError(response, field, message) {
    jsonResponse(response, 422, {
        message,
        errors: {
            [field]: [message],
        },
    });
}

function createWhoIcdService({
    clientId,
    clientSecret,
    fetchImpl = globalThis.fetch,
    logger = console,
    now = Date.now,
} = {}) {
    let cachedToken = null;
    let tokenExpiresAt = 0;
    let pendingTokenRequest = null;
    let missingCredentialsLogged = false;

    async function fetchJson(url, options, operation) {
        let response;

        try {
            response = await fetchImpl(url, {
                ...options,
                signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
            });
        } catch (error) {
            logger.error(`WHO ICD ${operation} request failed (${error?.name ?? 'Error'}).`);

            return null;
        }

        if (!response.ok) {
            logger.error(`WHO ICD ${operation} returned HTTP ${response.status}.`);

            return null;
        }

        try {
            return await response.json();
        } catch {
            logger.error(`WHO ICD ${operation} returned invalid JSON.`);

            return null;
        }
    }

    async function accessToken() {
        if (cachedToken !== null && now() < tokenExpiresAt) {
            return cachedToken;
        }

        if (!clientId || !clientSecret) {
            if (!missingCredentialsLogged) {
                logger.error('WHO ICD credentials are not configured.');
                missingCredentialsLogged = true;
            }

            return null;
        }

        if (pendingTokenRequest !== null) {
            return pendingTokenRequest;
        }

        pendingTokenRequest = (async () => {
            const body = new URLSearchParams({
                grant_type: 'client_credentials',
                scope: 'icdapi_access',
            });
            const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
            const data = await fetchJson(WHO_TOKEN_URL, {
                method: 'POST',
                headers: {
                    accept: 'application/json',
                    authorization: `Basic ${credentials}`,
                    'content-type': 'application/x-www-form-urlencoded',
                },
                body,
            }, 'token');
            const token = typeof data?.access_token === 'string' ? data.access_token : null;

            if (token !== null && token !== '') {
                cachedToken = token;
                tokenExpiresAt = now() + TOKEN_TTL_MS;
                return token;
            }

            logger.error('WHO ICD token response did not contain an access token.');

            return null;
        })();

        try {
            return await pendingTokenRequest;
        } finally {
            pendingTokenRequest = null;
        }
    }

    async function apiGet(path, locale) {
        const token = await accessToken();

        if (token === null) {
            return null;
        }

        return fetchJson(`${WHO_API}${path}`, {
            headers: {
                accept: 'application/json',
                'accept-language': locale,
                authorization: `Bearer ${token}`,
                'api-version': 'v2',
            },
        }, 'API');
    }

    return {
        async search(query, locale) {
            const url = new URL(`/icd/release/11/${RELEASE}/mms/search`, WHO_API);
            url.search = new URLSearchParams({
                q: query,
                useFlexisearch: 'true',
                flatResults: 'true',
                highlightingEnabled: 'false',
                medicalCodingMode: 'true',
            }).toString();

            const data = await apiGet(`${url.pathname}${url.search}`, locale);

            if (!Array.isArray(data?.destinationEntities)) {
                return null;
            }

            const fallback = textFallbacks[locale];

            return data.destinationEntities
                .filter((entity) => entity !== null && typeof entity === 'object' && !Array.isArray(entity))
                .slice(0, MAX_RESULTS)
                .map((entity) => {
                    const entityPath = entityPathFromUri(entity.id);

                    if (entityPath === null) {
                        return null;
                    }

                    const name = textValue(entity.title) ?? fallback.unknownCondition;
                    const code = typeof entity.theCode === 'string' ? entity.theCode : '';

                    return {
                        name,
                        description: code !== '' ? fallback.icdCode(code) : fallback.condition,
                        category: 'ICD-11',
                        monogram: Array.from(code !== '' ? code : name).slice(0, 2).join('').toLocaleUpperCase(locale),
                        code,
                        entityPath,
                    };
                })
                .filter((entity) => entity !== null);
        },

        async details(entityPath, locale) {
            if (!isValidEntityPath(entityPath)) {
                return null;
            }

            const record = await apiGet(entityPath, locale);
            const name = textValue(record?.title);

            if (name === null) {
                return null;
            }

            const terms = [];
            const seenNames = new Set();

            if (Array.isArray(record.indexTerm)) {
                for (const term of record.indexTerm) {
                    if (term === null || typeof term !== 'object' || Array.isArray(term)) {
                        continue;
                    }

                    const termName = textValue(term.label);

                    if (termName === null || seenNames.has(termName)) {
                        continue;
                    }

                    seenNames.add(termName);
                    terms.push({
                        name: termName,
                        entityPath: entityPathFromUri(term.foundationReference),
                    });

                    if (terms.length === MAX_TERMS) {
                        break;
                    }
                }
            }

            return {
                name,
                code: typeof record.code === 'string' ? record.code : '',
                classification: entityPath.startsWith('/icd/entity/')
                    ? 'ICD-11 Foundation'
                    : 'ICD-11 MMS',
                definition: textValue(record.definition) ?? '',
                terms,
            };
        },
    };
}

function createRequestHandler(options = {}) {
    const {
        rateLimit = 30,
        rateWindowMs = 60_000,
        now = Date.now,
        logger = console,
    } = options;
    const whoIcd = createWhoIcdService({
        ...options,
        clientId: options.clientId ?? process.env.WHO_ICD_CLIENT_ID,
        clientSecret: options.clientSecret ?? process.env.WHO_ICD_CLIENT_SECRET,
        logger,
        now,
    });
    const rateBuckets = new Map();
    const cleanupTimer = setInterval(() => {
        const cutoff = now() - rateWindowMs;

        for (const [address, bucket] of rateBuckets) {
            if (bucket.startedAt <= cutoff) {
                rateBuckets.delete(address);
            }
        }
    }, rateWindowMs);

    cleanupTimer.unref();

    const requestHandler = async (request, response) => {
        let url;

        try {
            url = new URL(request.url, 'http://localhost');
        } catch {
            jsonResponse(response, 400, { message: 'Bad Request' });
            return;
        }

        const isWhoIcdRoute = url.pathname === '/api/who-icd/search'
            || url.pathname === '/api/who-icd/details';

        if (!isWhoIcdRoute) {
            jsonResponse(response, 404, { message: 'Not Found' });
            return;
        }

        if (request.method !== 'GET') {
            response.setHeader('allow', 'GET');
            jsonResponse(response, 405, { message: 'Method Not Allowed' });
            return;
        }

        const address = request.socket.remoteAddress ?? 'unknown';
        const currentTime = now();
        let bucket = rateBuckets.get(address);

        if (bucket === undefined || currentTime - bucket.startedAt >= rateWindowMs) {
            bucket = { startedAt: currentTime, count: 0 };
            rateBuckets.set(address, bucket);
        }

        bucket.count += 1;

        if (bucket.count > rateLimit) {
            jsonResponse(response, 429, { message: 'Too Many Attempts.' });
            return;
        }

        const locale = getLocale(request);

        if (url.pathname === '/api/who-icd/search') {
            const queries = url.searchParams.getAll('q');
            const query = queries[0]?.trim();
            const hasArrayQuery = [...url.searchParams.keys()].some((key) => key.startsWith('q['));

            if (hasArrayQuery || queries.length > 1) {
                validationError(response, 'q', 'The q field must be a string.');
                return;
            }

            if (query === undefined || query === '') {
                validationError(response, 'q', 'The q field is required.');
                return;
            }

            const queryLength = Array.from(query).length;

            if (queryLength < 2) {
                validationError(response, 'q', 'The q field must be at least 2 characters.');
                return;
            }

            if (queryLength > 120) {
                validationError(response, 'q', 'The q field must not be greater than 120 characters.');
                return;
            }

            const results = await whoIcd.search(query, locale);

            if (results === null) {
                jsonResponse(response, 503, { message: 'WHO ICD service is temporarily unavailable.' });
                return;
            }

            jsonResponse(response, 200, results);
            return;
        }

        if (url.pathname === '/api/who-icd/details') {
            const entityPaths = url.searchParams.getAll('entity_path');
            const entityPath = entityPaths[0]?.trim();
            const hasArrayEntityPath = [...url.searchParams.keys()].some((key) => key.startsWith('entity_path['));

            if (hasArrayEntityPath || entityPaths.length > 1) {
                validationError(response, 'entity_path', 'The entity path field must be a string.');
                return;
            }

            if (entityPath === undefined || entityPath === '') {
                validationError(response, 'entity_path', 'The entity path field is required.');
                return;
            }

            if (Array.from(entityPath).length > 256) {
                validationError(response, 'entity_path', 'The entity path field must not be greater than 256 characters.');
                return;
            }

            if (!isValidEntityPath(entityPath)) {
                jsonResponse(response, 422, { message: 'Invalid WHO ICD entity path.' });
                return;
            }

            const details = await whoIcd.details(entityPath, locale);

            if (details === null) {
                jsonResponse(response, 503, { message: 'WHO ICD service is temporarily unavailable.' });
                return;
            }

            jsonResponse(response, 200, details);
            return;
        }
    };

    requestHandler.close = () => clearInterval(cleanupTimer);

    return requestHandler;
}

function createServer(options = {}) {
    const requestHandler = createRequestHandler(options);
    const server = http.createServer(requestHandler);

    server.on('close', requestHandler.close);

    return server;
}

function start() {
    const port = Number(process.env.PORT ?? 3000);
    const host = process.env.HOST ?? '127.0.0.1';

    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new Error('PORT must be an integer between 1 and 65535.');
    }

    const server = createServer({
        clientId: process.env.WHO_ICD_CLIENT_ID,
        clientSecret: process.env.WHO_ICD_CLIENT_SECRET,
    });

    server.on('error', (error) => {
        console.error(`WHO ICD server failed to start (${error.name}).`);
        process.exitCode = 1;
    });
    server.listen(port, host, () => {
        console.log(`WHO ICD API listening on http://${host}:${port}`);
    });
}

if (require.main === module) {
    start();
}

module.exports = {
    createServer,
    createRequestHandler,
    isValidEntityPath,
};
