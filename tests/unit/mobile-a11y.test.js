'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');

jest.mock('../../src/lib/bridge', () => ({ bridge: jest.fn(), BridgeError: class extends Error {} }));
jest.mock('../../src/lib/whmcs', () => ({ call: jest.fn() }));

const bridgeModule = require('../../src/lib/bridge');
const whmcs = require('../../src/lib/whmcs');
const { translator } = require('../../src/lib/i18n');
const config = require('../../src/config');
const portal = require('../../src/routes/portal');

const VIEWS = path.join(__dirname, '../../views');
const read = (f) => fs.readFileSync(path.join(VIEWS, f), 'utf8');

describe('mobile lists and field labels', () => {
  test.each(['services', 'domains', 'invoices', 'tickets', 'quotes', 'emails', 'dashboard'])(
    '%s stacks its table on phones and labels each cell', (view) => {
      const src = read(`${view}.ejs`);
      expect(src).toContain('stack-table');
      expect(src).toContain('data-label=');
    });

  test.each([['services', 'svc.search'], ['domains', 'dom.search'], ['invoices', 'inv.search'], ['tickets', 'tix.search'], ['emails', 'em.search']])(
    '%s search box has an accessible name in both languages', (view, key) => {
      expect(read(`${view}.ejs`)).toContain(`aria-label="<%= t('${key}') %>"`);
      for (const lang of ['en', 'bn']) expect(translator(lang)(key)).not.toBe(key);
      expect(translator('bn')(key)).not.toBe(translator('en')(key));
    });

  test('the scroll wrapper contains visually hidden text, so it cannot widen the page', () => {
    const css = fs.readFileSync(path.join(__dirname, '../../public/css/app.css'), 'utf8');
    expect(css).toMatch(/\.panel \.pad\{[^}]*position:relative/);
  });
});

describe('domain DNS page', () => {
  let server; let base; let rendered;
  const wasEnabled = config.bridge.enabled;
  beforeAll((done) => {
    config.bridge.enabled = true;
    const app = express();
    app.use(express.urlencoded({ extended: true }));
    app.use((req, res, next) => {
      req.session = { clientId: 1 };
      res.locals.t = translator('en');
      res.render = (view, data) => { rendered = { view, data }; res.send('ok'); };
      next();
    });
    app.use(portal);
    server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
  });
  afterAll((done) => { config.bridge.enabled = wasEnabled; server.close(done); });
  beforeEach(() => {
    bridgeModule.bridge.mockReset();
    whmcs.call.mockResolvedValue({ result: 'success', totalresults: 1, domains: { domain: [{ id: 201, userid: 1, domainname: 'example.com' }] } });
  });

  const request = (method, body) => new Promise((resolve, reject) => {
    const req = http.request(`${base}/domains/201/dns`, { method, agent: false, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }, (res) => {
      res.resume(); res.on('end', () => resolve(res));
    });
    req.on('error', reject); req.end(body);
  });

  test('renders the editor with everything the template needs', async () => {
    bridgeModule.bridge.mockResolvedValue({ records: [] });
    await request('GET');
    expect(rendered).toMatchObject({ view: 'domain-dns', data: { supported: true, records: [] } });
  });

  test('keeps each MX priority on its own record, including 0', async () => {
    bridgeModule.bridge.mockResolvedValue({ records: [] });
    const rows = [['@', 'A', '192.0.2.1', ''], ['@', 'MX', 'a.example.com', '0'], ['www', 'CNAME', '@', ''], ['@', 'MX', 'b.example.com', '20'], ['m', 'MX', 'c.example.com', '']];
    const p = new URLSearchParams();
    rows.forEach(([h, ty, a, pr]) => { p.append('hostname', h); p.append('type', ty); p.append('address', a); p.append('ttl', '3600'); p.append('priority', pr); });
    const res = await request('POST', p.toString());
    expect(res.headers.location).toBe('/domains/201/dns?saved=1');
    const [op, payload] = bridgeModule.bridge.mock.calls[0];
    expect(op).toBe('domain.dns.save');
    expect(payload.records.map((r) => r.priority)).toEqual([undefined, 0, undefined, 20, 10]);
  });

  test('the priority field is never disabled, so it is always submitted', () => {
    expect(read('domain-dns.ejs')).not.toMatch(/priEl\.disabled|\bdisabled\b(?=[^\n]*dns-pri)|dns-pri"[^\n]*\bdisabled\b/);
  });
});
