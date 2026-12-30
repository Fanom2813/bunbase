# Storage

Anything not listed here works as in Supabase.

## Size limit

50 MiB per file, as in the config.toml of `supabase init`. Set it globally or per bucket; `"0"` (Bunbase only) removes the global limit:

```toml
# supabase/config.toml
[storage]
file_size_limit = "50MiB"

[storage.buckets.images]
file_size_limit = "5MiB"
allowed_mime_types = ["image/png", "image/jpeg"]
```

## Project quota

A cap on all objects together, refused with 413 `storage_quota_exceeded` (`error.status === 413`). Set it with
`[storage] quota = "10GiB"` or `BUNBASE_STORAGE_QUOTA_BYTES`. Change it live with the service_role key, no restart:

```bash
curl -X PUT http://127.0.0.1:54321/admin/v1/storage -H "apikey: $SERVICE_ROLE_KEY" \
  -H 'content-type: application/json' -d '{"quota_bytes": 2147483648}'   # null = unlimited
```

Moves do not grow usage, and a write that does not grow usage is always allowed, so a project over its quota can still delete.

## Where the bytes are

Default: `.bunbase/storage` on this server. Per bucket, `storage = "s3"` sends a bucket to S3 or any S3-compatible
service (Cloudflare R2, for example). Access rules still come from the database; files are still served through Bunbase.

```toml
[storage.buckets.media]
storage = "s3"
```

```bash
# .env (AWS_* names also work)
S3_BUCKET=my-app-files
S3_ACCESS_KEY_ID=...
S3_SECRET_ACCESS_KEY=...
S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com   # leave out for AWS
S3_REGION=auto                                              # eu-west-1 for AWS
S3_PREFIX=my-app                                            # optional: share one bucket
```

- Changing a bucket's `storage` needs the server stopped, then `bunbase storage sync` moves the files. Until then the
  server refuses to start.
- On disk a file and a folder cannot share a name (`a` and `a/b`); in S3 they can.

## CDN

Nothing is cached by Bunbase, and there is no built-in CDN. For Cloudflare in front, set:

```bash
BUNBASE_CLOUDFLARE_ZONE_ID=...
BUNBASE_CLOUDFLARE_API_TOKEN=...   # permission: Zone > Cache Purge only
```

A replaced, moved or deleted file is purged from Cloudflare within about a second. Clear one by hand:

```bash
curl -X DELETE http://127.0.0.1:54321/storage/v1/cdn/avatars/cat.png \
  -H "Authorization: Bearer $SERVICE_ROLE_KEY"
```

Any other CDN: `CDN_PURGE_ENDPOINT_URL` (and `CDN_PURGE_ENDPOINT_KEY`) receives `POST <url>/purge` with the changed object.

## S3 protocol (`/storage/v1/s3`)

- Path-style only: `forcePathStyle: true`. Virtual-hosted addresses are not supported.
- Keys: `bunbase keys --s3` prints them. Set your own with `BUNBASE_S3_ACCESS_KEY_ID` and `BUNBASE_S3_SECRET_ACCESS_KEY`
  (both or neither). Region is `local` unless `BUNBASE_S3_REGION` is set.
- Not supported: ACLs, CORS configuration, object lock, SSE, folder-marker keys ending in `/`.

## Vector buckets

Same API as Supabase's, with these differences:

- At most 4,000 dimensions per index (Supabase: 4,096).
- Stored in your database (schema `storage_vectors`, pgvector), so they count toward its size and its backups.
- Needs the native or wasm engine, or your own PostgreSQL with pgvector 0.7 or newer. No Studio page.

```toml
[storage.vector]
enabled = true
max_buckets = 10
max_indexes = 20
```
