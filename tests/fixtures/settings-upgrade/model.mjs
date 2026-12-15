// Synthetic model only. No network, process, filesystem, real authority or production helper.
import { createHash, verify } from 'node:crypto'

export async function upgradeFixture({ owner, csrf, confirmed, manifest, signature, key, archive, helper }) {
  if (owner !== true || csrf !== true || confirmed !== true) return 'refused'
  let data
  try {
    if (!verify(null, manifest, key, signature)) return 'refused'
    data = JSON.parse(manifest.toString('utf8'))
    if (Object.keys(data).sort().join(',') !== 'sha256,version' ||
        typeof data.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(data.version) ||
        typeof data.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(data.sha256) ||
        createHash('sha256').update(archive).digest('hex') !== data.sha256) return 'refused'
    if ((await helper.backup()) !== true) return 'refused'
  } catch {
    // This fixture cannot prove a failed backup had no effects.
    return 'refused'
  }
  try {
    await helper.activate(archive)
    const result = await helper.health()
    if (result.ok !== true || result.version !== data.version) {
      if (await helper.recover() !== true) return 'fenced'
      return 'recovered'
    }
    return 'complete'
  } catch {
    // Activation may have taken effect even if its response was lost.
    return 'fenced'
  }
}
