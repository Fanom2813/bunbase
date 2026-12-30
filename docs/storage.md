# Storage

Buckets and files, as with Supabase Storage. [Back to the README](../README.md)

## Files are private until a policy says otherwise

As on Supabase, a new project has no policies on `storage.objects`: only the service_role key can read, list, upload or delete
files, and anyone can open a file of a public bucket by its public URL. Say in a migration what users may do:

```sql
create policy "own folder" on storage.objects for all to authenticated
  using (bucket_id = 'files' and (storage.foldername(name))[1] = (select auth.uid())::text)
  with check (bucket_id = 'files' and (storage.foldername(name))[1] = (select auth.uid())::text);
```

## Where files are kept

On this server's disk (`.bunbase/storage`), in Amazon S3, Cloudflare R2 or any other S3-compatible service, or both at
once: each bucket can have its own place. Apps notice no difference, and access rules always come from your database.

```toml
# supabase/config.toml: images in S3 or R2, everything else on this server
[storage.buckets.images]
public = true
storage = "s3"          # or "local"
```

```bash
# .env, here for Cloudflare R2
S3_BUCKET=my-app-files              # create it first
S3_ACCESS_KEY_ID=...
S3_SECRET_ACCESS_KEY=...
S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
S3_REGION=auto
# S3_PREFIX=my-app                  # to share one bucket between projects
```

For Amazon S3, leave `S3_ENDPOINT` out and set `S3_REGION` (such as `eu-west-1`). The `AWS_*` names work too. The
start stops with the provider's message if a test file cannot be written, read and deleted. Buckets without a
`storage` line stay on this server; `--storage s3` or `BUNBASE_STORAGE=s3` sends them to S3 instead.

**Changing your mind:** after changing where a bucket is kept, stop the server and run `bunbase storage sync`, which
moves its files. Until then the server refuses to start, rather than losing sight of them.

- Files in S3 are still served through bunbase, which checks who may read them, so keep the provider's bucket private.
- Uploads over 4 MB wait on this server's disk until they are complete, then go to S3.
- `db export` and `db import` cover the database and the local files, and `db reset` leaves the files in S3.
- On disk, a file and a folder cannot have the same name (`a` and `a/b`); in S3 they can.

These settings are not the `BUNBASE_S3_*` ones below, which are for apps that talk S3 *to* bunbase.

## Storage quota

A project can cap how much all of its stored objects take together, on top of the per-object
`file_size_limit`. A write that would take usage past the quota is refused with a 413 that
supabase-js surfaces as `error.status === 413` and `error.statusCode === '413'`:

```json
{ "statusCode": "413", "error": "storage_quota_exceeded",
  "message": "This app has reached its storage limit (1.9 MB of 2 MB). The project owner can free up space or upgrade their plan." }
```

Every write path is covered: uploads (raw and multipart), signed upload URLs, resumable (TUS)
uploads (checked when created and again when they complete) and copies. Moves don't grow usage.
An upsert counts only the growth over the object it replaces, and a write that doesn't grow usage
is always allowed, so a project over a lowered quota can still delete, shrink or replace files.
When a request declares its `Content-Length`, it is refused before the body is read.

Set the initial quota with `[storage] quota = "25MiB"` in `supabase/config.toml` or
`BUNBASE_STORAGE_QUOTA_BYTES` (env wins). Change it at runtime with the service_role key; the
change applies to the next write, needs no restart, and is persisted (it wins over both initial
values, and `null` means unlimited):

```bash
curl -X PUT http://127.0.0.1:54321/admin/v1/storage \
  -H "apikey: $SERVICE_ROLE_KEY" -H 'content-type: application/json' \
  -d '{"quota_bytes": 2097152}'

curl http://127.0.0.1:54321/admin/v1/storage -H "apikey: $SERVICE_ROLE_KEY"
# {"used_bytes":1990000,"quota_bytes":2097152,"objects":12,"last_refused_at":"2026-10-18T12:00:00.000Z"}
```

`used_bytes` is the sum of `metadata.size` over `storage.objects`; `last_refused_at` is when a
write was last refused for the quota.

Hosts that meter projects can poll this together with `GET /admin/v1/stats`, which reports the
database size as `dbSizeBytes` (a number, next to the human-readable `dbSize`). Both are plain
reads with no side effects, so polling them is cheap:

```bash
curl http://127.0.0.1:54321/admin/v1/stats -H "apikey: $SERVICE_ROLE_KEY"
# {"users":3,"buckets":1,"objects":12,"migrations":4,"tables":6,"dbSize":"24 MB","dbSizeBytes":25165824,"version":"PostgreSQL 17.4"}
```

## S3 protocol

Storage also answers Supabase's S3 protocol at `/storage/v1/s3`, so code written for S3 (the AWS
SDKs, `@aws-sdk/lib-storage`, the AWS CLI, rclone) can point at bunbase in development and at
Supabase, AWS S3, Cloudflare R2 or DigitalOcean Spaces in production, with no MinIO container. It is
the same storage as `/storage/v1`: an object put over S3 is a row in `storage.objects`, shows up in
supabase-js, Studio and its public URL, and the other way round.

`bunbase start` prints the endpoint and keys. With the default JWT secret they are the Supabase
CLI's own local S3 keys, so a project already set up for `supabase start` needs no change:

```ts
import { S3Client } from '@aws-sdk/client-s3'

const s3 = new S3Client({
  endpoint: 'http://127.0.0.1:54321/storage/v1/s3',
  region: 'local',
  forcePathStyle: true, // path-style only: /storage/v1/s3/<bucket>/<key>
  credentials: {
    accessKeyId: '625729a08b95bf1b7ff351a663f3a23c',
    secretAccessKey: '850181e4652dd023b7a98c58ae0d2d34bd487ee0cc3254aed6eda37307425907',
  },
})
```

```bash
aws --endpoint-url http://127.0.0.1:54321/storage/v1/s3 s3 cp ./logo.png s3://media/logo.png
```

The keys act with service_role rights (RLS bypassed), as on Supabase, so keep them server-side.
Supabase's session-token mode works too: any access key id, the anon key as the secret and a
user's access token as the session token; the request then runs as that user and RLS applies.

| Setting | Default |
| --- | --- |
| `BUNBASE_S3_ACCESS_KEY_ID` / `BUNBASE_S3_SECRET_ACCESS_KEY` (set both) | the Supabase CLI local keys with the default JWT secret; otherwise derived from the JWT secret (`bunbase keys --s3` prints them) |
| `BUNBASE_S3_REGION` | `local` (clients may sign with any region) |
| `BUNBASE_S3_ENABLED=false` or `[storage.s3_protocol] enabled = false` | on |

On a network-exposed host bunbase refuses to start with the public default secret. Bodies stream
to disk (a 1 GB upload does not grow the server's memory by 1 GB), ETags are S3's (MD5, and
`md5-of-part-md5s-N` for multipart uploads), and the bucket size limit, MIME allowlist and
project quota apply as they do to the storage API. Supported: ListBuckets, HeadBucket,
CreateBucket (`x-amz-acl: public-read` makes it public), DeleteBucket, GetBucketLocation,
PutObject (Content-Type, Cache-Control, Content-Disposition, Content-Encoding, Content-Language,
Expires, `x-amz-meta-*`), GetObject/HeadObject (Range, `If-*` conditionals, `response-*`
overrides), DeleteObject, DeleteObjects, ListObjects and ListObjectsV2 (prefix, delimiter,
max-keys, continuation token, start-after, `encoding-type=url`), CopyObject (COPY/REPLACE
metadata, `x-amz-copy-source-if-*`), and multipart: CreateMultipartUpload, UploadPart,
UploadPartCopy, CompleteMultipartUpload, AbortMultipartUpload, ListParts, ListMultipartUploads.
Bucket versioning and lifecycle rules work as well. Not supported, as on Supabase: ACLs, changing tags, CORS
configuration, object lock, SSE and virtual-hosted-style addressing. Folder-marker keys (ending in `/`) are refused.

## Vector buckets

Embeddings in buckets of their own, searched by likeness, with no table or SQL to write:

```ts
const { vectors } = createClient(url, serviceRoleKey).storage
await vectors.createBucket('documents')
await vectors.from('documents').createIndex({ indexName: 'openai', dataType: 'float32', dimension: 1536, distanceMetric: 'cosine' })

const index = vectors.from('documents').index('openai')
await index.putVectors({ vectors: [{ key: 'doc-1', data: { float32: embedding }, metadata: { lang: 'en' } }] })
const { data } = await index.queryVectors({ queryVector: { float32: question }, topK: 5, filter: { lang: 'en' }, returnDistance: true })
```

As on Supabase, only the `service_role` key may use them, so call them from a server or an edge function. AWS's S3 Vectors
clients work too: the endpoint is `/storage/v1/vector`, with the same keys as the S3 protocol.

The vectors are in your database (schema `storage_vectors`), and pgvector finds the nearest ones, so they are in its backups and
count toward its size. The limits are hosted Supabase's, except that an index takes at most 4,000 dimensions, not 4,096. A
`topK` over 100 comes in pages (`nextToken`) and compares every vector, which is exact but slower on a large index.

```toml
# supabase/config.toml: on unless you turn it off
[storage.vector]
enabled = true
max_buckets = 10
max_indexes = 20 # in one bucket
[storage.vector.buckets.documents] # made at start
```

They need the native or wasm engine; with your own PostgreSQL, one that has pgvector 0.7 or newer. Studio has no page for them.

## A CDN in front

Bunbase caches nothing itself. With Cloudflare in front, files are served from close to the user, and **Cloudflare's copy is
cleared when a file changes**, as with Supabase's Smart CDN:

1. Put your domain on Cloudflare with the proxy on.
2. Under *Caching > Cache Rules*, make requests **Eligible for cache** when the path starts with `/storage/v1/object/public/`,
   `/storage/v1/object/sign/`, `/storage/v1/render/image/public/` or `/storage/v1/render/image/sign/`. Leave *Edge TTL* on
   the origin's cache-control.
3. Create an API token with the one permission *Zone > Cache Purge*, and start Bunbase with it:

```bash
BUNBASE_CLOUDFLARE_ZONE_ID=...
BUNBASE_CLOUDFLARE_API_TOKEN=...
```

- A file stays on Cloudflare for a day, or longer if its own `cacheControl` says so. With `cacheControl: '0'` it is not kept.
- Replacing, moving or deleting a file clears it after about a second (and once more 15 seconds later, for a download that was under way), whether through the API, S3, a lifecycle rule or SQL. So
  does making a bucket private. What could not be cleared is tried again, also after a restart. Browsers keep their own
  copy for as long as `cacheControl` says: use a new file name if that matters.
- Signed URLs are kept no longer than they are valid. Files that depend on who asks are never kept.
- By hand, with the service_role key: `supabase.storage.from('avatars').purgeCache('cat.png')`.
- Any other CDN: `CDN_PURGE_ENDPOINT_URL` (and `CDN_PURGE_ENDPOINT_KEY`) is Supabase's own setting. `<url>/purge` is sent
  `{ type, bucketId, objectName, versionId }` as JSON for each change.
