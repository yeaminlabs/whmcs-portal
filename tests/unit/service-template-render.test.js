const ejs = require('ejs');
const fs = require('fs');
const path = require('path');

const dir = path.resolve(__dirname, '../../views/service');
const chrome = new Set(['../_foot', '_header', '_result', '_plan', '_script']);
function render(name, enabled) {
  const filename = path.join(dir, `${name}.ejs`);
  const fns = name === 'n8n'
    ? ['start', 'get_ws_token', 'get_disk', 'get_logs', 'get_env', 'save_env', 'change_password']
    : ['ClientRestart', 'get_ws_token', 'get_logs', 'get_models', 'save_api_key', 'update_model', 'get_env_vars', 'set_env_var', 'delete_env_var', 'get_json', 'save_json', 'reset_json', 'change_password', 'update_gateway_token'];
  return ejs.render(fs.readFileSync(filename, 'utf8'), {
    service: { id: 1755, name: 'Test', domain: 'example.test' },
    panel: { state: 'running', gatewayToken: 'test-token', resources: { cpu: 1, ram: '1 GB', disk: '10 GB' } },
    view: { module: name === 'n8n' ? 'snbd_n8n' : 'openclaw_n8n' },
    active: enabled, actions: fns.map(fn => ({ fn, label: fn })), n8nUpdate: null,
    t: key => key, T: key => key, icon: () => '',
    lang: 'en', langs: [{ code: 'en', label: 'English' }],
    accountCurrency: null, displayCurrency: { code: 'USD', prefix: '$' },
    session: null, flash: null, currencies: [], currentPath: '/',
  }, { filename, includer: (original, parsed) => chrome.has(original) ? { filename: parsed, template: ' ' } : { filename: parsed } });
}

test.each(['n8n', 'openclaw'])('%s page renders shared partials for active and inactive services', name => {
  const html = render(name, true);
  expect(html).toContain('<link rel="stylesheet" href="/css/openclaw.css">');
  expect(html).toContain('panel claw-instance');
  expect(html).toContain('claw-usage');
  expect(html).toContain('claw-term-connect');
  expect(html).toContain('panel claw-section');
  expect(render(name, false)).toContain('claw-usage');
});

test('n8n exposes measured disk and editable masked password', () => {
  const html = render('n8n', true);
  expect(html).toContain('data-disk-action="1"');
  expect(html).toContain('data-copy-input="n8n-new-password"');
  expect(html).toContain('name="password"');
  expect(render('n8n', false)).not.toContain('data-disk-action="1"');
});
