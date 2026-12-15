'use strict';

const express = require('express');

const router = express.Router();

// Keep the portal available to people and non-Google AI crawlers, while opting
// out of Google's crawler families. This is deliberately a robots policy (not
// an IP or User-Agent block) so normal visitors and supported LLM crawlers see
// the same application.
const GOOGLE_CRAWLERS = [
  'Googlebot',
  'Googlebot-Image',
  'Googlebot-News',
  'Googlebot-Video',
  'Google-InspectionTool',
  'Storebot-Google',
  'AdsBot-Google',
  'Mediapartners-Google',
  'APIs-Google',
  'Google-Extended',
];

const LLM_CRAWLERS = [
  'GPTBot',
  'OAI-SearchBot',
  'ChatGPT-User',
  'ClaudeBot',
  'anthropic-ai',
  'PerplexityBot',
  'CCBot',
  'Applebot-Extended',
];

const robotsTxt = [
  ...GOOGLE_CRAWLERS.flatMap((userAgent) => [`User-agent: ${userAgent}`, 'Disallow: /', '']),
  ...LLM_CRAWLERS.flatMap((userAgent) => [`User-agent: ${userAgent}`, 'Allow: /', '']),
  'User-agent: *',
  'Allow: /',
  '',
].join('\n');

router.get('/robots.txt', (req, res) => {
  res.type('text/plain').send(robotsTxt);
});

module.exports = router;
module.exports.GOOGLE_CRAWLERS = GOOGLE_CRAWLERS;
module.exports.LLM_CRAWLERS = LLM_CRAWLERS;
module.exports.robotsTxt = robotsTxt;
