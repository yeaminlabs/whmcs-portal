'use strict';

const fs = require('fs');
const path = require('path');

describe('Tawk.to support widget', () => {
  test('is loaded by the shared footer on app pages', () => {
    const footer = fs.readFileSync(path.join(__dirname, '../../views/_foot.ejs'), 'utf8');
    expect(footer).toContain('https://embed.tawk.to/682acb6cb26df01905315870/1irjil7vn');
    expect(footer).toContain("s1.setAttribute('crossorigin','*')");
    expect(footer).toContain('s1.async=true');
  });
});
