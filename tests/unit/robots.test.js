'use strict';

const robotsRouter = require('../../src/routes/robots');

function handler() {
  for (const layer of robotsRouter.stack) {
    if (layer.route && layer.route.path === '/robots.txt' && layer.route.methods.get) {
      return layer.route.stack[layer.route.stack.length - 1].handle;
    }
  }
  throw new Error('GET /robots.txt not found');
}

describe('robots policy', () => {
  test('blocks Google crawler families', () => {
    for (const userAgent of robotsRouter.GOOGLE_CRAWLERS) {
      expect(robotsRouter.robotsTxt).toContain(`User-agent: ${userAgent}\nDisallow: /`);
    }
  });

  test('allows LLM crawlers and other user agents', () => {
    for (const userAgent of robotsRouter.LLM_CRAWLERS) {
      expect(robotsRouter.robotsTxt).toContain(`User-agent: ${userAgent}\nAllow: /`);
    }
    expect(robotsRouter.robotsTxt).toContain('User-agent: *\nAllow: /');
  });

  test('serves a public text robots.txt response', () => {
    const res = {
      type: jest.fn().mockReturnThis(),
      send: jest.fn(),
    };
    handler()({}, res);
    expect(res.type).toHaveBeenCalledWith('text/plain');
    expect(res.send).toHaveBeenCalledWith(robotsRouter.robotsTxt);
  });
});
