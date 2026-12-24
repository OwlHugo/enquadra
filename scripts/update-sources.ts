/**
 * Atualiza as fontes oficiais versionadas em data/sources/<versao>/.
 *
 *   node scripts/update-sources.ts            baixa tabelas e sonda NCMs dos evals
 *   node scripts/update-sources.ts --check   só diz se há versão nova (sai com 1 se houver)
 *
 * Uma versão nova do banco da Calculadora RTC vira pasta nova; rodar de novo na mesma versão
 * só renova a fotografia (e sonda NCMs novos dos evals). O diff entre pastas é o que avisa
 * o cliente do que mudou. A sondagem é limitada (concorrência 6) para não martelar uma API pública.
 */
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import {
  ApiClassifications,
  ApiNcmApplicable,
  ApiRawList,
  ApiVersion,
  checkResponse,
  type Schema,
  SiscomexNomenclature,
} from '../packages/sources/src/index.ts'

const BASE =
  'https://consumo.tributos.gov.br/servico/calcular-tributos-consumo/api/calculadora/dados-abertos'
const NCM_SISCOMEX =
  'https://portalunico.siscomex.gov.br/classif/api/publico/nomenclatura/download/json?perfil=PUBLICO'
const ROOT = new URL('..', import.meta.url).pathname
const today = new Date().toISOString().slice(0, 10)

const { values } = parseArgs({ options: { check: { type: 'boolean', default: false } } })

const rejectPage = (url: string, type: string, page: string): never => {
  if (values.check && page.includes('Portal fechado')) {
    console.log('official portal is closed by Receita Federal: nothing to check')
    process.exit(0)
  }
  throw new Error(
    `${url} answered ${type || 'no content-type'} instead of JSON. Seen on GitHub runners ` +
      'since V0066 while the same call works from a Brazilian IP: run ' +
      '`pnpm sources:update` from a Brazilian network and commit data/sources/<version>.',
  )
}

/**
 * Repete só rede, timeout, 5xx e 429; 4xx é pedido errado e para na hora. A resposta passa pelo
 * schema antes de ir para o disco: mudança de contrato da API para aqui, não depois em `loadTable`.
 */
const json = async <T>(url: string, schema: Schema<T>): Promise<T> => {
  for (let t = 1; ; t++) {
    const r = await fetch(url, { signal: AbortSignal.timeout(60_000) }).catch((e: unknown) => {
      const network =
        (e instanceof TypeError && e.cause !== undefined) ||
        (e instanceof DOMException && e.name === 'TimeoutError')
      if (!network || t >= 4) throw e
      return null
    })
    if (r?.ok) {
      const type = r.headers.get('content-type') ?? ''
      if (!type.includes('json')) rejectPage(url, type, await r.text())
      return checkResponse(url, schema, await r.json())
    }
    if (r && r.status < 500 && r.status !== 429) {
      throw new Error(`HTTP ${r.status} on ${url}: ${await r.text()}`)
    }
    if (t >= 4) throw new Error(`HTTP ${r?.status} on ${url} after ${t} attempts`)
    await new Promise((ok) => setTimeout(ok, 500 * 2 ** t))
  }
}

const inBatches = async <T, R>(items: T[], n: number, f: (i: T) => Promise<R>): Promise<R[]> => {
  const output: R[] = new Array(items.length)
  let nextIndex = 0
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (nextIndex < items.length) {
        const i = nextIndex++
        output[i] = await f(items[i] as T)
      }
    }),
  )
  return output
}

const version = await json(`${BASE}/versao`, ApiVersion)
const folder = join(ROOT, 'data/sources', version.versaoDb)
const isNew = !existsSync(folder)
console.log(
  `official version: ${version.versaoDb} (${version.dataVersaoDb})${isNew ? ' · NEW' : ''}`,
)
if (values.check) process.exit(isNew ? 1 : 0)

await mkdir(folder, { recursive: true })
// passthrough: o arquivo guarda a resposta inteira; o schema só exige os campos que o motor lê.
const classifications = await json(
  `${BASE}/classificacoes-tributarias/cbs-ibs?data=${today}`,
  ApiClassifications,
)
await writeFile(
  join(folder, 'version.json'),
  JSON.stringify(
    {
      version: version.versaoDb,
      versionDate: version.dataVersaoDb,
      versionNote: version.descricaoVersaoDb,
      appVersion: version.versaoApp,
      environment: version.ambiente,
      fetchedOn: today,
      source: BASE,
    },
    null,
    2,
  ),
)
await writeFile(join(folder, 'classifications.json'), JSON.stringify(classifications, null, 1))
await writeFile(
  join(folder, 'situations.json'),
  JSON.stringify(
    await json(`${BASE}/situacoes-tributarias/cbs-ibs?data=${today}`, ApiRawList),
    null,
    1,
  ),
)
await writeFile(
  join(folder, 'legal-grounds.json'),
  JSON.stringify(await json(`${BASE}/fundamentacoes-legais?data=${today}`, ApiRawList), null, 1),
)

const siscomex = await json(NCM_SISCOMEX, SiscomexNomenclature)
const items: Record<string, string> = Object.fromEntries(
  siscomex.Nomenclaturas.map((n) => [n.Codigo.replaceAll('.', ''), n.Descricao] as const).filter(
    ([c]) => c.length === 8,
  ),
)
await writeFile(
  join(folder, 'ncm.json'),
  JSON.stringify({
    act: siscomex.Ato,
    lastUpdateNote: siscomex.Data_Ultima_Atualizacao_NCM,
    items,
  }),
)

// Códigos com lista restrita: os que recusam dois NCM sem relação com anexo nenhum.
const eligible = classifications.filter(
  (c) => c.nomenclatura === 'NCM' || c.nomenclatura === 'NBS ou NCM',
)
const accepts = async (ncm: string, code: string): Promise<boolean> =>
  (
    await json(
      `${BASE}/classificacoes-tributarias/ncm-aplicavel?ncm=${ncm}&cClassTrib=${code}&dataOcorrenciaFatoGerador=${today}`,
      ApiNcmApplicable,
    )
  ).valido
const probes = await inBatches(
  eligible,
  6,
  async (c) => (await accepts('22021000', c.codigo)) || (await accepts('84713012', c.codigo)),
)
const restricted = eligible.filter((_, i) => !probes[i]).map((c) => c.codigo)
console.log(`${restricted.length} codes with a restricted NCM list`)

// Sonda os NCM dos dois conjuntos de eval e os que os snapshots anteriores já sondavam: sem a
// união, rodar o script de novo apagaria do snapshot os NCM que vieram de versões passadas.
const evalLines = (
  await Promise.all(
    ['evals/cases.jsonl', 'evals/held-out/cases.jsonl'].map((f) => readFile(join(ROOT, f), 'utf8')),
  )
)
  .flatMap((text) => text.trim().split('\n'))
  .filter((l) => l.length > 0)
const previouslyProbed = (
  await Promise.all(
    (
      await readdir(join(ROOT, 'data/sources'))
    )
      .map((v) => join(ROOT, 'data/sources', v, 'ncm-applicable.json'))
      .filter((f) => existsSync(f))
      .map(async (f) => Object.keys(JSON.parse(await readFile(f, 'utf8')).accepted ?? {})),
  )
).flat()
const ncms = [
  ...new Set([
    ...evalLines.map((l) => (JSON.parse(l) as { ncm: string }).ncm),
    ...previouslyProbed,
  ]),
].filter((n) => items[n])
const pairs = ncms.flatMap((n) => restricted.map((c) => [n, c] as const))
const responses = await inBatches(pairs, 6, ([n, c]) => accepts(n, c))
const accepted: Record<string, string[]> = Object.fromEntries(ncms.map((n) => [n, []]))
pairs.forEach(([n, c], i) => {
  if (responses[i]) accepted[n]?.push(c)
})
await writeFile(
  join(folder, 'ncm-applicable.json'),
  JSON.stringify({ date: today, restrictedCodes: restricted, accepted }, null, 1),
)
console.log(`${ncms.length} NCMs probed (${pairs.length} queries) → ${folder}`)
