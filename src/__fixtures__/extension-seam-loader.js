const PROTOCOL_INDEX_SUFFIX = '/src/protocols/index.js'
const FIXTURE_IMPORT = "import { EXTENSION_SEAM_PROTOCOL, extensionSeamAdapter } from '../__fixtures__/extension-seam-adapter.js'\n"
const REGISTRY_END = "])\n\nexport const LLM_PROTOCOLS"
const INJECTED_REGISTRY_END = "  [EXTENSION_SEAM_PROTOCOL, extensionSeamAdapter],\n])\n\nexport const LLM_PROTOCOLS"

/**
 * Test-only ESM loader. It adds one fixture adapter to the module-private
 * registry in a child process, leaving production source and public exports
 * untouched. The exact replacement intentionally fails loudly if registry
 * construction changes, so the extension proof cannot silently stop running.
 */
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context)
  if (!new URL(url).pathname.endsWith(PROTOCOL_INDEX_SUFFIX)) return loaded

  const original = typeof loaded.source === 'string'
    ? loaded.source
    : Buffer.from(loaded.source).toString('utf8')
  if (!original.includes(REGISTRY_END)) {
    throw new Error('extension seam loader could not locate the built-in registry end')
  }
  return {
    ...loaded,
    source: FIXTURE_IMPORT + original.replace(REGISTRY_END, INJECTED_REGISTRY_END),
  }
}
