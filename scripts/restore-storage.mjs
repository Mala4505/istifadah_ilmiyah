/**
 * Upload a folder made by scripts/backup-storage.mjs back into storage, under
 * the same bucket and path names, so existing database rows find their files.
 *
 *   node --env-file=.env scripts/restore-storage.mjs [inDir]
 *
 * inDir defaults to ./storage-backup (it holds one sub-folder per bucket).
 * Files already in storage are skipped (no overwrite), so a re-run resumes.
 */
import { createClient } from '@supabase/supabase-js'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative, sep, extname } from 'node:path'

const url = process.env.NEXT_PUBLIC_SUPABASE_URL
const key = process.env.SUPABASE_SECRET_KEY
const IN = process.argv[2] ?? 'storage-backup'

if (!url || !key) {
  console.error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SECRET_KEY. Run with: node --env-file=.env scripts/restore-storage.mjs')
  process.exit(1)
}
const supabase = createClient(url, key, { auth: { persistSession: false } })

const TYPES = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.csv': 'text/csv', '.json': 'application/json' }

async function* walk(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) yield* walk(p)
    else yield p
  }
}

let failed = 0
for (const b of await readdir(IN, { withFileTypes: true })) {
  if (!b.isDirectory()) continue
  const bucket = b.name
  const root = join(IN, bucket)
  let up = 0, skipped = 0
  for await (const file of walk(root)) {
    const path = relative(root, file).split(sep).join('/')
    const { error } = await supabase.storage.from(bucket).upload(path, await readFile(file), {
      contentType: TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
      upsert: false,
    })
    if (!error) { if (++up % 50 === 0) console.log(`  ${bucket}: ${up} uploaded`) }
    else if (/exists|duplicate/i.test(error.message)) skipped++
    else { failed++; console.error(`  FAILED ${bucket}/${path}: ${error.message}`) }
  }
  console.log(`${bucket}: ${up} uploaded, ${skipped} already there`)
}
console.log(failed ? `${failed} file(s) failed -- re-run to retry.` : 'Restore complete.')
process.exit(failed ? 1 : 0)
