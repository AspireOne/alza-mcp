import { expect, it } from 'vitest';
import { Research } from '../src/domain/research.js';
import { browserCatalog } from '../src/domain/browser-catalog.js';
import { configFromEnv } from '../src/infra/config.js';
import { Cursors } from '../src/infra/cursor.js';
import type { Access, Reader } from '../src/infra/reader.js';

const hubs = [
  { id: 18901355, name: 'Domácí a osobní spotřebiče', url: 'https://www.alza.cz/domaci-a-osobni-spotrebice', child: { id: 18850975, name: 'Vysavače', url: 'https://www.alza.cz/vysavace/18850975.htm' } },
  { id: 18855850, name: 'Dům, dílna a zahrada', url: 'https://www.alza.cz/hobby', child: { id: 18858962, name: 'Nářadí', url: 'https://www.alza.cz/hobby/naradi/18858962.htm' } },
];
const component = (id: number, origin = 'https://www.alza.cz') => `<div data-testid="component-catalogLocalTitlePage" data-api-url="${origin}/api/catalog/v2/homePage/categories/${id}/categories?ucik=test-user&amp;pgrik=test-page"></div>`;
const landing = (hub = hubs[0]!, bootstrap = 1) => `<script>var _pageData={"isUserLogged":false,"categoryId":${bootstrap},"data":null};</script><h1>${hub.name}</h1>${component(hub.id)}<div data-testid="category-tiles"><div data-testid="category-tile"><a href="${hub.child.url}">${hub.child.name}</a></div></div>`;

function harness(override?: string, json: Reader['json'] = async () => { throw new Error('Navigation hubs must not issue filter requests'); }) {
  // TODO: Mock upstream transport with the minimal observed landing-page contract.
  const reader: Reader = { context: 'anonymous', provider: 'browser', canPost: true,
    page: async url => {
      const hub = hubs.find(h => url.endsWith(`/${h.id}.htm`)) ?? hubs[0]!;
      const html = new URL(url).pathname === '/' ? `<div class="category-tree">${hubs.map(h => `<a href="/${h.id}.htm">${h.name}</a>`).join('')}</div>` : override ?? landing(hub);
      return { url: new URL(url).pathname === '/' ? url : hub.url, html, headers: {}, status: 200 };
    }, json,
  };
  const access: Access = { run: async (op, work) => { op.meta.auth.state = 'anonymous'; return work(reader); }, status: () => ({ account_configured: false, active_requests: 0, last_failure: null }), close: async () => {} };
  return new Research(configFromEnv({}), access, browserCatalog, new Cursors('x'.repeat(64)));
}

it('resolves advertised navigation IDs through their landing-page components and retains child categories', async () => {
  const research = harness();
  const listed = await research.call('list_categories', {});
  expect(listed).toMatchObject({ status: 'ok', data: hubs.map(h => ({ id: h.id, name: h.name })) });
  for (const hub of hubs) {
    expect(await research.call('get_category', { category_id: hub.id })).toMatchObject({ status: 'ok', data: { id: hub.id, name: hub.name, url: hub.url, children: [hub.child], facets: [], manufacturers: [], sort_orders: [], listing_supported: false } });
  }
});

it('identifies a searched landing hub with its real navigation ID and useful child suggestions', async () => {
  expect(await harness().call('search_products', { category_id: hubs[0]!.id })).toMatchObject({ status: 'error', error: { code: 'CATEGORY_NOT_LISTABLE', category_id: hubs[0]!.id, suggested_categories: [hubs[0]!.child] } });
});

it('lists a promotion whose navigation ID redirects to a root listing with a promotion prefix', async () => {
  // TODO: Mock the observed promotion page: https://www.alza.cz/18922027.htm redirects to /mega-vyprodej/e50.htm.
  const page = (prefixType: number) => `<script>var _pageData={"isUserLogged":false,"categoryId":1,"data":{"isSearch":false,"isEmpty":false,"categoryId":1,"categoryTypeId":5,"idPrefix":50,"prefixType":${prefixType}}};</script><h1>Mega výprodej</h1><a data-sort="0">Doporučujeme</a>`;
  const bodies: unknown[] = [];
  const research = harness(page(3), async (_url, body) => { bodies.push(body); return { d: { Count: 0, Page: 1, Boxes: '', PagerBottom: '' } }; });
  expect(await research.call('get_category', { category_id: 18922027 })).toMatchObject({ status: 'ok', data: { id: 18922027, name: 'Mega výprodej', listing_supported: true } });
  expect(await research.call('search_products', { category_id: 18922027 })).toMatchObject({ status: 'ok' });
  expect(bodies).toEqual([expect.objectContaining({ idCategory: 1, idPrefix: 50, prefixType: 3, categoryType: 5 })]);
  // Any other root listing does not prove that Alza applied the requested category.
  expect(await harness(page(0)).call('get_category', { category_id: 18922027 })).toMatchObject({ status: 'error', error: { code: 'CATEGORY_ID_MISMATCH' } });
  expect(await harness(page(0)).call('search_products', { category_id: 18922027 })).toMatchObject({ status: 'error', error: { code: 'UNSUPPORTED_FILTER' } });
});

it.each(['get_category', 'search_products'] as const)('rejects a different landing identity in %s', async tool => {
  expect(await harness(landing(hubs[0])).call(tool, { category_id: hubs[1]!.id })).toMatchObject({ status: 'error', error: { code: 'CATEGORY_ID_MISMATCH' } });
});

it.each([
  { name: 'unrelated redirect without component identity', html: landing().replace(component(hubs[0]!.id), ''), code: 'CATEGORY_ID_MISMATCH' },
  { name: 'conflicting component identities', html: landing() + component(hubs[1]!.id), code: 'CATEGORY_ID_MISMATCH' },
  { name: 'conflicting non-placeholder bootstrap', html: landing(hubs[0], hubs[1]!.id), code: 'CATEGORY_ID_MISMATCH' },
  { name: 'untrusted component origin', html: landing().replace(component(hubs[0]!.id), component(hubs[0]!.id, 'https://example.com')), code: 'SCHEMA_CHANGED' },
])('rejects $name', async ({ html, code }) => {
  expect(await harness(html).call('get_category', { category_id: hubs[0]!.id })).toMatchObject({ status: 'error', error: { code } });
});

it('reports an incomplete landing capture instead of returning empty children successfully', async () => {
  const html = landing().replace(/<div data-testid="category-tiles">.*<\/div>$/, '');
  expect(await harness(html).call('get_category', { category_id: hubs[0]!.id })).toMatchObject({ status: 'error', error: { code: 'SECTION_INCOMPLETE' } });
});
