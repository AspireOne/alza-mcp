import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Research, type ResearchService } from '../src/domain/research.js';
import { apiCatalog } from '../src/domain/api-catalog.js';
import { configFromEnv } from '../src/infra/config.js';
import { Cursors } from '../src/infra/cursor.js';
import { ApiAccess, classifyApiResponse } from '../src/infra/api-access.js';
import { ApiSession } from '../src/infra/api-session.js';
import type { RawResponse, RequestInit, Transport } from '../src/infra/api-transport.js';
import type { StateStore } from '../src/infra/state.js';
import { failureOf } from '../src/infra/failure.js';
import { categoryChildren, parse, variantsSchema, variantsSection } from '../src/adapters/app-api.js';

// Captured app payloads, trimmed to parsed fields; see test/fixtures/README.md.
const fixture = async (name: string) => JSON.parse(await readFile(new URL(`./fixtures/app-api/${name}.json`, import.meta.url), 'utf8'));
const USER_ID = '1000';
const SWITCH = /ALZA_BACKEND=browser/;
const jwt = (claims: object) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
const token = (expiresInS: number) => jwt({ sub: USER_ID, exp: Math.floor(Date.now() / 1000) + expiresInS });

type Route = (url: URL, init: RequestInit) => Promise<unknown> | unknown;
class FakeTransport implements Transport {
  readonly requests: Array<{ url: URL; init: RequestInit }> = [];
  constructor(private readonly route: Route) {}
  async request(url: string, init: RequestInit): Promise<RawResponse> {
    const parsed = new URL(url); this.requests.push({ url: parsed, init });
    const answer = await this.route(parsed, init);
    const response = answer && typeof answer === 'object' && 'status' in answer ? answer as Omit<RawResponse, 'url' | 'headers'> & { headers?: Record<string, string> } : { status: 200, body: JSON.stringify(answer) };
    return { headers: {}, url, ...response };
  }
  async close() {}
}

const directories: string[] = [], backends: ApiAccess[] = [];
afterEach(async () => { await Promise.all(backends.splice(0).map(access => access.close())); await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
async function dataDir() { const dir = await mkdtemp(join(tmpdir(), 'alza-api-')); directories.push(dir); return dir; }
async function sessionDir(accessToken = token(3600)) {
  const dir = await dataDir();
  await writeFile(join(dir, 'api-session.json'), JSON.stringify({ version: 1, generation: crypto.randomUUID(), expectedUserId: USER_ID, visitorId: crypto.randomUUID(), accessToken, refreshToken: 'refresh-1', signedInAt: new Date().toISOString() }));
  return dir;
}

/** Serves the captured fixtures by path; `override` replaces individual responses. */
async function backend(override: Route = () => undefined, signedIn = true, accessToken?: string) {
  const [product, v14, listing, category, facets] = await Promise.all(['product-13458454', 'product-v14-13458454', 'listing', 'category-18857353', 'facets-18857353'].map(fixture));
  const transport = new FakeTransport(async (url, init) => {
    const custom = await override(url, init);
    if (custom !== undefined) return custom;
    if (url.pathname === '/api/router/legacy/catalog/product/13458454') return product;
    if (url.pathname === '/api/legacy/catalog/v14/product/13458454') return v14;
    if (url.pathname === '/services/restservice.svc/v2/products') return listing;
    if (url.pathname === '/services/restservice.svc/v1/category/18857353') return category;
    if (url.pathname === '/services/restservice.svc/v3/params/18857353') return facets;
    return { status: 404, body: '' };
  });
  const dir = signedIn ? await sessionDir(accessToken) : await dataDir();
  const config = { ...configFromEnv({ ALZA_DATA_DIR: dir }), signInPollMs: 20 };
  const store = { close: async () => {} } as unknown as StateStore;
  const access = new ApiAccess(config, store, transport, await ApiSession.load(dir, transport)); backends.push(access);
  const research: ResearchService = new Research(config, access, apiCatalog, new Cursors('x'.repeat(64)));
  return { research, transport, access, dir };
}
const okData = (result: Awaited<ReturnType<ResearchService['call']>>): any => { expect(result).toMatchObject({ status: 'ok' }); return 'data' in result ? result.data : undefined; };

describe('app API response classification', () => {
  it('maps rejections that suggest an Alza-side change to switch-hinted failures', () => {
    const classify = (response: Partial<RawResponse>) => failureOf((() => { try { return classifyApiResponse({ status: 200, headers: {}, body: '', url: '', ...response }); } catch (error) { return error; } })());
    expect(classify({ status: 403 })).toMatchObject({ code: 'API_BLOCKED', message: expect.stringMatching(SWITCH) });
    expect(classify({ status: 400 })).toMatchObject({ code: 'API_REQUEST_REJECTED', message: expect.stringMatching(SWITCH) });
    expect(classify({ body: '<html>' })).toMatchObject({ code: 'SCHEMA_CHANGED', message: expect.stringMatching(SWITCH) });
    expect(classify({ status: 429, headers: { 'retry-after': '5' } })).toMatchObject({ code: 'RATE_LIMITED', retryable: true, retry_after_ms: 5000 });
    expect(classifyApiResponse({ status: 200, headers: {}, body: '{"a":1}', url: '' })).toEqual({ a: 1 });
  });
});

describe('API backend research', () => {
  it('returns signed-in product offers exactly as the app reports them', async () => {
    const h = await backend();
    const data = okData(await h.research.call('get_product', { product_id: 13458454, sections: ['offers', 'attributes', 'variants'], auth: 'required' }));
    expect(data).toMatchObject({ id: 13458454, brand: 'SIEMENS', identifiers: { sku: 'SIEAK712', mpn: 'TP551E19' }, condition: null, availability: 'Skladem > 5 ks' });
    expect(data.sections.offers.data.map((o: any) => [o.kind, o.amount, o.vat, o.promotion?.code ?? o.promotion?.type ?? null])).toEqual([
      ['effective', '12763.75', 'included', null], ['effective', '10549.00', 'excluded', null],
      ['conditional', '10849.00', 'included', 'ALZADNY15'], ['conditional', '9849.00', 'included', 'cashback'], ['reference', '15990.00', 'included', null],
    ]);
    expect(data.sections.offers.data[0].conditions).toEqual(['Benefit Sleva -20 %']);
    expect(data.sections.variants).toEqual({ state: 'not_provided' });
    // The v14 detail must carry the router's account and price-group context.
    const detail = h.transport.requests.find(r => r.url.pathname.includes('/v14/'))!;
    expect(detail.url.searchParams.get('pgrik')).toBe('p_test');
    expect(detail.init.headers?.authorization).toMatch(/^Bearer /);
  });
  it('fails loudly with the backend switch hint when a payload changes shape', async () => {
    const h = await backend(async url => url.pathname.startsWith('/api/router/') ? { ...(await fixture('product-13458454')), data: { id: 13458454 } } : undefined);
    expect(await h.research.call('get_product', { product_id: 13458454, sections: ['offers'] })).toMatchObject({ status: 'error', error: { code: 'SCHEMA_CHANGED', message: expect.stringMatching(SWITCH) } });
  });
  it('rejects answers for another account', async () => {
    const h = await backend(async url => url.pathname.startsWith('/api/router/') ? { ...(await fixture('product-13458454')), user_id: 2000 } : undefined);
    expect(await h.research.call('get_product', { product_id: 13458454, sections: ['offers'] })).toMatchObject({ status: 'error', error: { code: 'AUTH_ACCOUNT_MISMATCH' } });
  });
  it('falls back to public prices only when the account is preferred', async () => {
    // Alza answers every router request as an anonymous visitor and the grant is gone, as after a sign-out.
    const h = await backend(async url => url.pathname === '/connect/token' ? { status: 400, body: '{"error":"invalid_grant"}' } : url.pathname.startsWith('/api/router/') ? { ...(await fixture('product-13458454')), user_id: -1 } : undefined);
    const preferred = await h.research.call('get_product', { product_id: 13458454, sections: ['offers'] });
    expect(preferred).toMatchObject({ status: 'ok', meta: { auth: { state: 'anonymous', session_issue: { code: 'AUTH_REQUIRED' } }, warnings: [{ code: 'AUTH_REQUIRED' }] } });
    expect(h.transport.requests.at(-1)!.init.headers?.authorization).toBeUndefined();
    expect(await h.research.call('get_product', { product_id: 13458454, sections: ['offers'], auth: 'required' })).toMatchObject({ status: 'error', error: { code: 'AUTH_REQUIRED' } });
    expect(await (await backend(undefined, false)).research.call('get_product', { product_id: 13458454, auth: 'required' })).toMatchObject({ status: 'error', error: { code: 'AUTH_NOT_CONFIGURED' } });
  });
  it('recovers a token Alza revoked before its expiry with one refresh', async () => {
    const renewed = jwt({ sub: USER_ID, exp: Math.floor(Date.now() / 1000) + 3600, jti: 'renewed' });
    const h = await backend(async (url, init) => {
      if (url.pathname === '/connect/token') return { access_token: renewed, refresh_token: 'refresh-2' };
      if (url.pathname.startsWith('/api/router/') && init.headers?.authorization !== `Bearer ${renewed}`) return { ...(await fixture('product-13458454')), user_id: -1 };
      return undefined;
    });
    expect(await h.research.call('get_product', { product_id: 13458454, sections: ['offers'], auth: 'required' })).toMatchObject({ status: 'ok', meta: { auth: { state: 'signed_in', session_issue: null } } });
    expect(h.transport.requests.filter(r => r.url.pathname === '/connect/token')).toHaveLength(1);
  });
  it('fails the whole product when a supplementary request is blocked rather than returning a partial', async () => {
    const h = await backend(url => url.hostname === 'm.alza.cz' ? { status: 403, body: '' } : undefined);
    expect(await h.research.call('get_product', { product_id: 13458454, sections: ['description', 'offers'] })).toMatchObject({ status: 'error', error: { code: 'API_BLOCKED' } });
  });
  it('sends validated category filters in the app format and links the matching website listing', async () => {
    const h = await backend(), producer = (await fixture('facets-18857353')).producers[0].v;
    const data = okData(await h.research.call('search_products', {
      category_id: 18857353, sort: 'price_asc',
      filters: { in_stock: true, condition: ['used'], min_price: 5000, manufacturers: [producer], facets: [{ id: 17767, values: ['17767-239717689'] }, { id: 30598, from: 2 }] },
    }));
    const body = h.transport.requests.find(r => r.url.pathname.endsWith('/v2/products'))!.init.body!;
    expect(JSON.parse(body).filterParameters).toMatchObject({
      id: 18857353, type: 'CATEGORY', orderBy: 1, page: 1, availabilityType: 1, commodityWears: [1, 3], minPrice: 5000, maxPrice: null, producers: [producer],
      params: [{ tId: 17767, v: [239717689], vFrom: null, vTo: null }, { tId: 30598, v: [], vFrom: 2, vTo: 3 }],
    });
    expect(data.effective_url).toBe(`https://www.alza.cz/automaticke-kavovary/18857353.htm#f&limit=5000---1&availabilityFilterValue=1&cst=1,3&cud=0&pg=1&pn=1&prod=${producer}&par17767=17767-239717689&par30598=2--3`);
    expect(data.products[0]).toMatchObject({ id: 13348053, offers: [{ kind: 'effective', amount: '6999.00' }, { kind: 'conditional', amount: '5599.00', promotion: { type: 'coupon', code: 'ALZADNY20' } }] });
    expect(await h.research.call('search_products', { category_id: 18857353, filters: { facets: [{ id: 17767, values: ['17767-1'] }] } })).toMatchObject({ status: 'error', error: { code: 'UNSUPPORTED_FILTER' } });
  });
  it('keeps unavailable listings and products whose price has not been set', async () => {
    const h = await backend(async url => {
      if (!url.pathname.endsWith('/v2/products') && !url.pathname.startsWith('/api/router/')) return undefined;
      const listing = url.pathname.endsWith('/v2/products');
      const response = await fixture(listing ? 'listing' : 'product-13458454');
      const item = listing ? response.data[0] : response.data;
      item.avail = 'Momentálně nedostupné';
      item.priceInfoV3.mainPriceTag = {
        ...item.priceInfoV3.mainPriceTag,
        primaryPrice: 'Cena nebyla stanovena', primaryPriceNoCurrency: null, secondaryPrice: null,
        secondaryPricePrefix: null, comparePrice: null, headerText: null, priceSave: null,
        priceType: 0, priceGroupType: 0,
      };
      item.cashBackItems = [];
      return response;
    });
    const listing = okData(await h.research.call('search_products', { category_id: 18857353 }));
    expect(listing.products[0]).toMatchObject({ id: 13348053, availability: 'Momentálně nedostupné', offers: [] });
    const product = okData(await h.research.call('get_product', { product_id: 13458454, sections: ['offers'] }));
    expect(product.sections.offers).toEqual({ state: 'not_provided' });
  });
  it('rejects an unrecognized non-numeric price', async () => {
    const h = await backend(async url => {
      if (!url.pathname.endsWith('/v2/products')) return undefined;
      const response = await fixture('listing');
      response.data[0].priceInfoV3.mainPriceTag.primaryPrice = 'Neznámá cena';
      response.data[0].priceInfoV3.mainPriceTag.primaryPriceNoCurrency = null;
      return response;
    });
    expect(await h.research.call('search_products', { category_id: 18857353 })).toMatchObject({
      status: 'error', error: { code: 'SCHEMA_CHANGED' },
    });
  });
  it('lists a promotion as the root category narrowed by its type', async () => {
    const h = await backend(async url => {
      if (!url.pathname.endsWith('/v1/category/18922027')) return url.pathname.endsWith('/v3/params/1') ? fixture('facets-18857353') : undefined;
      const raw = await fixture('category-18857353');
      return { ...raw, cat_name: 'Mega výprodej', current: { ...raw.current, id: 18922027, url: 'https://www.alza.cz/e50.htm', cat_type: 'ACTION', cat_type_id: 50 } };
    });
    expect(okData(await h.research.call('get_category', { category_id: 18922027 }))).toMatchObject({ id: 18922027, listing_supported: true });
    expect(h.transport.requests.at(-1)!.url.search).toContain('type=ACTION&typeId=50');
    okData(await h.research.call('search_products', { category_id: 18922027 }));
    const request = h.transport.requests.at(-1)!;
    expect(request.url.searchParams.get('categoryId')).toBe('1');
    expect(JSON.parse(request.init.body!).filterParameters).toMatchObject({ id: 1, type: 'ACTION', typeId: 50 });
  });
  it('follows an embedded Apple description without sending the account token to the static host', async () => {
    const folder = 'https://image.alza.cz/Foto/or/pp/apple/iphone', descPageUrl = 'https://m.alza.cz/descriptionpage?cCode=X';
    const html = (body: string) => ({ status: 200, body: `<!DOCTYPE html><html><body>${body}</body></html>` });
    const load = async (dataFolder: string, content: string) => {
      const h = await backend(async url => {
        if (url.pathname.startsWith('/api/router/')) { const raw = await fixture('product-13458454'); return { ...raw, data: { ...raw.data, descPageUrl } }; }
        if (url.hostname === 'm.alza.cz') return html(`<div class="commodity-description"><div id="apple-pdp" data-folder="${dataFolder}">&nbsp;</div></div>`);
        if (url.href === `${folder}/index-cz.html`) return html(content);
        return undefined;
      });
      return { h, result: await h.research.call('get_product', { product_id: 13458454, sections: ['description'], auth: 'required' }) };
    };
    const { h, result } = await load(folder, '<style>p{}</style><p>Prostě dál.</p>');
    expect(okData(result).sections.description.data.full_text).toBe('Prostě dál.');
    const sent = (host: string) => h.transport.requests.find(r => r.url.hostname === host)!.init.headers;
    expect(sent('m.alza.cz')).toHaveProperty('authorization');
    expect(sent('image.alza.cz')).not.toHaveProperty('authorization');
    expect((await load(folder, '')).result).toMatchObject({ status: 'partial', errors: [{ code: 'SECTION_INCOMPLETE' }] });
    expect((await load('https://example.com/iphone', '')).result).toMatchObject({ status: 'partial', errors: [{ code: 'SCHEMA_CHANGED' }] });
  });
  it('reports hubs and category-scoped text search explicitly', async () => {
    const h = await backend(async url => url.pathname.endsWith('/v1/category/18857353') ? { ...(await fixture('category-18857353')), ltp: true } : undefined);
    expect(await h.research.call('search_products', { category_id: 18857353 })).toMatchObject({ status: 'error', error: { code: 'CATEGORY_NOT_LISTABLE', suggested_categories: expect.arrayContaining([expect.objectContaining({ id: expect.any(Number) })]) } });
    expect(await h.research.call('search_products', { query: 'kávovar', category_id: 18857353 })).toMatchObject({ status: 'error', error: { code: 'UNSUPPORTED_FILTER' } });
    expect(h.transport.requests.some(r => r.url.pathname.endsWith('/v2/products'))).toBe(false);
  });
});

describe('app API mappings', () => {
  it.each([true, false])('links all variant kinds with product-line descriptions present: %s', async hasDescriptions => {
    const raw = await fixture('variants');
    if (!hasDescriptions) delete raw.productLineDescriptions;
    const section = variantsSection(parse(variantsSchema, raw, 'variants')) as any;
    expect(section.data.groups.map((g: any) => [g.kind, g.label, g.options.map((o: any) => [o.product_id, o.selected])])).toEqual([
      ['parameter', 'Velikost', [[7191519, true], [12662568, false]]],
      ['condition', null, [[9682835, false], [12298425, false], [12381430, true]]],
      ['product_line', hasDescriptions ? 'KRUPS Serenity' : null, [[13348053, true], [13348054, false]]],
    ]);
  });
  it('keeps navigation categories whose URLs are bare landing slugs', () => {
    expect(categoryChildren([
      { id: 18853682, name: 'Gaming, hry a zábava', cat_type: 'CATEGORY', url: 'https://www.alza.cz/gaming' },
      { id: 18901308, name: 'Zrnková káva', cat_type: 'CATEGORY', url: 'https://www.alza.cz/zrnkova-kava/18862971.htm' },
      { id: 0, name: 'Alza dny', cat_type: 'BOOST', url: null },
      { id: 18872611, name: "De'Longhi", cat_type: 'PRODUCER', url: 'https://www.alza.cz/automaticke-kavovary/delonghi/18857353-v8445.htm' },
    ], ['CATEGORY']).map(c => c.id)).toEqual([18853682, 18901308]);
  });
});

describe('API session', () => {
  const tokenEndpoint = (respond: () => unknown) => new FakeTransport(async url => { expect(url.pathname).toBe('/connect/token'); return respond(); });
  it('refreshes once for concurrent callers and persists the rotated token before use', async () => {
    const dir = await sessionDir(token(-10)), next = token(3600);
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    const transport = tokenEndpoint(async () => { await gate; return { access_token: next, refresh_token: 'refresh-2' }; });
    const session = (await ApiSession.load(dir, transport))!;
    const pending = Promise.all([session.accessToken(), session.accessToken()]); release();
    expect(await pending).toEqual([next, next]);
    expect(transport.requests).toHaveLength(1);
    expect(new URLSearchParams(transport.requests[0]!.init.body).get('refresh_token')).toBe('refresh-1');
    expect(JSON.parse(await readFile(join(dir, 'api-session.json'), 'utf8'))).toMatchObject({ accessToken: next, refreshToken: 'refresh-2' });
  });
  it('separates an expired grant from a rejected app client', async () => {
    const refresh = async (body: unknown, status = 400) => failureOf(await (await ApiSession.load(await sessionDir(token(-10)), tokenEndpoint(() => ({ status, body: JSON.stringify(body) }))))!.accessToken().catch(error => error));
    expect(await refresh({ error: 'invalid_grant' })).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(await refresh({ error: 'invalid_client' })).toMatchObject({ code: 'API_CLIENT_REJECTED', message: expect.stringMatching(SWITCH) });
    expect(await refresh({ access_token: jwt({ sub: '2000', exp: 9e9 }) }, 200)).toMatchObject({ code: 'AUTH_ACCOUNT_MISMATCH' });
  });
});

describe('API sign-in from a tool call', () => {
  type Answer = { status: number; body: string; headers?: Record<string, string> } | Error;
  const oauthError = (error: string): Answer => ({ status: 400, body: JSON.stringify({ error }) });
  const approved = (userId = USER_ID): Answer => ({ status: 200, body: JSON.stringify({ access_token: jwt({ sub: userId, exp: 9e9 }), refresh_token: 'refresh-new' }) });
  /** A backend whose stored grant is dead. `poll` sets Alza's answer to every later check of the link. */
  async function signedOut({ configured = true, expiresIn = 600, device }: { configured?: boolean; expiresIn?: number; device?: Answer } = {}) {
    let answer = oauthError('authorization_pending'), links = 0;
    const h = await backend(async (url, init) => {
      const form = new URLSearchParams(init.body);
      if (url.pathname === '/connect/deviceauthorization') {
        links++;
        return device ?? { device_code: `device-${links}`, user_code: `code-${links}`, verification_uri_complete: `https://identity.alza.cz/device?userCode=code-${links}`, expires_in: expiresIn, interval: 0.001 };
      }
      if (url.pathname === '/connect/token') {
        if (form.get('grant_type') === 'refresh_token') return oauthError('invalid_grant');
        if (answer instanceof Error) throw answer;
        return answer;
      }
      const user_id = init.headers?.authorization ? Number(USER_ID) : -1;
      if (url.pathname.startsWith('/api/router/')) return { ...(await fixture('product-13458454')), user_id };
      if (url.pathname.endsWith('/v2/products')) return { ...(await fixture('listing')), user_id };
      if (url.pathname.endsWith('/v1/category/18857353')) return { ...(await fixture('category-18857353')), user_id };
      if (url.pathname.endsWith('/v3/params/18857353')) return { ...(await fixture('facets-18857353')), user_id };
      return undefined;
    }, configured, token(-10));
    const grants = (type: string) => h.transport.requests.filter(r => new URLSearchParams(r.init.body).get('grant_type')?.endsWith(type)).length;
    return {
      ...h, grants, links: () => links,
      call: (auth: 'required' | 'preferred' = 'required') => h.research.call('get_product', { product_id: 13458454, sections: ['offers'], auth }),
      poll: (next: Answer) => { answer = next; },
      polls: (count: number) => { const target = grants('device_code') + count; return vi.waitFor(() => expect(grants('device_code')).toBeGreaterThanOrEqual(target)); },
      stored: async () => JSON.parse(await readFile(join(h.dir, 'api-session.json'), 'utf8')),
    };
  }
  const failed = (code: string, message: RegExp) => ({ status: 'error', error: { code, message: expect.stringMatching(message) } });
  const signedIn = { status: 'ok', meta: { auth: { state: 'signed_in', session_issue: null }, warnings: [] } };

  it('gives every caller the same link, with the code Alza asks the user to compare', async () => {
    const h = await signedOut();
    const results = [...await Promise.all([h.call(), h.call()]), await h.call()];
    for (const result of results) expect(result).toMatchObject(failed('AUTH_REQUIRED', /https:\/\/identity\.alza\.cz\/device\?userCode=code-1 .*\bcode-1\b/));
    expect(h.links()).toBe(1);
  });
  it('returns public prices with the link when the account is only preferred', async () => {
    const h = await signedOut();
    expect(await h.call('preferred')).toMatchObject({ status: 'ok', meta: { auth: { state: 'anonymous' }, warnings: [{ code: 'AUTH_REQUIRED', message: expect.stringMatching(/public prices.*userCode=code-1/) }] } });
  });
  it('uses the new session on the first call after approval and stores it', async () => {
    const h = await signedOut(), before = await h.stored();
    await h.call(); h.poll(approved());
    expect(await h.call('preferred')).toMatchObject(signedIn);
    expect(await h.stored()).toMatchObject({ expectedUserId: USER_ID, refreshToken: 'refresh-new' });
    expect((await h.stored()).generation).not.toBe(before.generation);
  });
  it('replaces an expired link on the next call', async () => {
    const h = await signedOut({ expiresIn: 0.05 });
    await h.call(); await h.polls(3);
    expect(await h.call()).toMatchObject(failed('AUTH_REQUIRED', /userCode=code-2/));
  });
  it('adopts the first account that signs in', async () => {
    const h = await signedOut({ configured: false });
    expect(await h.call('preferred')).toMatchObject({ status: 'ok', meta: { warnings: [] } });
    expect(await h.call()).toMatchObject(failed('AUTH_NOT_CONFIGURED', /userCode=code-1/));
    h.poll(approved());
    expect(await h.call()).toMatchObject(signedIn);
    expect(await h.stored()).toMatchObject({ expectedUserId: USER_ID });
  });
  it('rejects another account, keeps the stored one and says why', async () => {
    const h = await signedOut(), before = await h.stored();
    await h.call(); h.poll(approved('2000'));
    expect(await h.call()).toMatchObject(failed('AUTH_REQUIRED', /different Alza account.*userCode=code-2/));
    expect(await h.stored()).toEqual(before);
  });
  it('offers a new link after the user declines', async () => {
    const h = await signedOut();
    await h.call(); h.poll(oauthError('access_denied'));
    expect(await h.call()).toMatchObject(failed('AUTH_REQUIRED', /declined.*userCode=code-2/));
  });
  it.each<[string, Answer]>([
    ['a rate limit', { status: 429, body: 'error code: 1015', headers: { 'retry-after': '0' } }],
    ['a server error', { status: 503, body: '' }],
    ['a dropped connection', new Error('socket hang up')],
    ['slow_down', oauthError('slow_down')],
  ])('keeps waiting for approval through %s', async (_, interruption) => {
    const h = await signedOut();
    await h.call(); h.poll(interruption); await h.polls(1); h.poll(approved());
    await vi.waitFor(async () => expect(await h.call()).toMatchObject(signedIn));
    expect(h.links()).toBe(1);
  });
  it('waits as long as a rate limit asks before checking again, without holding up calls', async () => {
    const h = await signedOut();
    await h.call(); h.poll({ status: 429, body: '', headers: { 'retry-after': '60' } }); await h.polls(1);
    const checks = h.grants('device_code');
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(await h.call()).toMatchObject(failed('AUTH_REQUIRED', /userCode=code-1/));
    expect(h.grants('device_code')).toBe(checks);
  });
  it('pages through public results while signed out and restarts the traversal after sign-in', async () => {
    const h = await signedOut();
    const search = (args: object) => h.research.call('search_products', args);
    const first = okData(await search({ category_id: 18857353 }));
    expect(first.next_cursor).toEqual(expect.any(String));
    // The fixture repeats page 1, so page 2 reports a traversal problem; only the context matters here.
    const second = await search({ cursor: first.next_cursor });
    expect(second).not.toMatchObject({ error: { code: 'CONTEXT_CHANGED' } });
    expect(second.meta.warnings).toEqual([expect.objectContaining({ code: 'AUTH_REQUIRED', message: expect.stringMatching(/userCode=code-1/) })]);
    h.poll(approved()); await vi.waitFor(async () => expect(await h.call()).toMatchObject(signedIn));
    expect(await search({ cursor: first.next_cursor })).toMatchObject({ status: 'error', error: { code: 'CONTEXT_CHANGED' } });
  });
  it('does not let a late refresh of the old session overwrite the new one', async () => {
    const old = (id: string) => jwt({ sub: USER_ID, exp: 9e9, jti: id });
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    let refreshes = 0, allowed = false, delivered = false;
    // Alza refreshes the old grant but treats its tokens as signed out.
    const h = await backend(async (url, init) => {
      if (url.pathname === '/connect/deviceauthorization') return { device_code: 'device', user_code: 'code', verification_uri_complete: 'https://identity.alza.cz/device?userCode=code', expires_in: 600, interval: 0.001 };
      if (url.pathname === '/connect/token') {
        if (new URLSearchParams(init.body).get('grant_type') !== 'refresh_token') { delivered = allowed; return allowed ? approved() : oauthError('authorization_pending'); }
        if (++refreshes === 2) await gate;
        return { access_token: old(`old-${refreshes}`), refresh_token: 'refresh-old' };
      }
      if (url.pathname.startsWith('/api/router/')) return { ...(await fixture('product-13458454')), user_id: JSON.parse(Buffer.from(init.headers!.authorization!.split('.')[1]!, 'base64url').toString()).jti ? -1 : Number(USER_ID) };
      return undefined;
    }, true, old('stored'));
    const call = () => h.research.call('get_product', { product_id: 13458454, sections: ['offers'], auth: 'required' });
    expect(await call()).toMatchObject(failed('AUTH_REQUIRED', /userCode=code/));
    const late = call();
    await vi.waitFor(() => expect(refreshes).toBe(2));
    allowed = true; await vi.waitFor(() => expect(delivered).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 50)); release();
    expect(await late).toMatchObject(signedIn);
    expect(JSON.parse(await readFile(join(h.dir, 'api-session.json'), 'utf8'))).toMatchObject({ refreshToken: 'refresh-new' });
  });
  it('never stores an account ID that the next start would reject', async () => {
    const h = await signedOut({ configured: false });
    await h.call(); h.poll(approved('not-a-number'));
    expect(await h.call()).toMatchObject(failed('AUTH_NOT_CONFIGURED', /last sign-in attempt failed.*userCode=code-2/));
    await expect(h.stored()).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('asks Alza only once whether a dead session can be refreshed', async () => {
    const h = await signedOut();
    await h.call(); await h.call(); await h.call('preferred');
    expect(h.grants('refresh_token')).toBe(1);
  });
  it('still reports the expired session when no link can be created', async () => {
    const h = await signedOut({ device: { status: 503, body: '' } });
    expect(await h.call()).toMatchObject(failed('AUTH_REQUIRED', /expired.*link could not be created.*503/));
    expect(await h.call('preferred')).toMatchObject({ status: 'ok', meta: { auth: { state: 'anonymous' } } });
  });
  it('stops checking a pending link on shutdown', async () => {
    const h = await signedOut();
    await h.call(); await h.access.close();
    const checks = h.grants('device_code');
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(h.grants('device_code')).toBe(checks);
  });
});
