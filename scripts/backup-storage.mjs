/**
 * Download every file from the app's storage buckets to a local folder,
 * keeping the exact same bucket/path layout. Restore later with
 * scripts/restore-storage.mjs -- the files go back under the same names, so
 * the database rows that point at them work again.
 *
 *   node --env-file=.env scripts/backup-storage.mjs [outDir]
 *
 * outDir defaults to ./storage-backup. Needs NEXT_PUBLIC_SUPABASE_URL and
 * SUPABASE_SECRET_KEY in .env. Read-only: deletes nothing.
 */
import { createClient } from '@supabase/supabase-js'
import { mkdir, writeFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const url = process.env.NEXT_PUBLIC_SUPABASE_URL
const key = process.env.SUPABASE_SECRET_KEY
const BUCKETS = ['invoice-documents', 'board-packs']
const OUT = process.argv[2] ?? 'storage-backup'
const PAGE = 1000

if (!url || !key) {
  console.error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SECRET_KEY. Run with: node --env-file=.env scripts/backup-storage.mjs')
  process.exit(1)
}
const supabase = createClient(url, key, { auth: { persistSession: false } })

async function collect(bucket, prefix, acc) {
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await supabase.storage
      .from(bucket)
      .list(prefix, { limit: PAGE, offset, sortBy: { column: 'name', order: 'asc' } })
    if (error) throw new Error(`list(${bucket}/${prefix}) failed: ${error.message}`)
    if (!data || data.length === 0) break
    for (const item of data) {
      const path = prefix ? `${prefix}/${item.name}` : item.name
      if (item.id === null || item.id === undefined) await collect(bucket, path, acc)
      else acc.push({ path, size: item.metadata?.size ?? null })
    }
    if (data.length < PAGE) break
  }
  return acc
}

let failed = 0
for (const bucket of BUCKETS) {
  const objects = await collect(bucket, '', [])
  console.log(`${bucket}: ${objects.length} file(s)`)
  let done = 0
  for (const { path, size } of objects) {
    const dest = join(OUT, bucket, path)
    // Skip files already downloaded at the right size, so a re-run resumes.
    try {
      const s = await stat(dest)
      if (size !== null && s.size === size) { done++; continue }
    } catch {}
    const { data, error } = await supabase.storage.from(bucket).download(path)
    if (error) { failed++; console.error(`  FAILED ${bucket}/${path}: ${error.message}`); continue }
    await mkdir(dirname(dest), { recursive: true })
    await writeFile(dest, Buffer.from(await data.arrayBuffer()))
    if (++done % 50 === 0) console.log(`  ${done}/${objects.length}`)
  }
  console.log(`  done: ${done}/${objects.length}`)
}
console.log(failed ? `${failed} file(s) failed -- re-run to retry.` : `All files saved under ${OUT}/`)
process.exit(failed ? 1 : 0)
