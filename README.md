# WHO ICD API Backend

This Node.js service provides the backend API used by My Symptoms to search and retrieve condition details from the WHO ICD-11 API. WHO API credentials stay on the server; the app calls these endpoints instead of calling WHO directly.

The backend runs as a local HTTP server or as Vercel serverless functions.

## Requirements

- Node.js 20.12 or later
- WHO ICD API client ID and client secret

## Run locally

From this directory:

```sh
cp .env.example .env
```

Set `WHO_ICD_CLIENT_ID` and `WHO_ICD_CLIENT_SECRET` in `.env`, then start the server:

```sh
npm start
```

It listens at `http://127.0.0.1:3000` by default. Set `HOST` or `PORT` in `.env` to change the bind address or port.

Run the test suite with:

```sh
npm test
```

## API

All endpoints accept `GET` requests and return JSON. Set `Accept-Language: ar` for Arabic responses; other values use English.

### Search conditions

```http
GET /api/who-icd/search?q=migraine
```

The `q` parameter is required and must contain 2–120 characters. The response is an array of up to 30 matches, with `name`, `description`, `category`, `monogram`, `code`, and `entityPath` fields.

### Get condition details

```http
GET /api/who-icd/details?entity_path=%2Ficd%2Fentity%2F123
```

Pass an `entity_path` returned by search, URL-encoded. The response contains the condition's `name`, `code`, `classification`, `definition`, and related `terms`.

For example, using `curl` locally:

```sh
curl -G 'http://127.0.0.1:3000/api/who-icd/search' \
  --data-urlencode 'q=migraine'
```

Invalid input returns `422`, unsupported methods return `405`, and requests over the in-process rate limit return `429`. If the WHO API is unavailable or credentials are missing, the service returns `503`.

## Deploy to Vercel

Use this directory as the Vercel project's root. The `api/` directory contains the serverless handlers, and `public/` contains the small landing page. Add `WHO_ICD_CLIENT_ID` and `WHO_ICD_CLIENT_SECRET` as Vercel environment variables before deploying.

Never commit `.env` or paste WHO credentials into source code; `.env` is ignored by Git.
