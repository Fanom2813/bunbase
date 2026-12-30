/** `bun run build:studio`: write Studio's pack, as small as it gets, to the given path. */
import { existsSync } from 'node:fs'
import { buildStudioPack, isCurrentPack } from './release.js'

const out = process.argv[2] ?? 'dist/studio/studio.pack'
if (existsSync(out) && (await isCurrentPack(out))) console.log(`${out} is up to date`)
else {
  await buildStudioPack(out, { quality: 11, log: console.log })
  console.log(`${out}: ${(Bun.file(out).size / 1e6).toFixed(1)} MB`)
}
